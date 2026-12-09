#!/usr/bin/env node
'use strict';
// Links .claude/skills to the canonical .agents/skills: a directory junction on Windows (no admin or Developer Mode
// needed), a relative symlink elsewhere; and sets core.hooksPath to .githooks when no hooks path is configured yet.
// Idempotent; run by `npm ci` (prepare) and .githooks/post-checkout.
//   node tools/link-skills.js [--quiet]

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

/** @param {string} p @returns {string | null} */
function real(p) {
  try {
    const resolved = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch { return null; }
}

/** @param {string} dir @returns {string[]} files under dir, relative */
function filesUnder(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory()
    ? filesUnder(path.join(dir, e.name)).map((f) => path.join(e.name, f))
    : [e.name]));
}

/** A leftover copy of the old tracked mirror: every file also exists, byte-identical, in the canonical folder. */
function isStaleMirror(dir, target) {
  return filesUnder(dir).every((f) => {
    const canonical = path.join(target, f);
    return fs.existsSync(canonical) && fs.readFileSync(canonical).equals(fs.readFileSync(path.join(dir, f)));
  });
}

/**
 * @param {string} root repo or worktree root
 * @param {{ platform?: string }} [opts]
 * @returns {'ok' | 'linked' | 'relinked' | 'no-source' | 'kept-directory'}
 */
function linkSkills(root, { platform = process.platform } = {}) {
  const target = path.join(root, '.agents', 'skills');
  const link = path.join(root, '.claude', 'skills');
  if (!fs.existsSync(target)) return 'no-source';
  let stat = null;
  try { stat = fs.lstatSync(link); } catch { /* absent */ }
  let result = 'linked';
  if (stat) {
    if (real(link) === real(target)) return 'ok';
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(link);
      result = 'relinked';
    } else if (stat.isDirectory() && isStaleMirror(link, target)) {
      fs.rmSync(link, { recursive: true, force: true });
      result = 'relinked';
    } else {
      return 'kept-directory';
    }
  }
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (platform === 'win32') fs.symlinkSync(target, link, 'junction');
  else fs.symlinkSync(path.join('..', '.agents', 'skills'), link, 'dir');
  return result;
}

/**
 * Sets core.hooksPath to .githooks, never overriding a value the user already chose.
 * @param {string} root repo or worktree root
 * @param {{ git?: string }} [opts]
 * @returns {'set' | 'ok' | 'kept-custom' | 'no-hooks' | 'not-git' | 'no-git'}
 */
function configureHooksPath(root, { git = 'git' } = {}) {
  if (!fs.existsSync(path.join(root, '.githooks'))) return 'no-hooks';
  /** @param {string[]} args @returns {string} */
  const run = (args) => execFileSync(git, args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  let top;
  try {
    top = run(['rev-parse', '--show-toplevel']);
  } catch (err) {
    return err && /** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT' ? 'no-git' : 'not-git';
  }
  // A package unpacked inside some other repository must not configure that repository.
  if (real(top) !== real(root)) return 'not-git';
  let current = '';
  try { current = run(['config', '--get', 'core.hooksPath']); } catch { /* exit 1: unset */ }
  if (current === '.githooks' || current === './.githooks') return 'ok';
  if (current) return 'kept-custom';
  run(['config', '--local', 'core.hooksPath', '.githooks']);
  return 'set';
}

if (require.main === module) {
  const quiet = process.argv.includes('--quiet');
  const root = path.join(__dirname, '..');
  try {
    const result = linkSkills(root);
    if (result === 'kept-directory') console.warn('link-skills: .claude/skills is a real folder with local edits; move them to .agents/skills and delete it');
    else if (!quiet) console.log(`link-skills: .claude/skills -> .agents/skills (${result})`);
  } catch (err) {
    // Never fail an install or a checkout over a convenience link.
    console.warn(`link-skills: could not link .claude/skills: ${err && err.message}`);
  }
  try {
    const result = configureHooksPath(root);
    if (result === 'set' && !quiet) console.log('link-skills: core.hooksPath -> .githooks (set)');
  } catch (err) {
    console.warn(`link-skills: could not set core.hooksPath: ${err && err.message}`);
  }
}

module.exports = { linkSkills, configureHooksPath };
