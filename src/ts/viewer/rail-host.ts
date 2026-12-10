// The folder rail of a one-file viewer: its listing controller, folder navigation and the handoff to a new panel.
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import * as folderRail from '../folder-rail';
import type { ClipLoader } from './clip-loader';
import { fileKey, isFileClip } from './clip-prepare';
import type { RailIntent, ViewerOpenTarget } from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

const ADOPT_MS = 20000;

interface RailAsk {
  readonly type?: unknown;
  readonly d?: unknown;
  readonly rail?: unknown;
  readonly auto?: unknown;
  readonly [field: string]: unknown;
}

export class RailHost {
  private rail: folderRail.FolderRail | null = null;
  private railOpen = false;
  private railBrowse: string | null;
  private adoptWait: { id: number; done: (ok: boolean) => void } | null = null;
  private adoptSeq = 0;

  constructor(
    private readonly core: ViewerCore,
    private readonly loader: ClipLoader,
    openTarget: ViewerOpenTarget | null | undefined,
  ) {
    const browse = openTarget?.railBrowse;
    this.railBrowse = typeof browse === 'string' && browse ? browse : null;
  }

  dir(): string | null {
    return this.rail ? this.rail.dir() : this.railBrowse;
  }

  private ctl(): folderRail.FolderRail | null {
    const { core } = this;
    const f = isFileClip(core.clip) ? core.clip : null;
    const railDeps = core.deps.rail;
    if (this.rail || core.disposed || !railDeps || !f) return this.rail;
    const rail = folderRail.createFolderRail({
      fs: nodeFs.promises,
      post: (m) => core.session.post(m),
      cache: railDeps.cache,
      probe: railDeps.probe,
      authority: f.uri.authority || '',
      caseless: !!railDeps.caseless,
      log: core.log,
      members: () => core.session.members(),
      current: () => {
        const c = core.session.clips;
        return c.length === 1 ? c[0]?.fsPath || null : null;
      },
    });
    this.rail = rail;
    core.session.setRail(rail);
    return rail;
  }

  /** The one video's place in its folder, for the rail's counter. */
  async sendPos(): Promise<void> {
    const { core } = this;
    const c = core.clips();
    const first = c[0];
    if (!core.deps.rail || c.length !== 1 || !first || !first.fsPath || !isFileClip(first)) return;
    const id = first.id;
    const at = await folderRail.neighbourOf(nodeFs.promises, first.fsPath, 0);
    // The folder was read meanwhile: another video (or a second one) may show by now, and this answer is not its.
    const now = core.session.clips;
    if (core.disposed || now.length !== 1 || now[0]?.id !== id) return;
    core.session.post({ type: 'rail', op: 'pos', index: at.index, count: at.count });
  }

  async onMessage(m: RailAsk): Promise<unknown> {
    const { core, loader } = this;
    const { deps } = core;
    if (m.type === 'neighbour') {
      const c = core.session.clips;
      const file = c.length === 1 ? c[0]?.fsPath : undefined;
      if (!file || (m.d !== 1 && m.d !== -1)) return undefined;
      const at = await folderRail.neighbourOf(nodeFs.promises, file, m.d);
      if (core.disposed) return undefined;
      if (!at.target) {
        core.toast(m.d > 0 ? 'Last video in this folder' : 'First video in this folder');
        return undefined;
      }
      if (deps.openFolderFile)
        return deps.openFolderFile(core.viewer, at.target, { rail: m.rail, fromAutoNext: m.auto === true });
      await loader.showFile(at.target, { autoPlay: m.auto === true });
      return this.sendPos();
    }
    const ctl = this.ctl();
    const f = isFileClip(core.clip) ? core.clip : null;
    const railDeps = deps.rail;
    if (!ctl || !railDeps || !f) return undefined;
    return folderRail.routeRailMessage(
      {
        ctl,
        prefs: railDeps.prefs,
        startDir: () => this.railBrowse || ctl.dir() || path.dirname(f.fsPath),
        setOpen: (open) => {
          this.railOpen = open;
        },
        setBrowse: (dir) => {
          this.railBrowse = dir;
        },
        onVideo: async (e) => {
          if (core.session.clips.length === 1) {
            if (deps.openFolderFile)
              return deps.openFolderFile(core.viewer, e.path, { rail: m.rail, fromAutoNext: false });
            await loader.showFile(e.path);
            return this.sendPos();
          }
          const uri = loader.uriOf(e.path);
          const key = fileKey(uri);
          const existing = core.clips().find((c) => c.uri && fileKey(c.uri) === key);
          if (existing) {
            core.log(`remove ${existing.label}`);
            return core.session.removeClip(existing.id);
          }
          return loader.addUri(uri);
        },
        onCompareVideo: (e) => loader.addUri(loader.uriOf(e.path)),
        onCompareFolder: (e) =>
          deps.compareFolder ? deps.compareFolder(loader.uriOf(e.path), core.viewer) : undefined,
      },
      m,
    );
  }

  /** Hands the rail over to the panel that opens the next video; true once its page adopted it. */
  handoff(intent: RailIntent): Promise<boolean> {
    const { core } = this;
    if (this.adoptWait) this.adoptWait.done(false);
    const rail = intent?.rail;
    if (core.disposed || !rail) return Promise.resolve(false);
    if (intent.browse) {
      this.railBrowse = intent.browse;
      if (this.rail && this.railOpen)
        this.rail.browse(intent.browse).catch((e: unknown) => this.core.log(`folder: ${messageOf(e)}`));
    }
    const id = ++this.adoptSeq;
    return new Promise((resolve) => {
      const done = (ok: boolean): void => {
        core.clock.clear(timer);
        if (this.adoptWait && this.adoptWait.id === id) this.adoptWait = null;
        resolve(ok);
      };
      const timer = core.clock.set(() => {
        core.postAny({ type: 'railHandoffCancel', id });
        done(false);
      }, core.deps.adoptMs || ADOPT_MS);
      this.adoptWait = { id, done };
      core.postAny({
        type: 'railHandoff',
        id,
        rail,
        onEnd: rail.onEnd as string | undefined,
        fromAutoNext: !!intent.fromAutoNext,
      });
    });
  }

  adopted(m: { readonly id?: unknown; readonly ok?: unknown; readonly [field: string]: unknown }): void {
    if (this.adoptWait && this.adoptWait.id === m.id) this.adoptWait.done(m.ok === true);
  }

  /** A hidden panel stops the rail's listing; shown again, an open rail resumes. */
  setVisible(visible: boolean): void {
    if (!this.rail) return;
    if (!visible) this.rail.cancel();
    else if (this.railOpen) this.rail.resume()?.catch((e: unknown) => this.core.log(`folder: ${messageOf(e)}`));
  }

  /** A pending handoff ends unadopted (the viewer closes). */
  cancelHandoff(): void {
    if (this.adoptWait) this.adoptWait.done(false);
  }

  dispose(): void {
    this.cancelHandoff();
    if (this.rail) {
      this.rail.dispose();
      this.rail = null;
    }
  }
}
