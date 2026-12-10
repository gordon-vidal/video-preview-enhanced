export type TimerHandle = ReturnType<typeof setTimeout>;

/** Wall time and one-shot timers for host code; owners clear every timer they set. */
export interface HostClock {
  now(): number;
  /** `unref`: the timer alone does not keep the Extension Host's event loop alive. */
  set(fn: () => void, ms: number, unref?: boolean): TimerHandle;
  clear(handle: TimerHandle | null | undefined): void;
}

// Looks the globals up on every call: the layer-2 simulator swaps setTimeout and Date.now after modules load.
export const systemClock: HostClock = {
  now: () => Date.now(),
  set: (fn, ms, unref = false) => {
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the clock port itself: its callers clear what they set
    const handle = setTimeout(fn, ms);
    if (unref && typeof handle.unref === 'function') handle.unref();
    return handle;
  },
  clear: (handle) => {
    if (handle !== null && handle !== undefined) clearTimeout(handle);
  },
};
