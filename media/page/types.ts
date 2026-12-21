import type * as PlaybackModule from '../playback/index';
import type { Clock } from '../playback/clock';
import type { Decoder } from '../playback/index';
import type * as SessionModule from '../session/index';
import type { VsCodeApi } from '../session/VsCodeWebviewPort';
import type { IPagePlatform } from '../session/contracts';
import type { TimerPort } from '../session/PageStateStore';
import type { ClipSpec, EngineAdapter } from '../unified-contracts';
import type { EngineReport } from '../platform/engine-host';
import type { CommittedPicture, PictureProvenance } from '../ui/PictureProvenance';
import type { InspectMath } from '../ui/PixelProbe';
import type { InspectionToolHosts } from './InspectionSurface';
import type { PageViewHandle } from '../ui/view-mount';
import type { FolderRailConfig } from '../session/FolderRail';
import type { AudioTrackSource, StreamQualityView } from '../session/HostPorts';
import type { SvelteUiApi } from './SvelteShell';
import type { WorkTab, Workspace } from './WorkspaceModel';

export type { ClipSpec, EngineAdapter };
export type Playback = typeof PlaybackModule;
export type Session = typeof SessionModule;

/** A raw host message: its fields are checked where they are read (typed decoders come later). */
export interface RawMessage {
  readonly type: string;
  readonly [field: string]: unknown;
}

export type TileOffset = number | { unit?: string; v?: number } | null | undefined;

/** The page's workspace tab and workspace (WorkspaceModel). */
export type TabState = WorkTab;
export type WorkspaceState = Workspace;

export interface ViewPrefs {
  readonly rate?: unknown;
  readonly onEnd?: string;
  readonly loop?: unknown;
  readonly abSet?: unknown;
  readonly abRange?: { readonly a?: number | null; readonly b?: number | null } | null;
  readonly muted?: unknown;
  readonly volume?: unknown;
}

export interface OverlayPart {
  hide(): void;
  showError(error: {
    message: string;
    hint: string;
    action?: { readonly id: string; readonly label: string | null } | null;
  }): void;
}

export interface SubtitleParts {
  forgetCues(clipId: string): void;
  onEmbeddedTracks(clipId: string, tracks: readonly unknown[]): void;
  onEmbeddedCue(clipId: string, cue: unknown): boolean;
}

export interface ViewParts {
  readonly overlay?: OverlayPart | null;
  readonly subs?: SubtitleParts | null;
  readonly subsView?: { render(): void } | null;
}

export interface EndInfo {
  natural?: boolean;
  stopped?: boolean;
}

/** What the test probes (media/player-probe.js) drive: the open panel, the shortcuts sheet and the stage context menu (opened at a page point held inside the stage). */
export interface ProbeControls {
  view(): string | null;
  sheetOpen(): boolean;
  show(view: string): void;
  closeAll(): void;
}

export interface ProbeMenuItem {
  readonly label: string;
  readonly key: string;
  readonly role: string | null;
  readonly checked: string | null;
}

export interface ProbeMenuSnapshot {
  readonly label: string | null;
  readonly items: readonly ProbeMenuItem[];
  readonly seps: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface ProbeContextMenu {
  open(x: number, y: number): void;
  close(): void;
  snapshot(): ProbeMenuSnapshot | null;
}

/** The page's view (SveltePageView), as the root drives it. */
export interface PageViewApi {
  readonly parts?: ViewParts;
  readonly probeControls: ProbeControls;
  readonly probeMenu: ProbeContextMenu;
  render(): void;
  getState(): WorkspaceState;
  setState(next: WorkspaceState): void;
  getPrefs(): ViewPrefs | null;
  onAudioBlocked(clipId: string, blocked: boolean): void;
  onTileMessage(message: SessionModule.TileMessage): void;
  slowPlayback(request: SessionModule.SlowNoticeRequest): void;
  onDecoderFrame(frame: number): void;
  syncClockMeta(): void;
  onDecoderEnded(info: EndInfo): void;
  setLoading(clipIds: string[], now?: number, previewed?: string[]): void;
  /** The clip's decoder showed its first picture: the clip is ready (the folder handoff waits for it). */
  clipPresented(clipId: string): void;
}

export interface PageViewApiHandle extends PageViewHandle {
  readonly api: PageViewApi;
}

/** media/player-engine-adapter.js, as the root uses it. */
export interface EngineAdapterApi {
  create(o: {
    clips: ClipSpec[];
    getPlayer(id: string): PageDecoder | null;
    compositor: unknown;
    pictureApi: unknown;
    factsApi: unknown;
    doc: Document;
    streamInfo(id: string): unknown;
    grabExact(id: string, p: PageDecoder): unknown;
    hostCommands?: boolean;
  }): PageAdapter;
  sharedFrameAt?(frame: number, fps: number, clockFps: number, offset: TileOffset): number;
}

export type PageAdapter = Partial<EngineAdapter> &
  Pick<EngineAdapter, 'getClip' | 'shownFrame' | 'snapshot'> & {
    sound?(): { soundSource: string | null; volume: unknown; muted: unknown } | null;
    readonly [member: string]: unknown;
  };

/** What the view and the session read through `engine`: the adapter plus the page's own members. */
export interface PageEngine extends PageAdapter {
  quality(id: string): StreamQualityView | null;
  statsText(id: string): string;
  /**
   * The still of one stamped picture for Save, Copy and export: the host's exact picture where the shown pixels are
   * not the file's, else the display pixels while they are still that picture's own; null when neither can be had.
   */
  still(picture: PictureProvenance): unknown;
}

export interface EngineHostLink {
  receive(message: unknown): void;
  report(report: EngineReport): void;
  dispose(): void;
}

export interface DecoderInfoShape {
  readonly transcode?: { readonly hdrTonemap?: unknown } | null;
  readonly video?: {
    readonly colorTrc?: unknown;
    readonly sourceWidth?: number;
    readonly width?: number;
    readonly sourceHeight?: number;
    readonly height?: number;
  } | null;
}

export interface DecoderTracks {
  readonly sub?: unknown;
  readonly subId?: number | string | null;
}

/** A decoder the page made: media/engine.js LibavPlayer, the playback core's frame player, or a test's stub. */
export interface PageDecoder extends Decoder {
  cv?: HTMLCanvasElement;
  canvas?: HTMLCanvasElement;
  key?: string;
  cfg?: { native: boolean };
  engineHost?: EngineHostLink | null;
  meta?: { readonly [k: string]: unknown } | null;
  info?: DecoderInfoShape | null;
  /** A lossy Live transcode or native-ffmpeg picture (media/engine.js). */
  nativeLossy?: boolean;
  fps?: number;
  onSubCue?: (cue: unknown) => void;
  currentTime?(): number;
  dispose?(): void;
  unlockAudio?(): void;
  statsText?(): string;
  tracks?(): DecoderTracks | null;
  selectSub?(id: number | string | null): unknown;
  onExactFrame?(message: unknown): void;
  onStream?(message: unknown): void;
  onFrame?(index: unknown, data: unknown, req: unknown): void;
  /** The receipt of the picture on screen now (media/engine/video-sink.ts), null before the first. */
  committedPicture?(): CommittedPicture | null;
}

export interface PlayerHooks {
  readonly clock: Clock;
  onAudioBlocked(blocked: boolean): void;
  onFrame(frame: number): void;
  onReady(): void;
  onMeta(): void;
  onEnded(info?: EndInfo): void;
  post(message: { type: string }): void;
  log(...a: unknown[]): void;
  wake(): void;
  showMessage(message?: unknown, hint?: unknown): void;
  toast(text: unknown, ms?: unknown): void;
  getRate(): number;
  getLoop(): boolean;
  getMuted(): boolean;
  getVolume(): number;
  onTracks(player: PageDecoder): void;
  isClock(): boolean;
  /** The clock tile or the enlarged Spotlight tile: its Live transcode starts go first for a GPU encoder session. */
  isPriority(): boolean;
  /** Tiles in this tab (1 outside Compare): they share one remote link. */
  tileCount(): number;
}

export type CreatePlayer = (clip: ClipSpec, host: PagePort, hooks: PlayerHooks) => PageDecoder | null;

/** The page's side of the VS Code wire (VsCodeWebviewPort). */
export type PagePort = InstanceType<Session['VsCodeWebviewPort']>;

export interface ExactRequester {
  grab(key: string, time: number, opts?: { notify?: boolean }): unknown;
  onReply(message: unknown): Promise<unknown>;
  invalidate(): void;
}

/** media/exactframe.js. */
export interface ExactModule {
  create(o: {
    page: unknown;
    toast(text: unknown, ms?: unknown): void;
    log(s: string): void;
    post(m: { type: string }): void;
    onFail(key: unknown, error: unknown): void;
    nextId(): number;
  }): ExactRequester;
  failureText(p: PageDecoder | undefined, error: unknown): string;
  available(p: PageDecoder, cfg: PageConfig): boolean;
}

export interface InspectModule extends InspectMath {
  formatStats?(p: PageDecoder, now: number, canvas: unknown, mark: unknown): { text: string; mark: unknown };
}

export interface ToolHost {
  dispose(): void;
}

/** media/player-tool-hosts.js create(): its members are also handed to the probe. */
export interface ToolHosts extends InspectionToolHosts {
  readonly exactHost: ToolHost & InspectionToolHosts['exactHost'] & { tick(now: number): void; waiting(): boolean };
  readonly pixelHost: ToolHost &
    InspectionToolHosts['pixelHost'] & {
      setMode(mode: string | null): void;
      refresh(): void;
    };
  readonly xrayHost: ToolHost &
    InspectionToolHosts['xrayHost'] & {
      show(): void;
      hide(): void;
      tick(): void;
      packetIndex(id: string): unknown;
      indexKeys(id: string, dir: number): Promise<boolean>;
    };
  readonly scopesHost: ToolHost &
    InspectionToolHosts['scopesHost'] & {
      setMode(mode: string | null): void;
      tick(now: number): void;
      active(): boolean;
    };
  chaptersOf(id: string): unknown;
  pictureClientRect(): unknown;
  readonly [member: string]: unknown;
}

export interface AudioTracks extends AudioTrackSource {
  soundIdNow(): string | null;
  wrapPanels(panels: unknown): unknown;
  onPlayerTracks(id: string, player: PageDecoder): void;
  refreshPanels(): void;
}

export interface PageProbes {
  syncLumaCapture(): void;
  installCompareDebug(): void;
  wake(): void;
  check(): void;
  start(): void;
  dispose(): void;
}

/** The page's legacy JS parts (media/player-subs.js, player-tool-hosts.js, player-probe.js): each takes a bag. */
export interface PageModuleApi<T> {
  create(env: { readonly [name: string]: unknown }): T;
}

export interface FramePlayerApi {
  createFramePlayer(o: { readonly [name: string]: unknown }): new (meta: unknown, wav: unknown) => PageDecoder;
}

export interface LibavEngine {
  readonly LibavPlayer: new (meta: unknown, opts: unknown) => PageDecoder;
}

export type CreateEngine = (o: { readonly [name: string]: unknown }) => LibavEngine;

export interface TileRenderers {
  create(renderer: unknown, canvas: HTMLCanvasElement): unknown;
  /** WebGL contexts the tiles share (media/compare-compositor.js), for the Compare probe's count. */
  readonly sharedContexts: number;
}

export interface CompositorApi {
  createTileRenderers?(o: { doc: Document; Grid: unknown }): TileRenderers | null;
}

export interface EngineHostOptions {
  /** The decoder's wire to the host, every message tagged with its clip. */
  readonly channel: VsCodeApi;
  readonly page: unknown;
  readonly log: (...a: unknown[]) => void;
}

export interface EngineHostApi {
  readonly VsCodeEngineHost: new (o: EngineHostOptions) => EngineHostLink;
}

/** The engine host of one clip's decoder (default: the VS Code one over `channel`); a web page reads the clip's own file. */
export type EngineHostFactory = (clip: ClipSpec, o: EngineHostOptions) => EngineHostLink;

/** A page's host wire other than the webview's: `api` sends, `events` delivers the host's replies as 'message' events. */
export interface PageHostChannel {
  readonly api: VsCodeApi;
  readonly events: EventTarget;
}

/** What a page platform is built from: the page's port to its host, its timers, window, document and config. */
export interface PlatformContext {
  readonly port: PagePort;
  readonly timers: TimerPort;
  readonly win: Window | null;
  readonly doc: Document;
  readonly cfg: PageConfig;
}

/** The classic scripts' globals the root and its parts read; a test passes its own in `BootEnv.widgets`. */
/** media/abloop.js: the A-B range in the clock's own times, mirrored from the session. */
export interface AbLoop {
  readonly a: number | null;
  readonly b: number | null;
  readonly aPts: number | null;
  readonly bPts: number | null;
  reset(end: 'a' | 'b', time: number, frame: number, pts?: number, native?: boolean): void;
  clear(): void;
  isSet(): boolean;
  exportRange(fps: number, n: number): { readonly [k: string]: number | boolean | null } | null;
  presentationRange(): {
    readonly a: number;
    readonly b: number;
    readonly early: number;
    readonly native?: boolean;
  } | null;
  marks(duration: number): unknown;
}

export interface GotoBoxApi {
  createGotoBox(o: {
    doc: Document;
    win: Window | null;
    inputEl: HTMLInputElement;
    boxEl: HTMLElement;
    getClipMeta(): { fps: number; duration: number; frames: number; current: number };
    onSeek(target: { frame: number } | { time: number }): void;
    onToast?(text: string): void;
    formatTime(sec: number): string;
  }): { open(): void; close(): void; isOpen(): boolean; dispose(): void };
}

export interface VisibilityApi extends Partial<GotoBoxApi> {
  createVisibilityController(o: {
    doc: Document;
    playback: ReturnType<Playback['transport']['createVisibilityPlayback']>;
    isPlaying(): boolean;
    onAutoPause(): void;
    onAutoResume(): void;
  }): {
    setVisible(visible: boolean, active?: boolean): void;
    isVisible(): boolean;
    forgetResume(): void;
    dispose(): void;
  };
}

export interface KnownWidgets {
  VpeSession: Session;
  VpePlayback: Playback;
  VpePlayerSubs: PageModuleApi<AudioTracks>;
  VpePlayerToolHosts: PageModuleApi<ToolHosts>;
  VpePlayerProbe: PageModuleApi<PageProbes>;
  VpeExact: ExactModule;
  VpeInspect: InspectModule;
  VpePicture: unknown;
  VpeWebviewUi: { readonly PlayerPanels?: unknown };
  VpeAbLoop: { create(): AbLoop };
  VpePlayerUiInput: VisibilityApi;
  VpeSvelteUi: SvelteUiApi;
  VpeCompareCompositor: CompositorApi;
  CompareGrid: { readonly tileMemory?: (mem: unknown, n: number) => { readonly frames: number } };
  VpePlatform: EngineHostApi;
  createEngine: CreateEngine;
}

export type PageWidgets = Partial<KnownWidgets> & { readonly [name: string]: unknown };

/** The page's #cfg, as src/unified-session.js writes it. */
export interface PageConfig {
  readonly page?: unknown;
  readonly boot?: unknown;
  readonly debug?: unknown;
  readonly clips?: unknown;
  readonly clipId?: unknown;
  readonly name?: unknown;
  readonly tiles?: unknown;
  readonly sequence?: unknown;
  readonly engine?: { readonly [k: string]: unknown };
  readonly goto?: unknown;
  readonly railCarry?: unknown;
  readonly savedPos?: unknown;
  readonly fromAutoNext?: unknown;
  readonly prefs?: { readonly autoplay?: unknown; readonly [k: string]: unknown };
  readonly rail?: FolderRailConfig | null;
  readonly railCfg?: FolderRailConfig | null;
  readonly [k: string]: unknown;
}

/** What boot() takes; everything but `widgets` defaults to the browser's (the webview's API, #cfg, the globals). */
export interface BootEnv {
  readonly doc?: Document;
  readonly win?: Window | null;
  readonly vscode?: VsCodeApi;
  /** The host wire instead of the webview's API and the window's messages (a web page). */
  readonly channel?: PageHostChannel;
  /** The page platform instead of VsCodePagePlatform. */
  readonly platformFactory?: (ctx: PlatformContext) => IPagePlatform;
  readonly engineHostFactory?: EngineHostFactory;
  readonly cfg?: PageConfig;
  readonly createPlayer?: CreatePlayer | null;
  readonly compositor?: { dispose?(): void } | null;
  readonly sync?: { dispose?(): void } | null;
  readonly widgets?: PageWidgets;
  readonly engineApi?: EngineAdapterApi;
  readonly log?: (...a: unknown[]) => void;
  readonly clock?: Clock;
}
