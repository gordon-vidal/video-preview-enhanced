#!/usr/bin/env node
'use strict';
// policy/autonomy.json fails closed: a glob that matches no tracked file guards nothing (the path moved or never
// existed), so every glob must match at least one file git tracks.
//   node tools/check-policy.js

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { globToRegExp } = require('./policy-classify');

const ROOT = path.join(__dirname, '..');

/** @param {any} policy @returns {string[]} every glob the policy names */
function policyGlobs(policy) {
  const hg = policy.humanGate || {};
  const ds = policy.diffShape || {};
  return [
    ...(ds.testPaths || []), ...((ds.testPort || {}).from || []), ...((ds.testPort || {}).to || []), ...(ds.productionPaths || []),
    ...(hg.paths || []), ...(hg.packageJsonGlobs || []), ...(hg.ceilingFiles || []), ...(hg.allowlistFiles || []),
    ...(policy.protectedTests || []), ...(policy.autoVisual || []), ...(hg.contentRules || []).flatMap((r) => r.paths || (r.path ? [r.path] : [])),
  ];
}

/** @param {any} policy @param {string[]} tracked @returns {string[]} the globs no tracked file matches */
function deadGlobs(policy, tracked) {
  return policyGlobs(policy).filter((g) => { const re = globToRegExp(g); return !tracked.some((t) => re.test(t)); });
}

/** @param {string} [root] @returns {string[]} problems */
function checkPolicy(root = ROOT) {
  const r = spawnSync('git', ['ls-files'], { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return [`git ls-files failed: ${(r.stderr || '').trim()}`];
  const tracked = r.stdout.split(/\r?\n/).filter(Boolean);
  const policy = JSON.parse(fs.readFileSync(path.join(root, 'policy', 'autonomy.json'), 'utf8'));
  if (!policyGlobs(policy).length) return ['policy/autonomy.json names no glob'];
  return deadGlobs(policy, tracked).map((g) => `policy/autonomy.json glob matches no tracked file: ${g}`);
}

if (require.main === module) {
  const problems = checkPolicy();
  for (const p of problems) console.error(`check-policy: ${p}`);
  process.exitCode = problems.length ? 1 : 0;
}

module.exports = { policyGlobs, deadGlobs, checkPolicy };
