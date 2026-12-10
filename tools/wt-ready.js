#!/usr/bin/env node
'use strict';
// Idempotent worktree bootstrap: installs only what is missing, hydrates Git LFS test clips, builds, then says READY or
// NOT READY (exit 0 / 1). Usage: node tools/wt-ready.js

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { warnStackLimits } = require('./check-stack-limits');

const ROOT = (() => { const i = process.argv.indexOf('--root'); return i > 0 ? path.resolve(process.argv[i + 1]) : path.resolve(__dirname, '..'); })();
const LFS_MAGIC = 'version https://git-lfs.github.com/spec';

/** Test clips that are still LFS pointer stubs (not hydrated). */
function unhydratedLfs(dir, limit = 5000) {
  const stubs = [];
  let seen = 0;
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (seen > limit) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
      seen++;
      try {
        const st = fs.statSync(p);
        if (st.size > 300) continue;
        if (fs.readFileSync(p, 'utf8').startsWith(LFS_MAGIC)) stubs.push(p);
      } catch { /* unreadable: not a stub we can act on */ }
    }
  };
  walk(dir);
  return stubs;
}

function run(label, command, cwd = ROOT) {
  console.log(`> ${label}`);
  const r = spawnSync(command, { cwd, shell: true, stdio: 'inherit', windowsHide: true });
  return r.status === 0;
}

function main() {
  const problems = [];
  if (!fs.existsSync(path.join(ROOT, 'node_modules'))) {
    if (!run('npm ci', 'npm ci')) problems.push('npm ci failed');
  } else console.log('node_modules present: skip npm ci');
  if (!fs.existsSync(path.join(ROOT, 'ui', 'node_modules'))) {
    if (!run('npm --prefix ui ci', 'npm --prefix ui ci')) problems.push('npm --prefix ui ci failed');
  } else console.log('ui/node_modules present: skip npm --prefix ui ci');

  const mediaDir = path.join(ROOT, 'test', 'media');
  if (unhydratedLfs(mediaDir).length) {
    if (!run('git lfs pull', 'git lfs pull')) problems.push('git lfs pull failed');
    const left = unhydratedLfs(mediaDir);
    if (left.length) problems.push(`${left.length} test clip(s) still LFS pointers (first: ${path.relative(ROOT, left[0])})`);
  } else console.log('test/media hydrated: skip git lfs pull');

  if (!problems.length && !run('npm run build', 'npm run build')) problems.push('npm run build failed');
  if (!problems.length && !fs.existsSync(path.join(ROOT, 'media', 'dist'))) problems.push('media/dist missing after build');

  if (problems.length) {
    console.log(`NOT READY: ${problems.join('; ')}`);
    process.exitCode = 1;
  } else console.log(`READY: ${ROOT}`);
  warnStackLimits(ROOT);
}

if (require.main === module) main();

module.exports = { unhydratedLfs };
