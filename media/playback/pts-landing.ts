import { PICTURE_PTS_SLACK_S as PTS_SLACK_S } from './anchor';

/**
 * Where a paused seek lands, by presentation time only (never by a provisional frame rate):
 * `cover` shows the last picture with pts <= t (the first picture when t is before all of them);
 * `step` shows the |steps|-th picture after (steps > 0) or before (steps < 0) the one at `from`.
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
  for (const p of pictures) if (p.t > from + PTS_SLACK_S && ++seen === steps) return p;
  return undefined;
}

/** One paused seek's landing rule: fed every picture the decode produces, in presentation order. */
export class PtsLanding {
  /** How many candidates the caller holds: the run before `from` of a step back, else one. */
  readonly keep: number;
  private run: number[] = [];
  private seen = 0;
  private held = false;
  private extending = false;

  private constructor(
    readonly goal: PtsGoal,
    /** The time the decoder was asked to seek to; it starts at the last keyframe at or before it. */
    readonly seekAt: number,
    private readonly clipStart: number,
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
    return new PtsLanding(this.goal, to, this.clipStart);
  }

  offer(t: number): PtsVerdict {
    if (this.extending) return { kind: 'drop' };
    const g = this.goal;
    if (g.kind === 'cover') return this.cover(g.t, t);
    if (g.steps > 0) {
      if (t > g.from + PTS_SLACK_S && ++this.seen >= g.steps) return { kind: 'show', picture: 'this', clockTo: t };
      return { kind: 'wait' };
    }
    if (t < g.from - PTS_SLACK_S) {
      this.run.push(t);
      if (this.run.length > this.keep) this.run.shift();
      return { kind: 'wait', back: true };
    }
    return this.backDone(t);
  }

  private cover(target: number, t: number): PtsVerdict {
    if (Math.abs(t - target) <= PTS_SLACK_S) return { kind: 'show', picture: 'this', clockTo: t };
    if (t < target) {
      this.held = true;
      return { kind: 'wait' };
    }
    return this.held ? { kind: 'show', picture: 'held' } : { kind: 'show', picture: 'this', clockTo: t };
  }

  private backDone(t: number): PtsVerdict {
    const first = this.run[0];
    if (first === undefined) {
      const to = t - PTS_SLACK_S;
      return t > this.clipStart + PTS_SLACK_S && this.earlier(to)
        ? this.extend(to)
        : { kind: 'show', picture: 'this', clockTo: t };
    }
    if (this.run.length >= this.keep || first <= this.clipStart + PTS_SLACK_S) return { kind: 'show', picture: 'back' };
    // Fewer pictures before `from` than steps: the run starts at this decode's keyframe, so decode from the one before.
    const to = first - PTS_SLACK_S;
    return this.earlier(to) ? this.extend(to) : { kind: 'show', picture: 'back' };
  }

  /** Only a seek strictly before this one can reach further back: a decoder that cannot go earlier lands. */
  private earlier(to: number): boolean {
    return to < this.seekAt - PTS_SLACK_S;
  }

  private extend(to: number): PtsVerdict {
    this.extending = true;
    return { kind: 'extend', to };
  }
}
