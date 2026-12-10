'use strict';
// node test/run.js unit --grep stack_limits: tools/check-stack-limits.js warns on big or old unpushed stacks, never crashes.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { checkStackLimits, formatWarning } = require('../../tools/check-stack-limits');

const SCRIPT = path.join(__dirname, '..', '..', 'tools', 'check-stack-limits.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-stack-limits-'));
const emptyConfig = path.join(tmp, 'empty.gitconfig');
fs.writeFileSync(emptyConfig, '');
const NOW = Date.UTC(2026, 0, 10, 12);
const HOUR = 3600;

const env = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 'you@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 'you@example.com' };
const git = (cwd, args, extra = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...env, ...extra } }).trim();
const commit = (cwd, ageHours) => {
  const date = `${Math.floor(NOW / 1000) - ageHours * HOUR} +0000`;
  git(cwd, ['commit', '--allow-empty', '--quiet', '-m', `c${ageHours}`], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
};

function makeRepo(name, { originMain = true } = {}) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  git(dir, ['init', '--quiet', '-b', 'main']);
  commit(dir, 100);
  if (originMain) git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  git(dir, ['checkout', '--quiet', '-b', 'feat/topic']);
  return dir;
}

const check = (cwd) => checkStackLimits({ cwd, now: NOW });

try {
  const small = makeRepo('small');
  for (let i = 0; i < 5; i++) commit(small, 2);
  const ok = check(small);
  assert.deepStrictEqual([ok.branch, ok.count, ok.warnings], ['feat/topic', 5, []], 'five recent commits are fine');
  assert.strictEqual(formatWarning(ok), '');

  const pushedBranch = makeRepo('pushed');
  for (let i = 0; i < 7; i++) commit(pushedBranch, 1);
  git(pushedBranch, ['update-ref', 'refs/remotes/origin/feat/topic', 'HEAD']);
  commit(pushedBranch, 1);
  assert.strictEqual(check(pushedBranch).count, 1, 'commits already on a remote-tracking ref are pushed');

  const big = makeRepo('big');
  for (let i = 0; i < 7; i++) commit(big, 1);
  const many = check(big);
  assert.strictEqual(many.count, 7);
  assert.strictEqual(many.warnings.length, 1);
  assert.match(formatWarning(many), /feat\/topic has 7 unpushed commits \(limit 5\)/);
  assert.match(formatWarning(many), /node tools\/land\.js feat\/topic/);

  const old = makeRepo('old');
  commit(old, 30);
  commit(old, 1);
  const aged = check(old);
  assert.strictEqual(aged.count, 2);
  assert.strictEqual(Math.floor(aged.oldestAgeHours), 30);
  assert.match(formatWarning(aged), /oldest unpushed commit is 30h old \(limit 24h\)/);
  assert.doesNotMatch(formatWarning(aged), /unpushed commits \(limit/);

  const both = makeRepo('both');
  commit(both, 48);
  for (let i = 0; i < 6; i++) commit(both, 1);
  assert.strictEqual(check(both).warnings.length, 2);

  const noOrigin = makeRepo('no-origin', { originMain: false });
  for (let i = 0; i < 9; i++) commit(noOrigin, 50);
  assert.deepStrictEqual([check(noOrigin).skipped, check(noOrigin).warnings], ['no origin/main', []], 'no origin/main: skipped, no crash');

  const onMain = makeRepo('on-main');
  git(onMain, ['checkout', '--quiet', 'main']);
  for (let i = 0; i < 9; i++) commit(onMain, 50);
  assert.deepStrictEqual([check(onMain).skipped, check(onMain).warnings], ['main', []]);

  const detached = makeRepo('detached');
  for (let i = 0; i < 9; i++) commit(detached, 50);
  git(detached, ['checkout', '--quiet', '--detach']);
  assert.deepStrictEqual([check(detached).skipped, check(detached).warnings], ['detached HEAD', []]);

  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  assert.deepStrictEqual(check(plain).warnings, [], 'outside a repository: no crash');

  const cli = (cwd) => spawnSync(process.execPath, [SCRIPT, '--root', cwd], { encoding: 'utf8', env, windowsHide: true });
  const loud = cli(big);
  assert.strictEqual(loud.status, 0, 'the CLI never fails');
  assert.match(loud.stderr, /WARNING stack limits: feat\/topic has 7 unpushed commits/);
  assert.strictEqual(loud.stdout, '');
  const quiet = cli(plain);
  assert.strictEqual(quiet.status, 0);
  assert.strictEqual(quiet.stderr, '');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
finish('stack limits: warns over 5 unpushed commits or 24h, skips main, detached HEAD and repos without origin/main');
