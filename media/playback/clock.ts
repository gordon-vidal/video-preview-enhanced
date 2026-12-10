export type TimerId = unknown;

export interface Clock {
  now(): number;
  setTimer(fn: () => void, ms: number): TimerId;
  clearTimer(id: TimerId): void;
  requestFrame(fn: (now: number) => void): TimerId;
  cancelFrame(id: TimerId): void;
}

export interface TimeSource {
  mediaTime(): number | null;
  running(): boolean;
}

interface ClockHost {
  performance?: { now(): number };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (id: unknown) => void;
  requestAnimationFrame?: (fn: (now: number) => void) => unknown;
  cancelAnimationFrame?: (id: unknown) => void;
}

type Fn = (...a: never[]) => unknown;

// Looks the host up on every call: the simulator and the layer-2 harness swap these globals after the page loads.
export function createSystemClock(host?: ClockHost | null): Clock {
  const G = globalThis as unknown as ClockHost;
  const call = <K extends Exclude<keyof ClockHost, 'performance'>>(k: K, ...args: unknown[]): unknown => {
    const owner = host && host[k] ? host : G;
    const f = owner[k] as Fn | undefined;
    return typeof f === 'function' ? (f as (...a: unknown[]) => unknown).apply(owner, args) : undefined;
  };
  const has = (k: keyof ClockHost) => typeof (host && host[k] ? host : G)[k] === 'function';
  const now = (): number => {
    const perf = (host && host.performance) || G.performance;
    return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
  };
  const live = (id: TimerId) => id !== null && id !== undefined;
  return {
    now,
    setTimer: (fn, ms) => call('setTimeout', fn, ms) ?? null,
    clearTimer: (id) => {
      if (live(id)) call('clearTimeout', id);
    },
    requestFrame: (fn) =>
      (has('requestAnimationFrame')
        ? call('requestAnimationFrame', fn)
        : call('setTimeout', () => fn(now()), 1000 / 60)) ?? null,
    cancelFrame: (id) => {
      if (live(id)) call(has('cancelAnimationFrame') ? 'cancelAnimationFrame' : 'clearTimeout', id);
    },
  };
}
