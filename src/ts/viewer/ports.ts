// What the unified viewer needs from VS Code, its decoders and the extension, as narrow structural ports (no 'vscode').
import type {
  DecoderRequest,
  DecoderTools,
  NativeDecoderOptions,
  ProbeResult,
  StreamLinkReport,
  StreamRequest,
} from '../decode/contracts';
import type { FrameSize } from '../geometry';
import type { HostToPage } from '../host-wire';
import type { HostClock } from '../platform/clock';
import type { CompareGroup } from '../remote-pipe/link-budget';
import type { PipePort, RemotePipe } from '../remote-pipe/remote-pipe';
import type { FullscreenViewer } from '../fullscreen-controller';
import type { MetaCache, ProbedMeta, RailPrefs } from '../folder-rail';
import type {
  OpenTarget,
  SavedPos,
  SourceKind,
  UnifiedClip,
  UnifiedRegistry,
  UnifiedSession,
} from '../unified-session';

/** The parts of vscode.Uri the viewer uses. */
export interface ViewerUri {
  readonly scheme: string;
  readonly fsPath: string;
  readonly authority?: string | undefined;
  readonly path?: string | undefined;
  with(change: { readonly path?: string; readonly query?: string; readonly fragment?: string }): ViewerUri;
  toString(): string;
}

/** The parts of the vscode namespace the viewer calls. */
export interface VscodePort {
  readonly Uri: {
    joinPath(base: ViewerUri, ...parts: string[]): ViewerUri;
    file(path: string): ViewerUri;
  };
  readonly env: { readonly clipboard: { writeText(text: string): PromiseLike<unknown> } };
  readonly commands: { executeCommand(command: string, ...args: unknown[]): PromiseLike<unknown> };
}

export interface WebviewOptionsLike {
  readonly enableScripts?: boolean | undefined;
  readonly localResourceRoots?: readonly ViewerUri[] | undefined;
}

export interface WebviewPort {
  html: string;
  options: WebviewOptionsLike | null | undefined;
  readonly cspSource: string;
  asWebviewUri(uri: ViewerUri): { toString(): string };
  postMessage(message: unknown): unknown;
  onDidReceiveMessage(listener: (message: unknown) => unknown): unknown;
}

/** A webview panel: messaging, title, view state and lifetime. */
export interface PanelPort {
  title: string;
  readonly active: boolean;
  readonly visible: boolean;
  readonly webview: WebviewPort;
  onDidDispose(listener: () => void): unknown;
  onDidChangeViewState(listener: () => void): unknown;
  /** The editor group column; undefined until the panel is shown (and in test doubles). */
  readonly viewColumn?: number | undefined;
  reveal?(viewColumn?: number, preserveFocus?: boolean): void;
  dispose?(): unknown;
}

/** What the extension decided for a file: native ffmpeg frames, a Live transcode (`stream`), or neither. */
export interface ClipDecision {
  readonly tools?: DecoderTools | null | undefined;
  readonly stream?:
    | { readonly encoder?: string | undefined; readonly maxHeight?: number | undefined }
    | null
    | undefined;
  readonly probed?: ProbeResult | null | undefined;
  readonly maxHeight: number;
  /** Native frames only (a Live transcode decision has neither). */
  readonly messageMaxHeight?: number | undefined;
  readonly method?: string | null | undefined;
  readonly methodGuessed?: boolean | undefined;
  readonly reason?: string | undefined;
  /** This machine's ffmpeg makes the seek-bar previews of a file the page decodes itself. */
  readonly previews?: HostPreviews | undefined;
}

export interface HostPreviews {
  readonly tools: DecoderTools;
  readonly probed: ProbeResult;
}

export interface ViewerClip extends UnifiedClip {
  readonly uri?: ViewerUri | undefined;
  readonly fsPath: string;
  readonly size: number;
  readonly mtime?: number | undefined;
  readonly rotation: number;
  readonly native: boolean;
  readonly transcode?: boolean | undefined;
  readonly decision: ClipDecision | null;
  readonly previews?: HostPreviews | undefined;
  readonly kind?: SourceKind | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly fps?: number | undefined;
  readonly duration?: number | undefined;
  readonly goto?: unknown;
  readonly savedPos?: SavedPos | undefined;
  readonly source?: unknown;
}

export interface FileClip extends ViewerClip {
  readonly uri: ViewerUri;
}

/** A viewer's session holds only the viewer's own clips. */
export type ViewerSession = UnifiedSession<ViewerClip>;
export type ViewerSessions = UnifiedRegistry<ViewerClip>;

export type DecoderKind = 'native' | 'stream' | 'source';

/** What the viewer calls on any of its host decoders; everything past handle/dispose is optional per kind. */
export interface ViewerDecoder {
  handle(message: unknown): unknown;
  dispose(): void;
  resize?(maxHeight: number, messageMaxHeight: number): boolean | undefined;
  lossy?(): boolean;
  setHidden?(on: boolean): void;
  setCompareOutput?(
    height: number,
    kbps: unknown,
    opts?: { deferGrow?: boolean; linkHeight?: number | undefined; onlyPlaying?: boolean },
  ): boolean;
  /** From now on the Compare's budget sets its output. */
  joinGroup?(group: CompareGroup): void;
  /** It adapts to the link by itself again. */
  leaveGroup?(own: { readonly height: number; readonly kbps: number | undefined; readonly fitView: boolean }): void;
  setView?(view: { readonly w: number; readonly h: number }, playing?: boolean): void;
  setMaxBitrateMbps?(mbps: number): void;
  setResolution?(height: number): void;
  setQuality?(pick: 'auto' | number): unknown;
  readBlock?(pos: number, len: number): Promise<Uint8Array | null>;
  busy?(): boolean;
  debugState?(): unknown;
  videoSize?(): FrameSize;
  readonly w?: number;
  readonly h?: number;
  readonly link?: unknown;
}

/** A decoder that speaks the page requests `M` (contracts.ts HostDecoder<M, D>: native frames or an encoded stream). */
export interface ViewerDecoderOf<M> extends Omit<ViewerDecoder, 'handle'> {
  handle(message: M): unknown;
}

/** A clip's running decoder, tagged by kind so page requests route to the protocol it speaks. */
export type DecoderEntry =
  | { readonly kind: 'native'; readonly decoder: ViewerDecoderOf<DecoderRequest> }
  | { readonly kind: 'stream'; readonly decoder: ViewerDecoderOf<StreamRequest>; readonly budgeted: boolean }
  | { readonly kind: 'source'; readonly decoder: ViewerDecoder };

export type DecoderPostFn = (message: { readonly type: string; readonly [field: string]: unknown }) => void;

/** What a URL or sequence source decoder is given. */
export interface DecoderIo {
  readonly post: DecoderPostFn;
  readonly postRaw: DecoderPostFn;
  readonly log: (line: string) => void;
  readonly onFail: (err: unknown) => void;
  readonly hidden: boolean;
  readonly origin?: string | null | undefined;
  readonly transport?: string | undefined;
}

/** What a Live transcode is started with (src/ts/activation/decoder-choice.ts builds the EncodedStream from it). */
export interface StreamStartOptions {
  readonly decision: ClipDecision;
  readonly maxHeight: number;
  readonly maxKbps: number | undefined;
  readonly fitView: boolean;
  readonly resolution: number | undefined;
  readonly rotation: number;
  readonly hidden: boolean;
  readonly warm: boolean;
  /** A tile of a Compare whose link budget is shared: the tallest playing picture it pays for, and who hears its reports. */
  readonly linkHeight?: number | undefined;
  readonly group?: CompareGroup | null | undefined;
  /** The measured connection its messages take; null: nothing counts them. */
  readonly pipe?: PipePort | null | undefined;
  readonly post: DecoderPostFn;
  readonly log: (line: string) => void;
  readonly onFail: (err: unknown) => void;
}

/** Creates the viewer's file decoders; tests inject fakes, the default makes the real NativeDecoder. */
export interface DecoderFactory {
  native(options: NativeDecoderOptions): ViewerDecoderOf<DecoderRequest>;
  /** Null when Live transcode is off for this host. */
  readonly stream: ((c: ViewerClip, options: StreamStartOptions) => ViewerDecoderOf<StreamRequest>) | null;
  /** The real decoder fits one video to its view itself; a stand-in is given the tile's height instead. */
  readonly fitsOwnView: boolean;
}

export interface RailDeps {
  readonly cache: MetaCache;
  readonly probe: (file: string, signal: AbortSignal) => Promise<ProbedMeta | null>;
  readonly prefs: { get(): unknown; set(v: RailPrefs): unknown };
  readonly layout: () => string;
  readonly caseless: boolean;
}

export interface SimulatedLink {
  sendDown(m: unknown, deliver: () => void): unknown;
  sendUp(m: unknown, deliver: () => void): unknown;
  dispose(): void;
}

export interface ExactGrab {
  readonly clip: ViewerClip;
  readonly decoder: ViewerDecoder;
  readonly t: number;
  readonly reqId: number;
  readonly isCurrent: () => boolean;
}

export interface ExactGrabResult {
  readonly cancelled?: boolean;
  readonly stale?: boolean;
  readonly png?: Uint8Array | null;
  readonly w?: number;
  readonly h?: number;
  readonly matrix?: unknown;
  readonly error?: string;
}

export type NativeFor = (
  file: string,
  transport: string,
  tile: unknown,
  o?: { compare: boolean; linkKbps?: number | undefined },
) => Promise<ClipDecision | null | undefined>;

/** Everything the extension hands a viewer; every dep past the first few is optional (without it the feature is off). */
export interface ViewerDeps {
  readonly log: (m: string) => void;
  readonly engineCfg: (webview: WebviewPort) => unknown;
  readonly libavBuild: () => { readonly dir: ViewerUri; readonly loader: string };
  readonly prefs: () => unknown;
  readonly maxVideos?: () => number;
  readonly nativeFor?: NativeFor | null;
  readonly nativeTransport?: () => string;
  readonly nativeQueue?: () => number;
  readonly fitTiles?: () => boolean;
  readonly createNative?: ((opts: NativeDecoderOptions) => ViewerDecoderOf<DecoderRequest>) | null;
  readonly decoders?: DecoderFactory;
  readonly clock?: HostClock;
  readonly nativeFailed?: (c: ViewerClip, err: unknown, rejectedMedia: boolean) => unknown;
  readonly createStream?: ((c: ViewerClip, opts: StreamStartOptions) => ViewerDecoderOf<StreamRequest>) | null;
  readonly transcodePrefs?: () => { transcodeMaxBitrate?: number; transcodeSplitBitrate?: boolean } | null | undefined;
  readonly openUrlStream?: (c: ViewerClip, io: DecoderIo) => ViewerDecoder | null;
  readonly openSequence?: (c: ViewerClip, io: DecoderIo) => ViewerDecoder | null;
  readonly setQuality?: (c: ViewerClip, pick: 'auto' | number, viewer: UnifiedViewer) => unknown;
  readonly framePort?: number;
  readonly rotationOf?: (file: string) => Promise<number>;
  readonly pick?: (label: string, defaultUri: ViewerUri | undefined, many: boolean) => Promise<ViewerUri[] | undefined>;
  readonly setPlaybackPrefs?: (m: unknown, viewer: UnifiedViewer) => unknown;
  readonly fullscreen?: (viewer: FullscreenViewer) => Promise<void>;
  readonly fullscreenAnswer?: (viewer: FullscreenViewer, answer: 'remember' | 'once' | 'cancel') => Promise<void>;
  readonly findSidecars?: (uri: ViewerUri, log: (m: string) => void) => Promise<SubtitleFile[]>;
  readonly loadSubtitles?: (c: ViewerClip | null, viewer: UnifiedViewer) => Promise<unknown[] | undefined>;
  readonly saveFrame?: (c: ViewerClip, m: unknown, viewer: UnifiedViewer) => unknown;
  readonly copyLink?: (
    c: ViewerClip,
    at: { frame: number; t: number },
    viewer: UnifiedViewer,
  ) => Promise<string | undefined> | string | undefined;
  readonly exportAb?: (kind: string, c: ViewerClip | null, m: unknown, viewer: UnifiedViewer) => unknown;
  readonly grabExactFrame?: (a: ExactGrab) => Promise<ExactGrabResult | null | undefined>;
  readonly savePos?: (c: ViewerClip, pos: SavedPos) => unknown;
  readonly previewGpu?: () => unknown;
  readonly watchFile?: (file: string, onChange: () => void, onError: (e: unknown) => void) => { close(): void };
  readonly watchDelayMs?: number;
  readonly external?: (c: ViewerClip | null, viewer: UnifiedViewer) => unknown;
  readonly openUrl?: () => unknown;
  readonly setupFfmpeg?: () => unknown;
  readonly setSetting?: (key: string, value: unknown) => unknown;
  readonly hideNotice?: (id: string) => unknown;
  readonly hiddenNotices?: () => readonly string[] | null | undefined;
  readonly ffmpegState?: () => unknown;
  readonly setTranscodePref?: (m: unknown, viewer: UnifiedViewer) => unknown;
  readonly onAction?: (id: string, m: unknown, viewer: UnifiedViewer) => unknown;
  /** Each new page, also after a reload. */
  readonly onReady?: (viewer: UnifiedViewer) => unknown;
  /** A ready page shows a video this panel has not shown before (not on a reload or a recreated document). */
  readonly onOpened?: (viewer: UnifiedViewer) => unknown;
  readonly onPageMessage?: (m: unknown, viewer: UnifiedViewer) => unknown;
  readonly rail?: RailDeps | null;
  readonly compareFolder?: (folder: ViewerUri, viewer: UnifiedViewer) => unknown;
  readonly openFolderFile?: (
    viewer: UnifiedViewer,
    targetPath: string,
    opts: { rail?: unknown; fromAutoNext?: boolean },
  ) => unknown;
  readonly adoptMs?: number;
  readonly link?: (name: string) => SimulatedLink | null;
  /** The connection to the remote window all panels share; null: there is none. */
  readonly pipe?: RemotePipe | null;
  readonly debug?: boolean;
  readonly remote?: boolean;
}

/** A subtitle file or track as the page lists it. */
export type SubtitleFile = NonNullable<HostToPage<'subs'>['files']>[number];

export interface ViewerOpenTarget extends OpenTarget {
  readonly railBrowse?: string | null | undefined;
}

export interface RailIntent {
  readonly rail: { readonly onEnd?: unknown; readonly [field: string]: unknown } | null | undefined;
  readonly fromAutoNext?: boolean | undefined;
  readonly browse?: string | null | undefined;
}

export type ExportReply = { readonly error?: string; readonly hidden?: boolean; readonly [field: string]: unknown };

/** The viewer the extension holds: its session and panel plus the commands that act on them. */
export interface UnifiedViewer extends FullscreenViewer {
  readonly session: ViewerSession;
  readonly panel: PanelPort;
  addUri(uri: ViewerUri, o?: { allowDuplicate?: boolean }): Promise<boolean>;
  receive(m: unknown): Promise<unknown> | undefined;
  dispose(): void;
  grabFrame(frame: number, signal?: AbortSignal, clipId?: string): Promise<ExportReply>;
  railHandoff(intent: RailIntent): Promise<boolean>;
  useFullRes(): void;
  railDir(): string | null;
  post(m: unknown): void;
  queryAb(then?: string): void;
  goto(target: unknown, clipId?: string): boolean;
  reloadClip(clipId: string): Promise<string | null>;
  decoderOf(clipId: string): ViewerDecoder | null;
  decoderKind(clipId: string): DecoderKind | null;
  debugExported: { done: number; total: number } | null;
  debugClipExported: unknown;
  debugExportPaused: boolean;
  debugExportWaits: number;
  debugState(): unknown;
  busy(): boolean;
  reloadAll(why: string): Promise<void>;
  useOriginalVideo(): boolean;
  lossyTiles(): ViewerClip[];
  onDispose: (() => void) | null;
  readonly disposed: boolean;
  readonly closed: AbortSignal;
  show(): void;
}

export interface ViewerInit {
  readonly vscode: VscodePort;
  readonly context: { readonly extensionUri: ViewerUri };
  readonly panel: PanelPort;
  readonly clip: ViewerClip;
  readonly registry?: { add(s: ViewerSession): () => void } | null | undefined;
  readonly openTarget?: ViewerOpenTarget | null | undefined;
  readonly deps: ViewerDeps;
}
