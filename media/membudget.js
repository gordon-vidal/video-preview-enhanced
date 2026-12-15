// @ts-check
'use strict';

(function (root) {
  const GB = 1024 ** 3;
  const TABLE = {
    frames: [400e6, 160e6, 96e6],
    pool: [600e6, 240e6, 128e6],
    batch: [100e6, 50e6, 32e6],
    blocks: [64e6, 32e6, 16e6],
    freeBufs: [64e6, 32e6, 16e6],
    thumbs: [30e6, 15e6, 8e6],
    workers: [6, 3, 1],
    nativeQueue: [12, 6, 4],
  };

  /**
   * @param {number} total bytes
   * @param {number} [free] bytes available now
   */
  function basisGB(total, free) {
    if (!(total > 0)) return null;
    let b = total;
    if (free && free > 0) b = Math.min(total, Math.max(total / 4, free * 4));
    // Whole GB: a "32 GB" machine reports a little under 32 GiB (memory reserved by the hardware).
    return Math.max(1, Math.round(b / GB));
  }

  /**
   * @param {number | null | undefined} gb
   */
  function budgets(gb) {
    /** @type {Record<string, number>} */
    const out = { gb: gb && gb > 0 ? Math.round(gb * 10) / 10 : 0 };
    for (const [k, [hi, lo, floor]] of Object.entries(TABLE)) {
      let v;
      if (!(gb && gb > 0) || gb >= 32) v = hi;
      else if (gb >= 8) v = lo + ((hi - lo) * (gb - 8)) / 24;
      else v = Math.max(floor, (lo * gb) / 8);
      out[k] = k === 'workers' || k === 'nativeQueue' ? Math.max(floor, Math.round(v)) : Math.round(v);
    }
    return out;
  }

  const UNKNOWN_DEVICE_GB = 4;

  /** @param {unknown} gb deviceMemory: 8 for 8 GB or more; none in Safari, Firefox and hardened Chromium (a small device) */
  function fromDeviceMemory(gb) {
    if (typeof gb !== 'number' || !Number.isFinite(gb) || !(gb > 0)) return budgets(UNKNOWN_DEVICE_GB);
    return budgets(gb < 8 ? gb : null);
  }

  const api = { budgets, basisGB, fromDeviceMemory, UNKNOWN_DEVICE_GB, TABLE, GB };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.MemBudget = api;
}(typeof self !== 'undefined' ? self : this));
