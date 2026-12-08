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

// LOC ceilings: an agent can lower them, never raise, add or drop one without the maintainer (commit 1a918992 raised one alone)
const ceilings = (o) => JSON.stringify(o);
const ceilingFile = 'tools/loc-ratchet.json';
const ceil = (before, after) => cls(f(ceilingFile, 'M', { before: ceilings(before), after: ceilings(after) }));
const base = { 'media/engine.js': 100, 'ui/src/Stage.svelte': 50 };
assert.equal(ceil(base, { ...base, 'ui/src/Stage.svelte': 51 }).tier, 'humanGate', 'raising a ceiling needs the maintainer');
assert.match(land.refusals(ceil(base, { ...base, 'ui/src/Stage.svelte': 51 }), {}, policy).join(), /--allow-human-gate/);
assert.match(ceil(base, { ...base, 'ui/src/Stage.svelte': 51 }).gates[0].detail, /split the file instead.*ceiling raised 50 -> 51/);
assert.equal(ceil(base, { ...base, 'new.js': 10 }).tier, 'humanGate', 'a new entry is a new ceiling');
assert.equal(ceil(base, { 'media/engine.js': 100 }).tier, 'humanGate', 'dropping an entry un-ratchets the file');
assert.equal(ceil(base, { ...base, 'ui/src/Stage.svelte': 40 }).tier, 'auto', 'lowering a ceiling is the ratchet working');
assert.equal(ceil(base, base).tier, 'auto');
assert.equal(cls(f(ceilingFile)).tier, 'humanGate', 'no before/after: fail closed');
assert.deepEqual(land.ceilingLoosening(ceilings(base), '{'), ['(unparseable ceilings)']);
for (const p of ['test/host/loc_ratchet_test.js', 'tools/check-loc-ratchet.js']) {
  assert.equal(cls(f(p)).tier, 'humanGate', `${p} is human-gated`);
  assert.match(land.refusals(cls(f(p)), {}, policy).join(), /--allow-human-gate/, `${p} is refused until the maintainer approves`);
}

// clean linear history: no merge commits and no t3/ merge messages reach main
const commit = (sha, subject, parents = ['p']) => ({ sha: sha.padEnd(40, '0'), parents, subject });
assert.deepEqual(land.historyViolations([commit('a1', 'fix(audio): heard record on drain'), commit('a2', 'Merge remote notes into docs')]), [], 'ordinary commits pass');
assert.equal(land.historyViolations([commit('b1', "Merge branch 't3/harden-land-guards'")]).length, 1);
assert.equal(land.historyViolations([commit('b2', "Merge commit '1789214b' into t3/fix-audio-review-findings")]).length, 1);
assert.match(land.historyViolations([commit('b3', 'Merge main into feature', ['p', 'q'])])[0], /merge commit/, 'any real merge commit is refused');
assert.deepEqual(land.historyViolations([commit('b4', 'Merge main into feature', ['p', 'q'])], { allowMerges: true }), []);
assert.equal(land.historyViolations([commit('b5', "Merge commit 'x' into t3/y", ['p', 'q'])], { allowMerges: true }).length, 1, 'the message is refused even where merges are allowed');
const log = ['aaaaaaaa\tp1\tfix: a', "bbbbbbbb\tp1 p2\tMerge branch 't3/x' into main", 'cccccccc\t\troot\tab'].join('\n');
assert.deepEqual(land.parseCommitLog(log).map((c) => c.parents.length), [1, 2, 0]);
assert.equal(land.parseCommitLog(log)[2].subject, 'root\tab');
assert.equal(land.historyViolations(land.parseCommitLog(log)).length, 1);

finish('land.js: autoVisual visual gate, the holdout tamper guard, LOC ceiling gate and clean-history guard');
