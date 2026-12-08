'use strict';
// node test/run.js unit --grep link_skills: .claude/skills becomes a link to .agents/skills (junction on Windows,
// relative symlink elsewhere), repeated runs are no-ops, wrong links and stale mirrors are replaced, real edits kept.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { linkSkills } = require('../../tools/link-skills');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-link-skills-'));
const link = path.join(tmp, '.claude', 'skills');
const skill = path.join(tmp, '.agents', 'skills', 'demo', 'SKILL.md');
const viaLink = path.join(link, 'demo', 'SKILL.md');

try {
  assert.strictEqual(linkSkills(tmp), 'no-source');
  assert.ok(!fs.existsSync(link));

  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '# Demo\n');
  assert.strictEqual(linkSkills(tmp), 'linked');
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.strictEqual(fs.readFileSync(viaLink, 'utf8'), '# Demo\n');
  if (process.platform !== 'win32') assert.strictEqual(fs.readlinkSync(link), path.join('..', '.agents', 'skills'));
  assert.strictEqual(linkSkills(tmp), 'ok');
  assert.strictEqual(linkSkills(tmp), 'ok');

  const elsewhere = path.join(tmp, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.unlinkSync(link);
  fs.symlinkSync(elsewhere, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.strictEqual(linkSkills(tmp), 'relinked');
  assert.ok(fs.existsSync(viaLink));
  assert.ok(fs.existsSync(elsewhere), 'relinking never deletes the old target');

  fs.unlinkSync(link);
  fs.mkdirSync(path.dirname(viaLink), { recursive: true });
  fs.writeFileSync(viaLink, '# Demo\n');
  assert.strictEqual(linkSkills(tmp), 'relinked', 'a byte-identical leftover mirror is replaced');
  assert.ok(fs.lstatSync(link).isSymbolicLink());

  fs.unlinkSync(link);
  fs.mkdirSync(path.dirname(viaLink), { recursive: true });
  fs.writeFileSync(viaLink, '# Edited locally\n');
  assert.strictEqual(linkSkills(tmp), 'kept-directory', 'a folder with local edits is never deleted');
  assert.strictEqual(fs.readFileSync(viaLink, 'utf8'), '# Edited locally\n');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('link-skills: idempotent .claude/skills link to .agents/skills, stale mirrors replaced, local edits kept');
