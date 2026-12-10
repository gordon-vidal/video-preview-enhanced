import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecodePipeline, EpochTracker, REBUFFER_MAX_MS, REBUFFER_S } from '../../media/engine/index';
import type { TimerClock } from '../../media/engine/types';

const clock: TimerClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  },
};

let epochs: EpochTracker;
let pipe: DecodePipeline;

beforeEach(() => {
  vi.useFakeTimers();
  epochs = new EpochTracker({ clock });
  pipe = new DecodePipeline(epochs);
});
afterEach(() => {
  epochs.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** A dry stream: the picture waits from `nowMs`, then flows again. */
const runDry = (nowMs: number): void => {
  pipe.holdForPicture(nowMs, 1);
};
const holds = (nowMs: number, queuedS: number): boolean =>
  pipe.rebuffering({ nowMs, videoEnd: false, queuedS, room: true });
const flowAgain = (): void => {
  pipe.releasePicture();
};

describe('DecodePipeline rebuffer watermark', () => {
  it('ends the first wait at the base watermark', () => {
    runDry(1000);
    expect([holds(1100, REBUFFER_S - 0.01), holds(1100, REBUFFER_S)]).toEqual([true, false]);
    expect(pipe.rebufferTarget).toBe(REBUFFER_S);
  });

  it('refills to twice as much when the stream runs dry again soon after', () => {
    runDry(1000);
    flowAgain();
    runDry(3000);
    expect([holds(3100, REBUFFER_S), holds(3100, 2 * REBUFFER_S)]).toEqual([true, false]);
    expect(pipe.rebufferTarget).toBe(2 * REBUFFER_S);
  });

  it('lets a grown wait last longer than the base time cap to reach its watermark', () => {
    runDry(1000);
    flowAgain();
    runDry(3000);
    expect(holds(3000 + REBUFFER_MAX_MS + 100, REBUFFER_S)).toBe(true);
  });

  it('doubles on every rebuffer in a streak, up to 3.2 s', () => {
    for (let k = 0; k < 6; k++) {
      runDry(1000 + k * 2000);
      flowAgain();
    }
    runDry(13000);
    expect(pipe.rebufferTarget).toBe(3.2);
    expect(holds(13100, 3.2)).toBe(false);
  });

  it('starts over at the base watermark after a long smooth run', () => {
    runDry(1000);
    flowAgain();
    runDry(3000);
    flowAgain();
    runDry(60000);
    expect(pipe.rebufferTarget).toBe(REBUFFER_S);
    expect(holds(60100, REBUFFER_S)).toBe(false);
  });
});
