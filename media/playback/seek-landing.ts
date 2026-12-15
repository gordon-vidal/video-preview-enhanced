import { FALLBACK_FPS } from './frameRate';
import { landingRelation, type Timing } from './timeline';

export interface PictureInfo {
  t: number;
  gen?: number;
}

export interface LandingContext {
  target: number;
  gen: number;
  playing: boolean;
  timing: Timing;
  playbackFps?: number;
  /** A step forward: the picture `left` pictures after the one at `t`, by presentation time. */
  after?: { readonly t: number; readonly left: number } | null;
  before?: number | null;
  backCount?: number;
  holding: boolean;
}

export type LandingDecision =
  | { kind: 'drop' }
  | { kind: 'wait'; back?: boolean; past?: boolean }
  | { kind: 'show'; picture: 'this' | 'held' | 'back'; clockTo?: number };

export function landingDecision(ctx: LandingContext, p: PictureInfo): LandingDecision {
  if (p.gen !== undefined && p.gen !== ctx.gen) return { kind: 'drop' };
  if (ctx.after) {
    if (p.t <= ctx.after.t + 1e-4) return { kind: 'wait' };
    return ctx.after.left > 1 ? { kind: 'wait', past: true } : { kind: 'show', picture: 'this', clockTo: p.t };
  }
  if (typeof ctx.before === 'number') {
    return p.t < ctx.before - 1e-4 ? { kind: 'wait', back: true } : { kind: 'show', picture: 'back' };
  }
  const relation = landingRelation(ctx.target, p.t, ctx.timing, { playing: ctx.playing, playbackFps: ctx.playbackFps });
  if (relation < 0) return { kind: 'wait' };
  if (ctx.holding && relation > 0) return { kind: 'show', picture: 'held' };
  // Paused, show a picture past the target: tick never draws a frame more than a quarter frame ahead of the target.
  const f = 1 / ((ctx.playbackFps ?? ctx.timing.fps) || FALLBACK_FPS);
  return !ctx.playing && p.t > ctx.target + 0.25 * f
    ? { kind: 'show', picture: 'this', clockTo: p.t }
    : { kind: 'show', picture: 'this' };
}

export interface BackTry {
  readonly origin: number;
  readonly first: number;
  readonly t: number;
}

/** A step back that decoded too few pictures before its origin (a keyframe between them): where to seek again. */
export function backAgain(
  o: Omit<BackTry, 't'> & { have: number; want: number; startT: number; fps: number; tried?: BackTry | null },
) {
  const tried = o.tried?.origin === o.origin ? o.tried.first : Infinity;
  if (o.have >= o.want || o.first <= o.startT + 1e-4 || o.first >= tried - 1e-4) return null;
  return {
    origin: o.origin,
    first: o.first,
    t: Math.max(o.startT, o.first - (o.want + 0.5) / (o.fps || FALLBACK_FPS)),
  };
}

/** Where a cold step back seeks: never later than a step back from the same picture had to seek again. */
export function backSeekT(origin: number, count: number, f: number, tried?: BackTry | null): number {
  return Math.min(origin - (count - 0.5) * f, tried?.origin === origin ? tried.t : Infinity);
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
  return {
    seekTarget: picture ? t : null,
    seekAfter: null,
    seekBefore: null,
    shownStale: true,
    pauseT: t,
    runFromT: t,
  };
}
