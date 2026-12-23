import type * as PlaybackModule from '../playback/index';
import type { Clock } from '../playback/clock';
import type { Decoder } from '../playback/index';
import type * as SessionModule from '../session/index';
import type { VsCodeApi } from '../session/VsCodeWebviewPort';
import type { IPagePlatform } from '../session/contracts';
import type { TimerPort } from '../session/PageStateStore';
import type { ClipSpec, DrawOptions, EngineAdapter } from '../unified-contracts';
import type { EngineReport } from '../platform/engine-host';
import type { CommittedPicture, PictureProvenance } from '../ui/PictureProvenance';
import type { Picture } from '../ui/FrameCapture';
import type { ChapterEntry, PacketEntry } from '../ui/InspectionTools';
import type { InspectMath } from '../ui/PixelProbe';
import type { DecoderStreamInfo, Facts, FactsInput } from '../ui/playerText';
import type { InspectionToolHosts } from './InspectionSurface';
import type { PageViewHandle } from '../ui/view-mount';
import type { FolderRailConfig } from '../session/FolderRail';
import type { AudioTrackSource, StreamQualityView } from '../session/HostPorts';
import type { StreamInfo } from '../session/subtitles/TrackCatalog';
import type { SvelteUiApi } from './SvelteShell';
import type { WorkTab, Workspace } from './WorkspaceModel';

export type { ClipSpec };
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

/** Draws the tiles' pictures in place of the engine's own 2D draw. */
export interface PictureCompositor {
  present?(canvas: HTMLCanvasElement, clipId: string, frame: number, o: DrawOptions): void;
  dispose?(): void;
}

/** The page's engine (PageEngine.ts): the UI's whole EngineAdapter contract, plus the page's own members. */
export interface PageEngine extends Required<EngineAdapter> {
  quality(id: string): StreamQualityView | null;
  sound(): { readonly soundSource: string | null; readonly volume: number; readonly muted: boolean };
  /** Whether this tile is the one heard: the others' hosts send no sound. */
  carriesSound(id: string): boolean;
  /** Whether `tool` reads the host's exact pictures of the clip, not the shown pixels. */
  exactFrames(id: string, tool: string): boolean;
  /** Indexes the keyframe before (-1) or after (1) the shown picture, X-ray on or off. */
  indexKeys(id: string, dir: number): Promise<boolean>;
  /**
   * The still of one stamped picture for Save, Copy and export: the host's exact picture where the shown pixels are
   * not the file's, else the display pixels while they are still that picture's own; null when neither can be had.
   */
  still(picture: PictureProvenance): Promise<Picture | null>;
}

export interface EngineHostLink {
  receive(message: unknown): void;
  report(report: EngineReport): void;
  dispose(): void;
}

export interface DecoderInfoShape extends DecoderStreamInfo {
  readonly transcode?:
    | (NonNullable<DecoderStreamInfo['transcode']> & {
        readonly hdrTonemap?: unknown;
        readonly lossy?: unknown;
        /** The size being sent. */
        readonly w?: number;
        readonly h?: number;
      })
    | null;
  readonly remoteStream?: unknown;
  readonly chapters?: readonly { readonly start?: unknown; readonly title?: string }[] | null;
}

export interface DecoderTracks {
  readonly audio?: readonly StreamInfo[];
  readonly audioId?: number | string | null;
  readonly sub?: readonly unknown[];
  readonly subId?: number | string | null;
}

/** A seek thumbnail: media/thumbs.js `{ bmp, w, h, rot }` at time `t`, or a drawable with its own size. */
export interface DecoderThumb {
  readonly bmp?: ImageBitmap;
  readonly w?: number;
  readonly h?: number;
  readonly rot?: number;
  readonly t?: number;
  /** false: a stand-in from elsewhere in the cache. */
  readonly exact?: boolean;
  readonly width?: number;
  readonly height?: number;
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
  /** Live transcode plays over a remote stream. */
  remoteStream?: boolean;
  fps?: number;
  n?: number;
  audio?: unknown;
  vmode?: string;
  amode?: string;
  rotation?: number;
  shownT?: number | null;
  shownFrame?: { readonly nativeTimestamp?: boolean } | null;
  gl?: { readonly gl?: WebGL2RenderingContext | null } | null;
  ctx?: CanvasRenderingContext2D | null;
  onSubCue?: (cue: unknown) => void;
  currentTime?(): number;
  currentFrame?(): number;
  shownMarkTime?(): number | null;
  dispose?(): void;
  unlockAudio?(): void;
  setVolume?(volume: number, muted: boolean): void;
  setWantsAudio?(on: boolean): void;
  snapshotSource?(): HTMLCanvasElement | null;
  bufferedRanges?(): readonly (readonly number[])[];
  /** False when it has none now; `give` hears a better picture later too. */
  thumbnail?(seconds: number, give: (picture: DecoderThumb | null) => void, scrub: boolean): boolean;
  thumbnailLeave?(immediate?: boolean): void;
  tracks?(): DecoderTracks | null;
  selectSub?(id: number | string | null): unknown;
  selectAudio?(id: number | string): unknown;
  /** The first picture's time in the source. */
  startT?: number | null;
  /** Set while a seek is on its way. */
  seekTarget?: number | null;
  /** media/engine.js only: the X-ray indexes the file through it. */
  onWorkerRead?: unknown;
  chapters?(): readonly ChapterEntry[] | null;
  onExactFrame?(message: unknown): void;
  onStream?(message: unknown): void;
  onFrame?(index: unknown, data: unknown, req: unknown): void;
  /** The receipt of the picture on screen now (media/engine/video-sink.ts), null before the first. */
  committedPicture?(): CommittedPicture | null;
  /** Runs `listener` for every picture put on screen, in the turn it is drawn; returns the unsubscribe. */
  onPresented?(listener: () => void): () => void;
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
  /** This tab's tiles wait to start together by themselves. */
  aboutToPlay(): boolean;
}

export type CreatePlayer = (clip: ClipSpec, host: PagePort, hooks: PlayerHooks) => PageDecoder | null;

/** The page's side of the VS Code wire (VsCodeWebviewPort). */
export type PagePort = InstanceType<Session['VsCodeWebviewPort']>;

export interface ExactRequester {
  grab(key: string, time: number, opts?: { notify?: boolean }): unknown;
  onReply(message: unknown): Promise<unknown>;
  invalidate(): void;
}

/** media/page/ExactRequester.ts; a test's stand-in in the widgets replaces it. */
export interface ExactModule {
  create(o: {
    page: unknown;
    toast(text: string, ms?: number): void;
    log(s: string): void;
    post(m: { type: string }): void;
    onFail(key: string, error: string): void;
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

/** media/page/PageToolHosts.ts: its members are also handed to the probe. */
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
      packetIndex(id: string): readonly PacketEntry[] | null;
      indexKeys(id: string, dir: number): Promise<boolean>;
    };
  readonly scopesHost: ToolHost &
    InspectionToolHosts['scopesHost'] & {
      setMode(mode: string | null): void;
      tick(now: number): void;
      active(): boolean;
    };
  chaptersOf(id: string): readonly ChapterEntry[];
  pictureClientRect(): { left: number; top: number; width: number; height: number } | null;
}

export interface AudioTracks extends AudioTrackSource {
  soundIdNow(): string | null;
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

/** The page's legacy JS part (media/player-probe.js): it takes a bag. */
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

export interface GotoBoxApi {
  createGotoBox(o: {
    doc: Document;
    win: Window | null;
    inputEl: HTMLInputElement;
    boxEl: HTMLElement;
    getClipMeta(): { fps: number; duration: number; frames: number; current: number };
    parseGoto: Playback['parseGoto'];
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

/** The classic scripts' globals the root and its parts read; a test passes its own in `BootEnv.widgets`. */
export interface KnownWidgets {
  VpeSession: Session;
  VpePlayback: Playback;
  VpePlayerProbe: PageModuleApi<PageProbes>;
  VpeExact: ExactModule;
  VpeInspect: InspectModule;
  VpeWebviewUi: { readonly PlayerPanels?: unknown; facts?(o: FactsInput): Facts };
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
  readonly compositor?: PictureCompositor | null;
  readonly sync?: { dispose?(): void } | null;
  readonly widgets?: PageWidgets;
  readonly log?: (...a: unknown[]) => void;
  readonly clock?: Clock;
}
