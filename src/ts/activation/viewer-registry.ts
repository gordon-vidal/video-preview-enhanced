import type * as vs from 'vscode';
import type { FullscreenController } from '../fullscreen-controller';
import { createUnifiedRegistry, sourceKindOf, type UnifiedRegistry } from '../unified-session';
import { createUnifiedViewer } from '../unified-viewer';
import { asViewerClip, type PanelPort, type UnifiedViewer, type ViewerClip, type ViewerDeps, type ViewerOpenTarget, type ViewerUri, type WebviewPort } from '../viewer/ports';
import type { Vscode } from '../vscode/api';
import { messageOf } from './errors';

export const fileKey = (uri: ViewerUri): string => uri.with({ query: '', fragment: '' }).toString();

/** A clip's file URI, when it has one. */
export const clipUri = (c: unknown): ViewerUri | undefined => asViewerClip(c as ViewerClip).uri;

export interface ShowOptions {
  readonly allowDuplicate?: boolean;
  readonly join?: boolean;
}

export interface ViewerRegistryDeps {
  readonly vscode: Vscode;
  readonly context: vs.ExtensionContext;
  readonly log: (msg: string) => void;
  readonly debug: boolean;
  readonly framePort: () => Promise<number | undefined>;
  readonly remoteAuthority: (webview: WebviewPort) => unknown;
  readonly viewerDeps: () => ViewerDeps;
  readonly fullscreen: () => FullscreenController;
}

/** The open viewers of one activation: which panel shows which, the last active one and the context keys. */
export class ViewerRegistry {
  readonly viewers = new Set<UnifiedViewer>();
  readonly sessions: UnifiedRegistry = createUnifiedRegistry();
  private readonly panelViewers = new WeakMap<object, UnifiedViewer>();
  private readonly panelUris = new WeakMap<object, string>();
  private readonly panelClosed = new WeakMap<object, boolean>();
  private readonly panelShows = new WeakMap<object, Promise<unknown>>();
  private readonly contextLogged = new Map<string, boolean>();
  private lastViewer: UnifiedViewer | null = null;
  private captureWhy = '';

  constructor(private readonly deps: ViewerRegistryDeps) {}

  list(): UnifiedViewer[] { return [...this.viewers]; }

  ofPanel(panel: object): UnifiedViewer | undefined { return this.panelViewers.get(panel); }
  hasPanel(panel: object): boolean { return this.panelViewers.has(panel); }
  panelUri(panel: object): string | undefined { return this.panelUris.get(panel); }
  setPanelUri(panel: object, key: string): void { this.panelUris.set(panel, key); }

  active(): UnifiedViewer | null {
    return this.list().find((v) => v.panel.active) || (this.lastViewer && !this.lastViewer.disposed ? this.lastViewer : null);
  }

  activeVideo(): ViewerUri | null {
    const v = this.list().find((x) => x.panel.active);
    const c = v && v.session.clips.map(asViewerClip).find((x) => x.uri && (!x.kind || x.kind === 'file'));
    return c && c.uri ? c.uri : null;
  }

  isFileViewer(v: UnifiedViewer | null | undefined): v is UnifiedViewer {
    return !!v && !v.disposed && v.session.clips.length > 0 && v.session.clips.every((c) => sourceKindOf(c) === 'file' && !!c.uri);
  }

  recentCompare(): UnifiedViewer | null {
    const compares = this.list().filter((v) => this.isFileViewer(v) && v.session.clips.length >= 2);
    const order = this.sessions.sessions;
    const rank = (v: UnifiedViewer): number => (v.panel.active ? -1 : order.indexOf(v.session) < 0 ? order.length : order.indexOf(v.session));
    return compares.sort((a, b) => rank(a) - rank(b))[0] ?? null;
  }

  viewerOf(uri: ViewerUri): UnifiedViewer | null {
    const key = fileKey(uri);
    const all = this.list().filter((v) => !v.disposed && v.session.clips.some((c) => {
      const u = clipUri(c);
      return u && fileKey(u) === key;
    }));
    return all.find((v) => v.panel.active) || all.find((v) => v.panel.visible) || all[0] || null;
  }

  reloadAll(why: string): void {
    for (const v of this.viewers) v.reloadAll(why).catch((e: unknown) => this.deps.log(`reload (${why}) failed: ${messageOf(e)}`));
  }

  post(message: unknown): void {
    for (const v of this.viewers) v.post(message);
  }

  updateContexts(): void {
    const all = this.list();
    const set = (key: string, on: boolean): void => {
      if (this.deps.debug && this.contextLogged.get(key) !== on) this.deps.log(`compare: ${key}=${on}`);
      this.contextLogged.set(key, on);
      Promise.resolve(this.deps.vscode.commands.executeCommand('setContext', key, on)).catch(() => {});
    };
    set('videoPreviewEnhanced.compareOpen', all.some((v) => v.session.clips.length >= 2));
    set('videoPreviewEnhanced.addMode', all.some((v) => v.session.capture));
    const active = all.find((v) => !v.disposed && v.panel.active);
    const files = this.isFileViewer(active) ? active.session.clips.length : 0;
    set('videoPreviewEnhanced.activeSingle', files === 1);
    set('videoPreviewEnhanced.activeCompare', files >= 2);
  }

  /** Turns Add Mode off, logging why. */
  stopCapture(v: UnifiedViewer, why: string): void {
    this.captureWhy = why;
    v.session.setCapture(false);
    this.captureWhy = '';
  }

  stopAllCapture(why: string): void {
    for (const v of this.viewers) if (v.session.capture) this.stopCapture(v, why);
  }

  /** Whether the panel has closed, from now on. */
  closeWatch(panel: PanelPort): () => boolean {
    const gone = !!this.panelClosed.get(panel);
    if (!this.panelClosed.has(panel)) {
      this.panelClosed.set(panel, false);
      panel.onDidDispose(() => { this.panelClosed.set(panel, true); });
    }
    return () => gone || !!this.panelClosed.get(panel);
  }

  /** One show at a time per panel: a second waits for the first, then joins its viewer or finds it taken. */
  async show(panel: PanelPort, clip: ViewerClip, openTarget: ViewerOpenTarget | null = null, more: readonly ViewerClip[] = [],
    opts: ShowOptions = {}): Promise<UnifiedViewer | null> {
    const before = this.panelShows.get(panel) || Promise.resolve();
    let done = (): void => {};
    const mine = new Promise<void>((r) => { done = r; });
    this.panelShows.set(panel, before.then(() => mine));
    try {
      await before;
      return await this.showNow(panel, clip, openTarget, more, opts);
    } finally {
      done();
    }
  }

  private async showNow(panel: PanelPort, clip: ViewerClip, openTarget: ViewerOpenTarget | null, more: readonly ViewerClip[],
    { allowDuplicate = false, join = false }: ShowOptions): Promise<UnifiedViewer | null> {
    const closed = this.closeWatch(panel);
    const existing = (): UnifiedViewer | null => { const v = this.panelViewers.get(panel); return v && !v.disposed ? v : null; };
    const joinTo = (v: UnifiedViewer): UnifiedViewer | null => {
      if (!join) return null;
      for (const c of [clip, ...more]) {
        if (!v.session.clips.some((x) => { const u = clipUri(x); return u && c.uri && fileKey(u) === fileKey(c.uri); })) {
          v.session.addClip(c, { compare: true, allowDuplicate });
        }
      }
      return v;
    };
    const first = existing();
    if (first) return joinTo(first);
    const framePort = await this.deps.framePort();
    if (closed()) return null;
    const second = existing();
    if (second) return joinTo(second);
    this.deps.remoteAuthority(panel.webview);
    const viewer = createUnifiedViewer({
      vscode: this.deps.vscode, context: this.deps.context, panel, clip, registry: this.sessions, openTarget,
      deps: { ...this.deps.viewerDeps(), ...(framePort !== undefined ? { framePort } : {}) },
    });
    for (const c of more) viewer.session.addClip(c, { compare: true, allowDuplicate });
    this.track(viewer, panel);
    viewer.show();
    this.updateContexts();
    if (this.deps.debug) {
      const n = viewer.session.clips.length;
      this.deps.log(`[${viewer.session.title}] viewer opened (${n} video${n === 1 ? '' : 's'})`);
    }
    return viewer;
  }

  private track(viewer: UnifiedViewer, panel: PanelPort): void {
    const { vscode, log, debug } = this.deps;
    this.viewers.add(viewer);
    this.panelViewers.set(panel, viewer);
    this.lastViewer = viewer;
    viewer.session.onChange((e) => {
      if (e === 'active' && viewer.session.active) {
        this.lastViewer = viewer;
        void this.deps.fullscreen().sync(viewer);
      }
      if (e === 'clips' || e === 'capture' || e === 'active') this.updateContexts();
      // VS Code replaces a preview (italic) tab on the next Explorer single-click before routeOpen() runs: pin it.
      if (((e === 'capture' && viewer.session.capture) || (e === 'clips' && viewer.session.clips.length >= 2)) && viewer.panel.active) {
        Promise.resolve(vscode.commands.executeCommand('workbench.action.keepEditor')).catch(() => {});
      }
      if (e === 'capture' && debug) {
        log(`[${viewer.session.title}] compare: add from the Explorer ${viewer.session.capture ? 'on' : 'off'}${this.captureWhy ? ` (${this.captureWhy})` : ''}`);
        this.captureWhy = '';
      }
    });
    viewer.onDispose = () => {
      void this.deps.fullscreen().viewerClosed(viewer);
      this.viewers.delete(viewer);
      if (this.lastViewer === viewer) this.lastViewer = null;
      this.updateContexts();
    };
  }

  disposeAll(): void {
    for (const v of this.list()) v.dispose();
  }
}
