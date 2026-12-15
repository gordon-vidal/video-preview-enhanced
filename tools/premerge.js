#!/usr/bin/env node
'use strict';
// The merge gate in one command: build, verify:fast, layers 1-2, optional twin and VS Code smoke, then one summary table.
// Usage: node tools/premerge.js [--thin] [--with-vscode-smoke] [--root <worktree>] [--log <file>]   Exit 0 only when every step passed.
//   --thin   the local gate before a PR whose CI runs the full matrix: build, verify:fast and only the layer 1-2 tests
//            that cover the changed files (test/run.js --changed, base from VPE_BASE or main); no twin
//   --log    write every step's full output to <file> (the summary shows only a tail and the failing test lines)

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const argValue = (name) => { const i = process.argv.indexOf(name); return i > 0 && process.argv[i + 1] ? path.resolve(process.argv[i + 1]) : ''; };
const ROOT = argValue('--root') || path.resolve(__dirname, '..');
const MAX_FAILING_LINES = 40;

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
  return { ...step, code: r.status ?? 1, ms: Date.now() - t0, out, tail: out.trim().split(/\r?\n/).slice(-25).join('\n') };
}

/**
 * The runners' per-test failure lines (Vitest `FAIL  file > test`, test/run.js `FAIL|TIMEOUT|STALLED  time  file`,
 * verify:fast `FAIL  task`), once each, in order; nested `  | ` prefixes and colours are stripped.
 * @param {string} out @returns {string[]}
 */
function failingTests(out) {
  const seen = new Set();
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '').replace(/^[\s|]+/, '').trimEnd();
    if (/^(FAIL|TIMEOUT|STALLED)\s/.test(line)) seen.add(line);
  }
  return [...seen];
}

/**
 * The name behind each failure line: the verify:fast task (`FAIL  eslint  2310 ms`), the test/run.js file
 * (`FAIL  2.0 s  test/host/a_test.js: exit 1`) or the Vitest file (`FAIL  test/vitest/a.test.ts > case`), once each.
 * @param {string} out @returns {string[]}
 */
function failedChecks(out) {
  const names = failingTests(out).map((line) => {
    const rest = line.replace(/^\S+\s+/, '');
    const task = /^(.+?)\s+\d+ ms$/.exec(rest);
    const file = /^[\d.]+ s\s+(.+?)(?::\s.*)?$/.exec(rest);
    return (task ? task[1] : file ? file[1] : rest.split(/\s+/)[0]).replace(/\\/g, '/');
  });
  return [...new Set(names.filter(Boolean))];
}

const logHeader = (r) => `==== ${r.label} (exit ${r.code}, ${(r.ms / 1000).toFixed(1)} s) ====`;
const LOG_HEADER = /^==== (.+) \(exit (-?\d+), [\d.]+ s\) ====$/;

/** The steps a --log file recorded, in order. @param {string} text @returns {{label: string, code: number, out: string}[]} */
function parseLog(text) {
  const steps = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LOG_HEADER.exec(line);
    if (m) steps.push({ label: m[1], code: Number(m[2]), out: '' });
    else if (steps.length) steps[steps.length - 1].out += `${line}\n`;
  }
  return steps;
}

/**
 * What failed, as names only: the first failing step and every failing check or test file of all failing steps.
 * @param {{label: string, code: number, out?: string}[]} results @returns {{failedStep: string | null, failedChecks: string[]}}
 */
function failureSummary(results) {
  const failed = results.filter((r) => r.code !== 0);
  return { failedStep: failed.length ? failed[0].label : null, failedChecks: failedChecks(failed.map((r) => r.out || '').join('\n')) };
}

const rerun = (s) => `${s.env ? Object.entries(s.env).map(([k, v]) => `${k}=${v} `).join('') : ''}${s.cmd}`;

function renderSummary(results, skipped, logFile = '') {
  const lines = [];
  const failed = results.filter((r) => r.code !== 0);
  for (const f of failed) {
    const names = failingTests(f.out || '');
    const checks = failedChecks(f.out || '');
    lines.push(`FAILED: ${f.label} (exit ${f.code})`, `  rerun: ${rerun(f)}`);
    if (checks.length) lines.push(`  failed checks: ${checks.slice(0, MAX_FAILING_LINES).join(', ')}${checks.length > MAX_FAILING_LINES ? `, ... and ${checks.length - MAX_FAILING_LINES} more` : ''}`);
    if (names.length) lines.push('  failing tests:', ...names.slice(0, MAX_FAILING_LINES).map((n) => `    ${n}`));
    if (names.length > MAX_FAILING_LINES) lines.push(`    ... and ${names.length - MAX_FAILING_LINES} more (full log has all)`);
    lines.push(f.tail.replace(/^/gm, '  | '), '');
  }
  lines.push('step                                     result     time  exit');
  for (const r of [...failed, ...results.filter((x) => x.code === 0)]) {
    lines.push(`${r.label.padEnd(40)} ${(r.code === 0 ? 'pass' : 'FAIL').padEnd(7)} ${(r.ms / 1000).toFixed(1).padStart(7)} s  ${r.code}`);
  }
  for (const s of skipped) lines.push(`${s.label.padEnd(40)} skipped (an earlier required step failed)`);
  lines.push(failed.length || skipped.length ? `PREMERGE FAILED (${failed.length} failing step${failed.length === 1 ? '' : 's'})` : 'PREMERGE OK');
  if (logFile) lines.push(`full log: ${logFile}`);
  return lines.join('\n');
}

/**
 * Runs the plan, stopping after a failed stopOnFail step, and prints the summary; with logFile, appends each step's
 * full output there as it finishes.
 * @param {{plan: ReturnType<typeof buildPlan>, root: string, logFile?: string, write?: (text: string) => void}} o
 * @returns {number} exit code
 */
function runPremerge({ plan, root, logFile = '', write = (text) => console.log(text) }) {
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, `premerge in ${root} at ${new Date().toISOString()}\n`);
  }
  const results = [];
  const skipped = [];
  let halted = false;
  for (const step of plan) {
    if (halted) { skipped.push(step); continue; }
    write(`running ${step.label} ...`);
    const r = runStep(step, root);
    if (logFile) fs.appendFileSync(logFile, `\n${logHeader(r)}\n${r.out}`);
    results.push(r);
    if (r.code !== 0 && step.stopOnFail) halted = true;
  }
  write(`\n${renderSummary(results, skipped, logFile)}`);
  return results.some((r) => r.code !== 0) || skipped.length ? 1 : 0;
}

function main(argv) {
  const plan = buildPlan({ withVscodeSmoke: argv.includes('--with-vscode-smoke'), thin: argv.includes('--thin') });
  process.exitCode = runPremerge({ plan, root: ROOT, logFile: argValue('--log') });
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { buildPlan, failingTests, failedChecks, failureSummary, parseLog, renderSummary, runPremerge };
