'use strict';
// tools/land.js moves the landed branch only while it still points at the commit land captured at its start.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { syncBranchRef } = require('../../tools/land');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-land-pin-'));
const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (cwd, msg) => { git(cwd, 'commit', '--allow-empty', '-q', '-m', msg); return git(cwd, 'rev-parse', 'HEAD'); };
const head = (ref) => git(dir, 'rev-parse', `refs/heads/${ref}`);

try {
  git(dir, 'init', '-q', '-b', 'main');
  commit(dir, 'base');
  const said = [];
  const say = (m) => said.push(m);

  git(dir, 'branch', 'feat');
  const tip = head('feat');
  const landed = commit(dir, 'landed');
  syncBranchRef(dir, 'feat', tip, landed, say);
  assert.equal(head('feat'), landed, 'a branch still at the captured tip moves to what landed');

  git(dir, 'branch', 'moved', tip);
  git(dir, 'checkout', '-q', 'moved');
  const extra = commit(dir, 'pushed while landing');
  git(dir, 'checkout', '-q', 'main');
  syncBranchRef(dir, 'moved', tip, landed, say);
  assert.equal(head('moved'), extra, 'a branch that moved after the capture keeps its new commits');
  assert.match(said.at(-1), /moved .* while landing/);

  const wt = path.join(dir, 'wt');
  git(dir, 'worktree', 'add', '-q', '-b', 'inwt', wt, tip);
  const wtExtra = commit(wt, 'new work in the worktree');
  syncBranchRef(dir, 'inwt', tip, landed, say);
  assert.equal(head('inwt'), wtExtra, 'a checked-out branch that moved is not reset');

  git(dir, 'worktree', 'add', '-q', '-b', 'inwt2', path.join(dir, 'wt2'), tip);
  syncBranchRef(dir, 'inwt2', tip, landed, say);
  assert.equal(head('inwt2'), landed, 'a clean checked-out branch at the captured tip is reset to what landed');

  syncBranchRef(dir, 'no-such-branch', tip, landed, say);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
finish('land.js: the source branch moves only from the captured tip');
