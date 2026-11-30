export type TimerHandle = ReturnType<typeof setTimeout>;

/** Time and timers, injectable so tests run on a virtual clock. */
export interface TimerClock {
  now(): number;
  set(fn: () => void, ms: number): TimerHandle;
  clear(id: TimerHandle): void;
}

// Looks the globals up on every call: the layer-2 harness swaps them after the page loads.
export const systemTimerClock: TimerClock = {
  now: () => performance.now(),
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id),
};
