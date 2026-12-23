import { PICTURE_PTS_SLACK_S as PTS_SLACK_S } from './anchor';

/**
 * Where a paused seek lands, by presentation time only (never by a provisional frame rate):
 * `cover` shows the last picture with pts <= t (the first picture when t is before all of them), or the next one when
 * t is its time rounded down to a millisecond;
 * `step` shows the |steps|-th picture after (steps > 0) or before (steps < 0) the one at `from`, a time the decoder
 * gave one of its own pictures. Those are compared exactly: a picture a microsecond from it is another picture.
 */
export type PtsGoal =
  | { readonly kind: 'cover'; readonly t: number }
  | { readonly kind: 'step'; readonly from: number; readonly steps: number };

/**
 * What to do with one decoded picture, in presentation order: `wait` holds it as the candidate (a `back` run keeps
 * the last `keep`), `show` lands on it, the held candidate or the first of the back run, `extend` decodes again
 * from before `to` because fewer than |steps| pictures came before `from`, and `drop` discards it.
 */
export type PtsVerdict =
  | { readonly kind: 'drop' }
  | { readonly kind: 'wait'; readonly back?: true }
  | { readonly kind: 'show'; readonly picture: 'this'; readonly clockTo: number }
  | { readonly kind: 'show'; readonly picture: 'held' | 'back' }
  | { readonly kind: 'extend'; readonly to: number };

/** A demuxer may resolve a seek just before a keyframe to that keyframe: the next seek then backs off this far, doubling. */
const BACK_OFF_S = 0.25;
const MAX_STALLS = 16;

interface TimedPicture {
  readonly t: number;
}

/** The `steps`-th picture after `from` among pictures in presentation order, or undefined when fewer follow. */
export function pictureAfter<F extends TimedPicture>(
  pictures: readonly F[],
  from: number,
  steps: number,
): F | undefined {
  let seen = 0;
  for (const p of pictures) if (p.t > from && ++seen === steps) return p;
  return undefined;
}

/**
 * Whether a time `t` between two pictures names the later one, at `next`: its own time rounded down to a millisecond,
 * unless the one before (`held`) is at least as near.
 */
function roundedDownFrom(t: number, next: number, held: number): boolean {
  return next - t <= PTS_SLACK_S && t - held > next - t;
}

/**
 * Walking back from later pictures: whether the one at `t`, whose proven predecessor is at `prevT`, is the picture a
 * time `target` covers. False while that cannot be told (a picture just after the time, its predecessor unknown).
 */
export function coveredBack(target: number, t: number, prevT: number | undefined): boolean {
  return t <= target || (prevT !== undefined && roundedDownFrom(target, t, prevT));
}

/** The picture a time `t` covers among pictures in presentation order (PtsGoal `cover`), or undefined of none. */
export function pictureCovering<F extends TimedPicture>(pictures: readonly F[], t: number): F | undefined {
  let held: F | undefined;
  for (const p of pictures) {
    if (p.t <= t) held = p;
    else return held && !roundedDownFrom(t, p.t, held.t) ? held : p;
  }
  return held;
}

/** One paused seek's landing rule: fed every picture the decode produces, in presentation order. */
export class PtsLanding {
  /** How many candidates the caller holds: the run before `from` of a step back, else one. */
  readonly keep: number;
  private run: number[] = [];
  private seen = 0;
  private heldT: number | null = null;
  private extending = false;
  private nextStalls = 0;

  private constructor(
    readonly goal: PtsGoal,
    /** The time the decoder was asked to seek to; it usually starts at the last keyframe at or before it. */
    readonly seekAt: number,
    private readonly clipStart: number,
    /** Decodes of this step that did not start before the seek before them: the back-off keeps growing. */
    private readonly stalls = 0,
  ) {
    this.keep = goal.kind === 'step' && goal.steps < 0 ? -goal.steps : 1;
  }

  static cover(t: number, clipStart: number): PtsLanding {
    return new PtsLanding({ kind: 'cover', t }, t, clipStart);
  }

  /** A step back seeks just before `from`, so a keyframe at `from` itself still decodes the pictures before it. */
  static step(from: number, steps: number, clipStart: number): PtsLanding {
    if (!Number.isSafeInteger(steps)) throw new RangeError('Invalid step count');
    if (steps === 0) return PtsLanding.cover(from, clipStart);
    return new PtsLanding({ kind: 'step', from, steps }, steps < 0 ? from - PTS_SLACK_S : from, clipStart);
  }

  /** The same goal, decoded again from an earlier keyframe. */
  extended(to: number): PtsLanding {
    return new PtsLanding(this.goal, to, this.clipStart, this.nextStalls);
  }

  /** Tries the goal on picture times before any is decoded: true at the picture that needs no later one. */
  rehearsal(): (t: number) => boolean {
    const dry = new PtsLanding(this.goal, this.seekAt, this.clipStart, this.stalls);
    return (t) => dry.offer(t).kind !== 'wait';
  }

  offer(t: number): PtsVerdict {
    if (this.extending) return { kind: 'drop' };
    const g = this.goal;
    if (g.kind === 'cover') return this.cover(g.t, t);
    if (g.steps > 0) {
      if (t > g.from && ++this.seen >= g.steps) return { kind: 'show', picture: 'this', clockTo: t };
      return { kind: 'wait' };
    }
    if (t < g.from) {
      this.run.push(t);
      if (this.run.length > this.keep) this.run.shift();
      return { kind: 'wait', back: true };
    }
    return this.backDone(t);
  }

  private cover(target: number, t: number): PtsVerdict {
    if (t === target) return { kind: 'show', picture: 'this', clockTo: t };
    if (t < target) {
      this.heldT = t;
      return { kind: 'wait' };
    }
    return this.heldT === null || roundedDownFrom(target, t, this.heldT)
      ? { kind: 'show', picture: 'this', clockTo: t }
      : { kind: 'show', picture: 'held' };
  }

  private backDone(t: number): PtsVerdict {
    const first = this.run[0];
    const short: PtsVerdict =
      first === undefined ? { kind: 'show', picture: 'this', clockTo: t } : { kind: 'show', picture: 'back' };
    if (this.run.length >= this.keep) return short;
    // Fewer pictures before `from` than steps: the run starts at this decode's keyframe, so decode from the one before.
    const start = first ?? t;
    const floor = this.clipStart + PTS_SLACK_S;
    if (start <= floor) return short;
    const to = start - PTS_SLACK_S;
    if (to < this.seekAt - PTS_SLACK_S) return this.extend(to, this.stalls);
    if (this.seekAt <= floor || this.stalls >= MAX_STALLS) return short;
    return this.extend(Math.max(this.clipStart, this.seekAt - BACK_OFF_S * 2 ** this.stalls), this.stalls + 1);
  }

  private extend(to: number, stalls: number): PtsVerdict {
    this.extending = true;
    this.nextStalls = stalls;
    return { kind: 'extend', to };
  }
}
