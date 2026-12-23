import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Clock, createSystemClock, type TimerId } from '../../media/playback/clock';
import {
  START_CUE_DELAY_MS,
  START_WAIT_MS,
  StartBarrier,
  type StartCue,
  type StartReadiness,
} from '../../media/playback/start-barrier';

/** The page's toast: one text at a time, gone after its own time. */
class FakeCue implements StartCue {
  private text: string | null = null;
  private timer: TimerId = null;
  readonly raised: string[] = [];
  constructor(private readonly clock: Clock) {}
  shown(): string | null {
    return this.text;
  }
  show(text: string, ms: number): void {
    this.dismiss();
    this.text = text;
    this.raised.push(text);
    this.timer = this.clock.setTimer(() => {
      this.text = null;
    }, ms);
  }
  dismiss(): void {
    this.clock.clearTimer(this.timer);
    this.text = null;
  }
}

const WAITING: StartReadiness = { ready: 3, total: 4 };
const READY: StartReadiness = { ready: 4, total: 4 };
const CUE = 'Preparing comparison · 3/4 ready';
const noResume = (): number => 0;

/** A paused page: it steps the barrier only when asked to, or when the barrier wakes it. */
class Page {
  private readonly clock = createSystemClock();
  readonly cue = new FakeCue(this.clock);
  readiness: StartReadiness | null = WAITING;
  resume: (heldMs: number) => number = noResume;
  starts = 0;
  readonly barrier = new StartBarrier({ clock: this.clock, cue: this.cue, wake: () => this.step() });
  step(): void {
    if (this.barrier.step(this.readiness, this.resume)) this.starts++;
  }
  become(readiness: StartReadiness | null): void {
    this.readiness = readiness;
    this.step();
  }
}

describe('StartBarrier (media/playback/start-barrier.ts)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it('starts at once when every tile is ready, without a message', () => {
    const page = new Page();
    page.become(READY);
    expect(page.starts).toBe(1);
    expect(page.cue.raised).toEqual([]);
  });

  it('does not start or count its limit before the clock shows a picture', () => {
    const page = new Page();
    page.become(null);
    vi.advanceTimersByTime(START_WAIT_MS * 2);
    page.become(WAITING);
    vi.advanceTimersByTime(START_WAIT_MS - 1);
    expect(page.starts).toBe(0);
    vi.advanceTimersByTime(1);
    expect(page.starts).toBe(1);
  });

  it('starts at its limit of 3 s with nothing else waking the page', () => {
    const page = new Page();
    page.step();
    vi.advanceTimersByTime(2999);
    expect(page.starts).toBe(0);
    vi.advanceTimersByTime(1);
    expect(page.starts).toBe(1);
  });

  it('keeps one timer, and its limit, however often it is stepped', () => {
    const page = new Page();
    page.cue.show('Loop on', START_WAIT_MS * 2);
    for (let i = 0; i < 10; i++) {
      page.step();
      vi.advanceTimersByTime(100);
    }
    expect(vi.getTimerCount()).toBe(2);
    vi.advanceTimersByTime(START_WAIT_MS - 1000);
    expect(page.starts).toBe(1);
    page.cue.dismiss();
  });

  it('says how many are ready once the wait is long enough to notice, and takes it away at the start', () => {
    const page = new Page();
    page.step();
    vi.advanceTimersByTime(START_CUE_DELAY_MS - 1);
    expect(page.cue.shown()).toBe(null);
    vi.advanceTimersByTime(1);
    expect(page.cue.shown()).toBe(CUE);
    page.become({ ready: 2, total: 3 });
    expect(page.cue.shown()).toBe('Preparing comparison · 2/3 ready');
    page.become(READY);
    expect(page.cue.shown()).toBe(null);
  });

  it('never replaces or removes another message, and speaks again once that one is gone', () => {
    const page = new Page();
    page.step();
    vi.advanceTimersByTime(START_CUE_DELAY_MS);
    page.cue.show('Loop on', 500);
    page.step();
    expect(page.cue.shown()).toBe('Loop on');
    vi.advanceTimersByTime(500);
    page.step();
    expect(page.cue.shown()).toBe(CUE);
    page.cue.show('Loop off', 500);
    page.become(READY);
    expect(page.cue.shown()).toBe('Loop off');
    page.cue.dismiss();
  });

  it('runs the wait for a resumed position within its own limit, not on top of it', () => {
    const page = new Page();
    page.resume = (held) => Math.max(0, 2000 - held);
    page.step();
    vi.advanceTimersByTime(START_WAIT_MS);
    expect(page.starts).toBe(1);
  });

  it('waits silently for a resumed position when every tile is ready', () => {
    const page = new Page();
    page.resume = (held) => Math.max(0, 2000 - held);
    page.become(READY);
    vi.advanceTimersByTime(1999);
    expect([page.starts, page.cue.raised]).toEqual([0, []]);
    vi.advanceTimersByTime(1);
    expect(page.starts).toBe(1);
  });

  it('keeps no timer while a link holds the start for good', () => {
    const page = new Page();
    page.resume = () => Infinity;
    page.step();
    expect([vi.getTimerCount(), page.starts]).toEqual([0, 0]);
  });

  it('drops its timer and message when the clock loses its picture, and still ends at the first limit', () => {
    const page = new Page();
    page.step();
    vi.advanceTimersByTime(1000);
    page.become(null);
    expect([vi.getTimerCount(), page.cue.shown()]).toEqual([0, null]);
    vi.advanceTimersByTime(START_WAIT_MS);
    page.become(WAITING);
    expect(page.starts).toBe(1);
  });

  it('released, it keeps no timer or message, and a later step waits anew', () => {
    const page = new Page();
    page.step();
    vi.advanceTimersByTime(2000);
    page.barrier.release();
    expect([vi.getTimerCount(), page.cue.shown()]).toEqual([0, null]);
    page.step();
    vi.advanceTimersByTime(START_WAIT_MS - 1);
    expect(page.starts).toBe(0);
    vi.advanceTimersByTime(1);
    expect(page.starts).toBe(1);
  });

  it('disposed while it waits, it never wakes the page', () => {
    const page = new Page();
    page.step();
    page.barrier.dispose();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(START_WAIT_MS);
    expect(page.starts).toBe(0);
  });
});
