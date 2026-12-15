import { FALLBACK_FPS } from './frameRate';
import type { Clock } from './clock';
import { landingRelation, type Timing } from './timeline';

export type SeekReason = 'user' | 'step' | 'wheel' | 'goto' | 'resume' | 'restore' | 'sync';

export interface DecoderView {
  pending: boolean;
  playing: boolean | null;
  shown?: number | null;
  presented?: boolean;
}

export interface Seek {
  target: number;
  land: number;
  reason: SeekReason;
  gen: number;
}

export interface Landed {
  gen: number;
  target: number;
  noop: boolean;
}

export interface SeekOptions {
  land?: number;
  reason?: SeekReason;
  now?: boolean;
  skipShown?: boolean;
}

export const HOLD_MAX_MS = 8000;

export interface SeekPlanner {
  seek(target: number, view: DecoderView, o?: SeekOptions): Seek | null;
  step(delta: number, from: number, view: DecoderView, o?: { max?: number; reason?: SeekReason }): Seek | null;
  poll(view: DecoderView): Seek | null;
  outstanding(view: DecoderView): number | null;
  play(): Seek | null;
  held(): { target: number; land: number } | null;
  state(): { target: number | null; inFlight: boolean; held: number | null; landedGen: number; gen: number };
  clear(): void;
}

/** Holds the newest target while a paused decoder still decodes: each restart drops the frames decoded so far. */
export function createSeekPlanner(o: {
  clock: Clock;
  holdMaxMs?: number;
  onLanded?: (e: Landed) => void;
}): SeekPlanner {
  const holdMax = o.holdMaxMs ?? HOLD_MAX_MS;
  let gen = 0;
  let landedGen = 0;
  let inFlight: Seek | null = null;
  let held: (Omit<Seek, 'gen'> & { since: number }) | null = null;

  const presented = (view: DecoderView) => !view.pending && (view.presented ?? true);
  const landed = (s: { gen: number; target: number }, noop: boolean) => {
    landedGen = s.gen;
    o.onLanded?.({ gen: s.gen, target: s.target, noop });
  };
  const send = (target: number, land: number, reason: SeekReason): Seek => {
    held = null;
    inFlight = { target, land, reason, gen: ++gen };
    return inFlight;
  };

  const planner: SeekPlanner = {
    seek(target, view, so = {}) {
      const land = so.land ?? 0;
      const reason = so.reason ?? 'user';
      if (!so.now && view.playing === false && view.pending) {
        held = { target, land, reason, since: held ? held.since : o.clock.now() };
        return null;
      }
      if (so.skipShown && !view.pending && !held && view.shown === target) {
        inFlight = null;
        landed({ gen: ++gen, target }, true);
        return null;
      }
      return send(target, land, reason);
    },
    step(delta, from, view, so = {}) {
      const base = held ? held.target : inFlight && view.pending ? inFlight.target : from;
      const target = Math.max(0, Math.min(so.max ?? Infinity, base + delta));
      if (target === base) return null;
      return planner.seek(target, view, { land: Math.sign(target - base), reason: so.reason ?? 'step' });
    },
    poll(view) {
      if (inFlight && presented(view)) {
        const s = inFlight;
        inFlight = null;
        landed(s, false);
      }
      // A held target supersedes a decoded picture not yet drawn: that seek never lands.
      if (held && (!view.pending || view.playing !== false || o.clock.now() - held.since > holdMax)) {
        return send(held.target, held.land, held.reason);
      }
      return null;
    },
    outstanding(view) {
      if (held) return held.target;
      return inFlight && !presented(view) ? inFlight.target : null;
    },
    play() {
      // Play starts from the newest target, never from a stale in-flight one; a play is no paused step's landing.
      return held ? send(held.target, 0, held.reason) : null;
    },
    held: () => (held ? { target: held.target, land: held.land } : null),
    state: () => ({
      target: held ? held.target : inFlight ? inFlight.target : null,
      inFlight: !!inFlight,
      held: held ? held.target : null,
      landedGen,
      gen,
    }),
    clear() {
      held = null;
      inFlight = null;
    },
  };
  return planner;
}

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

export function onPicture(ctx: LandingContext, p: PictureInfo): 'show' | 'wait' | 'drop' {
  return landingDecision(ctx, p).kind;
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
