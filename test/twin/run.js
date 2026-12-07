#!/usr/bin/env node
'use strict';
// Layer 3 webview digital twin: the production page in headless Chromium over the real extension host (test/twin/).
//   node test/twin/run.js [--grep <re>] [--ui svelte|legacy|both] [--workers <n>] [--screenshots <dir>] [--json <file>] [--list]
// Fails closed: an uncaught page error, a console.error, a host error, an empty --grep or a --grep matching nothing.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TwinServer } = require('./server');
const { TwinTest, ROOT } = require('./lib');

const SPECS = path.join(__dirname, 'specs');
const OUT = path.join(__dirname, 'out');
const DEFAULT_TIMEOUT = 20000;
const ACTION_TIMEOUT = 5000;
const UIS = ['svelte', 'legacy'];
// libav.js prints FFmpeg's own log (av_log) with console.error: "[mov,mp4 @ 0x5b6e00] moov atom not found". Only that
// exact shape is not a page error; the page's own console.error always fails the test.
const LIBAV_LOG = /^\[(?:[\w,.-]+ @ 0x[0-9a-f]+|avformat_open_input_js)\] /;
// The twin's own defaults, the same for every spec: a clip opens paused so each spec starts from frame 0.
const SETTINGS = { 'videoPreviewEnhanced.autoplay': false };

class UsageError extends Error {}

function parseArgs(argv) {
  const o = { grep: null, ui: 'svelte', workers: 0, screenshots: null, json: null, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--grep') o.grep = value();
    else if (a.startsWith('--grep=')) o.grep = a.slice(7);
    else if (a === '--ui') o.ui = value();
    else if (a === '--workers') o.workers = Number(value());
    else if (a === '--screenshots') o.screenshots = value();
    else if (a === '--json') o.json = value();
    else if (a === '--list') o.list = true;
    else throw new UsageError(`unknown argument ${a}`);
  }
  if (o.grep !== null && !o.grep.trim()) throw new UsageError('--grep is empty: name the tests to run');
  if (!['svelte', 'legacy', 'both'].includes(o.ui)) throw new UsageError(`--ui must be svelte, legacy or both (got ${o.ui})`);
  return o;
}

/** Every spec's tests: `<file stem>:<name>` ids, unique. */
function loadTests() {
  const tests = [];
  const ids = new Set();
  for (const file of fs.readdirSync(SPECS).filter((f) => f.endsWith('.spec.js')).sort()) {
    const stem = file.replace(/\.spec\.js$/, '');
    const mod = require(path.join(SPECS, file));
    for (const t of mod.tests || []) {
      const id = `${stem}:${t.name}`;
      if (ids.has(id)) throw new Error(`duplicate twin test id ${id}`);
      if (typeof t.run !== 'function' || !t.clip) throw new Error(`${id}: a test needs a clip and run()`);
      ids.add(id);
      tests.push({ ...t, id, ui: t.ui || ['svelte'] });
    }
  }
  return tests;
}

function playwright() {
  const tries = [path.join(ROOT, 'ui', 'node_modules', 'playwright'), path.join(ROOT, 'ui', 'node_modules', 'playwright-core'), 'playwright'];
  for (const p of tries) { try { return require(p); } catch {} }
  throw new Error('Playwright is missing: run `npm --prefix ui ci` (the twin reuses ui/node_modules/playwright)');
}

const timeoutAfter = (ms, what) => {
  let timer;
  const p = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms); });
  return { p, cancel: () => clearTimeout(timer) };
};

// Each test gets its own extension host (its own globalState, prefs and panels) and browser context: none leaks into another.
async function runOne(browser, test, ui, o) {
  const fullId = `[${ui}] ${test.id}`;
  const t0 = Date.now();
  const problems = [];
  const libav = [];
  const context = await browser.newContext({ viewport: test.viewport || { width: 1280, height: 720 }, deviceScaleFactor: 1 });
  const watch = (page) => {
    page.setDefaultTimeout(ACTION_TIMEOUT);
    page.on('pageerror', (e) => problems.push(`pageerror: ${e && e.stack || e}`));
    page.on('console', (m) => {
      if (m.type() !== 'error') return;
      if (LIBAV_LOG.test(m.text())) libav.push(m.text()); else problems.push(`console.error: ${m.text()}`);
    });
    page.on('crash', () => problems.push('page crashed'));
  };
  context.on('page', watch);
  const page = await context.newPage();
  let server = null;
  let error = null;
  let shot = null;
  const limit = timeoutAfter(test.timeout || DEFAULT_TIMEOUT, fullId);
  try {
    await Promise.race([(async () => {
      server = await TwinServer.start({ ui, settings: { ...SETTINGS, ...test.settings } });
      const panel = await server.open(path.resolve(ROOT, test.clip));
      const t = new TwinTest({ page, context, panel, server, ui, id: test.id });
      await page.goto(panel.url);
      await t.opened();
      await test.run(t);
    })(), limit.p]);
  } catch (e) {
    error = e;
  } finally {
    limit.cancel();
  }
  if (server) problems.push(...server.hostErrors.map((h) => `host: ${h}`));
  if (!error && problems.length) error = new Error(problems.join('\n'));
  else if (error && problems.length) error.message += `\n${problems.join('\n')}`;
  const safe = `${ui}-${test.id}`.replace(/[^\w.-]+/g, '_');
  try {
    if (error) {
      fs.mkdirSync(OUT, { recursive: true });
      shot = path.join(OUT, `${safe}.png`);
      await page.screenshot({ path: shot, fullPage: true });
    } else if (o.screenshots) {
      fs.mkdirSync(o.screenshots, { recursive: true });
      shot = path.join(o.screenshots, `${safe}.png`);
      await page.screenshot({ path: shot, fullPage: true });
    }
  } catch { shot = null; }
  await context.close().catch(() => {});
  if (server) await server.close();
  return { id: test.id, ui, ok: !error, ms: Date.now() - t0, error: error ? String(error.stack || error) : null, screenshot: shot, libavLog: libav };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
  }));
  return out;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const re = o.grep !== null ? new RegExp(o.grep) : null;
  const uis = o.ui === 'both' ? UIS : [o.ui];
  const all = loadTests();
  const plan = uis.map((ui) => ({ ui, tests: all.filter((t) => t.ui.includes(ui) && (!re || re.test(`[${ui}] ${t.id}`))) }));
  const count = plan.reduce((n, p) => n + p.tests.length, 0);
  if (o.list) { for (const p of plan) for (const t of p.tests) console.log(`[${p.ui}] ${t.id}`); return 0; }
  if (!count) { console.error(`twin: no test matches${re ? ` --grep ${o.grep}` : ''} --ui ${o.ui}`); return 1; }

  const t0 = Date.now();
  const { chromium } = playwright();
  // Chromium's fake audio sink, as on a CI runner with no sound device: a real one holds browser.close() for ~12 s.
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const workers = o.workers > 0 ? o.workers : Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2)));
  const results = [];
  try {
    for (const p of plan) {
      if (!p.tests.length) continue;
      // A phase per UI: the extension reads the UI from the process environment (test/twin/server.js).
      results.push(...await pool(p.tests, workers, async (test) => {
        const r = await runOne(browser, test, p.ui, o);
        console.log(`${r.ok ? '  ok  ' : '  FAIL'} [${r.ui}] ${r.id} (${r.ms} ms)`);
        if (!r.ok) console.log(`${r.error.replace(/^/gm, '        ')}${r.screenshot ? `\n        screenshot: ${path.relative(ROOT, r.screenshot)}` : ''}`);
        return r;
      }));
    }
  } finally {
    await browser.close();
  }
  const passed = results.filter((r) => r.ok).length;
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`twin: ${passed}/${results.length} passed in ${secs}s`);
  if (o.json) fs.writeFileSync(o.json, `${JSON.stringify({ passed, total: results.length, seconds: Number(secs), results }, null, 2)}\n`);
  return passed === results.length ? 0 : 1;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    console.error(`twin: ${e instanceof UsageError ? e.message : e && e.stack || e}`);
    process.exitCode = 1;
  });
}

module.exports = { loadTests, main };
