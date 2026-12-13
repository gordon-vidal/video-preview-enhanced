#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: it starts on its own, with no editor host,
// every staged file is served, no request leaves the site and apps/web/public/_headers applies. A page that never
// reports its start fails here with what it did load, so a missing start script is red, not a blank pass.
//   npm run build && node test/web/smoke.js [--no-build] [--keep-going]

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { buildWeb, OUT } = require('../../tools/build-web');
const { bindSafePort } = require('../twin/unsafe-ports');

const ROOT = path.resolve(__dirname, '..', '..');
const START_MS = 20000;
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.md': 'text/markdown', '.txt': 'text/plain',
};

/** Cloudflare Pages' _headers: a path pattern line, then indented `Name: value` lines. */
function parseHeaders(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) { rules.push({ pattern: line.trim(), headers: {} }); continue; }
    const m = /^\s+([^:]+):\s*(.*)$/.exec(line);
    if (m && rules.length) rules[rules.length - 1].headers[m[1].trim()] = m[2].trim();
  }
  return rules;
}

function headersFor(rules, urlPath) {
  const out = {};
  for (const r of rules) {
    const re = new RegExp(`^${r.pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
    if (re.test(urlPath)) Object.assign(out, r.headers);
  }
  return out;
}

/** The site's files as a static host serves them; `served` records every path asked for. */
function staticServer(dir) {
  const rules = parseHeaders(fs.readFileSync(path.join(dir, '_headers'), 'utf8'));
  const served = [];
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    served.push(urlPath);
    const file = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
    if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', ...headersFor(rules, urlPath) });
    fs.createReadStream(file).pipe(res);
  });
  return { server, served };
}

function playwright() {
  for (const p of [path.join(ROOT, 'ui', 'node_modules', 'playwright'), path.join(ROOT, 'ui', 'node_modules', 'playwright-core')]) {
    try { return require(p); } catch { /* next */ }
  }
  throw new Error('Playwright is missing: run `npm --prefix ui ci` (the smoke test reuses ui/node_modules/playwright)');
}

async function main() {
  const argv = process.argv.slice(2);
  const files = argv.includes('--no-build') ? null : await buildWeb();
  const { server, served } = staticServer(OUT);
  const port = await bindSafePort(server);
  const origin = `http://127.0.0.1:${port}`;
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  const check = (name, fn) => {
    try { fn(); console.log(`  ok   ${name}`); } catch (e) { problems.push(name); console.log(`  FAIL ${name}\n${String(e.message).replace(/^/gm, '       ')}`); }
  };
  try {
    const page = await browser.newPage();
    const errors = [];
    const failed = [];
    const offsite = [];
    page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
    page.on('requestfailed', (r) => failed.push(`${r.url()} (${r.failure()?.errorText})`));
    page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.url()} (HTTP ${r.status()})`); });
    page.on('request', (r) => { const u = r.url(); if (!u.startsWith(origin) && !/^(blob|data):/.test(u)) offsite.push(u); });
    const main = await page.goto(`${origin}/`, { waitUntil: 'load' });
    let state = null;
    try {
      await page.waitForFunction(() => ['ready', 'failed'].includes(document.documentElement.dataset.vpeWeb), null, { timeout: START_MS });
    } catch { /* reported below */ }
    state = await page.evaluate(() => ({ state: document.documentElement.dataset.vpeWeb || null, error: document.documentElement.dataset.vpeWebError || null }));
    const loaded = () => `served: ${served.join(', ') || 'nothing'}\nerrors: ${errors.join(' | ') || 'none'}\nfailed requests: ${failed.join(', ') || 'none'}`;

    check('the page starts and reports ready', () => {
      if (state.state === null) assert.fail(`the page never reported its start in ${START_MS} ms (no <html data-vpe-web>): is main.js missing?\n${loaded()}`);
      assert.strictEqual(state.state, 'ready', `the page reported ${state.state}${state.error ? `: ${state.error}` : ''}\n${loaded()}`);
    });
    check('no page error, console error or failed request while starting', () => {
      assert.deepStrictEqual([...errors, ...failed], []);
    });
    check('the decoder and its worker load at start', () => {
      for (const re of [/^\/media\/decoder-worker\.js$/, /^\/media\/libav-vpe\/libav-[\d.]+-vpe\.js$/, /^\/media\/libav-vpe\/libav-[\d.]+-vpe\.wasm\.wasm$/]) {
        assert.ok(served.some((p) => re.test(p)), `${re} was never requested`);
      }
    });
    check('no request leaves the site', () => assert.deepStrictEqual(offsite, []));
    check('the _headers cross-origin isolation reaches the page', () => {
      const h = main.headers();
      assert.strictEqual(h['cross-origin-opener-policy'], 'same-origin');
      assert.strictEqual(h['cross-origin-embedder-policy'], 'require-corp');
    });
    if (files) {
      const results = await Promise.all(files.map(async (f) => [f, (await page.request.get(`${origin}/${f}`)).status()]));
      check(`every staged file is served (${files.length})`, () => {
        assert.deepStrictEqual(results.filter(([, s]) => s !== 200), []);
      });
    }
    await page.close();
  } finally {
    await browser.close();
    server.close();
  }
  console.log(problems.length ? `web smoke: ${problems.length} failed` : 'web smoke: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web smoke: ${e && e.stack || e}`); process.exitCode = 1; });
}
