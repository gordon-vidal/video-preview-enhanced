'use strict';
// tools/flake-report.js on synthetic reports (no saved test output needed).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalize, loadRuns, analyze, format } = require('../../tools/flake-report');

const l12 = (started, commit, results, extra = {}) => ({ layer: 'unit', started, commit, dirty: false, branch: 'feat/x', results, ...extra });
const l3 = (started, commit, tests, extra = {}) => ({ suite: 'thin', started, commit, dirty: false, branch: 'feat/x', tests, ...extra });
const r = (file, ok, skipped) => ({ file, ok, skipped });
const t = (name, ok, skipped) => ({ name, ok, skipped });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flake-report-'));
try {
  const files = {
    'unit-1.json': l12('2026-01-01T00:00:00Z', 'aaa', [r('a_test.js', true), r('b_test.js', true), r('c_test.js', false), r('skip.js', true, 'no ffmpeg')]),
    'unit-2.json': l12('2026-01-02T00:00:00Z', 'aaa', [r('a_test.js', false), r('b_test.js', true), r('c_test.js', false)]),
    'unit-3.json': l12('2026-01-03T00:00:00Z', 'bbb', [r('a_test.js', true), r('b_test.js', true), r('c_test.js', false)]),
    'unit-4.json': l12('2026-01-04T00:00:00Z', 'ccc', [r('a_test.js', false), r('b_test.js', false)], { dirty: true }),
    'unit-5.json': l12('2026-01-05T00:00:00Z', 'ccc', [r('a_test.js', true), r('b_test.js', true)], { dirty: true }),
    'scenarios-1.json': l3('2026-01-06T00:00:00Z', 'ddd', [t('seek/a', true), t('seek/a', false), t('seek/b', true), t('seek/skip', false, true)]),
    'scenarios-2.json': l3('2026-01-07T00:00:00Z', 'ddd', [t('seek/a', true), t('seek/b', true)]),
    'unit-old.json': { layer: 'unit', started: '2025-12-01T00:00:00Z', results: [r('a_test.js', true)] },
    'unit-bad.json': '{ not json',
    'other.json': { x: 1 },
  };
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));

  const origError = console.error;
  const skipped = [];
  console.error = (m) => skipped.push(m);
  const runs = loadRuns([dir, path.join(dir, 'missing')]);
  console.error = origError;
  assert.equal(runs.length, 8, 'unreadable and unrelated files are left out');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0], /unit-bad\.json/);
  assert.deepEqual(runs.map((x) => x.started), runs.map((x) => x.started).sort(), 'oldest first');

  assert.equal(normalize({ layer: 'unit', results: [] }, 'f').dirty, true, 'no commit recorded: never same-commit evidence');
  assert.equal(normalize(null, 'f'), null);
  assert.equal(normalize({ foo: 1 }, 'f'), null);

  const rep = analyze(runs);
  const row = (name) => rep.rows.find((x) => x.name === name);
  assert.equal(row('skip.js'), undefined, 'skips do not count');
  assert.equal(row('seek/skip'), undefined);

  const a = row('a_test.js');
  assert.deepEqual([a.total, a.failed, a.flaky, a.mixedCommits], [6, 2, true, ['aaa']], 'same clean commit, pass and fail');
  assert.equal(row('b_test.js').flaky, false, 'a failure on a dirty tree is not same-commit evidence');
  assert.equal(row('b_test.js').failed, 1);
  assert.equal(row('c_test.js').alwaysFails, true);
  assert.equal(row('c_test.js').flaky, false);
  assert.equal(row('c_test.js').quarantine, false);

  const s = row('seek/a');
  assert.deepEqual([s.suite, s.total, s.failed, s.flaky], ['l3:thin', 2, 1, true], 'duplicate names in one run collapse to failed');
  assert.equal(s.quarantine, false, 'two runs are too few to quarantine');
  assert.equal(analyze(runs, { minRuns: 2 }).rows.find((x) => x.name === 'seek/a').quarantine, true);
  assert.equal(a.quarantine, true, 'six runs, mixed on a clean commit');

  assert.equal(rep.rows[0].flaky, true, 'flaky rows first');

  const text = format(rep);
  assert.match(text, /# Flake report \(8 saved runs\)/);
  assert.match(text, /## Flaky: .*\(2\)/);
  assert.match(text, /2\/6 \(33\.3%\) `a_test\.js` \[unit\], mixed on 1 commit \*\*quarantine candidate\*\*/);
  assert.match(text, /## Failing every run, not flaky \(1\)\n- 3\/3 .*`c_test\.js`/);
  assert.match(text, /Quarantine candidates: `a_test\.js`$/);

  assert.match(format(analyze([])), /Quarantine candidates: none/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
finish('flake_report_test');
