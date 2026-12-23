export const GB = 1024 ** 3;

/** [at 32 GB and up, at 8 GB, floor] */
export const TABLE = {
  frames: [400e6, 160e6, 96e6],
  pool: [600e6, 240e6, 128e6],
  batch: [100e6, 50e6, 32e6],
  blocks: [64e6, 32e6, 16e6],
  freeBufs: [64e6, 32e6, 16e6],
  thumbs: [30e6, 15e6, 8e6],
  workers: [6, 3, 1],
  nativeQueue: [12, 6, 4],
} as const;

export type Budgets = Record<'gb' | keyof typeof TABLE, number>;

/** @param total bytes @param free bytes available now */
export function basisGB(total: number, free?: number): number | null {
  if (!(total > 0)) return null;
  const basis = free && free > 0 ? Math.min(total, Math.max(total / 4, free * 4)) : total;
  // Whole GB: a "32 GB" machine reports a little under 32 GiB (memory reserved by the hardware).
  return Math.max(1, Math.round(basis / GB));
}

function scaled(gb: number | null | undefined, [hi, lo, floor]: readonly [number, number, number]): number {
  if (!(gb && gb > 0) || gb >= 32) return hi;
  if (gb >= 8) return lo + ((hi - lo) * (gb - 8)) / 24;
  return Math.max(floor, (lo * gb) / 8);
}

export function budgets(gb: number | null | undefined): Budgets {
  const size = (key: keyof typeof TABLE) => Math.round(scaled(gb, TABLE[key]));
  const count = (key: keyof typeof TABLE) => Math.max(TABLE[key][2], size(key));
  return {
    gb: gb && gb > 0 ? Math.round(gb * 10) / 10 : 0,
    frames: size('frames'),
    pool: size('pool'),
    batch: size('batch'),
    blocks: size('blocks'),
    freeBufs: size('freeBufs'),
    thumbs: size('thumbs'),
    workers: count('workers'),
    nativeQueue: count('nativeQueue'),
  };
}

export const UNKNOWN_DEVICE_GB = 4;

/** @param gb deviceMemory: 8 for 8 GB or more; none in Safari, Firefox and hardened Chromium (a small device) */
export function fromDeviceMemory(gb: unknown): Budgets {
  if (typeof gb !== 'number' || !Number.isFinite(gb) || !(gb > 0)) return budgets(UNKNOWN_DEVICE_GB);
  return budgets(gb < 8 ? gb : null);
}
