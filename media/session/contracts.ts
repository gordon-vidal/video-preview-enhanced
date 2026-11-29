// The headless session's public contracts (ADR 0005). No DOM lib: platform types the core needs are declared here
// as minimal structural interfaces, so a stray DOM reference is a compile error.
import type { ReadonlySignal } from '@preact/signals-core';
import type { SubtitleBackground } from './subtitles/SubtitleSettings';

// ---- platform-neutral primitives ---------------------------------------------------------------------------------

export type ClipId = string;

export interface Size {
  readonly w: number;
  readonly h: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The part of `AbortSignal` the core reads. */
export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', listener: () => void): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

/** The part of a DOM `EventTarget` an input adapter attaches to. */
export interface EventTargetLike {
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
}

export type TimerHandle = { readonly __brand: 'TimerHandle' };

/** Time and timers, injected so Node tests run the session on a virtual clock. */
export interface IScheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

/** A decoded picture the core only passes along (an ImageBitmap, a canvas, a test stub). */
export type OpaqueImage = { readonly __brand: 'OpaqueImage' };

/** Where a view asks the engine to draw a tile (a canvas or GPU surface owned by the view layer). */
export type RenderSurface = { readonly __brand: 'RenderSurface' };

// ---- domain values -----------------------------------------------------------------------------------------------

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

/**
 * A clip as the host or page first knows it: the id, perhaps a name. Numbers not given (or 0) are unknown until the
 * decoder reports them with a `clipInfo` playback event.
 */
export type ClipInput = { readonly id: ClipId } & Partial<Omit<ClipInfo, 'id'>>;

export type LayoutMode = 'grid' | 'spotlight' | 'split';
/** The stage edge the Spotlight main tile sits on; the strip takes the opposite side. */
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

export interface TileOffset {
  readonly unit: OffsetUnit;
  /** Whole frames, or milliseconds to 1/1000. */
  readonly value: number;
}

export interface PlatformCapabilities {
  readonly folderRail: boolean;
  readonly nativeFfmpeg: boolean;
  readonly liveTranscode: boolean;
  readonly focusMode: boolean;
  readonly clipboard: boolean;
  readonly maxVideos: number;
}

/** Preferences shared by every viewer, persisted through `IPlatformHost.storage`. */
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

// ---- view models -------------------------------------------------------------------------------------------------

export interface AbMarkView {
  readonly frame: number;
  readonly time: number;
}

export interface AbRangeView {
  readonly a: AbMarkView | null;
  readonly b: AbMarkView | null;
  /** Both ends set: the loop range and the export range exist. */
  readonly isRange: boolean;
  /**
   * Where the end of the file sends playback back to: a looping range's start, or A alone before the end. null: the
   * marks do not loop (B alone on frame 0, A on the last frame), and the end is Loop's, Autoplay's or a stop.
   */
  readonly endTarget: number | null;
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
  /** Tiles whose wait passed the loading delay (a spinner shows). */
  readonly loading: readonly ClipId[];
  readonly ab: AbRangeView;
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
  /** The tile's details card is open. */
  readonly statsOpen: boolean;
  /** The tile's remove button asks "Remove?" (one tile at a time). */
  readonly removeConfirm: boolean;
}

/** The shared picture view as it is kept: mode, zoom and the picture point (0..1) at the middle of the area. */
export interface PictureTransform {
  readonly mode: PictureMode;
  readonly zoom: number;
  readonly cx: number;
  readonly cy: number;
}

export interface PictureView {
  readonly mode: PictureMode;
  readonly zoom: number;
  /** Picture point (0..1) at the middle of the area; one view for every tile (Compare lockstep). */
  readonly cx: number;
  readonly cy: number;
  readonly zoomed: boolean;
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
  /** The Spotlight main tile's share of the stage along the dock axis (HERO_MIN..HERO_MAX). */
  readonly heroRatio: number;
  /** Per-tile offset steppers are shown (Compare only). */
  readonly syncMode: boolean;
  readonly maxVideos: number;
  readonly canAdd: boolean;
  readonly picture: PictureView;
}

export interface NoticeView extends NoticeSpec {}

export interface ToastView {
  readonly id: number;
  readonly text: string;
  /** How long it stays. */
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
  readonly focusMode: boolean;
  readonly copy: boolean;
  readonly subtitles: boolean;
  readonly inspector: boolean;
}

export interface ChromeView {
  readonly panel: { readonly id: PanelId; readonly subpage: string | null } | null;
  readonly overlay: OverlayId | null;
  /** The notice on screen first, the queue behind it after (highest priority, then oldest). */
  readonly notices: readonly NoticeView[];
  readonly toast: ToastView | null;
  readonly rail: RailView;
  readonly capture: boolean;
  readonly focusMode: boolean;
  readonly transcode: TranscodeMode;
  readonly available: ChromeAvailability;
}

// ---- commands and events -----------------------------------------------------------------------------------------

export type TransportCommand =
  | { readonly type: 'play' }
  | { readonly type: 'pause' }
  | { readonly type: 'togglePlay' }
  | { readonly type: 'seekFrame'; readonly frame: number }
  | { readonly type: 'seekTime'; readonly seconds: number }
  | { readonly type: 'step'; readonly frames: number }
  | { readonly type: 'skip'; readonly seconds: number }
  | { readonly type: 'setRate'; readonly rate: number }
  /** The preset ladder (wheel over the speed button, < / >). */
  | { readonly type: 'stepRatePreset'; readonly direction: Direction }
  | { readonly type: 'setVolume'; readonly volume: number }
  | { readonly type: 'setMuted'; readonly muted: boolean }
  | { readonly type: 'toggleMute' }
  | { readonly type: 'unlockAudio' }
  | { readonly type: 'setOnEnd'; readonly mode: OnEndMode }
  | { readonly type: 'toggleLoop' };

export type AbCommand =
  /** A / B keys: toggles that end at the current frame. */
  | { readonly type: 'toggleAbMark'; readonly end: AbEnd }
  /**
   * The menu's "Set Loop Start / End" (at the current frame), or a dragged pin released on `frame` (no toast): sets
   * anew, never clears.
   */
  | { readonly type: 'setAbMark'; readonly end: AbEnd; readonly frame?: number }
  | { readonly type: 'clearAb' };

export type CompareCommand =
  | { readonly type: 'addClip'; readonly clip: ClipInput }
  | { readonly type: 'removeClip'; readonly clipId: ClipId }
  | { readonly type: 'replaceClip'; readonly oldId: ClipId; readonly clip: ClipInput }
  /** Asks the host for a video to put in this tile's slot (tile menu "Replace video…"). */
  | { readonly type: 'pickReplacement'; readonly clipId: ClipId }
  | { readonly type: 'moveTile'; readonly from: number; readonly to: number }
  | { readonly type: 'swapSides' }
  | { readonly type: 'setLayout'; readonly layout: LayoutMode }
  /** Split with exactly two videos, back to Grid from Split. */
  | { readonly type: 'toggleSplit' }
  | { readonly type: 'setDock'; readonly dock: DockSide }
  | { readonly type: 'setHeroRatio'; readonly ratio: number }
  | { readonly type: 'toggleEnlarge'; readonly clipId: ClipId }
  | { readonly type: 'setClock'; readonly clipId: ClipId }
  | { readonly type: 'setSound'; readonly clipId: ClipId }
  | { readonly type: 'setOffset'; readonly clipId: ClipId; readonly offset: TileOffset }
  | { readonly type: 'nudgeOffset'; readonly clipId: ClipId; readonly direction: Direction }
  | { readonly type: 'resetOffset'; readonly clipId: ClipId }
  /** Shows the offset in another unit, keeping the moment it stands for. */
  | { readonly type: 'setOffsetUnit'; readonly clipId: ClipId; readonly unit: OffsetUnit }
  | { readonly type: 'toggleSyncMode' }
  | { readonly type: 'toggleTileStats'; readonly clipId: ClipId }
  /** null disarms. */
  | { readonly type: 'setRemoveConfirm'; readonly clipId: ClipId | null }
  | { readonly type: 'setSplit'; readonly ratio: number }
  | { readonly type: 'leaveCompare'; readonly keepId?: ClipId }
  | { readonly type: 'pickVideo' };

export type PictureCommand =
  /** The picture area, and device pixels per CSS pixel (100 % shows one video pixel per device pixel). */
  /**
   * `source`: the picture measured there, when it is not the clock's (a gesture over another Compare tile: its own
   * video in its own area). Without it the clock clip.
   */
  | { readonly type: 'setViewport'; readonly size: Size; readonly dpr?: number; readonly source?: Size }
  /** Another view, as saved with a tab: clamped to the geometry. */
  | { readonly type: 'setPictureView'; readonly view: PictureTransform }
  | { readonly type: 'cyclePicture' }
  | { readonly type: 'setPicture'; readonly mode: PictureMode }
  /** Ctrl+wheel / zoom keys: multiply the zoom keeping the picture point under `at` (default: the middle). */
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
  | { readonly type: 'noticeAction'; readonly id: string; readonly actionId: string }
  /** A short message of the page's own (a copy, a key's feedback); a new one replaces the one shown. */
  | { readonly type: 'showToast'; readonly text: string; readonly ms?: number }
  | { readonly type: 'dismissToast' }
  | { readonly type: 'toggleRail' }
  | { readonly type: 'setRailWidth'; readonly width: number }
  | { readonly type: 'setRailColumns'; readonly columns: number }
  | { readonly type: 'setRailLayout'; readonly layout: RailLayout }
  | { readonly type: 'nextInFolder'; readonly direction: Direction }
  | { readonly type: 'toggleCapture' }
  | { readonly type: 'toggleFocusMode' }
  | { readonly type: 'setTranscodeMode'; readonly mode: TranscodeMode }
  | { readonly type: 'setupFfmpeg' }
  | { readonly type: 'copyText'; readonly text: string }
  | { readonly type: 'escape' };

export type SessionCommand = TransportCommand | AbCommand | CompareCommand | PictureCommand | ChromeCommand;
export type SessionCommandType = SessionCommand['type'];

/** Session -> host. */
export type HostCommand =
  | { readonly type: 'ready' }
  | { readonly type: 'tiles'; readonly tiles: readonly ClipId[]; readonly current: ClipId | null }
  | { readonly type: 'pickVideo'; readonly exclude: readonly ClipId[] }
  /** The tiles were reordered (drag, move, Swap). */
  | { readonly type: 'tileOrder'; readonly order: readonly ClipId[]; readonly current: ClipId | null }
  | { readonly type: 'replaceVideo'; readonly oldId: ClipId; readonly exclude: readonly ClipId[] }
  | { readonly type: 'capture'; readonly on: boolean }
  /** `t`: the clock's time in seconds when leaving, where the kept video goes on. */
  | { readonly type: 'leaveCompare'; readonly keepId: ClipId; readonly t: number }
  | { readonly type: 'neighbour'; readonly direction: Direction; readonly auto: boolean }
  | { readonly type: 'focusMode'; readonly active: boolean }
  | { readonly type: 'transcodePref'; readonly mode: TranscodeMode }
  | { readonly type: 'setupFfmpeg' }
  | { readonly type: 'copyText'; readonly text: string }
  | { readonly type: 'noticeAction'; readonly noticeId: string; readonly actionId: string }
  | { readonly type: 'position'; readonly clipId: ClipId; readonly seconds: number; readonly duration: number };

/** Host -> session. */
export type HostEvent =
  | {
    readonly type: 'sessionState'; readonly clips: readonly ClipInput[]; readonly order: readonly ClipId[];
    readonly capture: boolean; readonly maxVideos: number;
  }
  | { readonly type: 'openVideo'; readonly clip: ClipInput; readonly compare: boolean }
  | { readonly type: 'replaceTile'; readonly oldId: ClipId; readonly clip: ClipInput; readonly autoPlay: boolean }
  | { readonly type: 'removeVideo'; readonly clipId: ClipId }
  | { readonly type: 'capture'; readonly on: boolean }
  | { readonly type: 'toast'; readonly text: string; readonly ms?: number }
  | { readonly type: 'notice'; readonly notice: NoticeSpec }
  | { readonly type: 'hideNotice'; readonly id: string }
  | { readonly type: 'focusMode'; readonly active: boolean }
  | { readonly type: 'goto'; readonly clipId?: ClipId; readonly frame: number }
  | { readonly type: 'prefs'; readonly prefs: Partial<SessionPrefs> };

/** Engine -> session. */
export type PlaybackEvent =
  | { readonly type: 'audioBlocked'; readonly clipId: ClipId; readonly blocked: boolean }
  | { readonly type: 'frame'; readonly clipId: ClipId; readonly frame: number }
  | { readonly type: 'ended'; readonly clipId: ClipId; readonly natural: boolean }
  | { readonly type: 'waiting'; readonly clipIds: readonly ClipId[] }
  /** What the decoder learnt: known fields fill in or correct the clip; unknown ones (absent, 0) keep what was known. */
  | { readonly type: 'clipInfo'; readonly clip: ClipInput }
  | { readonly type: 'error'; readonly clipId: ClipId; readonly message: string };

// ---- ports -------------------------------------------------------------------------------------------------------

export interface ISessionController {
  readonly transport: ReadonlySignal<TransportView>;
  readonly layout: ReadonlySignal<LayoutView>;
  readonly chrome: ReadonlySignal<ChromeView>;
  readonly capabilities: Readonly<PlatformCapabilities>;
  execute(command: SessionCommand): void;
  handleHostEvent(event: HostEvent): void;
  handlePlaybackEvent(event: PlaybackEvent): void;
  dispose(): void;
}

/** What every tile plays now: the clock's position mapped through each tile's offset. */
export interface PlaybackPlan {
  readonly playing: boolean;
  readonly rate: number;
  /** The decoder starts over by itself (Loop with no looping A-B range). */
  readonly loop: boolean;
  readonly clockId: ClipId | null;
  /** Counts discontinuous seeks: the engine moves to `frame` only when this changed since its last plan. */
  readonly seekId: number;
  /** The clock frame of the last seek (or of the plan's start); the engine's own playback runs on from it. */
  readonly frame: number;
  readonly tiles: readonly { readonly clipId: ClipId; readonly offset: TileOffset }[];
}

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
  cueAt(clipId: ClipId, seconds: number): string | null;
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
  /** Resolves with the frame actually shown, or null when superseded. */
  showFrame(clipId: ClipId, frame: number, signal?: AbortSignalLike): Promise<number | null>;
  setPlayback(plan: PlaybackPlan): void;
  setAudioRouting(routing: AudioRouting): void;
  renderTile(surface: RenderSurface, clipId: ClipId, spec: TileRenderSpec): void;
  readonly thumbnails: IThumbnailProvider | null;
  readonly inspector: IFrameInspector | null;
  readonly subtitles: ISubtitleProvider | null;
  readonly transcode: ITranscodeController | null;
}

export type StoredValue = string | number | boolean | null | readonly StoredValue[] | { readonly [key: string]: StoredValue };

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
}
