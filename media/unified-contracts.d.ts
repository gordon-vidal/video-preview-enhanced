import type { SlowNoticeRequest } from './session/NoticeCenter';
import type { TileMessage } from './session/contracts';

// Declarations only, never loaded at runtime: modules name these types in JSDoc; `npm run typecheck` checks them.
// PageToHostMessage: page -> src/unified-session.js. HostToPageMessage: src/unified-session.js (and its owner) -> page.

export interface ClipSpec {
  id: string;
  name?: string;
  fps?: number;
  frames?: number;
  duration?: number;
  width?: number;
  height?: number;
  hasAudio?: boolean;
  codec?: string;
  size?: number;
  [extra: string]: unknown;
}

/** Every number filled in, with fallbacks until the decoder learns the real one. */
export interface ClipMeta {
  id: string;
  name: string;
  fps: number;
  frames: number;
  duration: number;
  width: number;
  height: number;
  hasAudio: boolean;
  codec: string;
  size: number;
  color?: string;
}

/** Never carries the clip's path or URI; the page reads blocks by `clipId`. */
export interface ClipDescriptor {
  clipId: string;
  label: string;
  name: string;
  /** File size in bytes (0: unknown). */
  size: number;
  duration: number;
  fps: number;
  frames: number;
  width: number;
  height: number;
  rotation: number;
  hasAudio: boolean;
  /** Decoded by native ffmpeg on the host ('nd' messages), not in the page. */
  native: boolean;
  codec: string;
  kind: string;
}

/** A tile's offset against the clock: frames (a number) or `{ unit: 'frames' | 'seconds', v }`. */
export type OffsetSpec = number | { unit?: string; v?: number } | null | undefined;

/** CSS pixels, inside its cell. */
export interface PictureRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PixelSample {
  r: number;
  g: number;
  b: number;
  a?: number;
  text: string;
  [extra: string]: unknown;
}

export interface ShownFrame {
  /** The clip's own frame for a clock frame, or null outside the clip. */
  frame: number | null;
  outOfRange: boolean;
}

export interface ClipFacts {
  title: string;
  sub: string;
  rows: string[][];
}

export interface DrawOptions {
  width?: number;
  height?: number;
  splitClipRatio?: number | null;
  splitClipX?: number | null;
  picMode?: string;
  zoom?: number;
  panX?: number;
  panY?: number;
}

/** adapter_contract_test.js holds both implementations to the required members; hooks marked ? may be absent. */
export interface EngineAdapter {
  unlockAudio?(): void;
  /** The clips known now (registerClip / unregisterClip change it in place). */
  readonly clips: ReadonlyArray<ClipSpec>;
  getClip(id: string): ClipMeta | null;
  naturalSize(id: string): { width: number; height: number };
  hasAudio(id: string): boolean;
  facts(id: string): ClipFacts;
  shownFrame(clipId: string, clockFrame: number, offset?: OffsetSpec, clockFps?: number): ShownFrame;
  /** shownFrame's inverse for the clock tile: the shared clock frame its decoder's frame stands for (optional). */
  clockFrameFromDecoder?(clipId: string, decoderFrame: number, offset?: OffsetSpec, clockFps?: number): number;
  /** Shows a frame of the clip's decoder; resolves with the frame shown, or null (aborted, unknown clip). */
  showFrame(clipId: string, frame: number, opts?: { signal?: AbortSignal | null }): Promise<number | null>;
  pictureRect(
    clipId: string, cellW: number, cellH: number, picMode?: string, zoom?: number, panX?: number, panY?: number,
  ): PictureRect;
  draw(canvas: any, clipId: string, frame: number, opts?: DrawOptions): void;
  /** `cb`: a function taking `{ clipId, seconds, frame, width, height, picture? }`, or a canvas to draw into. */
  thumbnail(clipId: string, seconds: number, cb: any, scrubbing?: boolean): void;
  thumbnailLeave(immediate?: boolean): void;
  /** A still of the clip: PNG bytes in `{ data }` (or a promise of it), null when there is none. */
  snapshot(clipId: string, frame?: number): any;
  setSoundSource(clipId: string | null): void;
  setVolume(volume: number, muted: boolean): void;
  /** A clip opened after boot (or a known one updated). */
  registerClip(clip: ClipSpec): unknown;
  /** Forget a closed clip; true when it was known. */
  unregisterClip(clipId: string): boolean;
  pixelAt(clipId: string, x: number, y: number): PixelSample | null;

  readPixels?(clipId: string, ...args: any[]): any;
  statsText?(clipId: string): string;
  packetIndex?(clipId: string): any;
  chapters?(clipId: string): any[];
  bufferedRanges?(clipId: string): any[];
  /** Demux this embedded stream for the subtitle session (null: none). */
  selectSubtitleStream?(clipId: string, trackId: number | string | null): void;
  subtitleFrame?(clipId: string): { seconds: number; gen?: number } | null;
  subtitlePicture?(): { left: number; top: number; width: number; height: number } | null;
  /** Read by the reduced-resolution notice and setContext. null: no such clip. */
  pictureInfo?(clipId: string): PictureInfo | null;
  /** The Live transcode the clip (else the first transcoded clip) plays through, or null when none does. */
  transcodeInfo?(clipId?: string): TranscodeInfo | null;
  /**
   * shownRel: time from the clip's first picture; markRel: the file's own timestamp (exact clip); synthetic: time is
   * only a slot count (native ffmpeg without timestamps, Live transcode). null before a picture shows.
   */
  markOf?(clipId: string): AbMarkInfo | null;
  /** null: no player, or the shown picture is exact already. */
  exactFrame?(clipId: string): Promise<ExactFrameResult | null>;
}

export interface PictureInfo {
  clipId?: string;
  /** Native ffmpeg scaled the picture down or reduced it to 8-bit. */
  nativeLossy?: boolean;
  /** Live transcode pixels (the host's spec, or a remote stream). */
  transcoded?: boolean;
  /** A URL / HLS clip, or a remote Live stream. */
  streaming?: boolean;
  video?: any;
  stream?: any;
  display?: any;
  quality?: any;
  [extra: string]: unknown;
}

export interface AbMarkInfo {
  shownRel: number;
  markRel: number;
  synthetic: boolean;
  fps: number;
}

export interface TranscodeInfo {
  clipId: string;
  lossy: boolean;
  transcode: any;
  stream: any;
  quality: any;
}

export type ExactFrameResult = { img: any; w: number; h: number; png?: any } | { error: string };

export interface RailPayload {
  op?: string;
  [field: string]: any;
}

export interface TileSizePayload {
  w: number;
  h: number;
  n?: number;
  cols?: number;
  rows?: number;
  layout?: string;
  zoom?: number;
  rate?: number;
  factor?: number;
  aspect?: number;
  actual?: boolean;
  /** Compare: each tile's own cell in device pixels. */
  tiles?: Array<{ clipId: string; w: number; h: number }>;
}

export interface PlaybackPrefs {
  volume?: number;
  rate?: number;
  timeMode?: number | string;
  stepSize?: string | null;
  muted?: boolean;
}

export interface RangePayload {
  [field: string]: any;
}

/** `page` / `boot` (the adapter's envelope) ride on every message. */
export type PageToHostMessage = PageEnvelope & (
  | { type: 'ready'; tile?: TileSizePayload; origin?: string; view?: { w: number; h: number } }
  | { type: 'tiles'; tabId?: string; tiles: string[]; current?: string | null; capture?: boolean }
  | { type: 'tileOrder'; order: string[]; current?: string | null }
  | { type: 'tileSize'; tile?: TileSizePayload; clipId?: string; w?: number; h?: number }
  | { type: 'capture'; on: boolean }
  | { type: 'pickVideo'; exclude?: string[]; t?: number }
  | { type: 'comparePick'; t?: number; exclude?: string[] }
  | { type: 'replaceVideo'; oldId?: string; clipId?: string; exclude?: string[] }
  | { type: 'leaveCompare'; keepId?: string; clipId?: string; t?: number }
  | ({ type: 'playbackPrefs'; prefs?: PlaybackPrefs } & PlaybackPrefs)
  | { type: 'copyText'; text: string }
  | { type: 'copyFrame'; clipId?: string; [field: string]: any }
  // A frame link to the clock's frame (1-based `frame`); without `frame` the host links the page's position.
  | { type: 'copyLink'; clipId?: string; key?: string; frame?: number; t?: number; id?: number }
  | { type: 'saveFrame'; frame?: number; data?: any; clipId?: string }
  // One frame of an A-B export (the answer to 'exportGrab'): its PNG, or why there is none.
  | {
    type: 'exportFrame'; clipId?: string; key?: string; id?: number; frame?: number; data?: any; error?: string;
    [field: string]: any;
  }
  | {
    type: 'exportRange' | 'clipRange' | 'ffmpegRange'; clipId?: string; key?: string; range?: RangePayload;
    [field: string]: any;
  }
  | { type: 'abQuery'; [field: string]: any }
  // The exact picture of a shown frame from the host's ffmpeg (answered by 'exactFrame' with the same reqId).
  | { type: 'grabExactFrame'; clipId?: string; key?: string; reqId?: number; t?: number; frame?: number }
  // The clip's position (`t` seconds, `d` its duration), kept for a reload in place.
  | { type: 'pos'; clipId?: string; key?: string; t: number; d?: number }
  | { type: 'loadSubs'; clipId?: string; key?: string }
  | { type: 'openSettings' | 'openUrl' | 'external'; clipId?: string; key?: string }
  | { type: 'fullscreen' }
  | { type: 'fullscreenAnswer'; answer: 'remember' | 'once' | 'cancel' }
  | { type: 'action'; id: string; [field: string]: any }
  // The slow-playback notice's choice ('every' frame or 'skip'), saved as the whenSlow setting.
  | { type: 'whenSlow'; value?: string }
  | { type: 'transcodePref'; mode?: string; maxBitrateMbps?: number }
  | { type: 'transcodeResolution'; clipId?: string; key?: string; height?: number; pick?: boolean }
  | { type: 'originalTile'; clipId?: string; key?: string }
  | { type: 'quality'; clipId?: string; key?: string; pick?: any }
  | { type: 'goto'; [field: string]: any }
  | { type: 'railAdopted'; id: number; ok: boolean }
  | ({ type: 'rail' } & RailPayload)
  | { type: 'neighbour'; d: number; auto?: boolean; rail?: any }
  | { type: 'readBlock'; clipId: string; key?: string; pos: number; len: number }
  // A frame player's pictures; each 'frame' reply carries the request's req back.
  | { type: 'frames'; clipId?: string; key?: string; indices: number[]; req?: number }
  | { type: 'thumb'; clipId: string; key?: string; id?: number; cancel?: boolean; [field: string]: any }
  | { type: 'nd'; clipId?: string; key?: string; m: any }
  | { type: 'log'; msg: string; clipId?: string; key?: string }
);

export interface PageEnvelope {
  page?: number;
  boot?: string;
}

/**
 * `reload`: the same file with another decoder (the page restarts the tile in place). `autoPlay`: play the new video
 * from frame 0; absent (a manual Next), play/pause stays as it was.
 */
export interface ReplaceTileMsg {
  type: 'replaceTile'; oldId: string; newId: string; label?: string; clip?: ClipDescriptor; reload?: boolean;
  autoPlay?: boolean;
}

export type HostToPageMessage = PageEnvelope & (
  | { type: 'fullscreen'; active: boolean }
  | { type: 'fullscreenConfirm'; pending: boolean }
  | {
    type: 'sessionState'; clips: ClipDescriptor[]; order: string[]; capture: boolean; maxVideos: number;
    /** What the first clip plays from: 'file', 'url' or 'sequence'. */
    sourceKind?: string;
    /** For the first page only: a frame link, the saved position and the rail carried over a reload. */
    goto?: GotoTarget;
    savedPos?: { t: number; d: number };
    railCarry?: any;
  }
  | { type: 'open'; clips?: ClipSpec[] }
  | {
    type: 'openVideo'; clipId: string; label?: string; clip?: ClipDescriptor;
    compare?: boolean; replace?: boolean; forceNewTab?: boolean;
  }
  | ReplaceTileMsg
  | { type: 'removeVideo'; clipId: string }
  | { type: 'capture'; on: boolean }
  | { type: 'toast'; text: string; ms?: number }
  | { type: 'setVisible'; visible: boolean; active?: boolean }
  | { type: 'playbackPrefs'; prefs: PlaybackPrefs }
  | { type: 'prefs'; prefs: Record<string, any> }
  // A frame link opened on this panel: the page seeks there, paused (`clipId`: the tile it names).
  | ({ type: 'goto'; clipId?: string } & GotoTarget)
  | { type: 'subs'; clipId?: string; key?: string; tracks: any[]; files?: any[]; select?: any; restore?: boolean }
  // `mb`: ffmpeg's download size.
  | { type: 'ffmpegState'; installed: boolean; offer: boolean; mb?: number }
  | { type: 'abQuery' | 'exportGrab' | 'exportEnd'; [field: string]: any }
  | { type: 'hideReducedResNotice' | 'hideSlowPlaybackNotice' }
  | { type: 'railHandoff'; id: number; rail: any; onEnd?: string; fromAutoNext?: boolean }
  | { type: 'railHandoffCancel'; id: number }
  | { type: 'status'; text: string }
  | { type: 'error'; message: string; hint?: string; action?: any }
  | { type: 'pauseForTest' }
  | ({ type: 'rail' } & RailPayload)
  | { type: 'block'; clipId?: string; key?: string; pos: number; data: Uint8Array; error?: string }
  | { type: 'nd'; clipId?: string; key?: string; m: any }
  | { type: 'ndv' | 'nda' | 'thumb' | 'exactFrame' | 'stream'; clipId?: string; key?: string; [field: string]: any }
  | { type: 'resize'; clipId?: string; key?: string; tiles?: Array<number | string> }
  | { type: 'frame'; clipId?: string; key?: string; index: number; data: any; req?: number }
  | { type: 'libav'; clipId?: string; key?: string; meta?: any }
  // The debug command (src/debug-cmd.js): read by media/debug-probe.js's own listener; the bench ones by no page part.
  | { type: 'debug'; action?: string; [field: string]: any }
  | { type: 'benchStart'; count: number; size: number }
  | { type: 'bench'; i: number; data: Uint8Array }
  | { type: 'benchFs'; mode: string; url?: string; count: number; size: number }
);

/** Where a frame link points: a frame (0-based) or a time in seconds; `mode` how it was written. */
export interface GotoTarget {
  mode?: string;
  frame?: number;
  t?: number;
}

export type PageToHostType = PageToHostMessage['type'];
export type HostToPageType = HostToPageMessage['type'];

export interface HostStorage {
  getState(): any;
  setState(state: any): void;
}

/** A production adapter may translate messages for an older host: `post` accepts any `{ type }` and never throws. */
export interface HostAdapter {
  post(msg: PageToHostMessage | { type: string; [field: string]: any }): void;
  connect(onHostMessage: (msg: HostToPageMessage) => void): void;
  dispose(): void;
  storage?: HostStorage;
}

export interface UnifiedControllerApi {
  onAudioBlocked(clipId: string, blocked: boolean): void;
  render(): void;
  /** A Compare tile message, decoded by the session's host route. */
  onTileMessage(msg: TileMessage): void;
  slowPlayback(request: SlowNoticeRequest): void;
  /** `clipId` is informational: the controller knows its clock tile. */
  onDecoderFrame(frame: number, clipId?: string): void;
  onDecoderEnded(info?: { natural?: boolean; stopped?: boolean }): void;
  syncClockMeta(): void;
  /** Called every animation frame while tiles are still busy on the frame asked for, then with []. */
  setLoading(clipIds: string[], now?: number): void;
  loading(): string[];
  /** Throws for an unknown name. */
  dispatch(name: string, ...args: any[]): any;
  actions(): string[];
  getState(): any;
  setState(next: any, kind?: 'presentation' | 'prefs'): void;
  getPrefs(): Record<string, any>;
  dispose(): void;
  /** The tile, input, tools and lifecycle controllers (null without their widget modules). */
  parts: Record<string, any>;
}
