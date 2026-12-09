#!/usr/bin/env node
'use strict';
// The merge gate in one command: build, verify:fast, layers 1-2, optional twin and VS Code smoke, then one summary table.
// Usage: node tools/premerge.js [--thin] [--with-vscode-smoke] [--root <worktree>]      Exit 0 only when every step passed.
//   --thin   the local gate before a PR whose CI runs the full matrix: build, verify:fast and only the layer 1-2 tests
//            that cover the changed files (test/run.js --changed, base from VPE_BASE or main); no twin

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = (() => { const i = process.argv.indexOf('--root'); return i > 0 ? path.resolve(process.argv[i + 1]) : path.resolve(__dirname, '..'); })();

/** @returns {{id: string, label: string, cmd: string, env?: Record<string,string>, stopOnFail?: boolean}[]} */
function buildPlan({ withVscodeSmoke = false, thin = false, root = ROOT } = {}) {
  const tests = thin ? 'node test/run.js unit engine --changed' : 'node test/run.js unit engine';
  const plan = [
    { id: 'build', label: 'npm run build', cmd: 'npm run build', stopOnFail: true },
    { id: 'verify', label: 'npm run verify:fast', cmd: 'npm run verify:fast' },
    { id: 'tests', label: tests, cmd: tests, env: { CI: 'true' } },
  ];
  if (!thin && fs.existsSync(path.join(root, 'test', 'twin', 'run.js'))) {
    plan.push({ id: 'twin', label: 'node test/twin/run.js', cmd: 'node test/twin/run.js' });
  }
  if (withVscodeSmoke) plan.push({ id: 'vscode', label: 'node test/run.js vscode --smoke', cmd: 'node test/run.js vscode --smoke' });
  return plan;
}

function runStep(step, root) {
  const t0 = Date.now();
  const r = spawnSync(step.cmd, {
    cwd: root, shell: true, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    env: { ...process.env, ...(step.env || {}) },
  });
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  return { ...step, code: r.status ?? 1, ms: Date.now() - t0, tail: out.trim().split(/\r?\n/).slice(-25).join('\n') };
}

const rerun = (s) => `${s.env ? Object.entries(s.env).map(([k, v]) => `${k}=${v} `).join('') : ''}${s.cmd}`;

function renderSummary(results, skipped) {
  const lines = [];
  const failed = results.filter((r) => r.code !== 0);
  for (const f of failed) {
    lines.push(`FAILED: ${f.label} (exit ${f.code})`, `  rerun: ${rerun(f)}`, f.tail.replace(/^/gm, '  | '), '');
  }
  lines.push('step                                     result     time  exit');
  for (const r of [...failed, ...results.filter((x) => x.code === 0)]) {
    lines.push(`${r.label.padEnd(40)} ${(r.code === 0 ? 'pass' : 'FAIL').padEnd(7)} ${(r.ms / 1000).toFixed(1).padStart(7)} s  ${r.code}`);
  }
  for (const s of skipped) lines.push(`${s.label.padEnd(40)} skipped (an earlier required step failed)`);
  lines.push(failed.length || skipped.length ? `PREMERGE FAILED (${failed.length} failing step${failed.length === 1 ? '' : 's'})` : 'PREMERGE OK');
  return lines.join('\n');
}

function main(argv) {
  const plan = buildPlan({ withVscodeSmoke: argv.includes('--with-vscode-smoke'), thin: argv.includes('--thin') });
  const results = [];
  const skipped = [];
  let halted = false;
  for (const step of plan) {
    if (halted) { skipped.push(step); continue; }
    console.log(`running ${step.label} ...`);
    const r = runStep(step, ROOT);
    results.push(r);
    if (r.code !== 0 && step.stopOnFail) halted = true;
  }
  console.log(`\n${renderSummary(results, skipped)}`);
  process.exitCode = results.some((r) => r.code !== 0) || skipped.length ? 1 : 0;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { buildPlan, renderSummary };
