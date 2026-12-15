import { BrowserImageClipboard, type ClipboardWindow } from './BrowserImageClipboard';
import type {
  ClipId,
  ClipRangeEntry,
  EventTargetLike,
  ExportFrameAnswer,
  IImageClipboard,
  IPageFiles,
  IPagePlatform,
  PageEvent,
  PageLaunch,
  PlatformCapabilities,
  RangeRequestKind,
  RangeSpec,
  SharedPlaybackPrefs,
  TileSizeReport,
} from './contracts';
import { Lifetime, type LifetimeScheduler } from './lifetime';
import { openLinkOf } from './OpenLink';
import { savedOf, sharedPrefsOf } from './PagePrefs';
import { platformWireOf } from './PlatformWire';
import { PageStateStore, type PageState, type TimerPort } from './PageStateStore';

/** A browser tab: no folder rail, no native ffmpeg (so no Live transcode), one file at a time and no host commands. */
export const WEB_BROWSER: Readonly<PlatformCapabilities> = Object.freeze({
  folderRail: false,
  nativeFfmpeg: false,
  liveTranscode: false,
  fullscreen: true,
  clipboard: true,
  maxVideos: 1,
  hostCommands: false,
  detailRuler: true,
});

const STATE_KEY = 'vpe.page';
/** A download's object URL lives this long after the click: revoking at once can cancel it in some browsers; dispose revokes it early. */
const REVOKE_MS = 1000;

export interface WebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface ObjectUrls {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

interface TextClipboard {
  writeText(text: string): Promise<void>;
}

export interface WebDocument extends EventTargetLike {
  readonly visibilityState?: string;
  createElement(tag: 'a'): { href: string; download: string; click(): void };
}

export interface WebWindow extends EventTargetLike, ClipboardWindow {
  readonly location?: { readonly href: string; readonly hash: string } | null;
}

export interface WebPagePlatformOptions {
  readonly timers: TimerPort;
  /** pagehide, the clipboards, the URL and storage come from here. */
  readonly win?: WebWindow | null;
  /** visibilitychange and the download link come from here. */
  readonly doc?: WebDocument | null;
  /** Default: the window's localStorage, when the browser lets the page have it. */
  readonly storage?: WebStorage | null;
  readonly storageKey?: string;
  readonly goto?: unknown;
  /** The page's own `ready`: the web app's host sends the clips from here. */
  readonly onReady?: () => void;
  readonly capabilities?: Partial<PlatformCapabilities>;
}

/** Storage that throws (private mode, a full quota) keeps nothing: PageStateStore drops the save, as for a closing webview. */
class LocalPageState implements PageState {
  constructor(
    private readonly storage: WebStorage | null,
    private readonly key: string,
  ) {}

  getState(): unknown {
    const text = this.storage ? this.storage.getItem(this.key) : null;
    return text === null ? undefined : JSON.parse(text);
  }

  setState(state: unknown): void {
    if (this.storage) this.storage.setItem(this.key, JSON.stringify(state));
  }
}

function storageOf(win: WebWindow | null): WebStorage | null {
  try {
    const s = win ? (win as { localStorage?: WebStorage }).localStorage : undefined;
    return s && typeof s.getItem === 'function' ? s : null;
  } catch {
    return null;
  }
}

/** Saves go to the browser's downloads, copies to the system clipboard; host-only actions do nothing here. */
class WebPageFiles implements IPageFiles {
  constructor(
    private readonly win: WebWindow | null,
    private readonly doc: WebDocument | null,
    private readonly life: Lifetime,
  ) {}

  saveFrame(frame: number, png: Uint8Array): void {
    this.download(`frame-${frame + 1}.png`, png, 'image/png');
  }

  saveShownFrame(_clipId?: ClipId): void {}

  copyShownFrame(): void {}

  copyText(text: string): void {
    const clip = (this.win?.navigator?.clipboard ?? null) as Partial<TextClipboard> | null;
    if (!clip || typeof clip.writeText !== 'function') return;
    clip.writeText(text).catch(() => undefined);
  }

  copyLink(link: { readonly frame: number; readonly t: number } | null): void {
    const href = this.win?.location?.href;
    if (!href) return;
    const bare = href.replace(/#.*$/, '');
    this.copyText(link ? `${bare}#frame=${link.frame}` : bare);
  }

  requestRange(_kind: RangeRequestKind, _range: RangeSpec | null, _ranges?: readonly ClipRangeEntry[]): void {}

  answerFrame(_answer: ExportFrameAnswer): void {}

  private download(name: string, bytes: Uint8Array, type: string): void {
    const urls = ((this.win as { URL?: ObjectUrls } | null)?.URL ?? (globalThis as { URL?: ObjectUrls }).URL) || null;
    const B = (this.win?.Blob ?? (globalThis as { Blob?: unknown }).Blob) as
      | (new (
          p: unknown[],
          o: { type: string },
        ) => Blob)
      | undefined;
    if (!this.doc || !urls || typeof urls.createObjectURL !== 'function' || typeof B !== 'function') return;
    const url = urls.createObjectURL(new B([bytes], { type }));
    const a = this.doc.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    const revoke = (): void => urls.revokeObjectURL(url);
    const unlink = this.life.onEnd(revoke);
    this.life.timeout(() => {
      unlink();
      revoke();
    }, REVOKE_MS);
  }
}

/** The page platform of a browser tab: prefs and the saved page live in localStorage, there is no host wire. */
export class WebPagePlatform implements IPagePlatform {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly launch: PageLaunch;
  readonly state: PageStateStore;
  readonly folder = null;
  readonly files: IPageFiles;
  readonly clipboard: IImageClipboard | null;
  readonly wheelPolicy = 'browser';
  private readonly win: WebWindow | null;
  private readonly doc: WebDocument | null;
  private readonly onReady: (() => void) | undefined;
  private readonly life: Lifetime;
  private readonly listeners = new Set<(event: PageEvent) => void>();
  private known: SharedPlaybackPrefs = {};
  private disposed = false;
  private readonly onPageHide = (): void => this.emit({ type: 'pageHide' });
  private readonly onVisibility = (): void => {
    if (this.doc?.visibilityState === 'hidden') this.emit({ type: 'hidden' });
  };

  constructor(options: WebPagePlatformOptions) {
    this.win = options.win ?? null;
    this.doc = options.doc ?? null;
    this.onReady = options.onReady;
    this.capabilities = Object.freeze({ ...WEB_BROWSER, ...(options.capabilities ?? {}) });
    const storage = options.storage !== undefined ? options.storage : storageOf(this.win);
    this.state = new PageStateStore(new LocalPageState(storage, options.storageKey ?? STATE_KEY), options.timers);
    this.launch = Object.freeze({ link: openLinkOf(options.goto, this.win?.location?.hash ?? null), folder: null });
    this.life = new Lifetime(options.timers as LifetimeScheduler);
    this.files = new WebPageFiles(this.win, this.doc, this.life);
    this.clipboard =
      this.capabilities.clipboard && this.win && BrowserImageClipboard.offeredBy(this.win)
        ? new BrowserImageClipboard(this.win)
        : null;
    if (this.win) this.life.listen(this.win, 'pagehide', this.onPageHide, { once: true });
    if (this.doc) this.life.listen(this.doc, 'visibilitychange', this.onVisibility);
  }

  ready(): void {
    if (!this.disposed && this.onReady) this.onReady();
  }

  seedPrefs(prefs: SharedPlaybackPrefs): void {
    this.known = { ...this.known, ...sharedPrefsOf(prefs) };
  }

  /** Saved with the page: the next visit starts with them. */
  publishPrefs(prefs: SharedPlaybackPrefs): boolean {
    if (this.disposed) return false;
    const clean = sharedPrefsOf(prefs);
    const next = { ...this.known, ...clean };
    if (JSON.stringify(next) === JSON.stringify(this.known)) return false;
    this.known = next;
    this.state.merge(savedOf(clean));
    return true;
  }

  reportTileSize(_read: () => TileSizeReport | null, _fast: boolean): void {}

  subscribe(listener: (event: PageEvent) => void): () => void {
    if (this.disposed) return () => undefined;
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Only a goto: the web host puts a clip back at its place with it (apps/web/src/local-file-host.ts). */
  receive(message: unknown): boolean {
    if (this.disposed) return false;
    const result = platformWireOf(message);
    const wire = result.owned ? result.wire : null;
    if (wire?.type !== 'event' || wire.event.type !== 'goto') return false;
    this.emit(wire.event);
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.life.end();
    this.state.dispose();
    this.listeners.clear();
  }

  private emit(event: PageEvent): void {
    if (this.disposed) return;
    for (const l of [...this.listeners]) l(event);
  }
}
