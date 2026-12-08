'use strict';

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const {
  loadQuarantine, quarantineEntry, expiredQuarantine, quarantineProblems, assertQuarantineCurrent, tagQuarantined, collectResults,
} = require('../vscode/selection');

const entries = [
  { id: 'a/b/flaky', reason: 'r1', added: '2026-12-07', expires: '2026-12-21' },
  { id: 'c/d', reason: 'r2', added: '2026-11-01', expires: '2026-11-15' },
];

assert.equal(quarantineEntry('a/b/flaky', entries).reason, 'r1');
assert.equal(quarantineEntry('c/d/child', entries).reason, 'r2', 'a prefix id covers its children');
assert.equal(quarantineEntry('a/b/flaky2', entries), undefined, 'no partial-word match');
assert.equal(quarantineEntry('a/b', entries), undefined);

const now = new Date('2026-12-07T10:00:00Z');
assert.deepEqual(expiredQuarantine(entries, now).map((e) => e.id), ['c/d']);
assert.deepEqual(expiredQuarantine(entries, new Date('2026-12-21T23:00:00Z')).map((e) => e.id), ['c/d'], 'the expiry day itself still counts');
assert.deepEqual(expiredQuarantine(entries, new Date('2026-12-22T00:00:00Z')).map((e) => e.id), ['a/b/flaky', 'c/d']);
assert.match(quarantineProblems(entries, now)[0], /c\/d expired 2026-11-15/);
assert.throws(() => assertQuarantineCurrent(entries, now), /c\/d expired 2026-11-15/, 'an expired entry fails the run');
assert.equal(assertQuarantineCurrent(entries.slice(0, 1), now).length, 1, 'current entries pass through');

const tagged = tagQuarantined([
  { name: 'a/b/flaky', ok: false, problems: ['x'] },
  { name: 'a/b/flaky', ok: true },
  { name: 'a/b/other', ok: false, problems: ['y'] },
  { name: 'a/b/flaky', ok: true, skipped: 'n/a' },
  { name: 'a/b/flaky', ok: false, abort: true, problems: ['setup threw'] },
], entries);
assert.deepEqual(tagged[0], { name: 'a/b/flaky', ok: false, problems: ['x'], quarantined: 'r1', quarantinedFailure: true });
assert.equal(tagged[1].quarantined, 'r1');
assert.equal(tagged[1].quarantinedFailure, undefined);
assert.equal(tagged[2].ok, false, 'other checks still gate');
assert.equal(tagged[3].quarantined, undefined, 'skips are left alone');
assert.equal(tagged[4].quarantined, undefined, 'a setup abort is never quarantined');
assert.equal(tagged[4].ok, false);

const collected = collectResults('a/b', [{ name: 'flaky', ok: false, problems: ['x'] }], () => true, [], entries);
assert.equal(collected[0].name, 'a/b/flaky');
assert.equal(collected[0].ok, false, 'a quarantined failure keeps ok: false for flake history and --rerun-failed');
assert.ok(collected[0].quarantinedFailure);

const missing = collectResults('a/b', [], () => true, ['a/b/flaky'], entries);
assert.equal(missing.length, 1);
assert.equal(missing[0].ok, false);
assert.equal(missing[0].quarantined, undefined, 'a missing expected result is never quarantined');
assert.equal(missing[0].quarantinedFailure, undefined);

for (const e of loadQuarantine()) {
  assert.ok(e.id && e.reason, `entry ${e.id} has an id and a reason`);
  assert.match(e.added, /^\d{4}-\d\d-\d\d$/);
  assert.match(e.expires, /^\d{4}-\d\d-\d\d$/);
  assert.ok(e.added <= e.expires, `${e.id} expires after it was added`);
}
finish();
