import { BrowserImageClipboard, type ClipboardWindow } from './BrowserImageClipboard';
import type {
  ClipId, ClipRangeEntry, EventTargetLike, ExportFrameAnswer, FolderCarry, FolderClipMeta, IFolderPort, IImageClipboard,
  IPageFiles, IPagePlatform, OnEndMode, PageEvent, PageLaunch, PlatformCapabilities, RangeRequestKind, RangeSpec, SavedPage,
  SharedPlaybackPrefs, StoredValue, TileSizeReport, TimerHandle,
} from './contracts';
import { FolderHandoff, type FolderHandoffOffer } from './FolderHandoff';
import { gotoLinkOf, openLinkOf } from './OpenLink';
import { livePrefsOf, sharedPrefsOf } from './PagePrefs';
import { PageStateStore, type PageState, type TimerPort } from './PageStateStore';
import { VSCODE_DESKTOP, type WireMessage, type WirePort } from './VsCodeHostAdapter';

export interface VisibilitySource extends EventTargetLike {
  readonly visibilityState?: string;
}

export interface VsCodePagePlatformOptions {
  readonly port: WirePort;
  readonly timers: TimerPort;
  /** pagehide and the image clipboard come from here; null: the owner disposes on its own, and copies are saved. */
  readonly win?: (EventTargetLike & ClipboardWindow) | null;
  /** visibilitychange comes from here. */
  readonly doc?: VisibilitySource | null;
  readonly origin?: string | undefined;
  /** The page's config: its frame link (`goto`, 1-based) and folder rail carry; the URL fragment. */
  readonly goto?: unknown;
  readonly fragment?: string | null;
  readonly folderCarry?: unknown;
  readonly capabilities?: Partial<PlatformCapabilities>;
}

/** A transcoded tile restarts ffmpeg on resize, so it waits longer than raw native frames. */
const TILE_FAST_MS = 150;
const TILE_SLOW_MS = 300;

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const ON_END: readonly OnEndMode[] = ['off', 'loop', 'next'];
const savedOf = (prefs: SharedPlaybackPrefs): SavedPage => {
  const out: { [key: string]: StoredValue } = {};
  for (const [k, v] of Object.entries(prefs) as [string, StoredValue | undefined][]) if (v !== undefined) out[k] = v;
  return out;
};

function folderCarryOf(rail: unknown, onEnd: unknown): FolderCarry | null {
  const end = ON_END.find((m) => m === onEnd) ?? null;
  const carry = isRec(rail) ? (rail as { readonly [key: string]: StoredValue }) : null;
  return carry || end ? { onEnd: end, rail: carry } : null;
}

class MemoryState implements PageState {
  private value: unknown;
  getState(): unknown { return this.value; }
  setState(state: unknown): void { this.value = state; }
}

class VsCodePageFiles implements IPageFiles {
  constructor(private readonly send: (message: WireMessage) => void) {}

  saveFrame(frame: number, png: Uint8Array): void { this.send({ type: 'saveFrame', frame, data: png }); }

  saveShownFrame(clipId?: ClipId): void { this.send(clipId === undefined ? { type: 'saveFrame' } : { type: 'saveFrame', clipId }); }

  copyShownFrame(): void { this.send({ type: 'copyFrame' }); }

  copyText(text: string): void { this.send({ type: 'copyText', text }); }

  copyLink(link: { readonly frame: number; readonly t: number } | null): void {
    this.send(link ? { type: 'copyLink', frame: link.frame, t: link.t } : { type: 'copyLink' });
  }

  requestRange(kind: RangeRequestKind, range: RangeSpec | null, ranges?: readonly ClipRangeEntry[]): void {
    this.send(ranges ? { type: kind, range, ranges } : { type: kind, range });
  }

  answerFrame(answer: ExportFrameAnswer): void {
    this.send('data' in answer
      ? { type: 'exportFrame', id: answer.id, frame: answer.frame, data: answer.data }
      : { type: 'exportFrame', id: answer.id, frame: answer.frame, error: answer.error });
  }
}


class VsCodeFolderPort implements IFolderPort {
  private readonly handoff: FolderHandoff;

  constructor(private readonly send: (message: WireMessage) => void, deliver: (offer: FolderHandoffOffer) => void) {
    this.handoff = new FolderHandoff(deliver);
  }

  clipReady(meta?: FolderClipMeta): void {
    if (meta) {
      this.send({
        type: 'rail', op: 'self', duration: Number(meta.duration) || 0, width: Number(meta.width) || 0,
        height: Number(meta.height) || 0, codec: meta.codec ? String(meta.codec) : '',
      });
    }
    this.handoff.clipReady();
  }

  receive(m: Rec): boolean {
    const id = m['id'];
    // src/ matches the answer by this token: a handoff without one is malformed.
    if (typeof id !== 'number' && typeof id !== 'string') return true;
    if (m['type'] === 'railHandoff') {
      this.handoff.offer({ id, carry: folderCarryOf(m['rail'], m['onEnd']), fromAutoNext: m['fromAutoNext'] === true });
      return true;
    }
    if (m['type'] === 'railHandoffCancel') { this.handoff.cancel(id); return true; }
    return false;
  }

  dispose(): void { this.handoff.dispose(); }
}

/** The wire format is src/unified-viewer.js's, byte for byte: test/sim/platform_sim_test.js pins it. */
export class VsCodePagePlatform implements IPagePlatform {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly launch: PageLaunch;
  readonly state: PageStateStore;
  readonly folder: VsCodeFolderPort | null;
  readonly files: IPageFiles;
  readonly clipboard: IImageClipboard | null;
  private readonly port: WirePort;
  private readonly timers: TimerPort;
  private readonly win: EventTargetLike | null;
  private readonly doc: VisibilitySource | null;
  private readonly origin: string | undefined;
  private readonly listeners = new Set<(event: PageEvent) => void>();
  private known: SharedPlaybackPrefs = {};
  private tileTimer: TimerHandle | null = null;
  private lastTile = '';
  private disposed = false;
  private readonly onPageHide = (): void => this.emit({ type: 'pageHide' });
  private readonly onVisibility = (): void => { if (this.doc && this.doc.visibilityState === 'hidden') this.emit({ type: 'hidden' }); };

  constructor(options: VsCodePagePlatformOptions) {
    this.port = options.port;
    this.timers = options.timers;
    this.win = options.win ?? null;
    this.doc = options.doc ?? null;
    this.origin = options.origin;
    this.capabilities = Object.freeze({ ...VSCODE_DESKTOP, ...(options.capabilities ?? {}) });
    this.state = new PageStateStore(options.port.storage ?? new MemoryState(), options.timers);
    const folderLink = isRec(options.folderCarry) ? folderCarryOf(options.folderCarry, options.folderCarry['onEnd']) : null;
    this.launch = Object.freeze({ link: openLinkOf(options.goto, options.fragment), folder: folderLink });
    this.folder = this.capabilities.folderRail
      ? new VsCodeFolderPort((m) => this.send(m), (offer) => this.deliverHandoff(offer))
      : null;
    this.files = new VsCodePageFiles((m) => this.send(m));
    this.clipboard = this.capabilities.clipboard && options.win && BrowserImageClipboard.offeredBy(options.win)
      ? new BrowserImageClipboard(options.win) : null;
    if (this.win) this.win.addEventListener('pagehide', this.onPageHide, { once: true });
    if (this.doc) this.doc.addEventListener('visibilitychange', this.onVisibility);
  }

  ready(): void {
    this.send({ type: 'ready', ...(this.origin !== undefined ? { origin: this.origin } : {}) });
  }

  seedPrefs(prefs: SharedPlaybackPrefs): void {
    this.known = { ...this.known, ...sharedPrefsOf(prefs) };
  }

  publishPrefs(prefs: SharedPlaybackPrefs): boolean {
    if (this.disposed) return false;
    const clean = sharedPrefsOf(prefs);
    const next = { ...this.known, ...clean };
    if (JSON.stringify(next) === JSON.stringify(this.known)) return false;
    const muteChanged = next.muted !== this.known.muted;
    this.known = next;
    this.state.merge(savedOf(clean));
    const k = this.known;
    // src/ forwards it to the other tabs as it is: the field order is part of the wire format.
    this.send({
      type: 'playbackPrefs', volume: k.volume, rate: k.rate, timeMode: k.timeMode,
      ...(muteChanged ? { muted: k.muted } : {}),
      ...(k.subSize !== undefined ? { subSize: k.subSize } : {}),
      ...(k.subBg !== undefined ? { subBg: k.subBg } : {}),
      stepSize: k.stepSize === undefined ? null : k.stepSize,
    });
    return true;
  }

  reportTileSize(read: () => TileSizeReport | null, fast: boolean): void {
    if (this.disposed) return;
    if (this.tileTimer !== null) this.timers.clearTimeout(this.tileTimer);
    this.tileTimer = this.timers.setTimeout(() => {
      this.tileTimer = null;
      const tile = read();
      if (!tile || !tile.w || !tile.h) return;
      const key = JSON.stringify(tile);
      if (key === this.lastTile) return;
      this.lastTile = key;
      this.send({ type: 'tileSize', tile });
    }, fast ? TILE_FAST_MS : TILE_SLOW_MS);
  }

  subscribe(listener: (event: PageEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** True for a lifecycle message, also a malformed one (dropped). */
  receive(message: unknown): boolean {
    if (this.disposed || !isRec(message)) return false;
    const m = message;
    switch (m['type']) {
      case 'playbackPrefs': {
        const prefs = sharedPrefsOf(m['prefs']);
        if (!Object.keys(prefs).length) return true;
        this.known = { ...this.known, ...prefs };
        this.state.merge(savedOf(prefs));
        this.emit({ type: 'sharedPrefs', prefs });
        return true;
      }
      case 'prefs': {
        const prefs = livePrefsOf(m['prefs']);
        if (Object.keys(prefs).length) this.emit({ type: 'livePrefs', prefs });
        return true;
      }
      case 'goto': {
        const link = gotoLinkOf(m);
        if (link) this.emit({ type: 'goto', link });
        return true;
      }
      case 'pauseForTest': this.emit({ type: 'pauseForTest' }); return true;
      case 'exportGrab': {
        const id = m['id'];
        const frame = m['frame'];
        const clip = m['clipId'];
        if (typeof id === 'number' && typeof frame === 'number' && Number.isFinite(frame)) {
          this.emit({ type: 'exportGrab', id, frame, clipId: typeof clip === 'string' && clip ? clip : null });
        }
        return true;
      }
      case 'abQuery': {
        const then: RangeRequestKind = m['then'] === 'clip' ? 'clipRange' : m['then'] === 'ffmpeg' ? 'ffmpegRange' : 'exportRange';
        this.emit({ type: 'abQuery', then });
        return true;
      }
      case 'exportEnd': return true;
      case 'railHandoff':
      case 'railHandoffCancel': return this.folder ? this.folder.receive(m) : true;
      default: return false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.tileTimer !== null) this.timers.clearTimeout(this.tileTimer);
    this.tileTimer = null;
    if (this.win) this.win.removeEventListener('pagehide', this.onPageHide);
    if (this.doc) this.doc.removeEventListener('visibilitychange', this.onVisibility);
    this.folder?.dispose();
    this.state.dispose();
    this.listeners.clear();
  }

  private deliverHandoff(offer: FolderHandoffOffer): void {
    this.emit({ type: 'folderHandoff', carry: offer.carry, fromAutoNext: offer.fromAutoNext });
    // Only now may the host close the source tab.
    this.send({ type: 'railAdopted', id: offer.id, ok: true });
  }

  private emit(event: PageEvent): void {
    if (this.disposed) return;
    for (const l of [...this.listeners]) l(event);
  }

  private send(message: WireMessage): void {
    if (this.disposed) return;
    try { this.port.post(message); } catch { /* the panel is closing */ }
  }
}
