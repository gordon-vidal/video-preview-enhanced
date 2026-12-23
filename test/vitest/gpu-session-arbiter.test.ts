import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_ADMISSION_WAIT_MS,
  DEFAULT_GPU_SESSIONS,
  DEFAULT_SPAWN_WAIT_MS,
  GpuSessionArbiter,
  isForeground,
  limitOf,
} from '../../src/ts/gpu-session-arbiter';
import type { ArbiterClock, ArbiterOptions, GpuToken } from '../../src/ts/gpu-session-arbiter';

/** The injected clock reads the global timers, which vi.useFakeTimers() replaces for each test. */
const fakeClock: ArbiterClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

const arbiter = (options: ArbiterOptions = {}): GpuSessionArbiter =>
  new GpuSessionArbiter({ clock: fakeClock, ...options });

const held = (token: GpuToken | null): GpuToken => {
  expect(token).not.toBeNull();
  return token as GpuToken;
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

describe('limits', () => {
  it('falls back to the default for a missing or invalid limit', () => {
    expect(limitOf(undefined)).toBe(DEFAULT_GPU_SESSIONS);
    expect(limitOf(0)).toBe(DEFAULT_GPU_SESSIONS);
    expect(limitOf('3.9')).toBe(3);
  });

  it('counts streams as foreground and paused jobs as background', () => {
    expect([isForeground('stream-priority'), isForeground('stream'), isForeground('fill')]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

describe('GpuSessionArbiter', () => {
  it('hands out sessions up to the limit and takes them back idempotently', () => {
    const gpu = arbiter({ limit: 2 });
    const a = held(gpu.acquire('fill'));
    held(gpu.acquire('quick'));
    expect(gpu.acquire('sharp')).toBeNull();
    a.release();
    a.release();
    expect(gpu.used).toBe(1);
    expect(gpu.counts()).toEqual({ quick: 1 });
  });

  it('leaves the last free session to a live stream', () => {
    const gpu = arbiter({ limit: 2 });
    held(gpu.acquireShort('fill'));
    expect(gpu.acquireShort('fill')).toBeNull();
    held(gpu.acquire('stream'));
  });

  it('grants a free session at once', () => {
    const ticket = arbiter().request('stream');
    expect(ticket.result).toMatchObject({ state: 'granted', waitedMs: 0, preempted: 0 });
  });

  it('stops the lowest-priority paused job for a stream and grants once its process exits', () => {
    const gpu = arbiter({ limit: 2 });
    const stopFill = vi.fn();
    const stopQuick = vi.fn();
    const fill = held(gpu.acquire('fill', { preempt: stopFill }));
    held(gpu.acquire('quick', { preempt: stopQuick }));
    const settled = vi.fn();

    const ticket = gpu.request('stream');
    ticket.onSettle(settled);
    expect(stopFill).toHaveBeenCalledOnce();
    expect(stopQuick).not.toHaveBeenCalled();
    expect(fill.preempted).toBe(true);
    expect(ticket.result).toBeNull();

    vi.advanceTimersByTime(120);
    fill.release();
    expect(settled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ state: 'granted', waitedMs: 120, preempted: 1 }),
    );
    expect(gpu.preemptions).toBe(1);
  });

  it('denies after the admission wait when the stopped job never exits', () => {
    const gpu = arbiter({ limit: 1 });
    held(gpu.acquire('fill', { preempt: () => {} }));
    const ticket = gpu.request('stream');
    vi.advanceTimersByTime(DEFAULT_ADMISSION_WAIT_MS - 1);
    expect(ticket.result).toBeNull();
    vi.advanceTimersByTime(1);
    expect(ticket.result).toEqual({
      state: 'denied',
      reason: 'timeout',
      waitedMs: DEFAULT_ADMISSION_WAIT_MS,
      preempted: 1,
    });
  });

  it('denies at once when nothing may be stopped', () => {
    const gpu = arbiter({ limit: 1 });
    held(gpu.acquire('fill', { preempt: () => {}, canPreempt: () => false }));
    expect(gpu.request('stream').result).toEqual({ state: 'denied', reason: 'busy', waitedMs: 0, preempted: 0 });
  });

  it('caps encoder starts and lets a waiting start go ahead once one has spawned', () => {
    const gpu = arbiter({ maxSpawns: 1 });
    const first = gpu.request('stream');
    const second = gpu.request('stream');
    expect(gpu.spawning).toBe(1);
    expect(second.result).toBeNull();
    if (first.result?.state !== 'granted') throw new Error('first start not granted');
    first.result.token.spawned();
    expect(second.result?.state).toBe('granted');
  });

  it('starts a whole grid of eight at once by default', () => {
    const gpu = arbiter();
    const starts = Array.from({ length: 8 }, () => gpu.request('stream'));
    expect(starts.map((s) => s.result?.state)).toEqual(starts.map(() => 'granted'));
  });

  it('starts anyway after the spawn wait: the cap is bounded', () => {
    const gpu = arbiter({ maxSpawns: 1 });
    gpu.request('stream');
    const second = gpu.request('stream-priority');
    vi.advanceTimersByTime(DEFAULT_SPAWN_WAIT_MS);
    expect(second.result).toMatchObject({ state: 'granted', waitedMs: DEFAULT_SPAWN_WAIT_MS });
    expect(gpu.spawning).toBe(2);
  });

  it('returns the session taken for a request aborted while it waits', () => {
    const gpu = arbiter({ maxSpawns: 1 });
    gpu.request('stream');
    const abort = new AbortController();
    const settled = vi.fn();
    gpu.request('stream', { signal: abort.signal }).onSettle(settled);
    expect(gpu.used).toBe(2);
    abort.abort();
    expect(gpu.used).toBe(1);
    expect(gpu.waiting).toBe(0);
    vi.runAllTimers();
    expect(settled).not.toHaveBeenCalled();
  });

  it('hands a session over to another kind with none free, and a released one is asked for anew', () => {
    const gpu = arbiter({ limit: 1 });
    const stream = held(gpu.acquire('stream'));
    const warm = held(gpu.handOver(stream, 'warm', { preempt: () => undefined }));
    expect(gpu.used).toBe(1);
    stream.release();
    expect(gpu.used).toBe(1);
    warm.release();
    expect(gpu.used).toBe(0);
    held(gpu.handOver(warm, 'warm', { preempt: () => undefined })).release();
    expect(gpu.used).toBe(0);
  });
});
