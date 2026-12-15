'use strict';
// tools/flake-report.js failLabel: a check failing run after run is a regression, not a flake. --scenarios prints the
// per-check fail rates of the saved layer-4 runs, worst first, without skips.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { failLabel, readHistory } = require('../../tools/flake-report');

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'l3-flakes-'));
try {
  const save = (name, tests) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ tests }));
  save('scenarios-1.json', [{ name: 'ui/a', ok: true }, { name: 'ui/b', ok: false }]);
  save('scenarios-2.json', [{ name: 'ui/a', ok: false }, { name: 'ui/b', ok: false }, { name: 'ui/c', ok: false, skipped: 'no ffmpeg' }]);
  fs.writeFileSync(path.join(dir, 'scenarios-3.json'), '{ not json');
  fs.writeFileSync(path.join(dir, 'unit-1.json'), JSON.stringify({ tests: [{ name: 'ui/a', ok: false }] }));
  const history = readHistory(dir);
  assert.deepEqual(history.map((run) => run.tests.length), [3, 2], 'newest first; unreadable and other layers\' reports are skipped');
  assert.equal(failLabel(history, 'ui/b'), 'regression (failed the last 2 of 2 recent runs)');
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'tools', 'flake-report.js'), '--scenarios', '--dir', dir], { encoding: 'utf8', windowsHide: true });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(cli.stdout.trim().split(/\r?\n/), ['Layer 3 fail rates over 2 saved runs', '2/2 (100.0%) ui/b', '1/2 (50.0%) ui/a']);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

finish('l3_flakes_test');
