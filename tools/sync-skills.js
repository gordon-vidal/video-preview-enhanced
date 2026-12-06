#!/usr/bin/env node
'use strict';
// Keeps .claude/skills/ an exact mirror of canonical .agents/skills/ (works on Windows where core.symlinks=false).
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
      out.set(rel, fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n'));
    }
  }
  return out;
}

function diffMaps(src, dst) {
  const issues = [];
  for (const [rel, content] of src) {
    if (!dst.has(rel)) issues.push(`missing in .claude/skills/: ${rel}`);
    else if (dst.get(rel) !== content) issues.push(`out of sync: ${rel}`);
  }
  for (const rel of dst.keys()) {
    if (!src.has(rel)) issues.push(`extra in .claude/skills/ (not in .agents/skills/): ${rel}`);
  }
  return issues;
}

function sync(srcRoot = SRC, dstRoot = DST) {
  const src = walk(srcRoot);
  fs.rmSync(dstRoot, { recursive: true, force: true });
  for (const [rel, content] of src) {
    const target = path.join(dstRoot, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return src.size;
}

if (require.main === module) {
  const check = process.argv.includes('--check');
  if (check) {
    const issues = diffMaps(walk(SRC), walk(DST));
    if (issues.length) {
      console.error(`Skill mirror drift (${issues.length}):\n  ${issues.join('\n  ')}`);
      console.error('Edit .agents/skills/ (canonical) and run: node tools/sync-skills.js');
      process.exit(1);
    }
    console.log(`skills sync check: ${walk(SRC).size} files in sync (.agents/skills -> .claude/skills)`);
  } else {
    const count = sync();
    console.log(`synced ${count} skill files (.agents/skills -> .claude/skills)`);
  }
}

module.exports = { diffMaps, sync, walk };
