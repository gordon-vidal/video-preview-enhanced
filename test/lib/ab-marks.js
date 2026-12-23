'use strict';
// A–B marks for tests that drive a decoder without the page: the session's owner (AbRangeManager) and the page's
// export ranges (AbProvenance), as production joins them.
const path = require('node:path');
const { loadTs } = require('./load-ts');

const media = (...p) => path.join(__dirname, '..', '..', 'media', ...p);
const { AbRangeManager } = loadTs(media('session', 'AbRangeManager.ts'));
const { AbProvenance } = loadTs(media('page', 'AbProvenance.ts'));
const { captureAbMark, compareClipRanges } = require('../../media/dist/session-core');

/** `a` / `b`: seconds on the clock, or null. */
function createAbMarks() {
  const marks = new AbRangeManager();
  const provenance = new AbProvenance({
    sessionApi: { captureAbMark, compareClipRanges },
    engine: { markOf: () => null },
    marks: () => marks.view.peek(),
    group: () => ({ clockId: undefined, tiles: [] }),
  });
  const time = (end) => marks.view.peek()[end]?.time ?? null;
  return {
    get a() { return time('a'); },
    get b() { return time('b'); },
    /** The A or B key: sets that end, or clears it when it is set. */
    toggle: (/** @type {'a'|'b'} */ end, /** @type {number} */ frame, /** @type {number} */ fps) => marks.toggle(end, frame, fps),
    isSet: () => marks.isSet(),
    isRange: () => marks.view.peek().isRange,
    exportRange: (/** @type {number} */ fps, /** @type {number} */ n) => provenance.exportRange(fps, n),
  };
}

module.exports = { createAbMarks };
