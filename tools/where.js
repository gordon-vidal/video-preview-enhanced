#!/usr/bin/env node
'use strict';
// One-call orientation: where am I, what state is this worktree in, who holds the test locks. Always exits 0.
// Usage: node tools/where.js [--json]

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const status = require('../test/vscode/status');

const WORKTREE = path.resolve(__dirname, '..');

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout || '').trim() };
}

function repoRoot(cwd) {
  const common = git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  return common.ok ? path.dirname(common.out) : cwd;
}

function aheadBehind(cwd) {
  for (const base of ['main', 'origin/main']) {
    if (!git(cwd, 'rev-parse', '--verify', '--quiet', base).ok) continue;
    const r = git(cwd, 'rev-list', '--left-right', '--count', `${base}...HEAD`);
    if (!r.ok) continue;
    const [behind, ahead] = r.out.split(/\s+/).map(Number);
    return { base, ahead, behind };
  }
  return null;
}

function collect(cwd = WORKTREE) {
  const dirty = git(cwd, 'status', '--porcelain').out.split(/\r?\n/).filter(Boolean);
  const log = git(cwd, 'log', '-3', '--format=%h %s').out.split(/\r?\n/).filter(Boolean);
  const locks = status.collect({ outDir: path.join(cwd, 'test', 'vscode', 'out') });
  return {
    root: repoRoot(cwd),
    worktree: cwd,
    branch: git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD').out || '(unknown)',
    aheadBehind: aheadBehind(cwd),
    dirty: { count: dirty.length, files: dirty.slice(0, 20) },
    nodeModules: fs.existsSync(path.join(cwd, 'node_modules')),
    uiNodeModules: fs.existsSync(path.join(cwd, 'ui', 'node_modules')),
    mediaDist: fs.existsSync(path.join(cwd, 'media', 'dist')),
    vscodeLock: locks.vscodeLock,
    benchLock: locks.benchLock,
    lastCommits: log,
  };
}

function render(w) {
  const yn = (b) => (b ? 'yes' : 'MISSING');
  const ab = w.aheadBehind ? `${w.aheadBehind.ahead} ahead / ${w.aheadBehind.behind} behind ${w.aheadBehind.base}` : 'no main to compare';
  const lines = [
    `root         : ${w.root}`,
    `worktree     : ${w.worktree}`,
    `branch       : ${w.branch} (${ab})`,
    `dirty files  : ${w.dirty.count}`,
    ...w.dirty.files.map((f) => `    ${f}`),
    `node_modules : ${yn(w.nodeModules)}   ui/node_modules: ${yn(w.uiNodeModules)}   media/dist: ${yn(w.mediaDist)}`,
  ];
  const fake = { vscodeLock: w.vscodeLock, benchLock: w.benchLock, log: null, scenarios: null };
  lines.push(...status.render(fake).split('\n').filter((l) => /lock|stale/.test(l)));
  lines.push('last commits :', ...w.lastCommits.map((c) => `    ${c}`));
  return lines.join('\n');
}

function main(argv) {
  const w = collect();
  console.log(argv.includes('--json') ? JSON.stringify(w, null, 1) : render(w));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.log(`where: ${e.message}`); }
}

module.exports = { collect, render, aheadBehind, repoRoot };
