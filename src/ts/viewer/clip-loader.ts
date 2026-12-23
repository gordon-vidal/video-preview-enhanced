// Clips into a running viewer: picked, added, replaced, shown in place of the one video, or prepared again.
import * as path from 'node:path';
import type { ClipDecoders } from './clip-decoders';
import { clipIdOf, fileKey, isFileClip, isViewable, prepareClip, type PrepareDeps } from './clip-prepare';
import type { FileClip, ViewerUri } from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

// Each preparation starts an ffprobe: a large folder must not start one per video at once.
export const PREPARE_LIMIT = 6;

/** `work` over every item, at most `limit` at once; the outcomes are in the items' order. */
export async function settleBounded<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = [];
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    for (const [i, item] of queue) {
      try {
        out[i] = { status: 'fulfilled', value: await work(item) };
      } catch (reason) {
        out[i] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export interface ReprepareOptions {
  readonly onlyIf?: (fresh: FileClip, old: FileClip) => boolean;
  /** What the measured link has for this video. */
  readonly linkKbps?: number;
}

export class ClipLoader {
  private showGen = 0;
  private readonly replaceGens = new Map<string, number>();
  private replaceSeq = 0;

  constructor(
    private readonly core: ViewerCore,
    private readonly decoders: ClipDecoders,
  ) {}

  prepDeps(uri?: ViewerUri, compare = false): PrepareDeps {
    const { deps, log } = this.core;
    return {
      rotationOf: deps.rotationOf,
      nativeFor: deps.nativeFor || null,
      transport: deps.nativeTransport,
      log,
      streams: !!(deps.decoders ? deps.decoders.stream : deps.createStream),
      skipNative: !!uri && this.decoders.builtIn.has(fileKey(uri)),
      compare,
    };
  }

  /** The files the user picked that open; the others are named in one toast. */
  async prepareAll(picked: readonly unknown[] | undefined, compare: boolean): Promise<FileClip[]> {
    const { core } = this;
    const uris = (picked || []).filter(isViewable);
    const out: FileClip[] = [];
    const failed: string[] = [];
    const settled = await settleBounded(uris, PREPARE_LIMIT, (u) => prepareClip(u, this.prepDeps(u, compare)));
    for (const [i, r] of settled.entries()) {
      if (r.status === 'fulfilled') out.push(r.value);
      else {
        // The full error (an ENOENT names the path) stays in the host log; the page hears only the file's name.
        const name = path.basename(uris[i]?.fsPath ?? '');
        core.log(`cannot open ${name}: ${messageOf(r.reason)}`);
        failed.push(name);
      }
    }
    if (failed.length && !core.disposed) {
      core.toast(
        failed.length === 1 ? `${failed[0]} cannot be opened.` : `${failed.length} videos cannot be opened.`,
        4000,
      );
    }
    return out;
  }

  /** Prepares a shown file clip again and swaps it in under a new id; null when it is gone or `onlyIf` says no. */
  async reprepare(id: string, why: string, { onlyIf, linkKbps }: ReprepareOptions = {}): Promise<string | null> {
    const { core } = this;
    const c = core.clipOf(id);
    if (core.disposed || !c || !isFileClip(c)) return null;
    let fresh: FileClip;
    try {
      fresh = await prepareClip(c.uri, { ...this.prepDeps(c.uri, core.session.clips.length >= 2), linkKbps });
    } catch (e) {
      core.log(`${c.label}: cannot reload (${why}): ${messageOf(e)}`);
      return null;
    }
    if (core.disposed || !core.session.clipOf(id) || (onlyIf && !onlyIf(fresh, c))) return null;
    core.log(`${c.label}: reload (${why})`);
    // The new id keeps the user's Live transcode resolution: move it before the old id leaves (onChange drops it).
    const newId = clipIdOf(c.uri, `r${this.decoders.nextReload()}`);
    const { resolutions } = this.decoders;
    const res = resolutions.get(id);
    if (res !== undefined) resolutions.set(newId, res);
    const done = core.session.reloadClip(id, { ...fresh, id: newId });
    if (done !== newId) resolutions.delete(newId);
    return done;
  }

  firstDir(): ViewerUri | undefined {
    const c = this.core.clips().find(isFileClip);
    return c && c.uri ? this.core.vscode.Uri.joinPath(c.uri, '..') : undefined;
  }

  /** A path the host read (the folder rail) as a URI on the same remote as the viewer's file. */
  uriOf(p: string): ViewerUri {
    const { core } = this;
    const f = isFileClip(core.clip) ? core.clip : null;
    const local = core.vscode.Uri.file(p);
    return f ? f.uri.with({ path: local.path || p, fragment: '', query: '' }) : local;
  }

  async addUri(uri: ViewerUri, o: { allowDuplicate?: boolean } = {}): Promise<boolean> {
    const { core } = this;
    if (core.disposed || !isViewable(uri)) return false;
    const c = await prepareClip(uri, this.prepDeps(uri, true));
    const added = !core.disposed && core.session.addClip(c, { compare: true, allowDuplicate: !!o.allowDuplicate });
    if (added) core.log(`add ${c.label}`);
    return added;
  }

  async showFile(file: string, opts: { autoPlay?: boolean } = {}): Promise<boolean> {
    const { core } = this;
    // Latest request wins: an older preparation finishing later is dropped instead of flashing past.
    const gen = ++this.showGen;
    const uri = this.uriOf(file);
    const clips = core.clips();
    const only = clips.length === 1 ? clips[0] : null;
    if (!only) return this.addUri(uri);
    if (only.uri && fileKey(uri) === fileKey(only.uri)) return false;
    const c = await prepareClip(uri, this.prepDeps(uri, false));
    if (core.disposed || gen !== this.showGen) return false;
    return core.session.replaceClip(only.id, c, { autoPlay: !!opts.autoPlay });
  }

  async pickVideos(): Promise<FileClip[]> {
    const { core } = this;
    const picked = core.deps.pick
      ? await core.deps.pick(`Add to ${core.session.title}`, this.firstDir(), true)
      : undefined;
    return this.prepareAll(picked, true);
  }

  /** Latest request wins per tile: a second Replace makes the first one's result stale. */
  async replacePick(oldId: string): Promise<FileClip | undefined> {
    const { core } = this;
    const gen = ++this.replaceSeq;
    this.replaceGens.set(oldId, gen);
    const current = (): boolean => this.replaceGens.get(oldId) === gen;
    try {
      const old = core.clipOf(oldId);
      const picked = core.deps.pick
        ? await core.deps.pick(`Replace ${old ? old.label : 'video'}`, this.firstDir(), false)
        : undefined;
      if (!current()) return undefined;
      const c = (await this.prepareAll(picked && picked.slice(0, 1), core.session.clips.length >= 2))[0];
      return current() ? c : undefined;
    } finally {
      if (current()) this.replaceGens.delete(oldId);
    }
  }
}
