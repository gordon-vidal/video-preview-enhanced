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

interface DecodeSource {
  readonly clipStart: number;
  /** One picture's length where a decode starts at the time asked for, not at a keyframe before it; else 0. */
  readonly pictureS: number;
}

interface Tried {
  /** Decodes of this step that did not start before the seek before them: the back-off keeps growing. */
  readonly stalls: number;
  /** Not the step's first decode. */
  readonly again: boolean;
}

const FIRST: Tried = { stalls: 0, again: false };

/** Where to start decoding for `n` pictures, the last of them at `last`, each `pictureS` long. */
function reach(last: number, n: number, { clipStart, pictureS }: DecodeSource): number {
  return n > 1 && pictureS > 0 ? Math.max(Math.min(last, clipStart), last - (n - 1) * pictureS) : last;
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
  /** Pictures before `from` a step back let go because its run was full. */
  private passed = 0;

  private constructor(
    readonly goal: PtsGoal,
    /** The time the decoder was asked to seek to; it usually starts at the last keyframe at or before it. */
    readonly seekAt: number,
    private readonly source: DecodeSource,
    private readonly tried: Tried = FIRST,
  ) {
    this.keep = goal.kind === 'step' && goal.steps < 0 ? -goal.steps : 1;
  }

  static cover(t: number, clipStart: number): PtsLanding {
    return new PtsLanding({ kind: 'cover', t }, t, { clipStart, pictureS: 0 });
  }

  /**
   * A step back seeks just before `from`, so a keyframe at `from` itself still decodes the pictures before it. With
   * `pictureS` (a host that encodes from the time asked for) it seeks before all of them: else each takes a seek.
   */
  static step(from: number, steps: number, clipStart: number, pictureS = 0): PtsLanding {
    if (!Number.isSafeInteger(steps)) throw new RangeError('Invalid step count');
    if (steps === 0) return PtsLanding.cover(from, clipStart);
    const source = { clipStart, pictureS };
    const at = steps < 0 ? reach(from - PTS_SLACK_S, -steps, source) : from;
    return new PtsLanding({ kind: 'step', from, steps }, at, source);
  }

  /** The same goal, decoded again from an earlier keyframe. */
  extended(to: number): PtsLanding {
    return new PtsLanding(this.goal, to, this.source, { stalls: this.nextStalls, again: true });
  }

  /**
   * Whether growing the step leaves its landing bounded: only in its first decode, forward only until that decode is
   * past `from`. Otherwise a held key could move the target on faster than a slow decoder gets there.
   */
  get open(): boolean {
    return this.goal.kind === 'step' && !this.tried.again && !this.extending && this.seen === 0;
  }

  /** How many of the pictures it let go a step of `steps` needs again, the last ones before its run. */
  lacking(steps: number): number {
    return Math.min(this.passed, Math.max(0, Math.abs(steps) - this.run.length));
  }

  /**
   * The step grown to `steps` in the decode under way; `earlier`: the times of the pictures it is lacking(), in order.
   * Null when only another decode can land it.
   */
  grown(steps: number, earlier: readonly number[]): PtsLanding | null {
    const g = this.goal;
    const longer = g.kind === 'step' && Math.sign(steps) === Math.sign(g.steps) && Math.abs(steps) >= Math.abs(g.steps);
    if (!longer || this.extending || earlier.length !== this.lacking(steps)) return null;
    const next = new PtsLanding({ ...g, steps }, this.seekAt, this.source, this.tried);
    next.run = [...earlier, ...this.run];
    next.passed = this.passed - earlier.length;
    next.seen = this.seen;
    return next;
  }

  /** The time of the picture a step back lands on, as far as the decode has come; null before its first one. */
  get backTo(): number | null {
    return this.run[0] ?? null;
  }

  /** Tries the goal on picture times before any is decoded: true at the picture that needs no later one. */
  rehearsal(): (t: number) => boolean {
    const dry = new PtsLanding(this.goal, this.seekAt, this.source, this.tried);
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
      if (this.run.length > this.keep) {
        this.run.shift();
        this.passed++;
      }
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
    const { clipStart } = this.source;
    const { stalls } = this.tried;
    const first = this.run[0];
    const short: PtsVerdict =
      first === undefined ? { kind: 'show', picture: 'this', clockTo: t } : { kind: 'show', picture: 'back' };
    if (this.run.length >= this.keep) return short;
    // Fewer pictures before `from` than steps: the run starts at this decode's keyframe, so decode from the one before.
    const start = first ?? t;
    const floor = clipStart + PTS_SLACK_S;
    if (start <= floor) return short;
    const to = start - PTS_SLACK_S;
    if (to < this.seekAt - PTS_SLACK_S) {
      return this.extend(reach(to, this.keep - this.run.length, this.source), stalls);
    }
    if (this.seekAt <= floor || stalls >= MAX_STALLS) return short;
    return this.extend(Math.max(clipStart, this.seekAt - BACK_OFF_S * 2 ** stalls), stalls + 1);
  }

  private extend(to: number, stalls: number): PtsVerdict {
    this.extending = true;
    this.nextStalls = stalls;
    return { kind: 'extend', to };
  }
}
