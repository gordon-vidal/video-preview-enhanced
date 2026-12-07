/** What the store needs of a WebCodecs `VideoFrame` (and of test/engine/fake-webcodecs.ts). */
export interface FrameLike {
  readonly timestamp: number;
  /** null once closed. */
  readonly format: string | null;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly displayWidth: number;
  readonly displayHeight: number;
  clone(): FrameLike;
  close(): void;
}

/** A picture in memory: I420 planes in `data` (media/engine.js `yuv`). Test doubles may leave fields out. */
export interface YuvBacking {
  readonly width?: number;
  readonly height?: number;
  readonly data?: { readonly byteLength?: number; readonly buffer?: ArrayBufferLike };
}

/**
 * One decoded picture as media/engine.js passes it around. `prevT` is the picture just before it in an unbroken
 * decode run (proven adjacency): pictures link only through it, so a VFR gap or a dropped frame is never bridged.
 */
export interface StoredFrame {
  readonly t: number;
  readonly vf?: FrameLike | null;
  readonly yuv?: YuvBacking | null;
  readonly bytes?: number;
  readonly prevT?: number;
  /** The source's own size when the decoder scaled the picture (native ffmpeg, Live transcode). */
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
}

/** gpu: a VideoFrame waiting for its copy; copying: copyTo in flight (still showable); ram: planes in memory. */
export type FrameTier = 'gpu' | 'copying' | 'ram';

export interface FrameStorePolicy {
  /** VideoFrames the store may hold at once (decoders stall when their surfaces are all held). */
  readonly maxGpuFrames: number;
  /** GPU to memory copies in flight at once. */
  readonly copyConcurrency: number;
  /** Bytes the store may keep. */
  readonly budgetBytes: number;
  /** How much farther a picture behind the travel direction counts for eviction (1: both sides alike). */
  readonly trailWeight: number;
}

export interface FrameStoreStats {
  readonly frames: number;
  readonly bytes: number;
  readonly gpu: number;
  readonly copying: number;
  readonly ram: number;
  readonly copiesInFlight: number;
  /** Live VideoFrames the store holds (copies in flight and pictures evicted while copying included). */
  readonly handles: number;
  readonly budgetBytes: number;
  readonly evicted: number;
  readonly copyFailures: number;
  readonly invalidations: number;
}

export type TimerId = unknown;

/** media/playback/clock.ts's timers: the store never calls setTimeout itself. */
export interface TimerClock {
  setTimer(fn: () => void, ms: number): TimerId;
  clearTimer(id: TimerId): void;
}

/** Copies a VideoFrame's planes to memory; null when this frame cannot be copied (format, cropping, no spill). */
export type SpillCopyFn = (vf: FrameLike) => Promise<YuvBacking> | null;

/** Why every kept picture stops being valid at once. */
export type InvalidateReason = 'source' | 'params' | 'decoder';
