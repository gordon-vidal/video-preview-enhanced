export interface SeekBarTimeline {
  readonly frames?: number;
  readonly fps?: number;
  readonly duration?: number;
}

export interface SeekBarRect {
  readonly left: number;
  readonly width: number;
}

export interface SeekPoint {
  readonly fraction: number;
  readonly frame: number | undefined;
  readonly time: number;
  readonly px: number;
  readonly width: number;
  readonly percent: number;
}

export interface SeekBarMapperOptions {
  readonly defaultFps?: number;
  readonly tipEdgePx?: number;
}

const clamp = (value: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, value));
const clamp01 = (value: number): number => (Number.isFinite(value) ? clamp(value, 0, 1) : 0);

/**
 * Single authoritative pointer <-> frame/time mapping for the seek bar: used by the hover tip,
 * thumbnail preview requests, pointer clicks/drags, keyboard values, and A-B pins so what the
 * preview shows is always what a commit lands on.
 */
export class SeekBarMapper {
  private readonly defaultFps: number;
  private readonly tipEdgePx: number;

  constructor(options: SeekBarMapperOptions = {}) {
    this.defaultFps = Number.isFinite(options.defaultFps) && (options.defaultFps as number) > 0
      ? (options.defaultFps as number) : 24;
    this.tipEdgePx = Number.isFinite(options.tipEdgePx) && (options.tipEdgePx as number) >= 0
      ? (options.tipEdgePx as number) : 30;
  }

  fractionFromClientX(clientX: number, rect: SeekBarRect): number {
    if (!Number.isFinite(rect.width) || rect.width <= 0) return 0;
    return clamp01((clientX - rect.left) / rect.width);
  }

  fromFraction(fraction: number, timeline: SeekBarTimeline, width = 0): SeekPoint | null {
    const n = this.frameCount(timeline);
    const dur = this.durationOf(timeline);
    if (!n && !dur) return null;
    const f = clamp01(fraction);
    const w = this.widthOf(width);
    const maxFrame = n > 0 ? n - 1 : 0;
    const fps = this.fpsOf(timeline);
    const frame = n > 0 ? Math.round(f * maxFrame) : undefined;
    const time = frame !== undefined ? frame / fps : f * dur;
    const percent = frame !== undefined ? (maxFrame > 0 ? (frame / maxFrame) * 100 : 0) : f * 100;
    return { fraction: f, frame, time, px: f * w, width: w, percent };
  }

  fromClientX(clientX: number, rect: SeekBarRect, timeline: SeekBarTimeline): SeekPoint | null {
    return this.fromFraction(this.fractionFromClientX(clientX, rect), timeline, rect.width);
  }

  fromFrame(frame: number, timeline: SeekBarTimeline, width = 0): SeekPoint | null {
    const n = this.frameCount(timeline);
    if (!n) return this.fromFraction(0, timeline, width);
    const maxFrame = n - 1;
    const clamped = Number.isFinite(frame) ? clamp(Math.round(frame), 0, maxFrame) : 0;
    const fraction = maxFrame > 0 ? clamped / maxFrame : 0;
    const w = this.widthOf(width);
    return {
      fraction,
      frame: clamped,
      time: clamped / this.fpsOf(timeline),
      px: fraction * w,
      width: w,
      percent: fraction * 100,
    };
  }

  fromValue(value: number | string, timeline: SeekBarTimeline, width = 0): SeekPoint | null {
    return this.fromFrame(Number(value), timeline, width);
  }

  clampTipX(px: number, width: number, edge = this.tipEdgePx): number {
    const w = this.widthOf(width);
    return clamp(Number.isFinite(px) ? px : 0, edge, Math.max(edge, w - edge));
  }

  private frameCount(timeline: SeekBarTimeline): number {
    return Number.isFinite(timeline.frames) ? Math.max(0, Math.floor(timeline.frames as number)) : 0;
  }

  private durationOf(timeline: SeekBarTimeline): number {
    return Number.isFinite(timeline.duration) && (timeline.duration as number) > 0 ? (timeline.duration as number) : 0;
  }

  private fpsOf(timeline: SeekBarTimeline): number {
    return Number.isFinite(timeline.fps) && (timeline.fps as number) > 0 ? (timeline.fps as number) : this.defaultFps;
  }

  private widthOf(width: number): number {
    return Number.isFinite(width) && width > 0 ? width : 0;
  }
}
