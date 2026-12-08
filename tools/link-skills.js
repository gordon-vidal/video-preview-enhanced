#!/usr/bin/env node
'use strict';
// Links .claude/skills to the canonical .agents/skills: a directory junction on Windows (no admin or Developer Mode
// needed), a relative symlink elsewhere. Idempotent; run by `npm ci` (prepare) and .githooks/post-checkout.
//   node tools/link-skills.js [--quiet]

const fs = require('fs');
const path = require('path');

/** @param {string} p @returns {string | null} */
function real(p) {
  try { return fs.realpathSync(p); } catch { return null; }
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

if (require.main === module) {
  const quiet = process.argv.includes('--quiet');
  try {
    const result = linkSkills(path.join(__dirname, '..'));
    if (result === 'kept-directory') console.warn('link-skills: .claude/skills is a real folder with local edits; move them to .agents/skills and delete it');
    else if (!quiet) console.log(`link-skills: .claude/skills -> .agents/skills (${result})`);
  } catch (err) {
    // Never fail an install or a checkout over a convenience link.
    console.warn(`link-skills: could not link .claude/skills: ${err && err.message}`);
  }
}

module.exports = { linkSkills };
