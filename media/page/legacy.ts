import type * as PlaybackModule from '../playback/index';
import type { Clock } from '../playback/clock';
import type { Decoder, TabIntent } from '../playback/index';
import type * as SessionModule from '../session/index';
import type { PageSession } from '../session/PageSession';
import type { VsCodeApi } from '../session/VsCodeWebviewPort';
import type { ClipSpec, EngineAdapter } from '../unified-contracts';
import type { IInputAdapter } from '../ui/DesktopInputAdapter';
import type { PageViewHandle, PageViewMount } from '../ui/view-mount';
import type { AudioTrackSource } from '../session/HostPorts';
import type { SvelteUiApi } from './SvelteShell';

export type { ClipSpec, EngineAdapter };
export type Playback = typeof PlaybackModule;
export type Session = typeof SessionModule;

/** A raw host message: its fields are checked where they are read (typed decoders come later). */
export interface RawMessage {
  readonly type: string;
  readonly [field: string]: unknown;
}

export type TileOffset = number | { unit?: string; v?: number } | null | undefined;

export interface TabState extends TabIntent {
  readonly id: unknown;
  readonly layout?: string;
  readonly spotlightId?: string | null;
  readonly capture: boolean;
  readonly maxVideos?: number;
}

export interface WorkspaceState {
  readonly tabs: readonly TabState[];
}

/** media/player-state.js, as the root uses it. */
export interface StateApi {
  readonly TILE_KEYS?: string;
  getTab(ws: WorkspaceState): TabState;
  createWorkspaceState(o: { tiles: string[]; capture: boolean; frame: number }): WorkspaceState;
  toggleCapture(ws: WorkspaceState): { state: WorkspaceState };
  openVideo(ws: WorkspaceState, id: string): { state: WorkspaceState };
  removeTile(ws: WorkspaceState, id: string): { state: WorkspaceState };
  moveTile(ws: WorkspaceState, from: number, to: number): WorkspaceState;
  getOffset?(tab: TabState, id: string): TileOffset;
  syncClockMeta(ws: WorkspaceState, o: { fps: number; frames: number }): WorkspaceState;
  togglePlay(ws: WorkspaceState): WorkspaceState;
  seekFrame(ws: WorkspaceState, frame: number): WorkspaceState;
}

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
  showError(error: { message: string; hint: string }): void;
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

/** The legacy desktop view's controller (media/player-ui.js create()), as the root drives it. */
export interface LegacyViewApi {
  readonly parts?: ViewParts;
  render(): void;
  getState(): WorkspaceState;
  setState(next: WorkspaceState, kind?: 'presentation' | 'prefs'): void;
  getPrefs?(): ViewPrefs | null;
  onAudioBlocked(clipId: string, blocked: boolean): void;
  onTileMessage(message: SessionModule.TileMessage): void;
  slowPlayback(request: SessionModule.SlowNoticeRequest): void;
  syncClockMeta?(): void;
  onDecoderFrame?(frame: number, clipId?: string): void;
  onDecoderEnded?(info: EndInfo): void;
  setLoading?(clipIds: string[], now?: number): void;
}

export interface LegacyViewHandle extends PageViewHandle {
  readonly api: LegacyViewApi;
}

/** A PageViewMount whose handle also lends the controller API the root still reads. */
export type LegacyViewMount = (...ctx: Parameters<PageViewMount>) => LegacyViewHandle;

/** Byte for byte what media/player-ui.js create() reads besides the page view context. */
export interface DesktopLegacyInputs {
  readonly win: Window | null;
  readonly stateApi: StateApi;
  readonly engine: PageEngine;
  readonly host: PagePort;
  readonly transport: Playback['transport'];
  readonly widgets: PageWidgets;
  readonly initial: WorkspaceState;
  readonly prefs: unknown;
  readonly railCfg: unknown;
  readonly page: unknown;
  readonly tickMs: number;
  onChange(ws: WorkspaceState): void;
  onIntent(tab: TabIntent, commit: number, kind: PlaybackModule.CommitKind): void;
  playbackState(): PlaybackModule.PlayerState;
  readonly inspectWidgets: { readonly scopes: unknown; readonly inspector: unknown; readonly xray: unknown };
  readonly inputAdapter?: IInputAdapter;
  /** The page session's desktop-only side; the context's session is its ISessionController side. */
  readonly plan: DesktopSessionPlan;
}

export type DesktopSessionPlan = Pick<PageSession, 'handleHostEvent' | 'watchPlan' | 'expect' | 'take' | 'notices'>;

/** media/player-ui.js, as the root uses it. */
export interface LegacyUiApi {
  mountDesktop(legacy: DesktopLegacyInputs): LegacyViewMount;
}

/** media/player-engine-adapter.js, as the root uses it. */
export interface EngineAdapterApi {
  create(o: {
    clips: ClipSpec[]; getPlayer(id: string): PageDecoder | null; compositor: unknown; pictureApi: unknown; factsApi: unknown;
    doc: Document; streamInfo(id: string): unknown; clock: Clock; grabExact(id: string, p: PageDecoder): unknown;
  }): PageAdapter;
  sharedFrameAt?(frame: number, fps: number, clockFps: number, offset: TileOffset): number;
}

export type PageAdapter = Partial<EngineAdapter> & Pick<EngineAdapter, 'getClip' | 'shownFrame' | 'snapshot'> & {
  sound?(): { soundSource: string | null; volume: unknown; muted: unknown } | null;
  readonly [member: string]: unknown;
};

/** What the view and the session read through `engine`: the adapter plus the page's own members. */
export interface PageEngine extends PageAdapter {
  quality(id: string): unknown;
  statsText(id: string): string;
}

export interface EngineHostLink {
  receive(message: unknown): void;
  dispose(): void;
}

export interface DecoderInfoShape {
  readonly transcode?: { readonly hdrTonemap?: unknown } | null;
  readonly video?: {
    readonly colorTrc?: unknown; readonly sourceWidth?: number; readonly width?: number;
    readonly sourceHeight?: number; readonly height?: number;
  } | null;
}

export interface DecoderTracks {
  readonly sub?: unknown;
  readonly subId?: number | string | null;
}

/** A decoder the page made: media/engine.js LibavPlayer, media/frame-player.js, or a test's stub. */
export interface PageDecoder extends Decoder {
  cv?: HTMLCanvasElement;
  canvas?: HTMLCanvasElement;
  key?: string;
  cfg?: { native: boolean };
  engineHost?: EngineHostLink | null;
  meta?: { readonly [k: string]: unknown } | null;
  info?: DecoderInfoShape | null;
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
  grab(key: string, time: unknown, opts?: { notify?: boolean }): unknown;
  onReply(message: unknown): Promise<unknown>;
  invalidate(): void;
}

/** media/exactframe.js. */
export interface ExactModule {
  create(o: {
    page: unknown; toast(text: unknown, ms?: unknown): void; log(s: string): void; post(m: { type: string }): void;
    onFail(key: unknown, error: unknown): void; nextId(): number;
  }): ExactRequester;
  failureText(p: PageDecoder | undefined, error: unknown): string;
  shownTime(p: PageDecoder): unknown;
  available(p: PageDecoder, cfg: PageConfig): boolean;
}

export interface InspectModule {
  formatStats?(p: PageDecoder, now: number, canvas: unknown, mark: unknown): { text: string; mark: unknown };
}

export interface ToolHost {
  dispose(): void;
}

/** media/player-tool-hosts.js create(): its members are also handed to the probe. */
export interface ToolHosts {
  readonly exactHost: ToolHost & { tick(now: number): void; waiting(): boolean };
  readonly pixelHost: ToolHost & { refresh(): void; useExternal(o: { active(): boolean; changed(): void }): void };
  readonly xrayHost: ToolHost & { tick(): void; packetIndex(id: string): unknown };
  readonly scopesHost: ToolHost & { tick(now: number): void; active(): boolean };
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

export interface EngineHostApi {
  readonly VsCodeEngineHost: new (o: { channel: VsCodeApi; page: unknown; log: (...a: unknown[]) => void }) => EngineHostLink;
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
  wrapTarget(time: number, playing: boolean): number | null;
  exportRange(fps: number, n: number): { readonly [k: string]: number | boolean | null } | null;
  presentationRange(): { readonly a: number; readonly b: number; readonly early: number; readonly native?: boolean } | null;
  marks(duration: number): unknown;
}

/** media/player-ui-input.js: auto-pause while the panel is hidden. */
export interface TimeApi {
  fmtClock?(sec: number): string;
  fmtTimecode?(frame: number, fps: number): string;
}

export interface GotoBoxApi {
  createGotoBox(o: {
    doc: Document; win: Window | null; inputEl: HTMLInputElement; boxEl: HTMLElement;
    getClipMeta(): { fps: number; duration: number; frames: number; current: number };
    onSeek(target: { frame: number } | { time: number }): void; onToast?(text: string): void; formatTime?(sec: number): string;
  }): { open(): void; close(): void; isOpen(): boolean; dispose(): void };
}

export interface VisibilityApi extends Partial<GotoBoxApi> {
  createVisibilityController(o: {
    doc: Document; playback: ReturnType<Playback['transport']['createVisibilityPlayback']>; isPlaying(): boolean;
    onAutoPause(): void; onAutoResume(): void;
  }): { setVisible(visible: boolean, active?: boolean): void; isVisible(): boolean; forgetResume(): void; dispose(): void };
}

export interface KnownWidgets {
  VpeSession: Session;
  VpePlayback: Playback;
  VpePlayerSubs: PageModuleApi<AudioTracks>;
  VpePlayerToolHosts: PageModuleApi<ToolHosts>;
  VpePlayerProbe: PageModuleApi<PageProbes>;
  VpeFramePlayer: FramePlayerApi;
  VpeExact: ExactModule;
  VpeInspect: InspectModule;
  VpePicture: unknown;
  VpeWebviewUi: { readonly PlayerPanels?: unknown };
  VpeAbLoop: { create(): AbLoop };
  VpePlayerUiInput: VisibilityApi;
  VpeSvelteUi: SvelteUiApi;
  VpeTime: TimeApi;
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
  readonly rail?: unknown;
  readonly railCfg?: unknown;
  readonly [k: string]: unknown;
}

/** What boot() takes; everything but `widgets` defaults to the browser's (the webview's API, #cfg, the globals). */
export interface BootEnv {
  readonly doc?: Document;
  readonly win?: Window | null;
  readonly vscode?: VsCodeApi;
  readonly cfg?: PageConfig;
  readonly createPlayer?: CreatePlayer | null;
  readonly compositor?: { dispose?(): void } | null;
  readonly sync?: { dispose?(): void } | null;
  readonly widgets?: PageWidgets;
  readonly stateApi?: StateApi;
  readonly engineApi?: EngineAdapterApi;
  readonly uiApi?: LegacyUiApi;
  readonly log?: (...a: unknown[]) => void;
  readonly clock?: Clock;
  /** How a surface reads a decoder's pixels (tests). */
  readonly pixelReader?: import('./ClipSurfaces').PixelReader;
}
