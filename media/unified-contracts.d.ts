import type { SlowNoticeRequest } from './session/NoticeCenter';
import type { TileMessage } from './session/contracts';
import type { HostToPage, HostToPageType } from './wire/hostToPage';
import type { PageToHost, PageToHostType } from './wire/pageToHost';

// Declarations only, never loaded at runtime: modules name these types in JSDoc; `npm run typecheck` checks them.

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

/** As the page posts it (src/unified-session.js onMessage reads it with the media/wire/pageToHost.ts schemas). */
export type PageToHostMessage = PageToHost;
/** As src/ posts it; each page reader reads it with the media/wire/hostToPage.ts schemas. */
export type HostToPageMessage = HostToPage;
export type { HostToPageType, PageToHostType };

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
