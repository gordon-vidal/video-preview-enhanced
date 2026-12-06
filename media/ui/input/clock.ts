export type Clock = () => number;

/** The click that ends a drag is not a tile click (play / pause) for this long. */
export const RECENT_DRAG_MS = 300;

export const performanceClock: Clock = () =>
  (typeof performance === 'object' && typeof performance.now === 'function' ? performance.now() : Date.now());
