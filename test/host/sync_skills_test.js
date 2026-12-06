'use strict';
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { check, sync } = require('../../tools/sync-skills');

const SCRIPT = path.join(__dirname, '..', '..', 'tools', 'sync-skills.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-sync-skills-'));

try {
  const src = path.join(tmp, 'src');
  const dst = path.join(tmp, 'dst');

  // Missing or empty source must fail instead of wiping the destination.
  assert.throws(() => sync(src, dst), /not found/);
  assert.throws(() => check(src, dst), /not found/);
  fs.mkdirSync(src, { recursive: true });
  assert.throws(() => sync(src, dst), /No SKILL\.md/);

  // Markdown + binary asset round-trip byte-for-byte.
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
  fs.mkdirSync(path.join(src, 'demo', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(src, 'demo', 'SKILL.md'), '# Demo\n', 'utf8');
  fs.writeFileSync(path.join(src, 'demo', 'assets', 'icon.bin'), binary);

  assert.strictEqual(sync(src, dst), 2);
  assert.deepStrictEqual(check(src, dst), { count: 2, issues: [] });
  assert.ok(fs.readFileSync(path.join(dst, 'demo', 'assets', 'icon.bin')).equals(binary), 'binary preserved');

  // Drift detection and stale file pruning.
  fs.writeFileSync(path.join(dst, 'demo', 'SKILL.md'), '# Drifted\n', 'utf8');
  fs.mkdirSync(path.join(dst, 'stale'), { recursive: true });
  fs.writeFileSync(path.join(dst, 'stale', 'SKILL.md'), '# Old\n', 'utf8');
  const drifted = check(src, dst);
  assert.strictEqual(drifted.issues.length, 2);
  assert.ok(drifted.issues.some((i) => i.includes('out of sync: demo/SKILL.md')));
  assert.ok(drifted.issues.some((i) => i.includes('extra in .claude/skills/')));

  sync(src, dst);
  assert.deepStrictEqual(check(src, dst), { count: 2, issues: [] });
  assert.strictEqual(fs.existsSync(path.join(dst, 'stale')), false, 'stale dir pruned');

  // Unknown CLI flag must fail rather than silently syncing.
  const badFlag = spawnSync(process.execPath, [SCRIPT, '--chek'], { encoding: 'utf8' });
  assert.notStrictEqual(badFlag.status, 0);
  assert.match(badFlag.stderr, /Unknown argument/);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

finish('sync skills: binary round-trip, drift detection, pruning, and safety checks ok');
