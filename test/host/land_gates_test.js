'use strict';
// tools/land.js: autoVisual carries its own visual gate, and holdout files (policy protectedTests) fail closed unless
// the maintainer approved the edit with a reason; --allow-human-gate alone never covers them.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const land = require('../../tools/land');

const ROOT = path.resolve(__dirname, '..', '..');
const policy = JSON.parse(fs.readFileSync(path.join(ROOT, 'policy', 'autonomy.json'), 'utf8'));
const f = (p, status = 'M', extra = {}) => ({ path: p, status, ...extra });
const cls = (...files) => land.classifyDiff(files, {}, policy);

// autoVisual is not plain auto
const visual = cls(f('ui/src/Bar.svelte'));
assert.equal(visual.tier, 'autoVisual');
const vg = land.visualGate('autoVisual');
assert.equal(vg.requireTwin, true, 'the twin must exist for a visual change');
assert.ok(vg.premergeArgs.includes('--with-vscode-smoke'), 'premerge adds the real VS Code smoke');
assert.ok(vg.steps.some((s) => s.args[0] === 'test/twin/check-ledger.js'), 'the parity ledger is checked');
for (const s of vg.steps) assert.ok(fs.existsSync(path.join(ROOT, s.args[0])), `visual gate step exists: ${s.args[0]}`);
assert.deepEqual(land.visualGate('auto'), { premergeArgs: [], requireTwin: false, steps: [] });
assert.ok(land.describeGates('autoVisual').some((l) => /visual gate/.test(l)), 'check-only output names the visual gate');
assert.ok(!land.describeGates('auto').some((l) => /visual gate/.test(l)));
assert.deepEqual(land.refusals(visual, {}, policy), [], 'autoVisual lands without a human once its gate passes');

// holdout guard: fail closed by default
for (const [p, st] of [['test/vscode/journeys/journeys.js', 'M'], ['test/vscode/journeys/new.js', 'A'], ['test/twin/specs/svelte-surfaces.spec.js', 'D'], ['test/twin/parity-ledger.json', 'M']]) {
  const c = cls(f(p, st));
  assert.equal(c.tier, 'humanGate', p);
  assert.equal(c.holdout.length, 1, p);
  assert.match(land.refusals(c, {}, policy).join(), /--allow-holdout-edit/, `${p} is refused by default`);
  assert.match(land.refusals(c, { allowHumanGate: true }, policy).join(), /--allow-holdout-edit/, `${p}: --allow-human-gate alone is not enough`);
  assert.deepEqual(land.refusals(c, { holdoutReason: 'journey renamed with the feature' }, policy), [], `${p} lands with an approved reason`);
}
const away = cls(f('test/old/a.js', 'R', { from: 'test/vscode/journeys/a.js' }));
assert.ok(away.holdout.some((h) => h.path === 'test/vscode/journeys/a.js'), 'renaming a holdout file away is a holdout edit');
const mixed = cls(f('test/vscode/journeys/a.js'), f('tools/land.js'));
assert.match(land.refusals(mixed, { holdoutReason: 'approved reason here' }, policy).join(), /--allow-human-gate/, 'holdout approval does not cover other gated paths');
assert.deepEqual(land.refusals(mixed, { holdoutReason: 'approved reason here', allowHumanGate: true }, policy), []);
assert.deepEqual(cls(f('test/host/x_test.js', 'D')).holdout, [], 'only holdout paths are guarded');

// parity ledger weakening is named
const ledger = (rows) => JSON.stringify({ rows });
const before = ledger([{ id: 'a', status: 'passing', twinSpec: 's:a' }, { id: 'b', status: 'passing', twinSpec: 's:b' }, { id: 'c', status: 'passing', twinSpec: 's:c' }, { id: 'd', status: 'pending' }]);
const after = ledger([{ id: 'b', status: 'pending', twinSpec: null }, { id: 'c', status: 'passing', twinSpec: 's:other' }, { id: 'd', status: 'passing', twinSpec: 's:d' }, { id: 'e', status: 'pending' }]);
assert.deepEqual(land.ledgerWeakening(before, after), ['row a removed', 'row b demoted from passing to pending', 'row c twinSpec changed']);
assert.deepEqual(land.ledgerWeakening(before, before), []);
assert.deepEqual(land.ledgerWeakening(undefined, after), ['(no before/after: treated as weakened)']);
assert.deepEqual(land.ledgerWeakening(before, '{'), ['(unparseable ledger)']);
const weak = cls(f('test/twin/parity-ledger.json', 'M', { before, after }));
assert.match(weak.holdout[0].detail, /weakens the ledger: row a removed/);
assert.doesNotMatch(cls(f('test/twin/parity-ledger.json', 'M', { before, after: before })).holdout[0].detail, /weakens/);

// the flag needs a reason
assert.equal(land.parseArgs(['b', '--allow-holdout-edit', 'journey moved with the feature']).holdoutReason, 'journey moved with the feature');
assert.equal(land.parseArgs(['b', '--allow-holdout-edit=journey moved with the feature']).holdoutReason, 'journey moved with the feature');
assert.throws(() => land.parseArgs(['b', '--allow-holdout-edit']), /needs a reason/);
assert.throws(() => land.parseArgs(['b', '--allow-holdout-edit', 'ok']), /needs a reason/);
assert.throws(() => land.parseArgs(['b', '--allow-holdout-edit', '--dry-run']), /needs a reason/);
assert.equal(land.parseArgs(['b']).holdoutReason, '');

finish('land.js: autoVisual visual gate and the holdout tamper guard');
