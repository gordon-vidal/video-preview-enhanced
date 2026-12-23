// No DOM lib: platform types are declared here structurally, so a stray DOM reference is a compile error.
import type { ReadonlySignal } from '@preact/signals-core';
import type { FolderRailEvent, IFolderRailPort } from './FolderRailWire';
import type { SubtitleBackground } from './subtitles/SubtitleSettings';
import type { HostSubtitleFiles } from './subtitles/TrackCatalog';

export type ClipId = string;

export interface Size {
  readonly w: number;
  readonly h: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface EventTargetLike {
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
}

export type TimerHandle = { readonly __brand: 'TimerHandle' };

export interface IScheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export type OpaqueImage = { readonly __brand: 'OpaqueImage' };

export type RenderSurface = { readonly __brand: 'RenderSurface' };

export interface ClipInfo {
  readonly id: ClipId;
  readonly name: string;
  readonly fps: number;
  readonly frames: number;
  readonly duration: number;
  readonly width: number;
  readonly height: number;
  readonly hasAudio: boolean;
  readonly codec: string;
}

/** Numbers not given (or 0) are unknown until the decoder reports them in a `clipInfo` event. */
export type ClipInput = { readonly id: ClipId } & Partial<Omit<ClipInfo, 'id'>>;

export type LayoutMode = 'grid' | 'spotlight' | 'split';
export type DockSide = 'top' | 'bottom' | 'left' | 'right';
export type PictureMode = 'fit' | 'fill' | 'stretch' | 'actual';
export type OnEndMode = 'off' | 'loop' | 'next';
export type OffsetUnit = 'frames' | 'ms';
export type AbEnd = 'a' | 'b';
export type Direction = 1 | -1;
export type TranscodeMode = 'auto' | 'always' | 'off';
export type RailLayout = 'list' | 'grid';
export type PanelId = 'speed' | 'picture' | 'tracks' | 'settings' | 'compare' | 'sync' | 'inspect';
export type OverlayId = 'shortcuts';
export type NoticePriority = 'info' | 'warning' | 'error';
export type WheelPolicy = 'editor' | 'browser';

export interface TileOffset {
  readonly unit: OffsetUnit;
  readonly value: number;
}

export interface PlatformCapabilities {
  readonly folderRail: boolean;
  readonly nativeFfmpeg: boolean;
  readonly liveTranscode: boolean;
  readonly fullscreen: boolean;
  readonly clipboard: boolean;
  readonly maxVideos: number;
  readonly hostCommands: boolean;
  readonly detailRuler: boolean;
}

export interface SessionPrefs {
  readonly rate: number;
  readonly volume: number;
  readonly muted: boolean;
  readonly onEnd: OnEndMode;
  readonly picture: PictureMode;
  readonly transcode: TranscodeMode;
  readonly railWidth: number;
  readonly railColumns: number;
  readonly railLayout: RailLayout;
  /** Subtitle size in percent (50-250, 10 % steps) and background, shared by all videos. */
  readonly subSize: number;
  readonly subBg: SubtitleBackground;
}

export interface NoticeAction {
  readonly id: string;
  readonly label: string;
}

export interface NoticeSpec {
  readonly id: string;
  readonly priority: NoticePriority;
  readonly text: string;
  readonly actions: readonly NoticeAction[];
  /** False keeps it until an action is taken (no × button). */
  readonly dismissible: boolean;
}

export interface AbMarkView {
  readonly frame: number;
  readonly time: number;
}

export interface AbRangeView {
  readonly a: AbMarkView | null;
  readonly b: AbMarkView | null;
  readonly isRange: boolean;
  /** null: the marks do not loop, and the end is Loop's, Autoplay's or a stop. */
  readonly endTarget: number | null;
}

export type EndReason = 'natural' | 'stopped' | 'error';

export type EndAction = 'stopped' | 'range' | 'loop' | 'stop' | 'next';

/**
 * What the session did at the clock's last end. stopped: the decoder gave up early, paused there; range / loop: back
 * to `frame` playing; stop: paused on the last frame; next: that, and the folder's next file plays (the shell
 * navigates).
 */
export interface EndView {
  /** Counts the ends the session handled: a new one is a new number. */
  readonly seq: number;
  readonly action: EndAction;
  readonly frame: number;
}

export interface TransportView {
  readonly audioBlocked: boolean;
  readonly clockId: ClipId | null;
  readonly playing: boolean;
  readonly frame: number;
  readonly maxFrame: number;
  readonly fps: number;
  readonly time: number;
  readonly duration: number;
  readonly rate: number;
  readonly volume: number;
  readonly muted: boolean;
  readonly onEnd: OnEndMode;
  /** Clips owing their exact frame (settle signal). */
  readonly loading: readonly ClipId[];
  /** Clips in `loading` already showing a quick preview of their target: the ring is not shown for them. */
  readonly previewed: readonly ClipId[];
  readonly ab: AbRangeView;
  readonly end: EndView | null;
}

export interface TileView {
  readonly clipId: ClipId;
  readonly index: number;
  readonly letter: string;
  readonly name: string;
  readonly offset: TileOffset;
  readonly isClock: boolean;
  readonly isSound: boolean;
  readonly isSpotlight: boolean;
  readonly statsOpen: boolean;
  readonly removeConfirm: boolean;
}

export interface PictureTransform {
  readonly mode: PictureMode;
  readonly zoom: number;
  readonly cx: number;
  readonly cy: number;
}

export interface PictureView {
  readonly mode: PictureMode;
  readonly zoom: number;
  /** Picture point (0..1) at the middle of the area. */
  readonly cx: number;
  readonly cy: number;
  readonly zoomed: boolean;
  readonly pannable: boolean;
}

export interface LayoutView {
  readonly mode: 'empty' | 'single' | 'compare';
  readonly tiles: readonly TileView[];
  readonly layout: LayoutMode;
  readonly clockId: ClipId | null;
  readonly soundId: ClipId | null;
  readonly spotlightId: ClipId | null;
  /** Split wipe divider, 0..1. */
  readonly split: number;
  readonly dock: DockSide;
  /** HERO_MIN..HERO_MAX. */
  readonly heroRatio: number;
  readonly syncMode: boolean;
  readonly maxVideos: number;
  readonly canAdd: boolean;
  readonly picture: PictureView;
}

export interface NoticeView extends NoticeSpec {
  /** Bumped by every replacement: an action names the one it was shown with. */
  readonly revision: number;
}

export interface ToastView {
  readonly id: number;
  readonly text: string;
  readonly ms: number;
}

export interface RailView {
  readonly available: boolean;
  readonly open: boolean;
  readonly width: number;
  readonly columns: number;
  readonly layout: RailLayout;
}

export interface ChromeAvailability {
  readonly folderRail: boolean;
  readonly nextInFolder: boolean;
  readonly setupFfmpeg: boolean;
  readonly transcode: boolean;
  readonly fullscreen: boolean;
  readonly copy: boolean;
  readonly subtitles: boolean;
  readonly inspector: boolean;
}

export interface ChromeView {
  readonly panel: { readonly id: PanelId; readonly subpage: string | null } | null;
  readonly overlay: OverlayId | null;
  /** The notice on screen first, then by priority, then oldest. */
  readonly notices: readonly NoticeView[];
  readonly toast: ToastView | null;
  readonly rail: RailView;
  readonly capture: boolean;
  readonly fullscreen: boolean;
  readonly transcode: TranscodeMode;
  readonly available: ChromeAvailability;
}

export type TransportCommand =
  | { readonly type: 'play' }
  | { readonly type: 'pause' }
  | { readonly type: 'togglePlay' }
  /** Plays from `frame`, even when it is the frame shown: the decoder stopped there. */
  | { readonly type: 'playFrom'; readonly frame: number }
  | { readonly type: 'seekFrame'; readonly frame: number }
  | { readonly type: 'seekTime'; readonly seconds: number }
  | { readonly type: 'step'; readonly frames: number }
  | { readonly type: 'skip'; readonly seconds: number }
  | { readonly type: 'setRate'; readonly rate: number }
  | { readonly type: 'stepRatePreset'; readonly direction: Direction }
  | { readonly type: 'setVolume'; readonly volume: number }
  | { readonly type: 'setMuted'; readonly muted: boolean }
  | { readonly type: 'toggleMute' }
  | { readonly type: 'unlockAudio' }
  | { readonly type: 'setOnEnd'; readonly mode: OnEndMode }
  | { readonly type: 'toggleLoop' };

export type AbCommand =
  | { readonly type: 'toggleAbMark'; readonly end: AbEnd }
  /** Sets anew, never clears. */
  | { readonly type: 'setAbMark'; readonly end: AbEnd; readonly frame?: number }
  | { readonly type: 'clearAb' };

export type CompareCommand =
  | { readonly type: 'addClip'; readonly clip: ClipInput }
  | { readonly type: 'removeClip'; readonly clipId: ClipId }
  | { readonly type: 'replaceClip'; readonly oldId: ClipId; readonly clip: ClipInput }
  | { readonly type: 'pickReplacement'; readonly clipId: ClipId }
  | { readonly type: 'moveTile'; readonly from: number; readonly to: number }
  | { readonly type: 'swapSides' }
  | { readonly type: 'setLayout'; readonly layout: LayoutMode }
  | { readonly type: 'toggleSplit' }
  | { readonly type: 'setDock'; readonly dock: DockSide }
  | { readonly type: 'setHeroRatio'; readonly ratio: number }
  | { readonly type: 'toggleEnlarge'; readonly clipId: ClipId }
  | { readonly type: 'setClock'; readonly clipId: ClipId }
  | { readonly type: 'setSound'; readonly clipId: ClipId }
  | { readonly type: 'setOffset'; readonly clipId: ClipId; readonly offset: TileOffset }
  | { readonly type: 'nudgeOffset'; readonly clipId: ClipId; readonly direction: Direction }
  | { readonly type: 'resetOffset'; readonly clipId: ClipId }
  | { readonly type: 'setOffsetUnit'; readonly clipId: ClipId; readonly unit: OffsetUnit }
  | { readonly type: 'toggleSyncMode' }
  | { readonly type: 'toggleTileStats'; readonly clipId: ClipId }
  /** null disarms. */
  | { readonly type: 'setRemoveConfirm'; readonly clipId: ClipId | null }
  | { readonly type: 'setSplit'; readonly ratio: number }
  | { readonly type: 'leaveCompare'; readonly keepId?: ClipId }
  | { readonly type: 'pickVideo' };

export type PictureCommand =
  /** `dpr`: device pixels per CSS pixel; `source`: the measured picture when it is not the clock's. */
  | { readonly type: 'setViewport'; readonly size: Size; readonly dpr?: number; readonly source?: Size }
  | { readonly type: 'setPictureView'; readonly view: PictureTransform }
  | { readonly type: 'cyclePicture' }
  | { readonly type: 'setPicture'; readonly mode: PictureMode }
  | { readonly type: 'zoomBy'; readonly factor: number; readonly at?: Point }
  | { readonly type: 'panBy'; readonly dx: number; readonly dy: number }
  | { readonly type: 'resetPicture' };

export type ChromeCommand =
  | { readonly type: 'openPanel'; readonly panel: PanelId; readonly subpage?: string }
  | { readonly type: 'togglePanel'; readonly panel: PanelId }
  | { readonly type: 'closePanel' }
  | { readonly type: 'toggleShortcuts' }
  | { readonly type: 'closeOverlay' }
  | { readonly type: 'dismissNotice'; readonly id: string }
  | { readonly type: 'noticeAction'; readonly id: string; readonly actionId: string; readonly revision: number }
  | { readonly type: 'showToast'; readonly text: string; readonly ms?: number }
  | { readonly type: 'dismissToast' }
  | { readonly type: 'toggleRail' }
  | { readonly type: 'setRailWidth'; readonly width: number }
  | { readonly type: 'setRailColumns'; readonly columns: number }
  | { readonly type: 'setRailLayout'; readonly layout: RailLayout }
  | { readonly type: 'nextInFolder'; readonly direction: Direction }
  | { readonly type: 'toggleCapture' }
  | { readonly type: 'toggleFullscreen' }
  | { readonly type: 'setTranscodeMode'; readonly mode: TranscodeMode }
  | { readonly type: 'setupFfmpeg' }
  | { readonly type: 'copyText'; readonly text: string }
  | { readonly type: 'escape' };

export type SessionCommand = TransportCommand | AbCommand | CompareCommand | PictureCommand | ChromeCommand;
export type SessionCommandType = SessionCommand['type'];

export type HostCommand =
  | { readonly type: 'ready' }
  | { readonly type: 'tiles'; readonly tiles: readonly ClipId[]; readonly current: ClipId | null }
  | { readonly type: 'pickVideo'; readonly exclude: readonly ClipId[] }
  | { readonly type: 'tileOrder'; readonly order: readonly ClipId[]; readonly current: ClipId | null }
  | { readonly type: 'replaceVideo'; readonly oldId: ClipId; readonly exclude: readonly ClipId[] }
  | { readonly type: 'capture'; readonly on: boolean }
  /** `t`: the clock's time in seconds when leaving, where the kept video goes on. */
  | { readonly type: 'leaveCompare'; readonly keepId: ClipId; readonly t: number }
  | { readonly type: 'neighbour'; readonly direction: Direction; readonly auto: boolean }
  | { readonly type: 'fullscreen' }
  | { readonly type: 'transcodePref'; readonly mode: TranscodeMode }
  | { readonly type: 'setupFfmpeg' }
  | { readonly type: 'copyText'; readonly text: string }
  | { readonly type: 'noticeAction'; readonly actionId: string; readonly noticeId?: string; readonly value?: string }
  | { readonly type: 'position'; readonly clipId: ClipId; readonly seconds: number; readonly duration: number };

export type NoticeHostCommand = Extract<HostCommand, { readonly type: 'noticeAction' }>;

export type HostEvent =
  | {
      readonly type: 'sessionState';
      readonly clips: readonly ClipInput[];
      readonly order: readonly ClipId[];
      readonly capture: boolean;
      readonly maxVideos: number;
    }
  | { readonly type: 'openVideo'; readonly clip: ClipInput; readonly compare: boolean }
  | {
      readonly type: 'replaceTile';
      readonly oldId: ClipId;
      readonly clip: ClipInput;
      readonly autoPlay: boolean;
      readonly reload: boolean;
    }
  | { readonly type: 'removeVideo'; readonly clipId: ClipId }
  | { readonly type: 'capture'; readonly on: boolean }
  | { readonly type: 'toast'; readonly text: string; readonly ms?: number }
  | { readonly type: 'notice'; readonly notice: NoticeSpec }
  | { readonly type: 'hideNotice'; readonly id: string }
  | { readonly type: 'fullscreen'; readonly active: boolean }
  | { readonly type: 'goto'; readonly clipId?: ClipId; readonly frame: number }
  | { readonly type: 'prefs'; readonly prefs: Partial<SessionPrefs> };

type TileEvent<T extends string> = Extract<HostEvent, { readonly type: T }>;

/**
 * A Compare tile message as src/unified-session.js posts it: the session's event plus what only the view reads, the
 * host's own label (else the view names the clip) and the mock-up's open-in-place flags (src/unified-session.js never sets them).
 */
export type TileMessage =
  | {
      readonly type: 'openVideo';
      readonly event: TileEvent<'openVideo'>;
      readonly label: string | null;
      readonly replace: boolean;
      readonly forceNewTab: boolean;
    }
  | { readonly type: 'replaceTile'; readonly event: TileEvent<'replaceTile'>; readonly label: string | null }
  | { readonly type: 'removeVideo'; readonly event: TileEvent<'removeVideo'> };

export type PlaybackEvent =
  | { readonly type: 'audioBlocked'; readonly clipId: ClipId; readonly blocked: boolean }
  | { readonly type: 'frame'; readonly clipId: ClipId; readonly frame: number }
  | {
      readonly type: 'ended';
      readonly clipId: ClipId;
      /** Playback ran into the end long enough and while shown: not a seek onto it. */
      readonly natural: boolean;
      /** Default 'natural'. */
      readonly reason?: EndReason;
      /** Where the decoder stopped; default: the session's frame. */
      readonly frame?: number;
      readonly hidden?: boolean;
      /** The clip has folder neighbours (a file, not a URL stream). Default true. */
      readonly inFolder?: boolean;
    }
  /** `at`: the scheduler time the decoders were seen waiting (a frame's timestamp); default now. `previewed`: those of
   * them already showing a quick preview of their target. */
  | {
      readonly type: 'waiting';
      readonly clipIds: readonly ClipId[];
      readonly at?: number;
      readonly previewed?: readonly ClipId[];
    }
  /** What the decoder learnt: known fields fill in or correct the clip; unknown ones (absent, 0) keep what was known. */
  | { readonly type: 'clipInfo'; readonly clip: ClipInput }
  | { readonly type: 'error'; readonly clipId: ClipId; readonly message: string };

/** A workspace tab as the session takes it over: all of it in one step, one plan, no toast. */
export interface TabSnapshot {
  readonly clips: readonly ClipInput[];
  readonly capture: boolean;
  readonly maxVideos: number;
  readonly offsets: Readonly<Record<ClipId, TileOffset>>;
  readonly statsOpen: readonly ClipId[];
  readonly clockId: ClipId | null;
  readonly soundId: ClipId | null;
  readonly layout: LayoutMode;
  readonly spotlightId: ClipId | null;
  readonly dock: DockSide;
  readonly heroRatio: number;
  readonly split: number;
  readonly syncMode: boolean;
  readonly removeConfirmId: ClipId | null;
  readonly prefs: Partial<Pick<SessionPrefs, 'rate' | 'volume' | 'muted' | 'onEnd'>>;
  /** The clock's numbers as the tab knows them; they win over the clip's. */
  readonly clock: { readonly fps: number; readonly frames: number } | null;
  readonly frame: number;
  readonly playing: boolean;
  readonly viewport: { readonly size: Size; readonly dpr: number } | null;
  readonly picture: PictureTransform | null;
}

export interface ISessionController {
  readonly transport: ReadonlySignal<TransportView>;
  readonly layout: ReadonlySignal<LayoutView>;
  readonly chrome: ReadonlySignal<ChromeView>;
  readonly capabilities: Readonly<PlatformCapabilities>;
  execute(command: SessionCommand): void;
  handleHostEvent(event: HostEvent): void;
  handlePlaybackEvent(event: PlaybackEvent): void;
  adoptTab(tab: TabSnapshot): void;
  dispose(): void;
}

/**
 * What the session asks of playback, told once each in the order asked. Rate, Loop, the range and the tiles are read
 * from the session's views when `settings` or `group` says they changed.
 */
export type PlaybackCommand =
  | { readonly type: 'play' }
  | { readonly type: 'pause' }
  /** An explicit seek to a clock frame: it supersedes every step before it, even onto the frame shown. */
  | { readonly type: 'seek'; readonly frame: number }
  /** Seeks and plays, even from the frame shown: the decoder stopped there by itself. */
  | { readonly type: 'restart'; readonly frame: number }
  /** Pictures from the one shown or landing, signed; paused. */
  | { readonly type: 'step'; readonly frames: number }
  | { readonly type: 'settings' }
  /** The tiles, their order, their offsets or the clock tile changed, with no seek of its own. */
  | { readonly type: 'group' };

export interface AudioRouting {
  readonly source: ClipId | null;
  readonly volume: number;
  readonly muted: boolean;
}

export interface TileRenderSpec {
  readonly frame: number;
  readonly picture: PictureView;
  readonly viewport: Size;
}

export interface ThumbnailImage {
  readonly width: number;
  readonly height: number;
  readonly image: OpaqueImage;
}

export interface IThumbnailProvider {
  request(clipId: ClipId, seconds: number, signal?: AbortSignalLike): Promise<ThumbnailImage | null>;
}

export interface PixelSample {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly text: string;
}

export interface IFrameInspector {
  pixelAt(clipId: ClipId, at: Point): PixelSample | null;
  facts(clipId: ClipId): readonly (readonly [label: string, value: string])[];
}

export interface SubtitleTrack {
  readonly index: number;
  readonly label: string;
  readonly language: string | null;
}

export interface ISubtitleProvider {
  tracks(clipId: ClipId): readonly SubtitleTrack[];
  select(clipId: ClipId, track: number | null): void;
}

export interface TranscodeStatus {
  readonly active: boolean;
  readonly lossy: boolean;
  readonly height: number | null;
}

export interface ITranscodeController {
  status(clipId: ClipId): TranscodeStatus | null;
  setResolution(clipId: ClipId, height: number): void;
}

export interface IMediaEngine {
  unlockAudio(): void;
  clips(): readonly ClipInfo[];
  openClip(clip: ClipInfo): void;
  closeClip(clipId: ClipId): void;
  playback(command: PlaybackCommand): void;
  setAudioRouting(routing: AudioRouting): void;
  renderTile(surface: RenderSurface, clipId: ClipId, spec: TileRenderSpec): void;
  readonly thumbnails: IThumbnailProvider | null;
  readonly inspector: IFrameInspector | null;
  readonly subtitles: ISubtitleProvider | null;
  readonly transcode: ITranscodeController | null;
}

export type StoredValue =
  | string
  | number
  | boolean
  | null
  | readonly StoredValue[]
  | { readonly [key: string]: StoredValue };

export interface IStateStorage {
  read(key: string): StoredValue | undefined;
  write(key: string, value: StoredValue): void;
}

export interface IPlatformHost {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly storage: IStateStorage;
  send(command: HostCommand): void;
  subscribe(listener: (event: HostEvent) => void): () => void;
  dispose(): void;
}

/** A host whose events arrive as untyped messages the page hands over. */
export interface IMessageHost extends IPlatformHost {
  /** The event it became, already delivered to subscribers; null when the message is not one. */
  receive(message: unknown): HostEvent | null;
}

export type TimeMode = 0 | 1 | 2;

export interface SharedPlaybackPrefs {
  readonly volume?: number;
  readonly rate?: number;
  readonly muted?: boolean;
  readonly timeMode?: TimeMode;
  /** null: back to the stepButtons setting. */
  readonly stepSize?: StoredValue;
  readonly subSize?: number;
  readonly subBg?: SubtitleBackground;
}

export interface LivePrefs {
  readonly autoplay?: boolean;
  readonly jump?: { readonly [key: string]: StoredValue };
  readonly stepButtons?: 'frame' | 'jump';
  readonly transcode?: string;
  readonly transcodeMaxBitrate?: number;
  readonly transcodeResolution?: number;
}

/** `frame` is 0-based here; frame links on the wire and in URLs count from 1. */
export type OpenLink =
  | { readonly kind: 'frame'; readonly frame: number; readonly mode?: string }
  | { readonly kind: 'time'; readonly seconds: number; readonly mode?: string }
  | { readonly kind: 'layout'; readonly mode: string };

/** The host matches a handoff's answer by it. */
export type HandoffId = number | string;

/** A host action of an open error's button; `label` null: the page names it, or shows no button. */
export interface OpenErrorAction {
  readonly id: string;
  readonly label: string | null;
}

export type DismissedNoticeKind = 'reducedRes' | 'slowPlayback';

export interface FolderCarry {
  readonly onEnd: OnEndMode | null;
  readonly rail: { readonly [key: string]: StoredValue } | null;
}

export interface FolderClipMeta {
  readonly duration: number;
  readonly width: number;
  readonly height: number;
  readonly codec: string;
}

export interface TileSizeReport {
  readonly w: number;
  readonly h: number;
  readonly n: number;
  readonly layout: string;
  readonly zoom: number;
  readonly rate: number;
  readonly actual: boolean;
  readonly tiles?: readonly { readonly clipId: ClipId; readonly w: number; readonly h: number }[];
}

export type SavedPage = { readonly [key: string]: StoredValue };

export type PageEvent =
  /** Another view changed the shared prefs: apply them without publishing them again. */
  | { readonly type: 'sharedPrefs'; readonly prefs: SharedPlaybackPrefs }
  | { readonly type: 'livePrefs'; readonly prefs: LivePrefs }
  | { readonly type: 'goto'; readonly link: OpenLink }
  /** Delivered once the clip is ready; the host hears back after every listener ran. */
  | { readonly type: 'folderHandoff'; readonly carry: FolderCarry | null; readonly fromAutoNext: boolean }
  | { readonly type: 'pauseForTest' }
  /** The host exports frame `frame` (0-based) of `clipId` (null: the shown clip) and waits for answerFrame. */
  | { readonly type: 'exportGrab'; readonly id: number; readonly frame: number; readonly clipId: ClipId | null }
  /** The host asks for the A-B range to export. */
  | { readonly type: 'abQuery'; readonly then: RangeRequestKind }
  | { readonly type: 'hidden' }
  /** The host's own visibility of the panel; `active`: it has the focus. */
  | { readonly type: 'visibility'; readonly visible: boolean; readonly active: boolean }
  /** The host asks to confirm theater fullscreen (`pending`), or no longer does. */
  | { readonly type: 'fullscreenConfirm'; readonly pending: boolean }
  /** "Don't show again" was chosen for a notice kind, in this tab or another: the host stored it. */
  | { readonly type: 'noticeDismissed'; readonly kind: DismissedNoticeKind }
  /** While a video opens: what the host is doing. */
  | { readonly type: 'openStatus'; readonly text: string }
  /** The video cannot play here. */
  | {
      readonly type: 'openError';
      readonly message: string;
      readonly hint: string;
      readonly action: OpenErrorAction | null;
    }
  /** Subtitle files the host found next to the clip, restored or the user picked. */
  | ({ readonly type: 'subtitleFiles' } & HostSubtitleFiles)
  /** videoPreviewEnhanced.frameCacheMB changed: the frame memory the page's tiles share, in MB. */
  | { readonly type: 'frameCache'; readonly mb: number | 'auto' }
  /** The page goes away: its owner disposes now, flushing what it still has to save first. */
  | { readonly type: 'pageHide' };

export interface PageLaunch {
  readonly link: OpenLink | null;
  readonly folder: FolderCarry | null;
}

export interface IPageStateStore {
  load(): SavedPage;
  saveSoon(snapshot: SavedPage): void;
  /** Without a snapshot: the waiting one, if any. Unchanged state is not written again. */
  saveNow(snapshot?: SavedPage): boolean;
  /** Adds fields to what is saved, without touching a waiting snapshot. */
  merge(fields: SavedPage): void;
  readonly pending: boolean;
}

export interface IFolderPort {
  /** What the rail asks of the host. */
  readonly requests: IFolderRailPort;
  /** A new clip shows: the rail hears its facts (when given), and a waiting handoff is delivered. */
  clipReady(meta?: FolderClipMeta): void;
  /** The host's listing and its updates. */
  subscribe(listener: (event: FolderRailEvent) => void): () => void;
}

export type RangeRequestKind = 'exportRange' | 'clipRange' | 'ffmpegRange';

/** An A-B range as the host's exporters read it: frames (`fa`, `fb`, `fps`, `n`) or times (`a`, `b`, `early`, `native`). */
export type RangeSpec = { readonly [key: string]: number | boolean | null };

export interface ClipRangeEntry {
  readonly clipId: ClipId;
  readonly range: RangeSpec;
}

/** `frame` is the one really shown (0-based): the host names its file from it. */
export type ExportFrameAnswer =
  | { readonly id: number; readonly frame: number; readonly data: Uint8Array }
  | { readonly id: number; readonly frame: number; readonly error: string };

/** The host's files and clipboard (ADR 0005 item 6): saved frames, copied text and links, A-B exports. */
export interface IPageFiles {
  /** The host saves this PNG of `frame` (0-based). */
  saveFrame(frame: number, png: Uint8Array): void;
  /** The host saves the shown frame itself: a page with no picture of its own. */
  saveShownFrame(clipId?: ClipId): void;
  /** The host copies the shown frame itself: a page with no image clipboard of its own. */
  copyShownFrame(): void;
  copyText(text: string): void;
  /** `frame` counts from 1, as frame links do; null: the host links the shown frame. */
  copyLink(link: { readonly frame: number; readonly t: number } | null): void;
  /** `ranges`: one per Compare tile. A null range lets the host ask for one. */
  requestRange(kind: RangeRequestKind, range: RangeSpec | null, ranges?: readonly ClipRangeEntry[]): void;
  answerFrame(answer: ExportFrameAnswer): void;
}

/** The page's own image clipboard; it rejects when the browser refuses. */
export interface IImageClipboard {
  writePng(png: Uint8Array): Promise<void>;
}

export interface IPagePlatform {
  readonly capabilities: Readonly<PlatformCapabilities>;
  readonly launch: PageLaunch;
  readonly state: IPageStateStore;
  /** null without capabilities.folderRail. */
  readonly folder: IFolderPort | null;
  readonly files: IPageFiles;
  /** null without capabilities.clipboard: copies are saved instead. */
  readonly clipboard: IImageClipboard | null;
  readonly wheelPolicy: WheelPolicy;
  ready(): void;
  /** False when nothing changed: nothing is sent, which also stops the echo of applied sharedPrefs. */
  publishPrefs(prefs: SharedPlaybackPrefs): boolean;
  seedPrefs(prefs: SharedPlaybackPrefs): void;
  /** `read` runs when the size settled; an unchanged size is not reported again. */
  reportTileSize(read: () => TileSizeReport | null, fast: boolean): void;
  subscribe(listener: (event: PageEvent) => void): () => void;
  /** A raw host message, offered by the composition root before the session and the view: true when it was this one's. */
  receive(message: unknown): boolean;
  dispose(): void;
}

export interface IByteSource {
  readonly size: number | null;
  read(offset: number, length: number, signal?: AbortSignalLike): Promise<Uint8Array>;
  dispose(): void;
}

export interface IInputAdapter {
  attach(target: EventTargetLike, controller: ISessionController): void;
  detach(): void;
}

export interface SessionDeps {
  readonly engine: IMediaEngine;
  readonly host: IPlatformHost;
  readonly scheduler: IScheduler;
  /** Told before A or B is marked at the picture on screen, whoever asked; never for a mark that names its frame. */
  readonly onMarkPicture?: (frame: number, fps: number) => void;
}
