import { FALLBACK_FPS } from './frameRate';

declare const timelineSecBrand: unique symbol;
declare const clockFrameBrand: unique symbol;
declare const tileFrameBrand: unique symbol;

export type TimelineSec = number & { readonly [timelineSecBrand]: true };
export type ClockFrame = number & { readonly [clockFrameBrand]: true };
export type TileFrame = number & { readonly [tileFrameBrand]: true };

export const timelineSec = (sec: number): TimelineSec => sec as TimelineSec;
export const clockFrame = (frame: number): ClockFrame => frame as ClockFrame;
export const tileFrame = (frame: number): TileFrame => frame as TileFrame;

export interface Timing {
  startT?: number;
  duration?: number | null;
  fps: number;
  frames?: number | null;
  frameTimes?: readonly number[];
  keyframes?: readonly number[];
}

export interface Presentation {
  lead: number;
  followerNudge: number;
}

export const presentation: Readonly<Presentation> = Object.freeze({ lead: 0.25, followerNudge: 0.25 });

export function frameNumberRate(fps: number, sourceFps = 0): number {
  const rate = fps || FALLBACK_FPS;
  return sourceFps > 0 && Math.abs(sourceFps - rate) < rate * 0.005 ? sourceFps : rate;
}

export function frameAt(
  t: number,
  timing: Timing,
  {
    rounding = 'decoder',
  }: {
    rounding?: 'decoder' | 'plain';
  } = {},
): number {
  // Both the start PTS and the picture PTS can be rounded to milliseconds.
  const slack = rounding === 'decoder' ? Math.min(timing.fps * 1e-3, 0.125) : 0;
  const frame = Math.max(0, Math.floor((t - (timing.startT || 0)) * timing.fps + slack + 1e-6));
  return timing.frames != null && (rounding === 'plain' || timing.frames > 0)
    ? Math.max(0, Math.min(timing.frames - 1, frame))
    : frame;
}

export function timeOfFrame(i: number, timing: Timing): number {
  return (timing.startT || 0) + (Math.max(0, i) + 0.5) / timing.fps;
}

function presentedFrame(position: number, pres: Presentation): number {
  const lead = pres.lead + pres.followerNudge;
  // Compare rounds the six-decimal frame position before adding its half-frame lead.
  const frame = Math.floor(Number(position.toFixed(6)) + lead);
  return frame === 0 ? 0 : frame;
}

export function shownFrameAt(mediaT: number, timing: Timing, pres: Presentation, { follower = false } = {}): number {
  const position = (mediaT - (timing.startT || 0)) * timing.fps;
  return follower ? presentedFrame(position, pres) : Math.floor(position + pres.lead);
}

interface Picture {
  t: number;
  spilling?: boolean;
}

/**
 * The latest picture time a clock at `mediaNow` puts on screen. Playing or resting, a picture is due a nominal lead
 * early; a paused exact step rests on its picture's own time, where that lead would pass on to the next picture of a
 * dense VFR run. The draw (dueIndex) and the decoder's "a picture is still owed" (media/engine.js settled) share it:
 * a rule of their own each left a picture the draw never takes owed for ever.
 */
export function presentationHorizon(
  mediaNow: number,
  pres: Presentation,
  opts: { fps: number; exactStep?: boolean },
): number {
  return opts.exactStep ? mediaNow : mediaNow + pres.lead / (opts.fps || FALLBACK_FPS);
}

export function dueIndex(
  queue: readonly Picture[],
  mediaNow: number,
  pres: Presentation,
  opts: {
    fps: number;
    limit?: number;
    exactStep?: boolean;
    everyFrame?: boolean;
  },
): number {
  const due = presentationHorizon(mediaNow, pres, opts);
  const threshold = Math.min(due, opts.limit ?? Infinity);
  const newest = !opts.everyFrame || (queue[queue.length - 1]?.t ?? -Infinity) > due;
  let index = -1;
  for (const picture of queue) {
    if (!(picture.t <= threshold) || picture.spilling) break;
    index++;
    if (!newest) break;
  }
  return index;
}

/**
 * The time the engine gives picture `count` of a decode that starts at `base`, in a stream without presentation
 * times. Counted on the frame grid whenever `base` is on it, so a picture gets the same number whichever keyframe its
 * decode started at: `base + count / fps` differs in its last bit between two bases, and a decoder's own times are
 * compared exactly.
 */
export function countedTime(base: number, count: number, fps: number): number {
  const rate = fps || FALLBACK_FPS;
  const slot = Math.round(base * rate);
  return Math.abs(base * rate - slot) < 1e-6 ? (slot + count) / rate : base + count / rate;
}

export function measureRate(pts: readonly number[]): { fps: number; frames: number } | undefined {
  const sorted = [...pts].sort((x, y) => x - y);
  const deltas = [];
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1];
    const b = sorted[i];
    if (a === undefined || b === undefined) continue;
    const delta = b - a;
    if (delta > 1e-4) deltas.push(delta);
  }
  deltas.sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (median === undefined || first === undefined || last === undefined) return undefined;
  const span = last - first;
  if (!(median > 0 && span > 0)) return undefined;
  // Dividing by the whole span smooths rounded PTS.
  const periods = deltas.reduce((n, delta) => n + Math.max(1, Math.round(delta / median)), 0);
  return { fps: periods / span, frames: periods + 1 };
}

export function snapRate(fps: number): number {
  const first = 24000 / 1001;
  const common = [first, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60, 120];
  const near = common.reduce((best, c) => (Math.abs(c - fps) < Math.abs(best - fps) ? c : best), first);
  return Math.abs(near - fps) / near < 0.005 ? near : Math.round(fps * 1000) / 1000;
}

/** `frames` is 0 (unknown) without a duration: one frame is a length the bar shows as known. */
export function rateAndCount(fps: number, duration?: number | null): { fps: number; frames: number } {
  const rate = snapRate(fps);
  return { fps: rate, frames: Number(duration) > 0 ? Math.max(1, Math.round(Number(duration) * rate)) : 0 };
}

type Offset = number | { unit?: string; v?: number } | null | undefined;

export function offsetFrames(offset: Offset, fps: number): number {
  if (typeof offset === 'number') return Number.isFinite(offset) ? offset : 0;
  const v = Number(offset?.v) || 0;
  return offset?.unit === 'ms' ? (v / 1000) * fps : v;
}

export function offsetSeconds(offset: Offset, fps: number): number {
  if (typeof offset === 'object' && offset?.unit === 'ms') return (Number(offset.v) || 0) / 1000;
  return fps > 0 ? offsetFrames(offset, fps) / fps : 0;
}

function sameRate(clock: number, tile: number): boolean {
  return !(clock > 0) || !Number.isFinite(clock) || !(tile > 0) || Math.abs(clock - tile) < 1e-9;
}

export function clockFrameInTile(clockFrame: number, tileFps: number, clockFps: number): number {
  const f = Number(clockFrame) || 0;
  return sameRate(clockFps, tileFps) ? f : (f / clockFps) * tileFps;
}

export function clockToTile(clockFrame: number, clock: Timing, tile: Timing, offset: Offset, pres: Presentation) {
  const position = clockFrameInTile(clockFrame, tile.fps, clock.fps) + offsetFrames(offset, tile.fps);
  const frame = presentedFrame(position, pres);
  return { frame, outOfRange: frame < 0 || (tile.frames != null && frame >= tile.frames) };
}

export function tileToClock(
  tileFrame: number,
  tile: Timing,
  clock: Timing,
  offset: Offset,
  pres: Presentation,
): number {
  const target = Math.round(Number(tileFrame) || 0);
  const ratio = sameRate(clock.fps, tile.fps) ? 1 : tile.fps / clock.fps;
  const estimate = (target - offsetFrames(offset, tile.fps)) / ratio;
  const fallback = Math.floor(estimate);
  const lead = pres.lead + pres.followerNudge;
  let lo = Math.floor(estimate - lead / ratio) - 1;
  let hi = Math.ceil(estimate + (1 - lead) / ratio) + 1;
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi)) return fallback;
  // Choose the latest clock frame at or below the target, including when a fast tile skips it.
  while (lo < hi) {
    const mid = hi - Math.floor((hi - lo) / 2);
    if (clockToTile(mid, clock, tile, offset, pres).frame <= target) lo = mid;
    else hi = mid - 1;
  }
  return clockToTile(lo, clock, tile, offset, pres).frame <= target ? lo : fallback;
}

export function landingRelation(
  target: number,
  t: number,
  timing: Timing,
  {
    playing,
    playbackFps = timing.fps,
  }: {
    playing: boolean;
    playbackFps?: number;
  },
): number {
  if (!playing) return frameAt(t, timing) - frameAt(target, timing);
  const period = 1 / (playbackFps || FALLBACK_FPS);
  return t < target - 0.75 * period ? -1 : t > target + 0.25 * period ? 1 : 0;
}

export function landing<T extends Picture>(
  target: number,
  pictures: readonly T[],
  timing: Timing,
  opts: {
    playing: boolean;
    forward?: boolean;
    playbackFps?: number;
  },
): T | null {
  let previous: T | null = null;
  for (const picture of pictures) {
    const relation = landingRelation(target, picture.t, timing, opts);
    if (relation >= 0) return relation > 0 && previous && (opts.playing || !opts.forward) ? previous : picture;
    previous = picture;
  }
  return null;
}

export function clockFrameToSec(frame: ClockFrame, clockFps: number): TimelineSec {
  return timelineSec(clockFps > 0 ? frame / clockFps : 0);
}

export function secToClockFrame(sec: TimelineSec, clockFps: number): ClockFrame {
  return clockFrame(clockFps > 0 ? Math.max(0, Math.round(sec * clockFps)) : 0);
}

export function tileFrameToSec(frame: TileFrame, tileFps: number, offset: Offset = null): TimelineSec {
  return timelineSec(tileFps > 0 ? frame / tileFps - offsetSeconds(offset, tileFps) : 0);
}

export function secToTileFrame(
  sec: TimelineSec,
  tile: Timing,
  offset: Offset = null,
  pres: Presentation = presentation,
): { readonly frame: TileFrame; readonly outOfRange: boolean } {
  const position = sec * tile.fps + offsetFrames(offset, tile.fps);
  const frame = presentedFrame(position, pres);
  return { frame: tileFrame(frame), outOfRange: frame < 0 || (tile.frames != null && frame >= tile.frames) };
}

export interface TimelineLoop {
  /** [start, end) */
  readonly start: TimelineSec;
  readonly end: TimelineSec;
}

export interface TimelineClipRange {
  readonly timing: Timing;
  readonly offset?: Offset;
  readonly pres?: Presentation;
}

export interface TimelinePrediction {
  readonly sec: TimelineSec;
  readonly wraps: number;
  readonly clamped: boolean;
  readonly tileFrame: TileFrame | null;
}

export function predictTimeline(
  nowSec: TimelineSec,
  deltaSec: TimelineSec,
  opts: {
    readonly durationSec: TimelineSec;
    readonly loop?: TimelineLoop | null;
    readonly tile?: TimelineClipRange;
  },
): TimelinePrediction {
  let sec: TimelineSec;
  let wraps = 0;
  let clamped = false;
  const loop = opts.loop ?? null;
  if (deltaSec <= 0) {
    sec = nowSec;
  } else if (loop && loop.end > loop.start) {
    const span = loop.end - loop.start;
    if (nowSec < loop.end) {
      const raw = nowSec + deltaSec;
      if (raw < loop.end) {
        sec = timelineSec(raw);
      } else {
        const over = raw - loop.start;
        wraps = Math.floor(over / span);
        sec = timelineSec(loop.start + (over - wraps * span));
      }
    } else {
      wraps = 1 + Math.floor(deltaSec / span);
      sec = timelineSec(loop.start + (deltaSec % span));
    }
  } else {
    const raw = nowSec + deltaSec;
    if (opts.durationSec > 0 && raw >= opts.durationSec) {
      sec = opts.durationSec;
      clamped = true;
    } else {
      sec = timelineSec(raw);
    }
  }
  let mapped: TileFrame | null = null;
  if (opts.tile) {
    const r = secToTileFrame(sec, opts.tile.timing, opts.tile.offset ?? null, opts.tile.pres ?? presentation);
    mapped = r.outOfRange ? null : r.frame;
  }
  return { sec, wraps, clamped, tileFrame: mapped };
}

export interface LandingPicture {
  t: number;
  gen?: number;
}

export interface LandingContext {
  target: number;
  gen: number;
  playing: boolean;
  timing: Timing;
  playbackFps?: number;
  land?: number;
  holding: boolean;
}

export type LandingDecision =
  | { kind: 'drop' }
  | { kind: 'wait' }
  | { kind: 'show'; picture: 'this' | 'held'; clockTo?: number };

export function landingDecision(ctx: LandingContext, p: LandingPicture): LandingDecision {
  if (p.gen !== undefined && p.gen !== ctx.gen) return { kind: 'drop' };
  const relation = landingRelation(ctx.target, p.t, ctx.timing, { playing: ctx.playing, playbackFps: ctx.playbackFps });
  if (relation < 0) return { kind: 'wait' };
  if (ctx.holding && relation > 0 && !((ctx.land || 0) > 0 && !ctx.playing)) return { kind: 'show', picture: 'held' };
  // Paused, show a picture past the target: tick never draws a frame more than a quarter frame ahead of the target.
  const f = 1 / ((ctx.playbackFps ?? ctx.timing.fps) || FALLBACK_FPS);
  return !ctx.playing && p.t > ctx.target + 0.25 * f
    ? { kind: 'show', picture: 'this', clockTo: p.t }
    : { kind: 'show', picture: 'this' };
}

export interface PreviewState {
  readonly gen: number;
  readonly playing: boolean;
  readonly seekTarget: number | null;
  readonly fps: number;
  readonly shownCount?: number;
  /** The last quick picture shown: its seek generation and the full-picture count it was shown at. */
  readonly quickStats?: { readonly last?: { readonly t: number; readonly gen: number; readonly shownCount: number } };
}

/** A quick picture of the pending seek's own target is on stage and no full picture has replaced it. */
export function previewReady(s: PreviewState): boolean {
  const q = s.quickStats?.last;
  return (
    !!q &&
    q.gen === s.gen &&
    q.shownCount === (s.shownCount || 0) &&
    !s.playing &&
    s.seekTarget !== null &&
    Math.abs(q.t - s.seekTarget) < 0.5 / (s.fps || FALLBACK_FPS)
  );
}

export function seekStart(t: number, { picture }: { picture: boolean }) {
  return { seekTarget: picture ? t : null, seekLand: 0, seekGoal: null, shownStale: true, pauseT: t, runFromT: t };
}
