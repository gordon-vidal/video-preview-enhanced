import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EpochTracker, PacketCache, PausedFill } from '../../media/engine/index';
import type { FillCommand } from '../../media/engine/paused-fill';
import type { TimerClock } from '../../media/engine/types';

const FPS = 30;
const CHECK_MS = 250;
const clock: TimerClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  },
};
/** Pictures `from`..`to` (exclusive), a keyframe every 15. */
const packets = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, k) => {
    const i = from + k;
    return { t: i / FPS, key: i % 15 === 0, idr: i % 15 === 0, data: new Uint8Array(10) };
  });

let epochs: EpochTracker;

beforeEach(() => {
  vi.useFakeTimers();
  epochs = new EpochTracker({ clock });
});
afterEach(() => {
  epochs.dispose();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** Paused at 3 s of a stream that began at 0, with nothing kept behind. */
function setup() {
  const player: { cache: PacketCache | null; remote: boolean; playing: boolean; idle: boolean; shownT: number } = {
    cache: new PacketCache({ order: 'monotonic' }),
    remote: true,
    playing: false,
    idle: true,
    shownT: 3,
  };
  const posted: FillCommand[] = [];
  const log = vi.fn();
  const fill = new PausedFill({
    epochs,
    cache: () => player.cache,
    remote: () => player.remote,
    playing: () => player.playing,
    paused: () => (player.idle && !player.playing ? { shownT: player.shownT, startT: 0 } : null),
    fps: () => FPS,
    post: (m) => posted.push(m),
    now: () => Date.now(),
    rel: (t) => t,
    log,
  });
  const check = () => {
    fill.schedule();
    vi.advanceTimersByTime(CHECK_MS);
  };
  return { player, fill, posted, log, check };
}

describe('PausedFill', () => {
  it('asks once for the two seconds before the paused picture, after a pause in the steps', () => {
    const { fill, posted, check } = setup();
    fill.schedule();
    vi.advanceTimersByTime(CHECK_MS - 1);
    fill.schedule();
    expect(posted).toEqual([]);
    vi.advanceTimersByTime(1);
    check();
    expect(posted).toEqual([{ type: 'fill', id: 1, from: 1, to: 3 }]);
  });

  it('asks only for what is missing before the packets held, and for nothing once enough is held', () => {
    const { player, posted, check } = setup();
    for (const p of packets(75, 91)) player.cache?.add('live', p);
    check();
    expect(posted).toEqual([{ type: 'fill', id: 1, from: 0.5, to: 2.5 }]);
    const held = setup();
    for (const p of packets(30, 91)) held.player.cache?.add('live', p);
    held.check();
    expect(held.posted).toEqual([]);
  });

  it.each([
    ['a stream that is not remote', { remote: false }],
    ['no packet cache', { cache: null }],
    ['playing', { playing: true }],
    ['a player that seeks or is hidden', { idle: false }],
    ['a picture near the start', { shownT: 1 }],
  ])('asks for nothing: %s', (_, state) => {
    const { player, posted, check } = setup();
    Object.assign(player, state);
    check();
    expect(posted).toEqual([]);
  });

  it('asks for more after each part, but not while playing', () => {
    const { player, fill, posted, check } = setup();
    check();
    fill.onBatch({ id: 1, video: packets(30, 40) });
    player.playing = true;
    fill.onBatch({ id: 1, video: packets(40, 50) });
    expect(posted.slice(1)).toEqual([{ type: 'fillMore', id: 1 }]);
  });

  it('a whole fill is held to its end and checks whether more is needed', () => {
    const { player, fill, posted, check } = setup();
    check();
    fill.onBatch({ id: 1, video: packets(30, 90), done: true });
    expect(player.cache?.find(2.9)?.frameT).toBeCloseTo(2.9);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(CHECK_MS);
    expect(posted).toHaveLength(1);
  });

  it.each([
    ['busy', 2000],
    ['ffmpeg exit 1', 30_000],
    [undefined, 30_000],
  ])('a fill that stops short (%s) claims only what came, and asks again after %i ms', (error, wait) => {
    const { player, fill, posted, check } = setup();
    check();
    fill.onBatch({ id: 1, video: packets(30, 40), done: true, ...(error ? { error } : {}) });
    expect(player.cache?.find(1.2)).not.toBeNull();
    expect(player.cache?.find(2.5)).toBeNull();
    vi.advanceTimersByTime(wait - CHECK_MS - 1);
    check();
    expect(posted).toHaveLength(1);
    check();
    expect(posted).toHaveLength(2);
  });

  it('cancel stops the check and tells the host only about a fill in flight', () => {
    const { fill, posted, check } = setup();
    fill.schedule();
    fill.cancel();
    expect([vi.getTimerCount(), posted.length]).toEqual([0, 0]);
    check();
    fill.cancel();
    fill.cancel();
    expect(posted.map((m) => m.type)).toEqual(['fill', 'fillStop']);
  });

  it('reset drops the fill without a message and leaves a check already due', () => {
    const { player, fill, posted, check } = setup();
    check();
    fill.schedule();
    fill.reset();
    fill.onBatch({ id: 1, video: packets(30, 90), done: true });
    expect(player.cache?.find(1.5)).toBeNull();
    expect(posted).toHaveLength(1);
    vi.advanceTimersByTime(CHECK_MS);
    expect(posted.at(-1)).toMatchObject({ type: 'fill', id: 2 });
  });

  it('uses the cache the player has now: replaced or gone in the middle of a fill', () => {
    const { player, fill, posted, check } = setup();
    const first = player.cache;
    check();
    player.cache = new PacketCache({ order: 'monotonic' });
    fill.onBatch({ id: 1, video: packets(30, 40) });
    expect([first?.stats().gops, player.cache.stats().gops]).toEqual([0, 1]);
    player.cache = null;
    fill.onBatch({ id: 1, video: packets(40, 50) });
    expect(posted.filter((m) => m.type === 'fillMore')).toHaveLength(1);
  });

  it('a check due when the player is disposed never runs', () => {
    const { fill, posted } = setup();
    fill.schedule();
    epochs.dispose();
    vi.advanceTimersByTime(CHECK_MS);
    expect(posted).toEqual([]);
  });
});
