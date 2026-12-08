'use strict';
// tools/land.js: autoVisual carries its own visual gate, and holdout files (policy protectedTests) fail closed unless
// the maintainer approved the edit with a reason; --allow-human-gate alone never covers them.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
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
for (const p of ['test/host/loc_ratchet_test.js', 'tools/check-loc-ratchet.js', 'tools/verify-fast.js', 'test/host/verify_fast_test.js', 'tools/premerge.js']) {
  assert.equal(cls(f(p)).tier, 'humanGate', `${p} is human-gated`);
  assert.match(land.refusals(cls(f(p)), {}, policy).join(), /--allow-human-gate/, `${p} is refused until the maintainer approves`);
}

// a ceiling file renamed away, or holding something other than an object, is loosened
const moved = cls(f('tools/old-ratchet.json', 'R', { from: ceilingFile, before: ceilings(base), after: ceilings(base) }));
assert.equal(moved.tier, 'humanGate', 'renaming the ceiling file away is gated');
assert.equal(moved.gates.find((g) => g.rule === 'loc-ceiling').path, ceilingFile);
assert.equal(cls(f(ceilingFile, 'D')).tier, 'humanGate', 'deleting the ceiling file is gated');
for (const odd of ['null', '[]', '3', '"x"']) {
  assert.deepEqual(land.ceilingLoosening(odd, ceilings(base)), ['(unparseable ceilings)'], `before=${odd}`);
  assert.deepEqual(land.ceilingLoosening(ceilings(base), odd), ['(unparseable ceilings)'], `after=${odd}`);
}
assert.equal(ceil(base, null).tier, 'humanGate', 'a null ceiling file fails closed instead of crashing');

// frozen-file allowlist: an agent can only shrink it; adding an entry (legacy JS/.d.ts exception) needs the maintainer
const allow = (before, after) => cls(f('tools/legacy-js-allowlist.json', 'M', { before: JSON.stringify(before), after: JSON.stringify(after) }));
const frozen = { js: ['media/a.js', 'media/b.js'], dts: ['src/a.d.ts'] };
assert.equal(allow(frozen, { js: ['media/a.js'], dts: [] }).tier, 'auto', 'removing entries is the ratchet working');
assert.equal(allow(frozen, frozen).tier, 'auto');
assert.equal(allow(frozen, { ...frozen, js: [...frozen.js, 'media/new.js'] }).tier, 'humanGate', 'a new JavaScript exception needs the maintainer');
assert.match(allow(frozen, { ...frozen, dts: [...frozen.dts, 'media/new.d.ts'] }).gates[0].detail, /port the file to TypeScript.*dts: media\/new\.d\.ts added/);
assert.equal(allow(frozen, { ...frozen, md: ['x'] }).tier, 'humanGate', 'a new list kind is an added entry');
assert.equal(cls(f('tools/legacy-js-allowlist.json')).tier, 'humanGate', 'no before/after: fail closed');
assert.equal(cls(f('tools/legacy-js-allowlist.json', 'D')).tier, 'humanGate', 'deleting the allowlist is gated');
assert.equal(cls(f('tools/other.json', 'R', { from: 'tools/legacy-js-allowlist.json', before: '{}', after: '{}' })).tier, 'humanGate', 'renaming the allowlist away is gated');
assert.deepEqual(land.allowlistGrowth('{"js":[]}', '{"js":"x"}'), ['(unparseable allowlist)']);
assert.deepEqual(land.allowlistGrowth('[]', '{}'), ['(unparseable allowlist)']);
assert.equal(allow(frozen, null).tier, 'humanGate', 'a null allowlist fails closed instead of crashing');
for (const p of ['tools/check-no-new-js.js', 'test/host/check_no_new_js_test.js']) assert.equal(cls(f(p)).tier, 'humanGate', `${p} is human-gated`);

// the package.json scripts that wire verify:fast and the ratchet need the maintainer; other script edits do not
const pkg = (...lines) => cls(f('package.json', 'M', { before: '{"scripts":{}}', after: '{"scripts":{}}', patch: lines.join('\n') }));
assert.equal(pkg('-    "verify:fast": "node tools/verify-fast.js",', '+    "verify:fast": "echo skipped",').tier, 'humanGate');
assert.equal(pkg('+    "check-loc-ratchet": "node tools/check-loc-ratchet.js --update",').tier, 'humanGate');
assert.equal(pkg('+    "lint:extra": "node tools/extra.js",').tier, 'auto', 'ordinary script updates stay automatic');

// post-rebase re-classification: a merge commit that reverts a ceiling raise hides it from the branch-tip diff, but the
// rebase replays the raising commit, so land must look at the rebased result too
const gitIn = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=you@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'land-gates-'));
try {
  const repo = path.join(sandbox, 'repo');
  fs.mkdirSync(path.join(repo, 'tools'), { recursive: true });
  gitIn(repo, 'init', '-q', '-b', 'main');
  const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
  write(repo, 'tools/loc-ratchet.json', ceilings({ 'a.js': 100 }));
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  gitIn(repo, 'checkout', '-q', '-b', 'side');
  write(repo, 'other.txt', 'side');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'side work');
  gitIn(repo, 'checkout', '-q', '-b', 'feature', 'main');
  write(repo, 'tools/loc-ratchet.json', ceilings({ 'a.js': 200 }));
  gitIn(repo, 'commit', '-q', '-am', 'raise the ceiling');
  gitIn(repo, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  write(repo, 'tools/loc-ratchet.json', ceilings({ 'a.js': 100 }));
  gitIn(repo, 'commit', '-q', '-am', 'merge side');
  const tip = gitIn(repo, 'rev-parse', 'HEAD');
  const tipDiff = land.gatherDiff(repo, 'origin/main', tip, policy);
  const pre = land.classifyDiff(tipDiff.files, tipDiff.diffStat, policy);
  assert.equal(pre.tier, 'auto', 'the branch tip shows no ceiling change, so the pre-rebase classification is auto');
  const wt = path.join(sandbox, 'wt');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'land-tmp', wt, tip);
  gitIn(wt, 'rebase', 'origin/main');
  const drift = land.postRebaseDrift(wt, policy, pre, {});
  assert.ok(drift.some((d) => /tier auto -> humanGate/.test(d)), drift.join('\n'));
  assert.ok(drift.some((d) => /ceiling raised 100 -> 200/.test(d)), drift.join('\n'));
  assert.deepEqual(land.postRebaseDrift(wt, policy, { tier: 'humanGate' }, { allowHumanGate: true }), [], 'an approved human-gated landing is not drift');
  assert.ok(land.postRebaseDrift(wt, policy, { tier: 'humanGate' }, {}).some((d) => /--allow-human-gate/.test(d)), 'still refused without the approval');
} finally {
  fs.rmSync(sandbox, { recursive: true, force: true });
}

// clean linear history: no merge commits and no t3/ merge messages reach main
const commit = (sha, subject, parents = ['p']) => ({ sha: sha.padEnd(40, '0'), parents, subject });
assert.deepEqual(land.historyViolations([commit('a1', 'fix(audio): heard record on drain'), commit('a2', 'Merge remote notes into docs')]), [], 'ordinary commits pass');
assert.equal(land.historyViolations([commit('b0', "MERGE BRANCH 'T3/Shouting'")]).length, 1, 'the t3/ merge message check ignores case');
assert.equal(land.historyViolations([commit('b1', "Merge branch 't3/harden-land-guards'")]).length, 1);
assert.equal(land.historyViolations([commit('b2', "Merge commit '1789214b' into t3/fix-audio-review-findings")]).length, 1);
assert.match(land.historyViolations([commit('b3', 'Merge main into feature', ['p', 'q'])])[0], /merge commit/, 'any real merge commit is refused');
assert.deepEqual(land.historyViolations([commit('b4', 'Merge main into feature', ['p', 'q'])], { allowMerges: true }), []);
assert.equal(land.historyViolations([commit('b5', "Merge commit 'x' into t3/y", ['p', 'q'])], { allowMerges: true }).length, 1, 'the message is refused even where merges are allowed');
const log = ['aaaaaaaa\tp1\tfix: a', "bbbbbbbb\tp1 p2\tMerge branch 't3/x' into main", 'cccccccc\t\troot\tab'].join('\n');
assert.deepEqual(land.parseCommitLog(log).map((c) => c.parents.length), [1, 2, 0]);
assert.equal(land.parseCommitLog(log)[2].subject, 'root\tab');
assert.equal(land.historyViolations(land.parseCommitLog(log)).length, 1);

// conventional branch names: main, or <prefix>/<lowercase-kebab-topic>
for (const ok of ['main', 'feat/web-export', 'fix/audio-gap-2', 'chore/harness-trim', 'ci/npm-10', 'docs/x', 'refactor/a-b-c', 'perf/0-fast', 'test/t']) {
  assert.equal(land.isValidBranchName(ok), true, ok);
  assert.equal(land.checkBranchName(ok), null, ok);
}
for (const bad of ['t3/foo', 'codex/bar', 'agent/baz', 'claude/qux', 'worktree-agent-1', 'feature/foo', 'feat/Upper', 'feat/under_score', 'random', 'feat/', 'feat', 'feat/-x', 'feat/a/b', 'Main', 'main/x', 'feat/a b', '']) {
  assert.equal(land.isValidBranchName(bad), false, JSON.stringify(bad));
  const why = land.checkBranchName(bad);
  assert.match(why, /feat, fix, docs, refactor, perf, test, chore, ci/, 'the message names the allowed prefixes');
  assert.match(why, /fix\/short-topic/, 'the message gives an example');
}

// land.js refuses a bad branch name before touching git, unless overridden
const landCli = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'land.js'), ...args], { cwd: ROOT, encoding: 'utf8' });
for (const bad of ['t3/foo', 'codex/bar', 'feat/Upper']) {
  const r = landCli(bad, '--check-only');
  assert.equal(r.status, 2, `${bad}: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /not allowed.*fix\/short-topic/, bad);
  assert.match(r.stderr, /--allow-branch-name/, bad);
}
assert.equal(land.parseArgs(['t3/foo', '--allow-branch-name']).allowBranchName, true);
assert.equal(land.parseArgs(['fix/x']).allowBranchName, false);

// pushed refs: tags, deletions and other namespaces pass; bad branch names fail
const Z = '0'.repeat(40);
const S = 'a'.repeat(40);
const refLine = (local, remote, localSha = S) => `${local} ${localSha} ${remote} ${Z}`;
assert.deepEqual(land.pushRefViolations(''), []);
assert.deepEqual(land.pushRefViolations([refLine('refs/heads/main', 'refs/heads/main'), refLine('refs/heads/fix/a', 'refs/heads/fix/a')].join('\n')), []);
assert.deepEqual(land.pushRefViolations(refLine('refs/tags/T3-Bad', 'refs/tags/T3-Bad')), [], 'tags are not branches');
assert.deepEqual(land.pushRefViolations(refLine('(delete)', 'refs/heads/t3/old', Z)), [], 'deleting an old bad branch is allowed');
assert.deepEqual(land.pushRefViolations(refLine('refs/notes/x', 'refs/notes/x')), []);
assert.equal(land.pushRefViolations([refLine('refs/heads/ok', 'refs/heads/t3/foo'), refLine('refs/heads/fix/a', 'refs/heads/fix/a'), refLine('HEAD', 'refs/heads/Bad')].join('\r\n')).length, 2);

// .githooks/pre-push end to end (git-lfs stubbed so the LFS step needs no remote)
const hook = path.join(ROOT, '.githooks', 'pre-push');
const findSh = () => {
  if (process.platform !== 'win32') return 'sh';
  const exec = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
  const candidates = [path.join(exec, '..', '..', '..', 'usr', 'bin', 'sh.exe'), path.join(exec, '..', '..', '..', 'bin', 'sh.exe'), 'sh'];
  return candidates.find((c) => c === 'sh' || fs.existsSync(c));
};
const stubs = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-push-lfs-'));
try {
  fs.writeFileSync(path.join(stubs, 'git-lfs'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const sh = findSh();
  const sep = process.platform === 'win32' ? ';' : ':';
  const push = (stdin) => spawnSync(sh, [hook, 'origin', 'https://example.invalid/r.git'], { cwd: ROOT, input: stdin, encoding: 'utf8', env: { ...process.env, PATH: `${stubs}${sep}${process.env.PATH}` } });
  assert.match(fs.readFileSync(hook, 'utf8'), /git lfs pre-push/, 'the LFS step stays in the hook');
  for (const [label, stdin] of [
    ['main', refLine('refs/heads/main', 'refs/heads/main')],
    ['a valid branch', refLine('refs/heads/fix/audio-gap-2', 'refs/heads/fix/audio-gap-2')],
    ['a tag', refLine('refs/tags/v1.0.0', 'refs/tags/v1.0.0')],
    ['a branch deletion', refLine('(delete)', 'refs/heads/t3/legacy', Z)],
    ['an empty push', ''],
  ]) {
    const r = push(stdin ? `${stdin}\n` : '');
    assert.equal(r.status, 0, `${label}: ${r.stdout}${r.stderr}`);
  }
  for (const bad of ['t3/foo', 'codex/bar', 'feat/Upper', 'random']) {
    const r = push(`${refLine(`refs/heads/${bad}`, `refs/heads/${bad}`)}\n`);
    assert.notEqual(r.status, 0, `${bad} must be refused`);
    assert.match(r.stderr, /not allowed.*git branch -m/, bad);
  }
  const mixed = push(`${refLine('refs/heads/main', 'refs/heads/main')}\n${refLine('refs/heads/t3/x', 'refs/heads/t3/x')}\n`);
  assert.notEqual(mixed.status, 0, 'one bad branch among good refs fails the push');
} finally {
  fs.rmSync(stubs, { recursive: true, force: true });
}

finish('land.js: autoVisual visual gate, the holdout tamper guard, LOC ceiling gate, clean-history guard and conventional branch names');
