'use strict';
// tools/land.js: autoVisual carries its own visual gate, and holdout files (policy protectedTests) fail closed unless
// the maintainer approved the edit with a reason; --allow-human-gate alone never covers them. Landing goes through a PR:
// thin premerge, auto-merge only for auto and autoVisual, and --dry-run runs neither the push nor gh.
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

// ESLint bulk suppressions ({file: {rule: {count}}}): an agent can lower or prune them, never add, raise or malform one
// without the maintainer (commit 1a918992 raised a ceiling alone)
const ceilings = (o) => JSON.stringify(o);
const ceilingFile = 'config/eslint-suppressions.json';
const ceil = (before, after) => cls(f(ceilingFile, 'M', { before: ceilings(before), after: ceilings(after) }));
const sup = (before, after) => ceil(before, after).tier;
const base = { 'media/engine.js': { complexity: { count: 3 }, 'max-depth': { count: 1 } }, 'src/a.js': { complexity: { count: 2 } } };
const raised = { ...base, 'src/a.js': { complexity: { count: 3 } } };
assert.equal(sup(base, raised), 'humanGate', 'a raised count needs the maintainer');
assert.match(land.refusals(ceil(base, raised), {}, policy).join(), /--allow-human-gate/);
assert.match(ceil(base, raised).gates[0].detail, /fix the finding instead.*src\/a\.js \[complexity\]: count raised 2 -> 3/);
assert.equal(ceil(base, raised).gates[0].rule, 'suppression-ceiling');
assert.equal(sup(base, { ...base, 'src/new.js': { complexity: { count: 1 } } }), 'humanGate', 'a new suppressed file');
assert.equal(sup(base, { ...base, 'src/a.js': { complexity: { count: 2 }, 'max-params': { count: 1 } } }), 'humanGate', 'a new rule under an existing file');
assert.equal(sup(base, { ...base, 'src/a.js': { complexity: { count: '3' } } }), 'humanGate', 'a string count is malformed');
for (const count of [0, -1, 1.5]) {
  assert.equal(sup(base, { ...base, 'src/a.js': { complexity: { count } } }), 'humanGate', 'suppression counts must be positive integers');
}
assert.equal(sup(base, { ...base, 'src/a.js': { complexity: {} } }), 'humanGate', 'a missing count is malformed');
assert.equal(sup(base, { ...base, 'src/a.js': 5 }), 'humanGate', 'nested to flat');
assert.equal(sup({ ...base, 'src/a.js': 5 }, base), 'humanGate', 'flat to nested');
assert.equal(sup({ ...base, 'src/a.js': 5 }, { ...base, 'src/a.js': 5 }), 'humanGate', 'a malformed entry stays gated while it lasts');
assert.equal(sup(base, { ...base, 'src/a.js': { complexity: { count: 1 } } }), 'auto', 'a lowered count is the ratchet working');
assert.equal(sup(base, { 'media/engine.js': base['media/engine.js'] }), 'auto', 'a pruned file');
assert.equal(sup(base, { ...base, 'media/engine.js': { complexity: { count: 3 } } }), 'auto', 'a pruned rule');
assert.equal(sup(base, base), 'auto');
assert.equal(cls(f(ceilingFile)).tier, 'humanGate', 'no before/after: fail closed');
assert.deepEqual(land.ceilingLoosening(ceilings(base), '{'), ['(unparseable ceilings)']);
for (const p of ['tools/check-comments.js', 'tools/verify-fast.js', 'tools/premerge.js', 'config/eslint.config.cjs', 'config/eslint-directives.cjs']) {
  assert.equal(cls(f(p)).tier, 'humanGate', `${p} is human-gated`);
  assert.match(land.refusals(cls(f(p)), {}, policy).join(), /--allow-human-gate/, `${p} is refused until the maintainer approves`);
}

// the suppressions file renamed away, deleted or holding something other than an object, is loosened
const moved = cls(f('config/old-suppressions.json', 'R', { from: ceilingFile, before: ceilings(base), after: ceilings(base) }));
assert.equal(moved.tier, 'humanGate', 'renaming the suppressions file away is gated');
assert.equal(moved.gates.find((g) => g.rule === 'suppression-ceiling').path, ceilingFile);
assert.equal(cls(f(ceilingFile, 'D')).tier, 'humanGate', 'deleting the suppressions file is gated');
for (const odd of ['null', '[]', '3', '"x"']) {
  assert.deepEqual(land.ceilingLoosening(odd, ceilings(base)), ['(unparseable ceilings)'], `before=${odd}`);
  assert.deepEqual(land.ceilingLoosening(ceilings(base), odd), ['(unparseable ceilings)'], `after=${odd}`);
}
assert.equal(ceil(base, null).tier, 'humanGate', 'a null suppressions file fails closed instead of crashing');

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
assert.equal(cls(f('tools/check-no-new-js.js')).tier, 'humanGate', 'the check behind the allowlist is human-gated');

// the package.json scripts CI runs need the maintainer; other script edits do not
const pkg = (...lines) => cls(f('package.json', 'M', { before: '{"scripts":{}}', after: '{"scripts":{}}', patch: lines.join('\n') }));
assert.equal(pkg('-    "verify:fast": "node tools/verify-fast.js",', '+    "verify:fast": "echo skipped",').tier, 'humanGate');
assert.equal(pkg('-    "build": "node tools/build-all.js",').tier, 'humanGate');
assert.equal(pkg('+    "lint:extra": "node tools/extra.js",').tier, 'auto', 'ordinary script updates stay automatic');

// post-rebase re-classification: a merge commit that reverts a suppression raise hides it from the branch-tip diff, but the
// rebase replays the raising commit, so land must look at the rebased result too
const gitIn = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=you@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'land-gates-'));
try {
  const repo = path.join(sandbox, 'repo');
  fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
  gitIn(repo, 'init', '-q', '-b', 'main');
  const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
  write(repo, ceilingFile, ceilings({ 'a.js': { complexity: { count: 1 } } }));
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  gitIn(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  gitIn(repo, 'checkout', '-q', '-b', 'side');
  write(repo, 'other.txt', 'side');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'side work');
  gitIn(repo, 'checkout', '-q', '-b', 'feature', 'main');
  write(repo, ceilingFile, ceilings({ 'a.js': { complexity: { count: 2 } } }));
  gitIn(repo, 'commit', '-q', '-am', 'raise the suppression');
  gitIn(repo, 'merge', '-q', '--no-ff', '--no-commit', 'side');
  write(repo, ceilingFile, ceilings({ 'a.js': { complexity: { count: 1 } } }));
  gitIn(repo, 'commit', '-q', '-am', 'merge side');
  const tip = gitIn(repo, 'rev-parse', 'HEAD');
  const tipDiff = land.gatherDiff(repo, 'origin/main', tip, policy);
  const pre = land.classifyDiff(tipDiff.files, tipDiff.diffStat, policy);
  assert.equal(pre.tier, 'auto', 'the branch tip shows no suppression change, so the pre-rebase classification is auto');
  const wt = path.join(sandbox, 'wt');
  gitIn(repo, 'worktree', 'add', '-q', '-b', 'land-tmp', wt, tip);
  gitIn(wt, 'rebase', 'origin/main');
  const drift = land.postRebaseDrift(wt, policy, pre, {});
  assert.ok(drift.some((d) => /tier auto -> humanGate/.test(d)), drift.join('\n'));
  assert.ok(drift.some((d) => /count raised 1 -> 2/.test(d)), drift.join('\n'));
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
  const sh = findSh();
  const realGitBin = spawnSync(sh, ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(path.join(stubs, 'git-lfs'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  // Windows git.exe resolves git-lfs.exe from its own libexec dir before PATH, so intercept `git lfs` at the sh boundary.
  fs.writeFileSync(
    path.join(stubs, 'git'),
    `#!/bin/sh\nif [ "$1" = "lfs" ]; then exit 0; fi\nexec "${realGitBin}" "$@"\n`,
    { mode: 0o755 },
  );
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

// premerge: thin by default for PR landing (CI runs the full matrix), full on request
const premerge = require('../../tools/premerge');
const thin = premerge.buildPlan({ root: ROOT, thin: true });
assert.deepEqual(thin.map((s) => s.id), ['build', 'verify', 'tests'], 'thin premerge skips the twin');
assert.equal(thin[2].cmd, 'node test/run.js unit engine --changed');
assert.equal(thin[2].env.CI, 'true');
assert.equal(thin[0].stopOnFail, true, 'a failed build still stops the thin gate');
const fullPlan = premerge.buildPlan({ root: ROOT });
assert.equal(fullPlan[2].cmd, 'node test/run.js unit engine', 'the default stays the full gate');
assert.equal(fullPlan.some((s) => s.id === 'twin'), fs.existsSync(path.join(ROOT, 'test', 'twin', 'run.js')));
assert.ok(premerge.buildPlan({ root: ROOT, thin: true, withVscodeSmoke: true }).some((s) => s.cmd === 'node test/run.js vscode --smoke'), 'autoVisual keeps the VS Code smoke in thin mode');
assert.equal(land.premergeMode({}), 'thin');
assert.equal(land.premergeMode({ full: true }), 'full');
assert.deepEqual(land.premergeArgs('auto', {}), ['--thin']);
assert.deepEqual(land.premergeArgs('auto', { full: true }), []);
assert.deepEqual(land.premergeArgs('autoVisual', {}), ['--thin', '--with-vscode-smoke']);
assert.deepEqual(land.premergeArgs('autoVisual', { full: true }), ['--with-vscode-smoke']);
assert.match(land.describeGates('auto')[0], /premerge --thin.*CI runs the full matrix/);
assert.match(land.describeGates('auto', { full: true })[0], /twin when present/);

// new flags
const po = land.parseArgs(['fix/x', '--full', '--open-pr', '--evidence', 'compare-wipe: passed, wipe touched', '--evidence=smoke: passed']);
assert.deepEqual([po.full, po.openPr, po.evidence], [true, true, ['compare-wipe: passed, wipe touched', 'smoke: passed']]);
assert.deepEqual([land.parseArgs(['fix/x']).full, land.parseArgs(['fix/x']).openPr, land.parseArgs(['fix/x']).evidence], [false, false, []]);
assert.equal(land.parseArgs(['fix/x', '--full', '--thin']).full, false);
assert.throws(() => land.parseArgs(['fix/x', '--evidence']), /--evidence needs a text/);
assert.throws(() => land.parseArgs(['fix/x', '--evidence', '--dry-run']), /--evidence needs a text/);
assert.throws(() => land.parseArgs(['fix/x', '--direct']), /unknown option/);
assert.equal(landCli('fix/x', '--evidence').status, 2, 'a bad flag stops before git');

// merge decision: auto-merge for auto and autoVisual, a human for humanGate, exit 3 while approval is missing
const decide = (c, o = {}) => land.mergeDecision(c.tier, o, land.refusals(c, o, policy));
assert.deepEqual([decide(cls(f('src/ts/a.ts'))).action, decide(cls(f('src/ts/a.ts'))).exit], ['auto', 0]);
assert.deepEqual([decide(visual).action, decide(visual).exit], ['auto', 0], 'autoVisual auto-merges once its gate passed');
const gated = cls(f('tools/land.js'));
assert.deepEqual([decide(gated).action, decide(gated).exit], ['refuse', 3], 'humanGate without approval stops');
assert.deepEqual([decide(gated, { openPr: true }).action, decide(gated, { openPr: true }).exit], ['review', 3], '--open-pr opens a review PR and still says a human must act');
assert.deepEqual([decide(gated, { allowHumanGate: true }).action, decide(gated, { allowHumanGate: true }).exit], ['review', 0], 'approved humanGate gets a PR but never auto-merge');
const hold = cls(f('test/twin/specs/a.spec.js'));
assert.equal(decide(hold, { allowHumanGate: true }).action, 'refuse', '--allow-human-gate alone does not open a holdout PR');
assert.equal(decide(hold, { holdoutReason: 'spec moved with the feature' }).action, 'review');

// push plan: never forced
const A = 'a'.repeat(40); const B = 'b'.repeat(40); const C = 'c'.repeat(40);
const pp = (o) => land.pushPlan({ branch: 'fix/x', remoteSha: '', sha: A, tip: B, remoteInSha: false, remoteInTip: false, tipLinear: true, ...o });
assert.deepEqual([pp({}).action, pp({}).push, pp({}).head], ['create', A, A]);
assert.deepEqual([pp({ remoteSha: A }).action, pp({ remoteSha: A }).push], ['none', '']);
assert.deepEqual([pp({ remoteSha: C, remoteInSha: true }).action, pp({ remoteSha: C, remoteInSha: true }).push], ['update', A]);
assert.deepEqual([pp({ remoteSha: B, remoteInTip: true }).action, pp({ remoteSha: B, remoteInTip: true }).head], ['none', B], 'an earlier push of the tip is reused, not overwritten');
assert.deepEqual([pp({ remoteSha: C, remoteInTip: true }).action, pp({ remoteSha: C, remoteInTip: true }).push], ['update-tip', B]);
assert.equal(pp({ remoteSha: C, remoteInTip: true, tipLinear: false }).action, 'diverged', 'an unrebased tip with merge commits is never pushed');
assert.equal(pp({ remoteSha: C }).action, 'diverged');
assert.match(pp({ remoteSha: C }).detail, /not tested.*never force-pushes/);

// PR title and body
assert.equal(land.prTitle('fix/x', ['fix(audio): drain the tail']), 'fix(audio): drain the tail');
assert.equal(land.prTitle('feat/pr-based-landing', ['a', 'b']), 'feat: pr based landing');
assert.equal(land.prTitle('t3/odd', ['a', 'b']), 't3/odd');
const receipt = (o = {}) => ({
  branch: 'fix/x', tip: B, sha: A, base: 'origin/main 123456789', cls: cls(f('src/ts/a.ts')), decision: land.mergeDecision('auto', {}, []), refused: [],
  premerge: { mode: 'thin', steps: [{ label: 'wt-ready', ms: 1000 }, { label: 'premerge --thin', ms: 61000 }], plan: thin.map((s) => s.label) },
  push: { detail: 'create origin/fix/x at aaaaaaaaa' }, evidence: [], notes: [], ...o,
});
const body = land.renderPrBody(receipt());
for (const re of [/Policy tier \| `auto`/, /auto-merge \(rebase\)/, /Tamper guard \| clean/, /Holdout guard \| no holdout files/, /thin: passed in 62\.0 s/, /`node test\/run\.js unit engine --changed`/, /Tested as \| `aaaaaaaaa`, rebased onto `origin\/main 123456789`/, /_none given_/]) assert.match(body, re);
assert.doesNotMatch(body, /Needs the maintainer|Human-gated changes|\w@\w|[A-Z]:\\/, 'no review sections for a clean auto PR, and no personal data');
const review = land.renderPrBody(receipt({
  cls: { tier: 'humanGate', gates: [{ path: 'tools/land.js', detail: 'human-gated path' }], tamper: [{ path: 'test/twin/specs/a.spec.js', detail: '1 net assertion(s) removed' }], holdout: [{ path: 'test/twin/specs/a.spec.js', detail: 'holdout file modified' }] },
  decision: land.mergeDecision('humanGate', { openPr: true }, ['x']), refused: ['human-gated paths changed: rerun with --allow-human-gate once the maintainer approved'],
  evidence: ['compare-wipe (wipe drag touched): passed'], notes: ['tier auto -> humanGate'],
}));
for (const re of [/Policy tier \| `humanGate`/, /a human reviews and merges \(no auto-merge\)/, /\*\*1 finding\(s\)\*\*/, /\*\*not approved\*\*/, /### Needs the maintainer/, /`tools\/land\.js`: human-gated path/, /net assertion/, /- compare-wipe \(wipe drag touched\): passed/, /### Post-rebase notes/]) assert.match(review, re);
assert.match(land.renderPrBody(receipt({ cls: visual })), /none given beyond the local VS Code smoke/);
assert.doesNotMatch(body, /Review flags/, 'nothing to flag, no section');
assert.match(body, /\| Size \| 0 changed lines \|/, 'the size is reported without a limit');
const lossy = land.classifyDiff([f('test/engine/a_test.js', 'M', { patch: '-assert.ok(a);' })], { 'test/engine/a_test.js': { added: 0, deleted: 1 } }, policy);
assert.equal(lossy.tier, 'auto', 'a lost assertion alone lands without the maintainer');
assert.deepEqual(land.refusals(lossy, {}, policy), []);
const flaggedBody = land.renderPrBody(receipt({ cls: lossy }));
assert.match(flaggedBody, /### Review flags \(for evaluate\)\n\n- `test\/engine\/a_test\.js`: 1 net assertion\(s\) removed in this file\n/);
assert.match(flaggedBody, /\| Size \| 1 changed lines \|/);

// gh: open or reuse the PR, then auto-merge (auto) or make sure auto-merge is off (review)
const fakeGh = (answers = {}) => {
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    const key = Object.keys(answers).find((k) => [cmd, ...args].join(' ').startsWith(k));
    return key ? answers[key] : { ok: true, out: '', err: '' };
  };
  return { calls, exec };
};
const URL = 'https://github.com/o/r/pull/7';
const auto = land.mergeDecision('auto', {}, []);
const fresh = fakeGh({ 'gh pr list': { ok: true, out: '[]', err: '' }, 'gh pr create': { ok: true, out: `Creating pull request\n${URL}`, err: '' } });
assert.deepEqual(land.openPullRequest({ branch: 'fix/x', title: 'fix: x', decision: auto }, 'body.md', fresh.exec), { url: URL, reused: false, autoMerge: true });
assert.deepEqual(fresh.calls, [
  'gh pr list --head fix/x --base main --state open --json url --limit 1',
  'gh pr create --base main --head fix/x --title fix: x --body-file body.md',
  `gh pr merge ${URL} --auto --rebase`,
]);
const reuse = fakeGh({ 'gh pr list': { ok: true, out: JSON.stringify([{ url: URL }]), err: '' } });
const approved = land.mergeDecision('humanGate', { allowHumanGate: true }, []);
assert.deepEqual(land.openPullRequest({ branch: 'fix/x', title: 't', decision: approved }, 'b.md', reuse.exec), { url: URL, reused: true, autoMerge: false });
assert.deepEqual(reuse.calls.slice(1), [`gh pr edit ${URL} --title t --body-file b.md`, `gh pr merge ${URL} --disable-auto`], 'a reused PR is updated, never re-created, and loses auto-merge when it now needs a human');
const newReview = fakeGh({ 'gh pr list': { ok: true, out: '[]', err: '' }, 'gh pr create': { ok: true, out: URL, err: '' } });
land.openPullRequest({ branch: 'fix/x', title: 't', decision: approved }, 'b.md', newReview.exec);
assert.ok(!newReview.calls.some((c) => c.startsWith('gh pr merge')), 'a new humanGate PR gets no merge call at all');
const noAuto = fakeGh({ 'gh pr list': { ok: true, out: '[]', err: '' }, 'gh pr create': { ok: true, out: URL, err: '' }, 'gh pr merge': { ok: false, out: '', err: 'auto merge is not allowed for this repository' } });
assert.throws(() => land.openPullRequest({ branch: 'fix/x', title: 't', decision: auto }, 'b.md', noAuto.exec), /auto-merge.*Allow auto-merge.*not allowed/);
assert.throws(() => land.openPullRequest({ branch: 'fix/x', title: 't', decision: auto }, 'b.md', fakeGh({ 'gh pr list': { ok: true, out: '[]', err: '' } }).exec), /no PR URL/);
assert.throws(() => land.openPullRequest({ branch: 'fix/x', title: 't', decision: auto }, 'b.md', fakeGh({ 'gh pr list': { ok: false, out: '', err: 'not logged in' } }).exec), /gh pr list failed: not logged in/);

// --dry-run prints the push, the PR and the gh commands instead of running them
const dry = land.dryRunReport({ branch: 'fix/x', plan: pp({}), title: 'fix(audio): drain "tail"', body, decision: auto }).join('\n');
for (const re of [/^DRY RUN OK: nothing pushed, no PR opened/, new RegExp(`git push origin ${A}:refs/heads/fix/x`), /gh pr create --base main --head fix\/x --title "fix\(audio\): drain \\"tail\\"" --body-file <body-file>/, /gh pr merge <pr-url> --auto --rebase/, /PR title: fix\(audio\)/, /\| \| Policy tier \| `auto` \|/]) assert.match(dry, re);
const dryReview = land.dryRunReport({ branch: 'fix/x', plan: pp({ remoteSha: A }), title: 't', body: review, decision: approved }).join('\n');
assert.doesNotMatch(dryReview, /git push|--auto/, 'nothing to push and no auto-merge for a human-merged PR');
assert.match(dryReview, /no auto-merge: a human reviews and merges/);

// the premerge log outlives the temp worktree: it sits in the git common dir, one file per run, newest kept
const common = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-land-logs-'));
try {
  const logAt = (iso) => land.landLogFile(common, 'fix/flaky-thing', new Date(iso));
  assert.equal(logAt('2026-12-10T08:09:10.123Z'), path.join(common, 'vpe-land-logs', '2026-12-10T08-09-10-123Z-fix-flaky-thing.log'));
  const made = Array.from({ length: 23 }, (_, i) => logAt(new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString()));
  for (const file of made) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'log');
  }
  fs.writeFileSync(path.join(common, 'vpe-land-logs', 'notes.txt'), 'kept');
  assert.deepEqual(land.pruneLandLogs(path.join(common, 'vpe-land-logs'), 20), made.slice(0, 3).map((p) => path.basename(p)));
  assert.deepEqual(fs.readdirSync(path.join(common, 'vpe-land-logs')).sort(), [...made.slice(3).map((p) => path.basename(p)), 'notes.txt'].sort());
  assert.deepEqual(land.pruneLandLogs(path.join(common, 'no-such-dir'), 20), []);
} finally {
  fs.rmSync(common, { recursive: true, force: true });
}

// premerge writes its full output to the kept log, and a failing premerge names that log; other steps keep none
const tmpWt = path.join(os.tmpdir(), 'vpe-land-steps');
const keptLog = path.join(os.tmpdir(), 'vpe-land-logs', 'run.log');
const visualSteps = land.landSteps('autoVisual', {}, tmpWt, keptLog);
assert.deepEqual(visualSteps.map((s) => s.label), ['wt-ready', ...vg.steps.map((s) => `visual gate: ${s.label}`), 'premerge --thin --with-vscode-smoke']);
const premergeStep = visualSteps.at(-1);
assert.deepEqual(premergeStep.args, [path.join(ROOT, 'tools', 'premerge.js'), '--root', tmpWt, '--thin', '--with-vscode-smoke', '--log', keptLog]);
assert.equal(premergeStep.log, keptLog);
assert.deepEqual(visualSteps.slice(0, -1).map((s) => s.log), visualSteps.slice(0, -1).map(() => ''));
const autoSteps = land.landSteps('auto', { full: true }, tmpWt, keptLog);
assert.deepEqual(autoSteps.at(-1).args.slice(1), ['--root', tmpWt, '--log', keptLog]);
let clock = 0;
const runOk = land.runLandSteps(autoSteps, () => 0, () => (clock += 5));
assert.deepEqual(runOk, [{ label: 'wt-ready', ms: 5 }, { label: 'premerge', ms: 5 }]);
const ranArgs = [];
assert.throws(() => land.runLandSteps(autoSteps, (args) => { ranArgs.push(args); return args.includes('--log') ? 1 : 0; }),
  (e) => e.message === `premerge failed (exit 1); full log (kept after the temp worktree is removed): ${keptLog}`);
assert.deepEqual(ranArgs, autoSteps.map((s) => s.args));
assert.throws(() => land.runLandSteps(autoSteps, () => 2), (e) => e.message === 'wt-ready failed (exit 2)');

finish('land.js: autoVisual visual gate, the holdout tamper guard, ESLint suppression gate, clean-history guard, conventional branch names and PR landing (thin premerge, merge decision, push plan, PR body, gh flow, dry run)');
