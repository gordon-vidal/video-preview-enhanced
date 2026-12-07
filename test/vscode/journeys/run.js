#!/usr/bin/env node
'use strict';
// Layer 4 journeys (docs/TESTING.md): a few user journeys in real VS Code on a hidden desktop, with real trusted input.
//   node test/vscode/journeys/run.js [--ui legacy|svelte|both] [--grep re] [--json file] [--list]
// One warm VS Code per UI mode (started once, reset between journeys); the machine-wide VS Code lock is held for the
// run. Fails closed: a bad or empty --grep, or no journey executed, is exit 1. Failures keep a screenshot and the log
// in test/vscode/out/journeys/.
const fs = require('node:fs');
const path = require('node:path');
const H = require('../hidden');
const { parseArgs, select } = require('./cli');
const { JOURNEYS } = require('./journeys');

const OUT = path.join(H.OUT, 'journeys');
const JOURNEY_TIMEOUT = 90000;
const DEFAULT_SETTINGS = {
  'videoPreviewEnhanced.autoplay': false,
  'workbench.editorAssociations': { '*.mp4': 'videoPreviewEnhanced.playerOptional', '*.webm': 'videoPreviewEnhanced.playerOptional' },
};

let hookSeq = 0;
/** A test-hook line (src/debug-cmd.js) and its "debug done" answer. */
async function hook(vs, obj, timeout = 10000) {
  const id = `j${++hookSeq}`;
  const from = vs.mark();
  vs.send({ ...obj, id });
  const line = await vs.waitLog(new RegExp(`debug done ${id} `), { from, timeout, what: `hook ${Object.keys(obj)[0]}` });
  if (/failed/.test(line)) throw new Error(line);
}

function settingKeys() {
  const props = Object.assign({}, ...[].concat(require('../../../package.json').contributes.configuration).map((e) => e.properties));
  return [...Object.keys(props), 'files.associations'];
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`TIMEOUT: ${what} took over ${ms / 1000} s`)), ms); })]);
}

/** Screenshot of the hidden window (PrintWindow on its desktop) and the page log, kept for a failed journey. */
async function keepFailure(vs, ui, name) {
  const dir = path.join(OUT, `${new Date().toISOString().replace(/[:.]/g, '-')}-${ui}-${name}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    vs.mark();
    fs.writeFileSync(path.join(dir, 'vpe.log'), vs.lines.join('\n'));
    const raw = path.join(dir, 'window.raw');
    const job = vs.launch(['--wait', vs.desktop, vs.envMain, 'python.exe', '-I', path.join(__dirname, '..', 'capture_window.py'), raw]);
    const { code } = await withTimeout(job.closed, 30000, 'window capture');
    if (code === 0 && fs.existsSync(raw)) {
      const buf = fs.readFileSync(raw);
      fs.writeFileSync(`${raw}.bgra`, buf.subarray(8));
      const png = path.join(dir, 'window.png');
      const r = require('node:child_process').spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'bgra',
        '-video_size', `${buf.readInt32LE(0)}x${buf.readInt32LE(4)}`, '-i', `${raw}.bgra`, png], { windowsHide: true });
      if (r.status === 0) for (const f of [raw, `${raw}.bgra`]) fs.rmSync(f, { force: true });
    }
    return dir;
  } catch (e) { return `${dir} (partial: ${e.message})`; }
}

async function runUi(ui, journeys, code, ff) {
  const { Driver } = require('./driver');
  const lib = require('../lib');
  const env = { ...H.noFfmpegEnv(), ...(ui === 'legacy' ? { VPE_UI: 'legacy' } : {}) };
  const vs = new H.HiddenCode({ code, tag: 'vpe4', trustedInput: true, env, settings: DEFAULT_SETTINGS });
  const results = [];
  const t0 = Date.now();
  try {
    await vs.start();
    await vs.waitLog(/activated: module load/, { timeout: 60000, what: 'the extension activating' });
    console.log(`--- ${ui}: VS Code up in ${((Date.now() - t0) / 1000).toFixed(0)} s`);
    let applied = {};
    const keys = settingKeys();
    for (const j of journeys) {
      const ts = Date.now();
      const r = { name: `${ui}/${j.name}`, ui, ok: true, problems: [] };
      try {
        await hook(vs, { resetState: { full: true, closeEditors: true, settingsKeys: [...new Set([...keys, ...Object.keys(applied)])] } });
        const want = { ...DEFAULT_SETTINGS, ...(j.settings || {}), 'videoPreviewEnhanced.ffmpegPath': null };
        await hook(vs, { settings: want });
        applied = Object.fromEntries(Object.entries(want).filter(([, v]) => v !== null));
        const h = {
          MEDIA: H.MEDIA, sleep: H.sleep, fwd: H.fwd, esc: lib.esc, ffmpeg: ff,
          openClip: H.openClip, closeClip: H.closeClip,
          hook: async (obj) => { Object.assign(applied, obj.settings); return hook(vs, obj); },
        };
        await withTimeout(j.run(new Driver({ vs, h, ui })), JOURNEY_TIMEOUT, j.name);
        if (vs.lines.some((l) => H.NO_WEBGL.test(l))) throw new Error('WebGL2 is not available in this VS Code instance (GPU process)');
      } catch (e) {
        r.ok = false;
        r.problems.push(String(e && e.message || e).split('\n')[0].slice(0, 600));
        r.artifacts = await keepFailure(vs, ui, j.name);
      }
      r.ms = Date.now() - ts;
      results.push(r);
      console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} (${(r.ms / 1000).toFixed(1)} s)${r.ok ? '' : `: ${r.problems[0]}\n     kept: ${r.artifacts}`}`);
      if (!r.ok && vs.lines.some((l) => H.NO_WEBGL.test(l))) break;
    }
  } catch (e) {
    results.push({ name: `${ui}/startup`, ui, ok: false, problems: [String(e && e.message || e)], artifacts: await keepFailure(vs, ui, 'startup') });
    console.log(`FAIL ${ui}/startup: ${e && e.message}`);
  } finally { await vs.stop(); }
  return results;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.error) { console.error(`journeys: ${args.error}`); return 1; }
  const plan = args.ui.map((ui) => ({ ui, journeys: select(JOURNEYS, args.grep, ui) }));
  if (args.list) {
    for (const { ui, journeys } of plan) for (const j of journeys) console.log(`${ui.padEnd(7)} ${j.name}`);
    return plan.some((p) => p.journeys.length) ? 0 : 1;
  }
  if (!plan.some((p) => p.journeys.length)) { console.error('journeys: --grep selects no journey; refusing to report success for zero checks'); return 1; }
  if (process.platform !== 'win32') { console.error('journeys run on Windows only (hidden desktops)'); return 2; }
  const { acquireVscodeLock } = require('../../lib/vscode_lock');
  const lock = await acquireVscodeLock('journeys');
  const t0 = Date.now();
  const all = [];
  try {
    const code = H.findCode();
    const ff = H.findFfmpeg();
    fs.mkdirSync(OUT, { recursive: true });
    for (const { ui, journeys } of plan) if (journeys.length) all.push(...await runUi(ui, journeys, code, ff));
  } finally { lock?.release(); }
  const failed = all.filter((r) => !r.ok);
  const executed = all.filter((r) => !/\/startup$/.test(r.name));
  const wall = Math.round((Date.now() - t0) / 1000);
  if (args.json) {
    fs.mkdirSync(path.dirname(path.resolve(args.json)), { recursive: true });
    fs.writeFileSync(args.json, JSON.stringify({ suite: 'journeys', wallMs: Date.now() - t0, ui: args.ui, tests: all }, null, 1));
  }
  console.log(`\njourneys: ${all.length - failed.length} passed, ${failed.length} failed of ${all.length}, ${wall} s wall (${args.ui.join('+')})`);
  if (!executed.length) { console.error('journeys: no journey executed; refusing to report success for zero checks'); return 1; }
  return failed.length ? 1 : 0;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
module.exports = { main };
