'use strict';
// node test/host/gc_worktrees_test.js: tools/gc-worktrees.js. Pure decisions first, then real temporary git repos
// covering merged / unmerged / dirty / detached / submodule worktrees, tag-vs-branch ambiguity, --base HEAD from
// linked worktrees, primary-HEAD / upstream branch -d refusals, revalidation on concurrent changes, the grace period
// for fresh worktrees, and dry-run/--apply. Fixture worktrees are seconds old, so most cases run with the grace off.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const gc = require('../../tools/gc-worktrees');

function pure() {
  const wts = gc.parseWorktrees([
    'worktree /r', 'HEAD aaa', 'branch refs/heads/main', '',
    'worktree /r-w', 'HEAD bbb', 'branch refs/heads/feat/x', 'locked reason here', '',
    'worktree /r-d', 'HEAD ccc', 'detached', 'prunable gitdir file points to non-existent location', '',
  ].join('\n'));
  assert.deepStrictEqual(wts.map((w) => [w.path, w.branch, w.locked, w.detached, w.prunable]), [
    ['/r', 'main', false, false, false], ['/r-w', 'feat/x', true, false, false], ['/r-d', null, false, true, true],
  ]);

  // NUL-delimited porcelain preserves newlines inside POSIX paths.
  const zWts = gc.parseWorktrees(
    'worktree /r\0HEAD aaa\0branch refs/heads/main\0\0worktree /r/line\nbreak\0HEAD bbb\0branch refs/heads/f\0\0'
  );
  assert.strictEqual(zWts.length, 2);
  assert.strictEqual(zWts[1].path, '/r/line\nbreak');

  assert.ok(gc.isInside('/r/w/sub', '/r/w', 'linux') && !gc.isInside('/r/wx', '/r/w', 'linux'));
  assert.ok(gc.isInside('C:\\R\\W', 'c:/r/w', 'win32'), 'Windows paths compare case-insensitively');

  const ctx = {
    primary: '/r', cwd: '/elsewhere', cwdGitDir: '/r/.git', base: 'main', baseBranch: 'main',
    merged: () => true, dirty: () => false, hasSubmodule: () => false, exists: () => true, platform: 'linux',
  };
  const wt = (o) => ({
    path: '/r-w', head: 'h', branch: 'feat', detached: false, bare: false, locked: false, prunable: false,
    gitDir: '/r/.git/worktrees/r-w', ...o,
  });
  const why = (o, c = {}) => gc.classifyWorktree(wt(o), { ...ctx, ...c });
  assert.deepStrictEqual(why({}), { action: 'remove', reason: 'merged into main' });
  assert.match(why({ path: '/r' }).reason, /primary/);
  assert.match(why({}, { cwd: '/r-w/deep' }).reason, /active/);
  // Matching canonical gitDir protects the active worktree even when path spellings differ (junctions/symlinks).
  assert.match(why({ gitDir: '/r/.git/worktrees/r-w' }, { cwd: '/junction/alias', cwdGitDir: '/r/.git/worktrees/r-w' }).reason, /active/);
  assert.match(why({ branch: 'main' }).reason, /base branch/);
  assert.match(why({ locked: true }).reason, /locked/);
  assert.match(why({ prunable: true }).reason, /prunable/);
  assert.match(why({}, { exists: () => false }).reason, /missing/);
  assert.match(why({ detached: true, branch: null }).reason, /detached/);
  assert.match(why({}, { merged: () => false }).reason, /not merged/);
  assert.match(why({}, { hasSubmodule: () => true }).reason, /submodule/);
  assert.match(why({}, { dirty: () => true }).reason, /changes/);
  const H = 3600 * 1000;
  const now = 10 * H;
  assert.match(why({ lastActivityMs: now - H }, { graceMs: 2 * H, now }).reason, /in the last 2 h \(grace period\)/);
  assert.strictEqual(why({ lastActivityMs: now - 3 * H }, { graceMs: 2 * H, now }).action, 'remove');
  assert.strictEqual(why({ lastActivityMs: now - H }, { graceMs: 0, now }).action, 'remove');
  assert.strictEqual(why({ lastActivityMs: null }, { graceMs: 2 * H, now }).action, 'remove');
  assert.match(why({ lastActivityMs: now - H }, { graceMs: 2 * H, now, merged: () => false }).reason, /grace/);
  // Dirty is never even asked for work that is not merged.
  let asked = false;
  why({}, { merged: () => false, dirty: () => { asked = true; return false; } });
  assert.strictEqual(asked, false);

  const bctx = { base: 'main', baseBranch: 'main', merged: () => true, keptBranches: new Set(['kept']) };
  assert.strictEqual(gc.classifyBranch('main', 'x', bctx).action, 'skip');
  assert.match(gc.classifyBranch('kept', 'x', bctx).reason, /stays/);
  assert.strictEqual(gc.classifyBranch('gone', 'x', bctx).action, 'remove');
  assert.strictEqual(gc.classifyBranch('solo', 'x', bctx).action, 'remove');
  assert.match(gc.classifyBranch('solo', 'x', { ...bctx, merged: () => false }).reason, /not merged/);
  assert.match(gc.classifyBranch('solo', 'x', { ...bctx, safeDeleteBlocked: () => 'not merged into upstream' }).reason, /upstream/);
  // Worktree-less branches get the same grace period as worktrees.
  const bgrace = { ...bctx, graceMs: 2 * H, now, lastActivity: () => now - H };
  assert.match(gc.classifyBranch('solo', 'x', bgrace).reason, /in the last 2 h \(grace period\)/);
  assert.strictEqual(gc.classifyBranch('solo', 'x', { ...bgrace, lastActivity: () => now - 3 * H }).action, 'remove');
  assert.strictEqual(gc.classifyBranch('solo', 'x', { ...bgrace, lastActivity: () => null }).action, 'remove');
  assert.strictEqual(gc.classifyBranch('solo', 'x', { ...bgrace, graceMs: 0 }).action, 'remove');
  // A squash-merged branch is merged when its merged PR's head contains the local tip.
  const prMerged = (name) => (name === 'squashed' ? { head: 'abcdef1234', mergeCommit: 'fedcba9876', base: 'main' } : null);
  assert.deepStrictEqual(gc.classifyBranch('squashed', 'x', { ...bctx, merged: () => false, prMerged }),
    { action: 'remove', reason: 'merged as a pull request into main (head abcdef1)', prHead: 'abcdef1234' });
  assert.match(gc.classifyBranch('other', 'x', { ...bctx, merged: () => false, prMerged }).reason, /not merged/);
  assert.deepStrictEqual(why({ branch: 'squashed' }, { merged: () => false, prMerged }), { action: 'remove', reason: 'merged as a pull request into main (head abcdef1)' });
  assert.match(why({}, { merged: () => false, prMerged }).reason, /not merged/);

  // gh: one bulk list of merged PRs; per-branch queries only for names a truncated list may have missed.
  const ghCalls = [];
  const fakeGh = (pages) => (args) => { ghCalls.push(args.join(' ')); return pages(args); };
  const ghPr = (name, head, merge, base = 'main') => ({ headRefName: name, headRefOid: head, baseRefName: base, mergeCommit: merge ? { oid: merge } : null });
  const pr = (head, merge, base = 'main') => ({ head, mergeCommit: merge, base });
  const full = gc.ghMergedPrHeads('/r', fakeGh(() => [ghPr('fix/a', 'a1', 'm1'), ghPr('fix/a', 'a2', 'm2', 'feat/p'), ghPr('fix/a', 'a3', '')]), 4);
  assert.deepStrictEqual([full('fix/a'), full('fix/none'), full('fix/a')], [[pr('a1', 'm1'), pr('a2', 'm2', 'feat/p')], [], [pr('a1', 'm1'), pr('a2', 'm2', 'feat/p')]]);
  assert.deepStrictEqual(ghCalls, ['pr list --state merged --json headRefName,headRefOid,baseRefName,mergeCommit --limit 4']);
  ghCalls.length = 0;
  const cut = gc.ghMergedPrHeads('/r', fakeGh((args) => (args.includes('--head') ? [ghPr(undefined, 'old1', 'mo')] : [ghPr('fix/a', 'a1', 'm1')])), 1);
  assert.deepStrictEqual([cut('fix/a'), cut('fix/old')], [[pr('a1', 'm1')], [pr('old1', 'mo')]]);
  assert.deepStrictEqual(ghCalls.slice(1), ['pr list --state merged --head fix/old --json headRefOid,baseRefName,mergeCommit --limit 100']);
  const down = gc.ghMergedPrHeads('/r', () => null);
  assert.strictEqual(down('fix/a'), null);

  assert.deepStrictEqual(gc.parseArgs(['--apply', '--base', 'dev', '--json', '--grace-hours', '0.5']), {
    apply: true, base: 'dev', baseExplicit: true, json: true, help: false, graceHours: 0.5, error: '',
  });
  assert.strictEqual(gc.parseArgs([]).baseExplicit, false);
  assert.strictEqual(gc.parseArgs([]).graceHours, 2);
  assert.strictEqual(gc.parseArgs(['--grace-hours', '0']).error, '');
  assert.ok(gc.parseArgs(['--base']).error && gc.parseArgs(['--nope']).error);
  for (const bad of [[], [''], ['-1'], ['soon'], ['Infinity']]) {
    assert.match(gc.parseArgs(['--grace-hours', ...bad]).error, /grace-hours/, JSON.stringify(bad));
  }
  // --help paired with an unknown flag must still fail with usage error (exit 2).
  const badHelp = run(process.cwd(), ['--help', '--unknown']);
  assert.strictEqual(badHelp.code, 2);
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// No fixture has a GitHub remote: a fake answers the merged-PR lookup instead of gh.
function run(cwd, argv, prHeads = () => []) {
  if (!argv.includes('--grace-hours')) argv = [...argv, '--grace-hours', '0'];
  const io = { cwd, out: [], err: [] };
  const code = gc.main(argv, { cwd, out: (t) => io.out.push(t), err: (t) => io.err.push(t), prHeads });
  return { code, text: io.out.join('\n'), err: io.err.join('\n') };
}

function makeRepo(root, name = 'repo') {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'you@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'commit.gpgsign', 'false');
  return repo;
}

function commit(cwd, file, msg) {
  fs.writeFileSync(path.join(cwd, file), msg);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', msg);
}

function real() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-'));
  try {
    const repo = makeRepo(root, 'repo');
    commit(repo, 'a.txt', 'a');
    const wtPath = (n) => path.join(root, n);
    // Merged worktree: its branch is an ancestor of main once main moves on.
    git(repo, 'worktree', 'add', '-q', '-b', 'merged', wtPath('w-merged'));
    commit(wtPath('w-merged'), 'm.txt', 'm');
    git(repo, 'merge', '-q', '--ff-only', 'merged');
    // Unmerged worktree.
    git(repo, 'worktree', 'add', '-q', '-b', 'unmerged', wtPath('w-unmerged'));
    commit(wtPath('w-unmerged'), 'u.txt', 'u');
    // Merged but dirty (untracked file).
    git(repo, 'worktree', 'add', '-q', '-b', 'dirty', wtPath('w-dirty'));
    fs.writeFileSync(path.join(wtPath('w-dirty'), 'scratch.txt'), 'x');
    // Merged commit, detached HEAD.
    git(repo, 'worktree', 'add', '-q', '--detach', wtPath('w-detached'), 'main');
    // Standalone branches.
    git(repo, 'branch', 'solo-merged', 'main');
    git(repo, 'branch', 'solo-unmerged', 'unmerged');

    const find = (r, kind, key, val) => JSON.parse(r.text)[kind].find((x) => x[key] === val);
    const dry = run(repo, ['--json']);
    assert.strictEqual(dry.code, 0, dry.err);
    const j = JSON.parse(dry.text);
    assert.strictEqual(j.applied, false);
    assert.deepStrictEqual(j.errors, []);
    const wAction = (n) => j.worktrees.find((w) => w.path.replace(/\\/g, '/').endsWith(`/${n}`)).action;
    assert.deepStrictEqual(['w-merged', 'w-unmerged', 'w-dirty', 'w-detached'].map(wAction), ['remove', 'skip', 'skip', 'skip']);
    assert.strictEqual(j.worktrees[0].action, 'skip', 'primary');
    assert.match(j.worktrees[0].reason, /primary/);
    // The dirty worktree's branch is merged, but it stays checked out: it must not be planned for deletion.
    assert.deepStrictEqual(j.branches.map((b) => `${b.name}:${b.action}`).sort(), [
      'dirty:skip', 'main:skip', 'merged:remove', 'solo-merged:remove', 'solo-unmerged:skip', 'unmerged:skip',
    ]);
    assert.ok(fs.existsSync(wtPath('w-merged')), 'dry run removes nothing');
    assert.ok(git(repo, 'branch', '--list', 'merged'), 'dry run keeps branches');
    assert.ok(find(dry, 'worktrees', 'branch', 'dirty').reason.match(/changes/));
    assert.match(find(dry, 'branches', 'name', 'dirty').reason, /stays/);

    // Running from inside a candidate protects it.
    const inside = JSON.parse(run(wtPath('w-merged'), ['--json']).text);
    assert.match(inside.worktrees.find((w) => w.branch === 'merged').reason, /active/);

    const applied = run(repo, ['--apply', '--json']);
    assert.strictEqual(applied.code, 0, applied.err);
    assert.ok(!fs.existsSync(wtPath('w-merged')), 'merged worktree removed');
    for (const n of ['w-unmerged', 'w-dirty', 'w-detached']) assert.ok(fs.existsSync(wtPath(n)), `${n} kept`);
    const left = git(repo, 'for-each-ref', '--format=%(refname:strip=2)', 'refs/heads').split(/\r?\n/).sort();
    assert.deepStrictEqual(left, ['dirty', 'main', 'solo-unmerged', 'unmerged']);
    assert.ok(fs.existsSync(path.join(wtPath('w-dirty'), 'scratch.txt')), 'untracked file untouched');

    // Idempotent, and a text dry run reads sensibly.
    const again = run(repo, []);
    assert.strictEqual(again.code, 0);
    assert.match(again.text, /dry run/);
    assert.strictEqual(run(repo, ['--base', 'no-such-ref']).code, 2);
    assert.strictEqual(run(repo, ['--help']).code, 0);
    assert.strictEqual(run(root, []).code, 2, 'outside a repository');
  } finally {
    // Git marks worktree files read-only on some systems; force only here, in the test's own temp dir.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function edgeCases() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-edge-'));
  try {
    const repo = makeRepo(root, 'repo');
    commit(repo, 'a.txt', 'a');

    // 1. Tag + branch collision: tag `topic`, merged branch `topic`, unmerged branch literally named `heads/topic`.
    git(repo, 'branch', 'topic', 'main');
    git(repo, 'tag', 'topic', 'main');
    git(repo, 'checkout', '-q', '-b', 'heads/topic');
    commit(repo, 'ht.txt', 'ht');
    git(repo, 'checkout', '-q', 'main');
    // Tag `main` pointing elsewhere must not hijack default refs/heads/main.
    git(repo, 'tag', 'main', 'heads/topic');

    const amb = run(repo, ['--apply', '--json']);
    assert.strictEqual(amb.code, 0, amb.err);
    const branchesAfterAmb = git(repo, 'for-each-ref', '--format=%(refname:strip=2)', 'refs/heads').split(/\r?\n/).sort();
    assert.deepStrictEqual(branchesAfterAmb, ['heads/topic', 'main'], 'deletes topic, preserves unmerged heads/topic');

    // 2. --base HEAD from a linked worktree resolves HEAD in the invoking worktree, not primary.
    // Primary is on `main` (commit B); linked worktree `w-base` is on `base-wt` (commit A).
    commit(repo, 'b.txt', 'b');
    const commitA = git(repo, 'rev-parse', 'HEAD~1');
    const mainTip = git(repo, 'rev-parse', 'refs/heads/main');
    git(repo, 'branch', 'at-b', mainTip); // merged into primary HEAD (B), NOT into commit A!
    git(repo, 'worktree', 'add', '-q', '-b', 'base-wt', path.join(root, 'w-base'), commitA);

    const fromLinked = run(path.join(root, 'w-base'), ['--base', 'HEAD', '--json']);
    assert.strictEqual(fromLinked.code, 0, fromLinked.err);
    const lj = JSON.parse(fromLinked.text);
    assert.strictEqual(lj.baseCommit, commitA);
    const atB = lj.branches.find((b) => b.name === 'at-b');
    assert.strictEqual(atB.action, 'skip', 'at-b is NOT an ancestor of linked worktree HEAD');
    assert.match(atB.reason, /not merged/);

    // 3. Dry-run predicts `git branch -d` refusal when primary HEAD does not contain a branch merged into --base.
    // Here primary is on `main` (B), while `heads/topic` is ahead of A on a side branch; create `side-child` at `heads/topic`.
    git(repo, 'branch', 'side-child', 'heads/topic');
    const predictRefuse = run(repo, ['--base', 'heads/topic', '--json']);
    assert.strictEqual(predictRefuse.code, 0, predictRefuse.err);
    const prj = JSON.parse(predictRefuse.text);
    const sc = prj.branches.find((b) => b.name === 'side-child');
    assert.strictEqual(sc.action, 'skip');
    assert.match(sc.reason, /primary HEAD/);

    // 4. Revalidation in apply(): if a planned branch advances or a worktree becomes dirty after plan(),
    // apply() refuses to delete them and returns partial failure (exit code 1 equivalent via results).
    git(repo, 'worktree', 'add', '-q', '-b', 'race-wt', path.join(root, 'w-race'), mainTip);
    git(repo, 'branch', 'race-br', mainTip);
    const p = gc.plan({ cwd: repo, base: 'main', baseExplicit: false, graceMs: 0, prHeads: () => [] });
    assert.strictEqual(p.worktrees.find((w) => w.branch === 'race-wt').action, 'remove');
    assert.strictEqual(p.branches.find((b) => b.name === 'race-br').action, 'remove');
    // Mutate after plan: dirty the worktree and advance the branch tip.
    fs.writeFileSync(path.join(root, 'w-race', 'late.txt'), 'unsaved');
    git(repo, 'branch', '-f', 'race-br', 'heads/topic');
    const res = gc.apply(p);
    assert.ok(res.some((r) => r.kind === 'worktree' && r.label.includes('w-race') && !r.ok), 'dirty worktree refused');
    assert.ok(res.some((r) => r.kind === 'branch' && r.label === 'race-wt' && !r.ok), 'branch kept when worktree removal failed');
    assert.ok(res.some((r) => r.kind === 'branch' && r.label === 'race-br' && !r.ok), 'advanced branch refused');
    assert.ok(fs.existsSync(path.join(root, 'w-race', 'late.txt')), 'late untracked file preserved');
    assert.strictEqual(git(repo, 'rev-parse', 'refs/heads/race-br'), git(repo, 'rev-parse', 'refs/heads/heads/topic'));

    // 5. isAncestor distinguishes exit 1 (false) from git command errors (throws).
    assert.strictEqual(gc.isAncestor(repo, commitA, mainTip), true);
    assert.strictEqual(gc.isAncestor(repo, mainTip, commitA), false);
    assert.throws(() => gc.isAncestor(repo, '0000000000000000000000000000000000000000', mainTip));

    // 6. --base heads/release preserves local branch identity so neither `release` nor its worktree is deleted.
    git(repo, 'worktree', 'add', '-q', '-b', 'release', path.join(root, 'w-release'), mainTip);
    const byHeads = run(repo, ['--base', 'heads/release', '--json']);
    assert.strictEqual(byHeads.code, 0, byHeads.err);
    const bhj = JSON.parse(byHeads.text);
    const relWt = bhj.worktrees.find((w) => w.branch === 'release');
    const relBr = bhj.branches.find((b) => b.name === 'release');
    assert.strictEqual(relWt.action, 'skip');
    assert.match(relWt.reason, /base branch/);
    assert.strictEqual(relBr.action, 'skip');
    assert.match(relBr.reason, /base branch/);

    // 7. An in-progress rebase protects its original branch and every queued branch update.
    git(repo, 'worktree', 'add', '-q', '-b', 'rebasing', path.join(root, 'w-rebase'), mainTip);
    const rebaseDir = path.join(root, 'w-rebase');
    const rebaseGitDir = path.resolve(rebaseDir, git(rebaseDir, 'rev-parse', '--git-dir'));
    git(rebaseDir, 'checkout', '-q', '--detach', mainTip);
    fs.mkdirSync(path.join(rebaseGitDir, 'rebase-merge'), { recursive: true });
    fs.writeFileSync(path.join(rebaseGitDir, 'rebase-merge', 'head-name'), 'refs/heads/rebasing\n');
    const queued = ['queued-one', 'topic/queued-two'];
    for (const branch of queued) git(repo, 'branch', branch, mainTip);
    fs.writeFileSync(path.join(rebaseGitDir, 'rebase-merge', 'update-refs'),
      queued.map((branch) => `refs/heads/${branch}\n${mainTip}\n${'0'.repeat(mainTip.length)}\n`).join(''));
    const rebPlan = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: () => [] });
    assert.deepStrictEqual(rebPlan.errors, []);
    for (const branch of ['rebasing', ...queued]) {
      assert.strictEqual(rebPlan.branches.find((b) => b.name === branch).action, 'skip', branch);
    }
    const applied = run(repo, ['--apply', '--json']);
    assert.strictEqual(applied.code, 0, applied.err || applied.text);
    for (const branch of ['rebasing', ...queued]) {
      assert.strictEqual(git(repo, 'rev-parse', `refs/heads/${branch}`), mainTip);
    }

    // Locked offline worktree: checkout path is gone, admin dir remains; plan still skips all reserved branches.
    git(repo, 'worktree', 'lock', rebaseDir);
    fs.rmSync(rebaseDir, { recursive: true, force: true, maxRetries: 3 });
    assert.strictEqual(fs.existsSync(rebaseDir), false);
    const offlinePlan = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: () => [] });
    assert.deepStrictEqual(offlinePlan.errors, []);
    for (const branch of ['rebasing', ...queued]) {
      assert.strictEqual(offlinePlan.branches.find((b) => b.name === branch).action, 'skip', `offline ${branch}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function activeBisect() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-bisect-'));
  try {
    const repo = makeRepo(root);
    commit(repo, 'a.txt', 'a');
    const checkout = path.join(root, 'w-bisect');
    git(repo, 'worktree', 'add', '-q', '-b', 'bisecting', checkout);
    const before = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: () => [] });
    assert.strictEqual(before.worktrees.find((w) => w.branch === 'bisecting').action, 'remove');
    assert.strictEqual(before.branches.find((b) => b.name === 'bisecting').action, 'remove');

    git(checkout, 'bisect', 'start', '--no-checkout');
    assert.strictEqual(git(checkout, 'symbolic-ref', 'HEAD'), 'refs/heads/bisecting');
    assert.strictEqual(git(checkout, 'status', '--porcelain'), '');

    const during = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: () => [] });
    assert.deepStrictEqual(during.errors, []);
    const worktree = during.worktrees.find((w) => w.branch === 'bisecting');
    assert.strictEqual(worktree.action, 'skip');
    assert.match(worktree.reason, /BISECT_START/);
    assert.strictEqual(during.branches.find((b) => b.name === 'bisecting').action, 'skip');

    const results = gc.apply(before);
    assert.deepStrictEqual(results.map((r) => [r.kind, r.ok]), [['worktree', false], ['branch', false]]);
    assert.match(results[0].error, /BISECT_START/);
    assert.strictEqual(git(checkout, 'symbolic-ref', 'HEAD'), 'refs/heads/bisecting');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function freshWorktree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-fresh-'));
  try {
    const repo = makeRepo(root);
    commit(repo, 'a.txt', 'a');
    const fresh = path.join(root, 'w-fresh');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/fresh', fresh);

    const dry = JSON.parse(run(repo, ['--json', '--grace-hours', '2']).text);
    const wt = dry.worktrees.find((w) => w.branch === 'feat/fresh');
    assert.strictEqual(wt.action, 'skip');
    assert.match(wt.reason, /grace period/);
    assert.match(dry.branches.find((b) => b.name === 'feat/fresh').reason, /stays/);

    const applied = run(repo, ['--apply', '--json', '--grace-hours', '2']);
    assert.strictEqual(applied.code, 0, applied.err);
    assert.ok(fs.existsSync(fresh), 'a fresh worktree whose branch still equals main survives --apply');
    assert.strictEqual(git(repo, 'rev-parse', 'refs/heads/feat/fresh'), git(repo, 'rev-parse', 'main'));
    assert.strictEqual(gc.plan({ cwd: repo, base: 'main', prHeads: () => [] }).worktrees.find((w) => w.branch === 'feat/fresh').action, 'skip',
      'plan() defaults to the grace period');

    const later = gc.plan({ cwd: repo, base: 'main', prHeads: () => [], now: Date.now() + 3 * 3600 * 1000 });
    assert.strictEqual(later.worktrees.find((w) => w.branch === 'feat/fresh').action, 'remove');
    assert.strictEqual(later.branches.find((b) => b.name === 'feat/fresh').action, 'remove');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function squashMerged() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-squash-'));
  try {
    const repo = makeRepo(root);
    commit(repo, 'a.txt', 'a');
    const wt = path.join(root, 'w-squashed');
    git(repo, 'worktree', 'add', '-q', '-b', 'fix/squashed', wt);
    commit(wt, 's.txt', 's1');
    commit(wt, 's.txt', 's2');
    const prHead = git(wt, 'rev-parse', 'HEAD');
    git(repo, 'branch', 'fix/solo-squashed', prHead);
    git(repo, 'branch', 'fix/behind-pr', `${prHead}~1`);
    git(repo, 'branch', 'fix/ahead-of-pr', prHead);
    git(repo, 'checkout', '-q', 'fix/ahead-of-pr');
    commit(repo, 'late.txt', 'not in the PR');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'branch', 'fix/unknown-head', prHead);
    git(repo, 'merge', '-q', '--squash', 'fix/squashed');
    git(repo, 'commit', '-q', '-m', 'fix: squashed (#1)');
    const squash = git(repo, 'rev-parse', 'HEAD');
    const into = (head) => ({ head, mergeCommit: squash, base: 'main' });
    const heads = {
      'fix/squashed': [into(prHead)], 'fix/solo-squashed': [into('1'.repeat(40)), into(prHead)], 'fix/behind-pr': [into(prHead)],
      'fix/ahead-of-pr': [into(prHead)], 'fix/unknown-head': [into('2'.repeat(40))],
    };
    const lookups = [];
    const prHeads = (branch) => { lookups.push(branch); return heads[branch] || []; };

    const dry = JSON.parse(run(repo, ['--json'], prHeads).text);
    assert.deepStrictEqual(dry.errors, []);
    assert.deepStrictEqual(dry.worktrees.find((w) => w.branch === 'fix/squashed').reason, `merged as a pull request into main (head ${prHead.slice(0, 7)})`);
    assert.deepStrictEqual(dry.branches.map((b) => `${b.name}:${b.action}`).sort(), [
      'fix/ahead-of-pr:skip', 'fix/behind-pr:remove', 'fix/solo-squashed:remove', 'fix/squashed:remove', 'fix/unknown-head:skip', 'main:skip',
    ]);
    assert.ok(!lookups.includes('main'), 'the base branch is never looked up');

    const applied = run(repo, ['--apply', '--json'], prHeads);
    assert.strictEqual(applied.code, 0, applied.err || applied.text);
    assert.ok(!fs.existsSync(wt), 'squash-merged worktree removed');
    const left = git(repo, 'for-each-ref', '--format=%(refname:strip=2)', 'refs/heads').split(/\r?\n/).sort();
    assert.deepStrictEqual(left, ['fix/ahead-of-pr', 'fix/unknown-head', 'main']);

    // A branch that moved after planning is kept: the delete compares against the planned tip.
    git(repo, 'branch', 'fix/raced', prHead);
    const p = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: (b) => (b === 'fix/raced' ? [into(prHead)] : []) });
    assert.strictEqual(p.branches.find((b) => b.name === 'fix/raced').action, 'remove');
    git(repo, 'branch', '-f', 'fix/raced', 'fix/ahead-of-pr');
    const res = gc.apply(p);
    assert.match(res.find((r) => r.label === 'fix/raced').error, /tip changed/);
    assert.strictEqual(git(repo, 'rev-parse', 'fix/raced'), git(repo, 'rev-parse', 'fix/ahead-of-pr'));

    // A failed lookup (gh missing, signed out, no GitHub remote) only means "not merged".
    const offline = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: () => null });
    assert.deepStrictEqual(offline.errors, []);
    assert.match(offline.branches.find((b) => b.name === 'fix/raced').reason, /not merged into main/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

// A PR merged into another branch is not merged into the base: its merge commit must be reachable from the base.
function prMergedElsewhere() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-elsewhere-'));
  try {
    const repo = makeRepo(root);
    commit(repo, 'a.txt', 'a');
    git(repo, 'checkout', '-q', '-b', 'feat/parent');
    commit(repo, 'p.txt', 'parent');
    git(repo, 'checkout', '-q', '-b', 'fix/child');
    commit(repo, 'c.txt', 'child');
    const childHead = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'feat/parent');
    git(repo, 'merge', '-q', '--squash', 'fix/child');
    git(repo, 'commit', '-q', '-m', 'fix: child (#2)');
    const intoParent = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'checkout', '-q', '-b', 'fix/landed');
    commit(repo, 'l.txt', 'landed');
    const landedHead = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--squash', 'fix/landed');
    git(repo, 'commit', '-q', '-m', 'fix: landed (#3)');
    const intoMain = git(repo, 'rev-parse', 'HEAD');
    const merged = [
      { headRefName: 'fix/child', headRefOid: childHead, baseRefName: 'feat/parent', mergeCommit: { oid: intoParent } },
      { headRefName: 'fix/landed', headRefOid: landedHead, baseRefName: 'main', mergeCommit: { oid: intoMain } },
      { headRefName: 'fix/gone', headRefOid: landedHead, baseRefName: 'main', mergeCommit: { oid: '3'.repeat(40) } },
      { headRefName: 'fix/no-merge-commit', headRefOid: landedHead, baseRefName: 'main', mergeCommit: null },
    ];
    git(repo, 'branch', 'fix/gone', landedHead);
    git(repo, 'branch', 'fix/no-merge-commit', landedHead);
    const p = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: gc.ghMergedPrHeads(repo, () => merged) });
    assert.deepStrictEqual(p.errors, []);
    const action = (name) => { const b = p.branches.find((x) => x.name === name); return `${b.action}: ${b.reason}`; };
    assert.strictEqual(action('fix/child'), 'skip: not merged into main', 'a child PR merged into feat/parent is kept');
    assert.strictEqual(action('fix/landed'), `remove: merged as a pull request into main (head ${landedHead.slice(0, 7)})`);
    assert.strictEqual(action('fix/gone'), 'skip: not merged into main', 'a merge commit missing locally never counts');
    assert.strictEqual(action('fix/no-merge-commit'), 'skip: not merged into main');
    assert.strictEqual(action('feat/parent'), 'skip: not merged into main');

    // Each deleted branch prints its tip and the command that restores it.
    const applied = run(repo, ['--apply'], gc.ghMergedPrHeads(repo, () => merged));
    assert.strictEqual(applied.code, 0, applied.err || applied.text);
    const restore = `git branch fix/landed ${landedHead}`;
    assert.ok(applied.text.split(/\r?\n/).includes(`done   branch fix/landed (was ${landedHead.slice(0, 9)}; restore: ${restore})`), `no restore hint for fix/landed in:\n${applied.text}`);
    git(repo, ...restore.split(' ').slice(1));
    assert.strictEqual(git(repo, 'rev-parse', 'refs/heads/fix/landed'), landedHead);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const realGit = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
};

// apply() re-checks a PR-merged branch right before update-ref -d, which (unlike git branch -d) checks nothing itself.
function applyRevalidatesPrBranches() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-recheck-'));
  try {
    const repo = makeRepo(root);
    commit(repo, 'a.txt', 'a');
    const mainStart = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', '-b', 'fix/pr-src');
    commit(repo, 's.txt', 's1');
    const behind = git(repo, 'rev-parse', 'HEAD');
    commit(repo, 's.txt', 's2');
    const prHead = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--squash', 'fix/pr-src');
    git(repo, 'commit', '-q', '-m', 'fix: pr (#4)');
    const squash = git(repo, 'rev-parse', 'HEAD');
    for (const name of ['fix/late-checkout', 'fix/cas']) git(repo, 'branch', name, prHead);
    git(repo, 'branch', 'fix/behind', behind);
    const prHeads = (b) => (['fix/late-checkout', 'fix/cas', 'fix/behind'].includes(b) ? [{ head: prHead, mergeCommit: squash, base: 'main' }] : []);
    const planned = () => {
      const p = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads });
      assert.deepStrictEqual(p.errors, []);
      return p;
    };
    const only = (p, name) => ({ ...p, worktrees: [], orphans: [], branches: p.branches.filter((b) => b.name === name) });

    // A branch checked out in a worktree added after planning is kept, and that worktree stays on it.
    const late = only(planned(), 'fix/late-checkout');
    assert.strictEqual(late.branches[0].prHead, prHead);
    const lateWt = path.join(root, 'w-late');
    git(repo, 'worktree', 'add', '-q', lateWt, 'fix/late-checkout');
    const lateRes = gc.apply(late);
    assert.strictEqual(lateRes.length, 1);
    assert.strictEqual(lateRes[0].ok, false, 'a branch checked out after planning is not deleted');
    assert.match(lateRes[0].error, /^branch is now checked out in .*w-late$/);
    assert.strictEqual(git(lateWt, 'symbolic-ref', 'HEAD'), 'refs/heads/fix/late-checkout');
    assert.strictEqual(git(repo, 'rev-parse', 'refs/heads/fix/late-checkout'), prHead);

    // A branch another process moves between apply's tip check and the delete survives: update-ref compares.
    const cas = only(planned(), 'fix/cas');
    const racing = (cwd, args) => {
      if (args[0] === 'update-ref' && args[1] === '-d') realGit(cwd, ['update-ref', 'refs/heads/fix/cas', mainStart]);
      return realGit(cwd, args);
    };
    const casRes = gc.apply(cas, racing);
    assert.strictEqual(casRes.length, 1);
    assert.strictEqual(casRes[0].ok, false, 'a branch moved after the tip check is not deleted');
    assert.match(casRes[0].error, /fix\/cas/);
    assert.strictEqual(git(repo, 'rev-parse', 'refs/heads/fix/cas'), mainStart, 'the concurrent move is kept');

    // A branch whose PR head is gone from the repo by the time apply runs is no longer proven merged.
    const gone = only(planned(), 'fix/behind');
    assert.strictEqual(gone.branches[0].action, 'remove');
    git(repo, 'worktree', 'remove', lateWt);
    for (const name of ['fix/pr-src', 'fix/late-checkout']) git(repo, 'update-ref', '-d', `refs/heads/${name}`);
    git(repo, 'reflog', 'expire', '--expire=now', '--all');
    git(repo, 'gc', '-q', '--prune=now');
    assert.notStrictEqual(realGit(repo, ['cat-file', '-e', `${prHead}^{commit}`]).status, 0, 'the PR head is gone');
    const goneRes = gc.apply(gone);
    assert.deepStrictEqual(goneRes.map((r) => [r.label, r.ok, r.error]), [['fix/behind', false, 'branch is no longer inside its merged pull request']]);
    assert.strictEqual(git(repo, 'rev-parse', 'refs/heads/fix/behind'), behind);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

// git worktree remove deletes ignored files silently: only build output and caches may go with a worktree.
function ignoredFiles() {
  for (const yes of ['node_modules/', 'ui/node_modules/', 'dist/', 'media/dist/', 'out/', 'test/out/', '.vitest-cache/', 'tools/hero-gif/.cache/',
    '.githooks/post-merge', 'src/activation/', 'src/viewer/page-html.js', 'npmci.log', 'test/media/tracks/']) {
    assert.strictEqual(gc.isDisposable(yes), true, yes);
  }
  for (const no of ['.notes/', '.notes/notes.md', 'review.local.json', '.claude/settings.local.json', '.worktrees/', 'src/notes.md', 'distill.md', '.claude/skills/']) {
    assert.strictEqual(gc.isDisposable(no), false, no);
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-ignored-'));
  try {
    const repo = makeRepo(root);
    commit(repo, '.gitignore', 'node_modules/\ndist/\n*.log\n.notes/\n.claude/skills\n');
    fs.mkdirSync(path.join(repo, '.claude'));
    commit(repo, '.claude/settings.json', '{}');
    const add = (name, files) => {
      const wt = path.join(root, `w-${name}`);
      git(repo, 'worktree', 'add', '-q', '-b', `fix/${name}`, wt);
      for (const f of files) {
        fs.mkdirSync(path.dirname(path.join(wt, f)), { recursive: true });
        fs.writeFileSync(path.join(wt, f), f);
      }
      return wt;
    };
    const build = add('build', ['node_modules/x/index.js', 'dist/out.js', 'npm.log']);
    const notes = add('notes', ['node_modules/x/index.js', '.notes/notes.md']);
    const late = add('late', ['dist/out.js']);
    const skillsReal = add('skills-real', ['.claude/skills/mine/SKILL.md']);
    const skillsLink = add('skills-link', []);
    fs.mkdirSync(path.join(skillsLink, '.agents', 'skills'), { recursive: true });
    fs.mkdirSync(path.join(skillsLink, '.claude'), { recursive: true });
    fs.symlinkSync(path.join(skillsLink, '.agents', 'skills'), path.join(skillsLink, '.claude', 'skills'), 'junction');

    const p = gc.plan({ cwd: repo, base: 'main', graceMs: 0, prHeads: () => [] });
    assert.deepStrictEqual(p.errors, []);
    const wtOf = (branch) => p.worktrees.find((w) => w.branch === branch);
    assert.deepStrictEqual([wtOf('fix/build').action, wtOf('fix/late').action, wtOf('fix/skills-link').action], ['remove', 'remove', 'remove']);
    assert.deepStrictEqual(wtOf('fix/skills-real'), { ...wtOf('fix/skills-real'), action: 'skip', reason: 'holds ignored files that are not build output: .claude/skills/' });
    assert.deepStrictEqual(wtOf('fix/notes'), { ...wtOf('fix/notes'), action: 'skip', reason: 'holds ignored files that are not build output: .notes/' });
    assert.strictEqual(p.branches.find((b) => b.name === 'fix/notes').action, 'skip', 'its branch stays with it');

    fs.mkdirSync(path.join(late, '.notes'));
    fs.writeFileSync(path.join(late, '.notes', 'late.md'), 'written after planning');
    const res = gc.apply(p);
    const byLabel = (label) => res.find((r) => r.label.replace(/\\/g, '/').endsWith(label));
    assert.strictEqual(byLabel('/w-build').ok, true);
    assert.strictEqual(byLabel('/w-late').error, 'worktree holds ignored files that are not build output: .notes/');
    assert.strictEqual(byLabel('fix/late').error, 'worktree removal failed; branch kept');
    assert.ok(!fs.existsSync(build), 'a worktree with only build output is removed');
    assert.strictEqual(fs.readFileSync(path.join(late, '.notes', 'late.md'), 'utf8'), 'written after planning');
    assert.ok(fs.existsSync(path.join(notes, '.notes', 'notes.md')));
    assert.ok(fs.existsSync(path.join(skillsReal, '.claude', 'skills', 'mine', 'SKILL.md')), 'a real .claude/skills folder keeps its worktree');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function freshBranch() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-gcwt-freshbr-'));
  try {
    const repo = makeRepo(root);
    commit(repo, 'a.txt', 'a');
    git(repo, 'branch', 'feat/just-made', 'main');
    const p = gc.plan({ cwd: repo, base: 'main', prHeads: () => [] });
    const b = p.branches.find((x) => x.name === 'feat/just-made');
    assert.strictEqual(b.action, 'skip', 'a worktree-less branch made seconds ago still equals main and survives');
    assert.match(b.reason, /grace period/);
    const later = gc.plan({ cwd: repo, base: 'main', prHeads: () => [], now: Date.now() + 3 * 3600 * 1000 });
    assert.strictEqual(later.branches.find((x) => x.name === 'feat/just-made').action, 'remove');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

pure();
real();
squashMerged();
prMergedElsewhere();
applyRevalidatesPrBranches();
ignoredFiles();
freshBranch();
freshWorktree();
edgeCases();
activeBisect();
finish('gc-worktrees ok');
