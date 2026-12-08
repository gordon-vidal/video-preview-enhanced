'use strict';
// node_modules for a temporary build worktree: linked from a checkout with the same lockfile, else npm ci.
const fs = require('fs');
const path = require('path');
const { IS_WIN, fail, q, cmd, run, isFile, isDir } = require('./shell');

function hasBuildScript(dir) {
  const pkgPath = path.join(dir, 'package.json');
  if (!isFile(pkgPath)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return Boolean(pkg && pkg.scripts && pkg.scripts.build);
  } catch { return false; }
}

function sameLockfile(dirA, dirB) {
  const a = path.join(dirA, 'package-lock.json');
  const b = path.join(dirB, 'package-lock.json');
  if (!isFile(a) || !isFile(b)) return false;
  try { return fs.readFileSync(a).equals(fs.readFileSync(b)); } catch { return false; }
}

function ensurePackageDeps(pkgDir, donorDirs, { dryRun = false, env = process.env, linked = [] } = {}) {
  const targetNm = path.join(pkgDir, 'node_modules');
  if (isDir(targetNm)) return { mode: 'present', path: targetNm };
  const resolvedPkg = path.resolve(pkgDir);
  const donor = donorDirs.find((d) => d && path.resolve(d) !== resolvedPkg
    && isDir(path.join(d, 'node_modules')) && sameLockfile(pkgDir, d));
  if (donor) {
    const donorNm = path.join(donor, 'node_modules');
    cmd(`link ${q(donorNm)} -> ${q(targetNm)}`);
    if (!dryRun) {
      fs.symlinkSync(donorNm, targetNm, IS_WIN ? 'junction' : 'dir');
      linked.push(targetNm);
    }
    return { mode: 'linked', path: targetNm, donor: donorNm };
  }
  cmd(`(cd ${q(pkgDir)}) npm ci --no-audit --no-fund`);
  if (!dryRun) {
    const r = run(IS_WIN ? 'npm.cmd' : 'npm', ['ci', '--no-audit', '--no-fund'], { cwd: pkgDir, stdio: 'inherit', env });
    if (r.status !== 0) fail(`npm ci failed in ${pkgDir}`);
  }
  return { mode: 'install', path: targetNm };
}

function ensureWorktreeDeps(buildDir, donorRoots, opts = {}) {
  const root = ensurePackageDeps(buildDir, donorRoots, opts);
  const uiDir = path.join(buildDir, 'ui');
  const ui = isFile(path.join(uiDir, 'package.json'))
    ? ensurePackageDeps(uiDir, donorRoots.map((r) => path.join(r, 'ui')), opts)
    : null;
  return { root, ui };
}

/** Unlink junctions/symlinks before removing a temp worktree so donor node_modules are never touched. */
function unlinkLinkedDirs(linked) {
  for (const p of [...linked].reverse()) {
    try {
      fs.unlinkSync(p);
    } catch (e) {
      if (e && (e.code === 'EPERM' || e.code === 'EISDIR')) {
        try { fs.rmdirSync(p); } catch {}
      }
    }
  }
  linked.length = 0;
}

module.exports = { hasBuildScript, ensurePackageDeps, ensureWorktreeDeps, unlinkLinkedDirs };
