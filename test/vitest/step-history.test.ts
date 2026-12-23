import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StepHistory } from '../../media/engine/index';
import type { HistoryPicture } from '../../media/engine/step-history';
import type { FrameLike, TimerClock, YuvBacking } from '../../media/engine/types';
import { coveredBack } from '../../media/playback/pts-landing';

const PICTURE_BYTES = 24;
const clock: TimerClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  },
};

/** VideoFrames still open, clones included. */
const live = new Set<FakeFrame>();
let clonesFail = false;

class FakeFrame implements FrameLike {
  readonly timestamp: number;
  readonly codedWidth = 4;
  readonly codedHeight = 4;
  readonly displayWidth = 4;
  readonly displayHeight = 4;
  format: string | null = 'I420';
  constructor(readonly t: number) {
    this.timestamp = Math.round(t * 1e6);
    live.add(this);
  }
  clone(): FakeFrame {
    if (this.format === null || clonesFail) throw new Error('cannot clone');
    return new FakeFrame(this.t);
  }
  close(): void {
    if (!live.delete(this)) throw new Error(`the VideoFrame at ${this.t} closed twice`);
    this.format = null;
  }
}

const planes = (): YuvBacking => ({ width: 4, height: 4, data: new Uint8Array(PICTURE_BYTES) });

/** A player around the history: its queue, what is on screen, and copies that end when the test says so. */
class FakePlayer {
  playing = false;
  hidden = false;
  frameBudget = 1e6;
  seekTarget: number | null = null;
  canCopy = true;
  skipping = false;
  decoderIdle = false;
  queue: HistoryPicture[] = [];
  shownT: number | null = null;
  private drawn: HistoryPicture | null = null;
  private held: HistoryPicture | null = null;
  private copies: (() => void)[] = [];
  readonly freedWhileQueued: YuvBacking[] = [];
  readonly onFree = vi.fn((yuv: YuvBacking) => {
    if (this.queue.some((picture) => picture.yuv === yuv)) this.freedWhileQueued.push(yuv);
  });
  readonly copy = vi.fn(
    (_vf: FrameLike): Promise<YuvBacking> | null =>
      new Promise((resolve) => {
        this.copies.push(() => resolve(planes()));
      }),
  );
  readonly history = new StepHistory({
    clock,
    copy: this.copy,
    onFree: this.onFree,
    memory: () => ({ frames: this.frameBudget, hidden: this.hidden, paused: !this.playing }),
    queue: () => this.queue,
    requeue: (picture) => {
      this.queue = [...this.queue, picture].sort((a, b) => a.t - b.t);
    },
    shown: () => ({ t: this.shownT, planes: this.drawn, held: this.held }),
    seekTarget: () => this.seekTarget,
    canCopy: () => this.canCopy,
    skipping: () => this.skipping,
    decoderIdle: () => this.decoderIdle,
    covers: coveredBack,
  });

  /** One unbroken decode run waits in the queue. */
  decode(times: readonly number[], make: (t: number) => Pick<HistoryPicture, 'vf' | 'yuv'>): void {
    this.queue.push(...times.map((t, i) => ({ t, prevT: times[i - 1], ...make(t) })));
  }

  /** Draws the next queued picture, as the engine's tick does. */
  show(): number {
    const next = this.queue.shift();
    if (!next) throw new Error('nothing queued');
    const { held } = this;
    this.held = null;
    if (held && this.playing) this.history.keepPlayed(held);
    else held?.vf?.close();
    this.held = { ...next, ...(next.vf ? { vf: next.vf.clone() } : {}) };
    this.drawn = next.vf ? null : next;
    next.vf?.close();
    this.shownT = next.t;
    return next.t;
  }

  step(steps: number): number | null {
    if (this.shownT === null) throw new Error('nothing shown');
    if (steps < 0) return this.history.stepBack({ steps: -steps }, this.shownT) === null ? null : this.show();
    const next = this.queue[steps - 1];
    if (!next) return null;
    this.history.passTo(next.t);
    return this.show();
  }

  pause(): void {
    this.playing = false;
    this.history.pause();
  }

  /** Starts the copies that are due and leaves them in flight. */
  startCopies(): void {
    vi.runOnlyPendingTimers();
  }

  /** Ends copies until none is left to start. */
  async finishCopies(): Promise<void> {
    this.startCopies();
    while (this.copies.length) {
      for (const finish of this.copies.splice(0)) finish();
      await vi.runAllTimersAsync();
    }
  }

  /** Closes what the player itself still holds. */
  close(): void {
    for (const picture of this.queue.splice(0)) picture.vf?.close();
    this.held?.vf?.close();
    this.held = null;
  }
}

const gpu = (t: number) => ({ vf: new FakeFrame(t) });
const memory = () => ({ yuv: planes() });
const run = (n: number, from = 0, fps = 30): number[] => Array.from({ length: n }, (_, i) => from + i / fps);

let player: FakePlayer;

beforeEach(() => {
  vi.useFakeTimers();
  live.clear();
  clonesFail = false;
  player = new FakePlayer();
});

afterEach(async () => {
  player.history.dispose();
  player.close();
  await player.finishCopies();
  expect(live.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('StepHistory: play, pause, step back', () => {
  it('serves the three pictures before the pause without a copy while playing', async () => {
    const times = run(10);
    player.decode(times, gpu);
    player.playing = true;
    for (const t of times) expect(player.show()).toBe(t);
    player.startCopies();
    expect(player.copy).not.toHaveBeenCalled();
    expect(player.history.gpuFrames).toBe(3);

    player.pause();
    await player.finishCopies();
    expect([player.copy.mock.calls.length, player.history.gpuFrames]).toEqual([3, 0]);
    expect([player.step(-1), player.step(-1), player.step(-1)]).toEqual([times[8], times[7], times[6]]);
    expect(player.step(-1), 'the pictures before the tail need a decode').toBeNull();
    expect([player.step(1), player.step(1), player.step(1)]).toEqual([times[7], times[8], times[9]]);
  });

  it('copies the pictures leaving the tail while the decoder is idle', async () => {
    const times = run(6);
    player.decode(times, gpu);
    player.playing = true;
    player.decoderIdle = true;
    for (const _ of times) {
      player.show();
      await player.finishCopies();
    }
    expect(player.copy).toHaveBeenCalledTimes(2);
    player.pause();
    expect(times.slice(1).map(() => player.step(-1))).toEqual(times.slice(0, 5).reverse());
  });

  it.each([
    ['the decoder skips pictures', { skipping: true }],
    ['the VideoFrames cannot be copied', { canCopy: false }],
    ['the tab is hidden', { hidden: true }],
  ])('keeps nothing played while %s', (_, state) => {
    Object.assign(player, state, { playing: true });
    player.decode(run(4), gpu);
    for (let i = 0; i < 4; i++) player.show();
    player.pause();
    expect(player.history.frames).toBeNull();
    expect(player.history.gpuFrames).toBe(0);
  });
});

describe('StepHistory: reversals', () => {
  it('turns back and forth on a variable frame rate without losing a picture or its neighbour', () => {
    const times = [0, 1 / 15, 2 / 15, 2 / 15 + 1 / 60, 2 / 15 + 2 / 60, 2 / 15 + 2 / 60 + 1 / 24];
    player.decode(times, memory);
    player.show();
    const visited = [1, 1, 1, -1, 1, -1, -1, 1, 1, 1, 1, -1, -1, -1, -1, -1].map((d) => player.step(d));
    expect(visited).toEqual([1, 2, 3, 2, 3, 2, 1, 2, 3, 4, 5, 4, 3, 2, 1, 0].map((i) => times[i]));
    const stats = player.history.frames?.stats();
    expect([stats?.frames, stats?.evicted, stats?.invalidations]).toEqual([6, 0, 0]);
  });

  it('counts a second step back from the first one, though it was never drawn', () => {
    const times = run(5);
    player.decode(times, memory);
    player.show();
    player.step(4);
    const first = player.history.stepBack({ steps: 1 }, times[4] ?? NaN);
    expect(first).toBe(times[3]);
    expect(player.history.stepBack({ steps: 1 }, first ?? NaN)).toBe(times[2]);
    expect(player.queue.map(({ t }) => t)).toEqual(times.slice(2));
  });

  it('never bridges two decode runs, and says so before the step', () => {
    player.decode(run(3), memory);
    player.decode(run(3, 1), memory);
    player.show();
    player.step(5);
    const at = player.shownT ?? NaN;
    expect(player.history.reachBack(at, 1)).toBe(1);
    expect(player.history.reachBack(at, 0)).toBeNull();
    expect(player.history.stepBack({ to: 0 }, at)).toBeNull();
    expect(player.history.stepBack({ to: 1 }, at)).toBe(1);
  });

  it('a time that covers the picture on screen is no step back', () => {
    player.decode(run(3), memory);
    player.show();
    player.step(2);
    const at = player.shownT ?? NaN;
    expect(player.history.stepBack({ to: at }, at)).toBeNull();
    expect(player.queue).toEqual([]);
  });
});

describe('StepHistory: VideoFrames', () => {
  it('serves a step from a picture whose copy is still in flight', async () => {
    const times = run(4);
    player.decode(times, gpu);
    player.show();
    for (let i = 0; i < 3; i++) player.step(1);
    player.startCopies();
    expect(player.history.frames?.stats().copying).toBe(3);
    expect([player.step(-1), player.step(-1)]).toEqual([times[2], times[1]]);
    await player.finishCopies();
    expect(player.history.frames?.stats()).toMatchObject({ ram: 3, handles: 0 });
    expect([player.step(-1), player.step(1), player.step(1), player.step(1)]).toEqual([
      times[0],
      times[1],
      times[2],
      times[3],
    ]);
  });

  it('puts the picture on screen back in the queue with its size, and closes the clone when the step misses', () => {
    const times = run(2);
    player.decode(times, gpu);
    player.show();
    expect(player.step(1)).toBe(times[1]);
    const open = live.size;
    expect(player.history.stepBack({ steps: 2 }, times[1] ?? NaN)).toBeNull();
    expect(live.size).toBe(open);
    player.history.stepBack({ steps: 1 }, times[1] ?? NaN);
    expect(player.queue.map(({ t, bytes }) => [t, bytes])).toEqual(times.map((t) => [t, PICTURE_BYTES]));
  });

  it('does not step back from a picture it cannot queue again: the next step forward would skip it', async () => {
    const times = run(2);
    player.decode(times, gpu);
    player.show();
    player.step(1);
    await player.finishCopies();
    clonesFail = true;
    expect(player.step(-1)).toBeNull();
    expect(player.queue).toEqual([]);
    clonesFail = false;
    expect(player.step(-1)).toBe(times[0]);
  });

  it('keeps only pictures near a seek target, and none whose copy the queue started', () => {
    player.seekTarget = 10;
    player.history.keep({ t: 6, ...gpu(6) });
    player.history.keep({ t: 9, ...gpu(9), spilling: true });
    expect([player.history.frames, live.size]).toEqual([null, 0]);
    player.history.keep({ t: 9, ...gpu(9) });
    expect(player.history.frames?.has(9)).toBe(true);
  });
});

describe('StepHistory: memory', () => {
  const stepThrough = (n: number): readonly number[] => {
    const times = run(n);
    player.decode(times, memory);
    player.show();
    for (let i = 1; i < n; i++) player.step(1);
    return times;
  };

  it('a smaller Compare share drops the farthest pictures and hands their planes back once', () => {
    const times = stepThrough(8);
    expect(player.history.bytesBeyond(() => false)).toBe(7 * PICTURE_BYTES);
    expect(player.history.bytesBeyond(() => true)).toBe(0);
    player.frameBudget = 6 * PICTURE_BYTES;
    player.history.sync();
    expect(player.history.budgetBytes).toBe(3 * PICTURE_BYTES);
    expect(player.history.bytesBeyond(() => false)).toBe(3 * PICTURE_BYTES);
    expect(new Set(player.onFree.mock.calls.map(([yuv]) => yuv)).size).toBe(4);
    expect(player.onFree).toHaveBeenCalledTimes(4);
    expect(player.step(-1)).toBe(times[6]);
  });

  it('queues the pictures of a step before anything is evicted for it', () => {
    const times = stepThrough(4);
    player.frameBudget = 1;
    expect(player.step(-3)).toBe(times[0]);
    expect(player.history.frames?.stats().frames).toBe(0);
    expect(player.freedWhileQueued.length, 'the queue holds what the store drops').toBe(4);
  });

  it('keeps more behind while stepping back', () => {
    stepThrough(3);
    player.frameBudget = 1000;
    expect(player.history.budgetBytes).toBe(500);
    player.step(-1);
    expect(player.history.budgetBytes).toBe(750);
  });

  it('knows its own planes until it is cleared', () => {
    stepThrough(2);
    const buffer = player.history.frames?.get(0)?.yuv?.data?.buffer;
    expect(player.history.ownsBuffer(buffer)).toBe(true);
    player.history.invalidate('params');
    expect(player.history.ownsBuffer(buffer)).toBe(false);
    expect(player.history.frames?.stats()).toMatchObject({ frames: 0, invalidations: 1 });
  });
});

describe('StepHistory: ends', () => {
  const playSome = (): void => {
    player.decode(run(5), gpu);
    player.playing = true;
    for (let i = 0; i < 5; i++) player.show();
  };

  it('hiding closes the pictures waiting for a pause and keeps no memory', () => {
    playSome();
    player.hidden = true;
    player.history.sync();
    expect([player.history.gpuFrames, player.history.budgetBytes, live.size]).toEqual([0, 0, 1]);
    player.pause();
    expect(player.history.frames?.stats().frames).toBe(0);
  });

  it('clear() forgets the tail and the store', () => {
    playSome();
    player.history.clear();
    player.pause();
    expect(player.history.frames?.stats().frames).toBe(0);
    expect(live.size).toBe(1);
  });

  it('dispose() while playing closes the pictures waiting for a pause', () => {
    playSome();
    expect(live.size).toBe(4);
    player.history.dispose();
    expect(live.size).toBe(1);
  });

  it('dispose() in the middle of a copy closes every VideoFrame, and takes no more', async () => {
    playSome();
    player.pause();
    player.startCopies();
    expect(player.history.gpuFrames).toBe(3);
    player.history.dispose();
    player.history.dispose();
    expect(live.size).toBe(1);
    await player.finishCopies();
    player.history.keep({ t: 9, ...gpu(9) });
    player.playing = true;
    player.history.keepPlayed({ t: 10, ...gpu(10) });
    expect([live.size, player.history.frames?.stats().frames]).toEqual([1, 0]);
  });

  it('nothing but a picture to keep makes the store', () => {
    const { history } = player;
    history.lookAt(3, -1);
    history.sync();
    history.pause();
    history.clear();
    history.invalidate('source');
    expect([history.gpuFrames, history.bytesBeyond(() => false), history.ownsBuffer(new ArrayBuffer(1))]).toEqual([
      0,
      0,
      false,
    ]);
    expect([history.stepBack({ steps: 1 }, 3), history.reachBack(3, 2)]).toEqual([null, null]);
    history.dispose();
    history.keep({ t: 1, ...gpu(1) });
    expect(history.frames).toBeNull();
  });
});
