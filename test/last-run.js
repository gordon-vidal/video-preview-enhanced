#!/usr/bin/env node
'use strict';
// Reads the newest test report instead of hand-rolled `node -e` JSON dumps.
// Usage: node test/last-run.js [unit|engine|scenarios|<prefix>] [--failed] [--slow N] [--case <re>] [--history N] [--dir <folder>]
// Default folders: test/out (layers 1-2, written by test/run.js) and test/vscode/out (layer 3).

const fs = require('fs');
const path = require('path');

const DEFAULT_DIRS = [path.join(__dirname, 'out'), path.join(__dirname, 'vscode', 'out')];

function listReports(dirs, layer) {
  const found = [];
  for (const dir of dirs) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const m = /^([a-z0-9]+)-(\d{4}-.*)\.json$/i.exec(name);
      if (!m) continue;
      const kind = m[1].toLowerCase();
      if (layer && !(kind === layer || (layer === 'vscode' && kind === 'scenarios'))) continue;
      found.push({ file: path.join(dir, name), kind, stamp: m[2] });
    }
  }
  return found.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
}

/** One shape for both report kinds: rows of {name, ok, ms, why, skipped}. */
function normalize(report) {
  const rows = [];
  if (Array.isArray(report.results)) {
    for (const r of report.results) {
      rows.push({ name: r.file || r.name || '?', ok: r.ok !== false, ms: r.ms ?? 0, skipped: r.skipped || '', why: r.ok === false ? [r.why, r.kind, r.tail && String(r.tail).trim().split(/\r?\n/).slice(-6).join('\n')].filter(Boolean).join(': ') : '' });
    }
  }
  const caseMs = new Map();
  for (const c of Array.isArray(report.cases) ? report.cases : []) caseMs.set(c.case || c.name, c.ms);
  if (Array.isArray(report.tests)) {
    for (const t of report.tests) {
      const name = t.name || t.case || t.id || t.title || '?';
      const problems = Array.isArray(t.problems) ? t.problems.join('; ') : t.problems || t.why || t.error || '';
      rows.push({ name, ok: t.ok !== false, ms: t.ms ?? caseMs.get(name) ?? 0, skipped: '', why: t.ok === false ? String(problems) : '' });
    }
  } else if (!rows.length && Array.isArray(report.scenarios)) {
    for (const s of report.scenarios) rows.push({ name: s.name, ok: !s.failed, ms: s.ms || 0, skipped: '', why: s.failed ? `${s.failed} failed of ${s.results}` : '' });
  }
  return rows;
}

function load(file) {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { file, report, rows: normalize(report) };
}

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;

function summarizeRun(run, opts) {
  const { rows, report, file } = run;
  const failed = rows.filter((r) => !r.ok);
  const lines = [`${path.basename(file)}: ${rows.length - failed.length} passed, ${failed.length} failed${report.wallMs ? `, ${secs(report.wallMs)} wall` : ''}`];
  let shown = rows;
  if (opts.caseRe) shown = shown.filter((r) => opts.caseRe.test(r.name));
  if (opts.failed) shown = shown.filter((r) => !r.ok);
  if (opts.slow) {
    shown = [...shown].sort((a, b) => b.ms - a.ms).slice(0, opts.slow);
    for (const r of shown) lines.push(`${secs(r.ms).padStart(9)}  ${r.ok ? 'ok  ' : 'FAIL'} ${r.name}`);
    return lines.join('\n');
  }
  if (!opts.failed && !opts.caseRe) shown = failed;
  if (!shown.length) lines.push(opts.failed || !failed.length ? 'nothing to show' : '');
  for (const r of shown) {
    lines.push(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} (${secs(r.ms)})${r.skipped ? ` skipped: ${r.skipped}` : ''}`);
    if (r.why) lines.push(r.why.replace(/^/gm, '    | '));
  }
  return lines.filter((l) => l !== '').join('\n');
}

function history(reports, n) {
  const lines = ['when                      layer       passed failed    wall'];
  for (const r of reports.slice(-n).reverse()) {
    try {
      const { report, rows } = load(r.file);
      const failed = rows.filter((x) => !x.ok).length;
      lines.push(`${(report.started || r.stamp).slice(0, 24).padEnd(25)} ${r.kind.padEnd(11)} ${String(rows.length - failed).padStart(6)} ${String(failed).padStart(6)} ${report.wallMs ? secs(report.wallMs).padStart(8) : ''.padStart(8)}`);
    } catch { lines.push(`${r.stamp.padEnd(25)} ${r.kind.padEnd(11)} unreadable`); }
  }
  return lines.join('\n');
}

function parseArgs(argv) {
  const o = { layer: '', failed: false, slow: 0, caseRe: null, history: 0, dirs: DEFAULT_DIRS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--failed') o.failed = true;
    else if (a === '--slow') o.slow = Number(argv[++i]) || 10;
    else if (a === '--history') o.history = Number(argv[++i]) || 10;
    else if (a === '--case') o.caseRe = new RegExp(argv[++i], 'i');
    else if (a === '--dir') o.dirs = [path.resolve(argv[++i])];
    else if (!a.startsWith('-') && !o.layer) o.layer = a.toLowerCase();
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  const reports = listReports(o.dirs, o.layer);
  if (!reports.length) { console.log(`no ${o.layer || 'test'} report in ${o.dirs.join(' or ')}`); return; }
  if (o.history) { console.log(history(reports, o.history)); return; }
  console.log(summarizeRun(load(reports[reports.length - 1].file), o));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`last-run: ${e.message}`); process.exitCode = 2; }
}

module.exports = { listReports, normalize, load, summarizeRun, history, parseArgs };
