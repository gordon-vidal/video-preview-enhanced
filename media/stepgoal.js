// @ts-check
'use strict';

(function (root) {
  // checkJs: start
  /** @param {number} clockTime @param {number} clockOffset @param {number} tileOffset @param {number} tileRate */
  function followerTime(clockTime, clockOffset, tileOffset, tileRate, nudge = 0.25) {
    return clockTime - clockOffset + tileOffset + nudge / tileRate;
  }

  /**
   * A follower already decoding for this step gets to show its picture before a correction.
   * A picture shown before the tile's last seek or jump (current false) does not continue into its queue: it is
   * never kept, whatever its time.
   * @param {{gen: number, seekTarget: number | null, pauseT: number, shownT: number | null, eof: boolean,
   *   current?: boolean} & ({nextQueuedT: number | null} | {queue: {t: number}[]})} tile
   * @param {number} target @param {number} early @param {number} [stepGen]
   */
  function followerSeekAction(tile, target, early, stepGen) {
    const next = 'nextQueuedT' in tile ? tile.nextQueuedT : tile.queue[0]?.t ?? null;
    const shownFits = tile.shownT !== null && tile.shownT <= target + early + 1e-6;
    if (tile.gen === stepGen && (tile.seekTarget !== null
      || (next !== null ? next <= tile.pauseT + early : shownFits && !tile.eof))) return 'wait';
    if (tile.seekTarget === null && shownFits && tile.current !== false
      && (next !== null ? next > target + early : tile.eof)) return 'keep';
    return 'seek';
  }
  // checkJs: end

  const api = { followerTime, followerSeekAction };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VpeStepGoal = api;
}(typeof self !== 'undefined' ? self : this));
