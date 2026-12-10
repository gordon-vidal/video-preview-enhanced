#!/usr/bin/env node
'use strict';
// Warns (stderr, never fails) when the current branch carries a large or old stack of unpushed commits, so it lands
// in small slices instead of piling up locally. Shared by tools/wt-ready.js and .githooks/pre-push.
//   node tools/check-stack-limits.js [--root <dir>]

const path = require('path');
const { spawnSync } = require('child_process');

const MAX_COMMITS = 5;
const MAX_AGE_HOURS = 24;

/** @param {string} cwd @param {string[]} args @returns {string | null} trimmed stdout, or null when git fails */
function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Unpushed commits are those on HEAD but on no remote-tracking ref; main, detached HEAD and repos without origin/main
 * are skipped.
 * @param {{cwd?: string, now?: number, maxCommits?: number, maxAgeHours?: number}} [opts]
 * @returns {{branch: string | null, count: number, oldestAgeHours: number, warnings: string[], skipped?: string}}
 */
function checkStackLimits({ cwd = process.cwd(), now = Date.now(), maxCommits = MAX_COMMITS, maxAgeHours = MAX_AGE_HOURS } = {}) {
  const empty = (branch, skipped) => ({ branch, count: 0, oldestAgeHours: 0, warnings: [], skipped });
  const refs = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD', 'refs/remotes/origin/main']);
  if (refs === null) return empty(null, 'no origin/main');
  const branch = refs.split(/\r?\n/)[0];
  if (branch === 'HEAD') return empty(null, 'detached HEAD');
  if (branch === 'main') return empty(branch, 'main');
  const log = git(cwd, ['log', '--format=%ct', 'HEAD', '--not', '--remotes']);
  if (log === null) return empty(branch, 'git log failed');
  const times = log ? log.split(/\r?\n/).map(Number).filter(Number.isFinite) : [];
  const count = times.length;
  const oldestAgeHours = count ? Math.max(0, (now - Math.min(...times) * 1000) / 3600000) : 0;
  const warnings = [];
  if (count > maxCommits) warnings.push(`${count} unpushed commits (limit ${maxCommits})`);
  if (oldestAgeHours > maxAgeHours) warnings.push(`oldest unpushed commit is ${Math.floor(oldestAgeHours)}h old (limit ${maxAgeHours}h)`);
  return { branch, count, oldestAgeHours, warnings };
}

/** @param {ReturnType<typeof checkStackLimits>} result @returns {string} empty when there is nothing to warn about */
function formatWarning(result) {
  if (!result.warnings.length) return '';
  return `WARNING stack limits: ${result.branch} has ${result.warnings.join('; ')}. Land it in smaller slices: node tools/land.js ${result.branch}`;
}

/** @param {string} [cwd] prints the warning to stderr; never throws */
function warnStackLimits(cwd) {
  try {
    const text = formatWarning(checkStackLimits({ cwd }));
    if (text) process.stderr.write(`${text}\n`);
  } catch { /* advisory only */ }
}

if (require.main === module) {
  const i = process.argv.indexOf('--root');
  warnStackLimits(i > 0 ? path.resolve(process.argv[i + 1]) : process.cwd());
}

module.exports = { checkStackLimits, formatWarning, warnStackLimits, MAX_COMMITS, MAX_AGE_HOURS };
