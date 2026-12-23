import type { Clock, TimerId } from './clock';

/** Counted from the clock's first picture; a tile not ready by then joins the playing group (GroupJoin). */
export const START_WAIT_MS = 3000;
/** A group ready sooner than this starts without a message that would only flash. */
export const START_CUE_DELAY_MS = 150;

/** How many of the tiles a Compare start waits for can play at real time from the picture they show. */
export interface StartReadiness {
  readonly ready: number;
  readonly total: number;
}

/** The page's one short message. */
export interface StartCue {
  shown(): string | null;
  show(text: string, ms: number): void;
  dismiss(): void;
}

export interface StartBarrierDeps {
  readonly clock: Clock;
  readonly cue: StartCue;
  /** Asks for another `step`: a paused page stops ticking. */
  wake(): void;
}

/**
 * The bounded wait before a Compare group's first automatic start (ADR 0007): every tile it opened with is on its
 * picture with the next one decoded, or START_WAIT_MS passed.
 */
export class StartBarrier {
  private since: number | null = null;
  private timer: TimerId | null = null;
  private said: string | null = null;

  constructor(private readonly deps: StartBarrierDeps) {}

  /**
   * True once: the group starts now. `readiness`: null while the clock shows no picture. `resumeWait`: how much longer
   * a saved position may still land, by the time since the clock's first picture; it runs within the same wait.
   */
  step(readiness: StartReadiness | null, resumeWait: (heldMs: number) => number): boolean {
    if (!readiness) {
      this.quiet();
      return false;
    }
    const now = this.deps.clock.now();
    this.since ??= now;
    const held = now - this.since;
    const tilesWait = readiness.ready < readiness.total ? START_WAIT_MS - held : 0;
    const wait = Math.max(tilesWait, resumeWait(held));
    if (wait <= 0) {
      this.release();
      return true;
    }
    if (!Number.isFinite(wait)) {
      this.quiet();
      return false;
    }
    const cueIn = tilesWait > 0 ? START_CUE_DELAY_MS - held : 0;
    this.wakeIn(cueIn > 0 ? Math.min(cueIn, wait) : wait);
    if (cueIn <= 0) this.say(tilesWait > 0 ? cueText(readiness) : null, wait);
    return false;
  }

  /** The wait is over or called off: the next `step` waits anew. */
  release(): void {
    this.quiet();
    this.since = null;
  }

  dispose(): void {
    this.clearTimer();
  }

  private quiet(): void {
    this.clearTimer();
    this.say(null, 0);
  }

  /** Never over another message: that one is newer, or says why the group waits (a resumed position). */
  private say(text: string | null, ms: number): void {
    if (text === null && this.said === null) return;
    const { cue } = this.deps;
    const shown = cue.shown();
    const own = shown !== null && shown === this.said;
    if (text === null) {
      this.said = null;
      if (own) cue.dismiss();
    } else if (shown === null || (own && shown !== text)) {
      this.said = text;
      cue.show(text, ms);
    }
  }

  private wakeIn(ms: number): void {
    this.clearTimer();
    this.timer = this.deps.clock.setTimer(() => {
      this.timer = null;
      this.deps.wake();
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer !== null) this.deps.clock.clearTimer(this.timer);
    this.timer = null;
  }
}

const cueText = ({ ready, total }: StartReadiness): string => `Preparing comparison · ${ready}/${total} ready`;
