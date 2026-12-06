#!/usr/bin/env node
'use strict';
// Keeps .claude/skills/ an exact byte-for-byte mirror of canonical .agents/skills/
// (works on Windows where core.symlinks=false).
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, '.agents', 'skills');
const DST = path.join(ROOT, '.claude', 'skills');

function walk(dir, base = '') {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const [k, v] of walk(full, rel)) out.set(k, v);
    } else if (entry.isFile()) {
      out.set(rel, fs.readFileSync(full));
    }
  }
  return out;
}

function assertValidSource(srcRoot, srcMap) {
  if (!fs.existsSync(srcRoot) || !fs.statSync(srcRoot).isDirectory()) {
    throw new Error(`Canonical skills directory not found: ${srcRoot}`);
  }
  const hasSkill = [...srcMap.keys()].some((rel) => rel === 'SKILL.md' || rel.endsWith('/SKILL.md'));
  if (!hasSkill) {
    throw new Error(`No SKILL.md files found under canonical skills directory: ${srcRoot}`);
  }
}

function diffMaps(src, dst) {
  const issues = [];
  for (const [rel, content] of src) {
    if (!dst.has(rel)) issues.push(`missing in .claude/skills/: ${rel}`);
    else if (!dst.get(rel).equals(content)) issues.push(`out of sync: ${rel}`);
  }
  for (const rel of dst.keys()) {
    if (!src.has(rel)) issues.push(`extra in .claude/skills/ (not in .agents/skills/): ${rel}`);
  }
  return issues;
}

function pruneEmptyDirs(dir, stopAt) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name), stopAt);
  }
  if (dir !== stopAt && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

function sync(srcRoot = SRC, dstRoot = DST) {
  const src = walk(srcRoot);
  assertValidSource(srcRoot, src);
  const dst = walk(dstRoot);
  // Write/update files first so a write failure never leaves an empty mirror.
  for (const [rel, content] of src) {
    if (dst.has(rel) && dst.get(rel).equals(content)) continue;
    const target = path.join(dstRoot, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  for (const rel of dst.keys()) {
    if (!src.has(rel)) fs.rmSync(path.join(dstRoot, rel), { force: true });
  }
  pruneEmptyDirs(dstRoot, dstRoot);
  return src.size;
}

function check(srcRoot = SRC, dstRoot = DST) {
  const src = walk(srcRoot);
  assertValidSource(srcRoot, src);
  return { count: src.size, issues: diffMaps(src, walk(dstRoot)) };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--check');
  if (unknown.length) {
    console.error(`Unknown argument(s): ${unknown.join(' ')}. Usage: node tools/sync-skills.js [--check]`);
    process.exit(1);
  }
  try {
    if (args.includes('--check')) {
      const { count, issues } = check();
      if (issues.length) {
        console.error(`Skill mirror drift (${issues.length}):\n  ${issues.join('\n  ')}`);
        console.error('Edit .agents/skills/ (canonical) and run: node tools/sync-skills.js');
        process.exit(1);
      }
      console.log(`skills sync check: ${count} files in sync (.agents/skills -> .claude/skills)`);
    } else {
      const count = sync();
      console.log(`synced ${count} skill files (.agents/skills -> .claude/skills)`);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

module.exports = { check, diffMaps, sync, walk };
