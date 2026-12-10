'use strict';
// tools/l3-flakes.js failLabel: a check failing run after run is a regression, not a flake.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { failLabel } = require('../../tools/l3-flakes');

/** Runs newest first, as scenarios.js passes them: one outcome per run for check `ui/a`, `null` when it did not run. */
const runs = (...outcomes) => outcomes.map((ok) => ({ tests: ok === null ? [{ name: 'other', ok: true }] : [{ name: 'ui/a', ok }] }));

assert.equal(failLabel(runs(false), 'ui/a'), null, 'one failure is no pattern');
assert.equal(failLabel(runs(false, true, true), 'ui/a'), null, 'failing once after passes');
assert.equal(failLabel(runs(false, false, false), 'ui/a'), 'regression (failed the last 3 of 3 recent runs)', 'three identical failures in a row');
assert.equal(failLabel(runs(false, false), 'ui/a'), 'regression (failed the last 2 of 2 recent runs)', 'never passed in the window');
assert.equal(failLabel(runs(false, false, false, true, true), 'ui/a'), 'regression (failed the last 3 of 5 recent runs)', 'started failing three runs ago');
assert.equal(failLabel(runs(false, true, false, true), 'ui/a'), 'flaky (2/4 recent runs)', 'failures mixed with passes');
assert.equal(failLabel(runs(false, false, true, false), 'ui/a'), 'flaky (3/4 recent runs)', 'two in a row after a pass is still mixed');
assert.equal(failLabel(runs(false, null, false, null, false), 'ui/a'), 'regression (failed the last 3 of 3 recent runs)', 'runs without the check do not break the streak');
assert.equal(failLabel([{ tests: [{ name: 'ui/a', ok: false, skipped: 'no ffmpeg' }] }, ...runs(false)], 'ui/a'), null, 'skips do not count');
assert.equal(failLabel([...runs(false, false), ...runs(...Array(12).fill(true))], 'ui/a', 10), 'flaky (2/10 recent runs)', 'only the last ten count');

finish('l3_flakes_test');
