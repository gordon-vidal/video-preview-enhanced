import type { Clock } from './clock';
import { frameAt, landingRelation, type Timing } from './timeline';

export type SeekReason = 'user' | 'step' | 'wheel' | 'goto' | 'resume' | 'restore' | 'sync';

/** What the planner needs to know of its decoder at the moment of a decision. */
export interface DecoderView {
  /** The decoder still decodes toward its last seek (the next one may wait). */
  pending: boolean;
  playing: boolean | null;
  shown?: number | null;
  /** The last seek's picture is on screen; decoded is not drawn (default: !pending). */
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
  /** Send at once, even while the paused decoder still decodes an earlier seek. */
  now?: boolean;
  /** Already on screen and settled: no seek, only `landed`. */
  skipShown?: boolean;
}

/** A seek still not landed after this long is taken over by the held target anyway (a seek that never lands). */
export const HOLD_MAX_MS = 8000;

export interface SeekPlanner {
  seek(target: number, view: DecoderView, o?: SeekOptions): Seek | null;
  step(delta: number, from: number, view: DecoderView, o?: { max?: number; reason?: SeekReason }): Seek | null;
  poll(view: DecoderView): Seek | null;
  /** The target the user still waits for (held, or sent and not yet on screen), without changing anything. */
  outstanding(view: DecoderView): number | null;
  play(): Seek | null;
  held(): { target: number; land: number } | null;
  state(): { target: number | null; inFlight: boolean; held: number | null; landedGen: number; gen: number };
  clear(): void;
}

/**
 * One decoder's seeks: one slot in flight, the newest target held while a paused decoder still decodes the last one
 * (each restart drops the frames decoded so far), sent once it lands, plays, or after HOLD_MAX_MS.
 */
export function createSeekPlanner(o: { clock: Clock; holdMaxMs?: number; onLanded?: (e: Landed) => void }): SeekPlanner {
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

// ---- landing: which decoded picture an accurate seek shows (media/engine.js addFrame) ----

export interface PictureInfo {
  t: number;
  gen?: number;
}

export interface LandingContext {
  /** The seek's target time (s). */
  target: number;
  gen: number;
  playing: boolean;
  timing: Timing;
  playbackFps?: number;
  /** A paused step's direction: +1 lands on the next picture when the target falls in a gap. */
  land?: number;
  /** A step back by pictures: land on the newest `backCount` pictures strictly before this time. */
  before?: number | null;
  backCount?: number;
  /** A picture before the target is already held as the landing candidate. */
  holding: boolean;
}

export type LandingDecision =
  | { kind: 'drop' }
  | { kind: 'wait'; back?: boolean }
  | { kind: 'show'; picture: 'this' | 'held' | 'back'; clockTo?: number };

export function landingDecision(ctx: LandingContext, p: PictureInfo): LandingDecision {
  if (p.gen !== undefined && p.gen !== ctx.gen) return { kind: 'drop' };
  if (typeof ctx.before === 'number') {
    return p.t < ctx.before - 1e-4 ? { kind: 'wait', back: true } : { kind: 'show', picture: 'back' };
  }
  const relation = landingRelation(ctx.target, p.t, ctx.timing, { playing: ctx.playing, playbackFps: ctx.playbackFps });
  if (relation < 0) return { kind: 'wait' };
  if (ctx.holding && relation > 0 && !((ctx.land || 0) > 0 && !ctx.playing)) return { kind: 'show', picture: 'held' };
  // Paused, a picture past the target is the one to show (late in its slot, a host's exact frame time, a VFR gap):
  // the clock moves to it, or tick would never draw a frame more than a quarter frame ahead of the target.
  const f = 1 / ((ctx.playbackFps ?? ctx.timing.fps) || 30);
  return !ctx.playing && p.t > ctx.target + 0.25 * f ? { kind: 'show', picture: 'this', clockTo: p.t } : { kind: 'show', picture: 'this' };
}

/** The landing decision's simple form: show a picture now, wait for a later one, or drop a stale one. */
export function onPicture(ctx: LandingContext, p: PictureInfo): 'show' | 'wait' | 'drop' {
  return landingDecision(ctx, p).kind;
}

/** The decoder state an accurate seek to `t` starts from (media/engine.js seekAbs). */
export function seekStart(t: number, { picture }: { picture: boolean }) {
  return { seekTarget: picture ? t : null, seekLand: 0, seekBefore: null, shownStale: true, pauseT: t, runFromT: t };
}

// ---- open intents: a resume position and a frame link, applied once the clip's length is known ----

export function resumeFrame(sec: number | null, clip: { fps: number; frames: number; duration?: number }): number | null {
  const { fps, frames } = clip;
  const dur = clip.duration || (fps > 0 && frames > 0 ? frames / fps : 0);
  if (sec === null || !(fps > 0 && frames > 1 && dur > 0) || sec <= 0.5 || sec >= dur - 1) return null;
  return Math.max(0, Math.min(frames - 1, Math.round(sec * fps)));
}

export function gotoFrame(link: { frame?: number; t?: number }, clip: { fps: number; frames: number }): number | null {
  const f = Number.isFinite(Number(link.frame)) ? Math.round(Number(link.frame)) - 1
    : Number.isFinite(Number(link.t)) ? frameAt(Number(link.t), { fps: clip.fps }, { rounding: 'plain' }) : NaN;
  return Number.isFinite(f) ? Math.max(0, Math.min(clip.frames - 1, f)) : null;
}
