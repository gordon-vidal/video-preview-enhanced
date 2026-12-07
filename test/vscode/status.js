#!/usr/bin/env node
'use strict';
// One call instead of polling: who holds the VS Code / benchmark locks, the newest instance log tail and the newest
// scenario verdict. Always exits 0. Usage: node test/vscode/status.js [--json]

const fs = require('fs');
const os = require('os');
const path = require('path');

const OUT_DIR = path.join(__dirname, 'out');

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function ageText(ms) {
  if (!Number.isFinite(ms)) return 'unknown age';
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  return `${(s / 3600).toFixed(1)}h`;
}

/** The hidden-desktop lock is a directory of `<layer>-<pid>-<epochMs>` marker files (test/lib/vscode_lock.py). */
function vscodeLock(tmp = os.tmpdir(), now = Date.now()) {
  const dir = path.join(tmp, 'vpe-vscode-lock');
  if (!fs.existsSync(dir)) return { held: false, dir, owners: [] };
  const owners = [];
  let warm = false;
  for (const name of fs.readdirSync(dir)) {
    if (name === 'warm.json') { warm = true; continue; }
    const m = /^([a-z]+)-(\d+)-(\d+)$/.exec(name);
    if (!m) continue;
    const pid = Number(m[2]);
    owners.push({ layer: m[1], pid, alive: pidAlive(pid), ageMs: now - Number(m[3]) });
  }
  return { held: true, dir, warm, owners, stale: owners.length > 0 && owners.every((o) => !o.alive) };
}

/** The benchmark queue lock (test/benchq.js): a directory holding owner.json. */
function benchLock(tmp = os.tmpdir(), now = Date.now(), lockPath = process.env.BENCHQ_LOCK) {
  const dir = lockPath || path.join(tmp, 'vpe-benchq.lock');
  if (!fs.existsSync(dir)) return { held: false, dir };
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    return { held: true, dir, pid: o.pid, cmd: o.cmd, alive: pidAlive(o.pid), ageMs: now - Date.parse(o.at) };
  } catch {
    return { held: true, dir, unreadable: true };
  }
}

function newestVpeLog(tmp = os.tmpdir(), lines = 8) {
  let best = null;
  let entries = [];
  try { entries = fs.readdirSync(tmp); } catch { return null; }
  for (const name of entries) {
    if (!/^vpe-vscode-/.test(name)) continue;
    const file = path.join(tmp, name, 'vpe.log');
    try {
      const st = fs.statSync(file);
      if (!best || st.mtimeMs > best.mtimeMs) best = { file, mtimeMs: st.mtimeMs };
    } catch { /* no log in this one */ }
  }
  if (!best) return null;
  const text = fs.readFileSync(best.file, 'utf8').split(/\r?\n/).filter(Boolean);
  return { file: best.file, mtimeMs: best.mtimeMs, tail: text.slice(-lines) };
}

function newestScenarioReport(outDir = OUT_DIR) {
  let files = [];
  try { files = fs.readdirSync(outDir).filter((f) => /^scenarios-.*\.json$/.test(f)).sort(); } catch { return null; }
  const name = files.pop();
  if (!name) return null;
  const file = path.join(outDir, name);
  try {
    const r = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tests = Array.isArray(r.tests) ? r.tests : [];
    const failed = tests.filter((t) => t && t.ok === false).length;
    return {
      file, started: r.started || null, seconds: r.seconds ?? (r.wallMs ? Math.round(r.wallMs / 1000) : null),
      total: tests.length, failed, refusal: r.refusal || null, unstarted: Array.isArray(r.unstarted) ? r.unstarted.length : 0,
      verdict: r.refusal ? 'refused' : failed ? 'FAIL' : 'pass',
    };
  } catch (e) {
    return { file, verdict: 'unreadable', error: e.message };
  }
}

function collect({ tmp = os.tmpdir(), outDir = OUT_DIR, now = Date.now() } = {}) {
  return { vscodeLock: vscodeLock(tmp, now), benchLock: benchLock(tmp, now), log: newestVpeLog(tmp), scenarios: newestScenarioReport(outDir) };
}

function render(s) {
  const out = [];
  const v = s.vscodeLock;
  if (!v.held) out.push('VS Code lock : free');
  else if (!v.owners.length) out.push(`VS Code lock : held with no recorded owner (${v.dir})`);
  else {
    for (const o of v.owners) out.push(`VS Code lock : ${o.layer} PID ${o.pid} ${o.alive ? 'alive' : 'DEAD'}, ${ageText(o.ageMs)}${v.warm ? ', warm instance kept' : ''}`);
    if (v.stale) out.push('               (every owner is dead: the lock is stale and the next run reclaims it)');
  }
  const b = s.benchLock;
  if (!b.held) out.push('bench lock   : free');
  else if (b.unreadable) out.push('bench lock   : held (owner.json unreadable)');
  else out.push(`bench lock   : PID ${b.pid} ${b.alive ? 'alive' : 'DEAD'}, ${ageText(b.ageMs)}: ${b.cmd}`);
  if (s.log) {
    out.push(`newest log   : ${s.log.file} (${ageText(Date.now() - s.log.mtimeMs)} ago)`);
    for (const l of s.log.tail) out.push(`  | ${l.slice(0, 200)}`);
  } else out.push('newest log   : none');
  const r = s.scenarios;
  if (!r) out.push('last verdict : no scenario report in test/vscode/out/');
  else if (r.error) out.push(`last verdict : ${r.verdict} (${r.file}: ${r.error})`);
  else out.push(`last verdict : ${r.verdict}: ${r.failed} failed of ${r.total}, ${r.seconds ?? '?'} s, ${r.started || ''} (${r.file})`);
  return out.join('\n');
}

function main(argv) {
  const s = collect();
  console.log(argv.includes('--json') ? JSON.stringify(s, null, 1) : render(s));
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { pidAlive, ageText, vscodeLock, benchLock, newestVpeLog, newestScenarioReport, collect, render };
