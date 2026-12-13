#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: it starts on its own, with no editor host,
// mounts the page, the head's four early decoder fetches all finish with HTTP 200 and a complete body, every staged
// file is served, no request leaves the site and apps/web/public/_headers applies. It proves the decoder's files
// arrive, not that a decoder starts (W2a opens a file). Each fault case (a missing start script, page bundle or
// WebAssembly, a WebAssembly slower than the bound) must turn the matching check red, so a blank page cannot pass.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/smoke.js [--no-build]
// Chromium for Playwright, once per machine: cd ui && npx playwright install chromium

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { buildWeb, OUT } = require('../../tools/build-web');
const { walk } = require('../../tools/host-js');
const { bindSafePort } = require('../twin/unsafe-ports');

const ROOT = path.resolve(__dirname, '..', '..');
const START_MS = 20000;
const EARLY_MS = 20000;
const TYPES = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.md': 'text/markdown', '.txt': 'text/plain',
};
const EARLY = [/^media\/decoder-worker\.js$/, /^media\/libav-vpe\/libav-[\d.]+-vpe\.js$/, /^media\/libav-vpe\/libav-[\d.]+-vpe\.wasm\.js$/, /^media\/libav-vpe\/libav-[\d.]+-vpe\.wasm\.wasm$/];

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

/** @returns {string | null} the file under `dir` a URL path names, or null when it would leave `dir` */
function fileUnder(dir, urlPath) {
  const file = path.resolve(dir, `.${urlPath === '/' ? '/index.html' : urlPath}`);
  const rel = path.relative(dir, file);
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? file : null;
}

/**
 * The site's files as a static host serves them; `served` records every path asked for. `faults` (changed per case)
 * answers a path with 404 (`missing`) or holds its response back (`delayMs`).
 */
function staticServer(dir) {
  const rules = parseHeaders(fs.readFileSync(path.join(dir, '_headers'), 'utf8'));
  const served = [];
  const faults = { missing: new Set(), delayMs: new Map() };
  const timers = new Set();
  const server = http.createServer((req, res) => {
    let urlPath;
    try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch { res.writeHead(400); res.end(); return; }
    served.push(urlPath);
    const file = fileUnder(dir, urlPath);
    if (!file || faults.missing.has(urlPath) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    const send = () => {
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', ...headersFor(rules, urlPath) });
      fs.createReadStream(file).pipe(res);
    };
    const delay = faults.delayMs.get(urlPath);
    if (!delay) { send(); return; }
    const t = setTimeout(() => { timers.delete(t); send(); }, delay);
    timers.add(t);
  });
  const reset = () => { served.length = 0; faults.missing.clear(); faults.delayMs.clear(); };
  const close = () => { for (const t of timers) clearTimeout(t); server.closeAllConnections(); server.close(); };
  return { server, served, faults, reset, close };
}

function playwright() {
  for (const p of [path.join(ROOT, 'ui', 'node_modules', 'playwright'), path.join(ROOT, 'ui', 'node_modules', 'playwright-core')]) {
    try { return require(p); } catch { /* next */ }
  }
  throw new Error('Playwright is missing: run `npm --prefix ui ci` (the smoke test reuses ui/node_modules/playwright)');
}

/**
 * Before any page script: keeps the head's self.vpeEarly (the decoder takes it off the window) and clones each
 * response as it resolves, before a caller can read it, then reads the clone to its end.
 */
function earlyProbe() {
  const probe = { early: null, fetches: {}, settled: {} };
  Object.defineProperty(window, '__vpeProbe', { value: probe });
  let early;
  Object.defineProperty(window, 'vpeEarly', {
    configurable: true,
    get: () => early,
    set: (v) => { early = v; if (!probe.early) probe.early = v; },
  });
  const original = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === 'string' ? input : input.url;
    const p = original.call(this, input, init);
    if (!(url in probe.fetches)) {
      probe.settled[url] = false;
      probe.fetches[url] = p.then(
        (r) => r.clone().arrayBuffer().then(
          (buf) => ({ status: r.status, bytes: buf.byteLength, head: [...new Uint8Array(buf.slice(0, 4))] }),
          (e) => ({ status: r.status, error: `body: ${e && e.message || e}` }),
        ),
        (e) => ({ error: `fetch: ${e && e.message || e}` }),
      ).then((out) => { probe.settled[url] = true; return out; });
    }
    return p;
  };
}

/** One page load against the server's current faults: what started, what was mounted and how the early fetches ended. */
async function load(browser, origin, served, earlyMs) {
  const page = await browser.newPage();
  await page.addInitScript(earlyProbe);
  const errors = [];
  const failed = [];
  const offsite = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text()}`); });
  page.on('requestfailed', (r) => failed.push(`${r.url()} (${r.failure()?.errorText})`));
  page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.url()} (HTTP ${r.status()})`); });
  page.on('request', (r) => { const u = r.url(); if (!u.startsWith(origin) && !/^(blob|data):/.test(u)) offsite.push(u); });
  try {
    const main = await page.goto(`${origin}/`, { waitUntil: 'load' });
    const started = Date.now();
    await page.waitForFunction(() => ['ready', 'failed'].includes(document.documentElement.dataset.vpeWeb), null, { timeout: START_MS }).catch(() => {});
    const start = await page.evaluate(() => ({ state: document.documentElement.dataset.vpeWeb || null, error: document.documentElement.dataset.vpeWebError || null }));
    const mounted = await page.evaluate(() => {
      const root = document.getElementById('vpe-svelte');
      if (!root) return { elements: 0, height: 0 };
      return { elements: root.querySelectorAll('*').length, height: root.getBoundingClientRect().height };
    });
    const urls = await page.evaluate(() => {
      const p = window.__vpeProbe;
      if (!p.early) return null;
      const urls = Object.keys(p.early.responses);
      Promise.all(urls.map(async (url) => ({
        url,
        isNull: (await p.early.responses[url]) === null,
        ...(await (p.fetches[url] || Promise.resolve({ error: 'never went through window.fetch' }))),
      }))).then((r) => { p.report = r; });
      return urls;
    });
    let early = null;
    if (urls) {
      const left = earlyMs - (Date.now() - started);
      // Playwright reads timeout 0 as no limit: a spent budget gets one look instead of a wait.
      const done = left > 0
        ? await page.waitForFunction(() => !!window.__vpeProbe.report, null, { timeout: left }).then(() => true, () => false)
        : await page.evaluate(() => !!window.__vpeProbe.report);
      early = done
        ? { urls, results: await page.evaluate(() => window.__vpeProbe.report), pending: [] }
        : { urls, results: null, expired: left <= 0, pending: await page.evaluate(() => Object.entries(window.__vpeProbe.settled).filter(([, s]) => !s).map(([u]) => u)) };
    }
    return { main, start, mounted, early, errors, failed, offsite, served: [...served], page };
  } catch (e) {
    await page.close();
    throw e;
  }
}

/** @returns {Record<string, () => void>} each check of a load; a throw is that check's failure */
function checksOf(r, earlyMs) {
  const loaded = () => `served: ${r.served.join(', ') || 'nothing'}\nerrors: ${r.errors.join(' | ') || 'none'}\nfailed requests: ${r.failed.join(', ') || 'none'}`;
  return {
    'the page starts and reports ready': () => {
      if (r.start.state === null) assert.fail(`the page never reported its start in ${START_MS} ms (no <html data-vpe-web>): is main.js missing?\n${loaded()}`);
      assert.strictEqual(r.start.state, 'ready', `the page reported ${r.start.state}${r.start.error ? `: ${r.start.error}` : ''}\n${loaded()}`);
    },
    'the shared page is mounted in #vpe-svelte': () => {
      assert.ok(r.mounted.elements > 0 && r.mounted.height > 0, `#vpe-svelte holds ${r.mounted.elements} elements, ${r.mounted.height}px high`);
    },
    'no page error, console error or failed request while starting': () => assert.deepStrictEqual([...r.errors, ...r.failed], []),
    'the four early decoder fetches finish with HTTP 200 and complete bodies': () => {
      assert.ok(r.early, 'the head never set self.vpeEarly');
      const unmatched = EARLY.filter((re) => !r.early.urls.some((u) => re.test(u)));
      assert.strictEqual(r.early.urls.length, EARLY.length, `early fetch URLs: ${r.early.urls.join(', ')}`);
      assert.deepStrictEqual(unmatched, [], `no early fetch for ${unmatched.join(', ')}`);
      const spent = r.early.expired ? ' (the start used the whole budget before the early wait began)' : '';
      assert.ok(r.early.results, `still pending after ${earlyMs} ms${spent}: ${r.early.pending.join(', ') || 'none, the report was not ready'}`);
      for (const x of r.early.results) {
        assert.ok(!x.isNull, `${x.url}: the early fetch resolved to null (${x.error || `HTTP ${x.status}`})`);
        assert.strictEqual(x.error, undefined, `${x.url}: ${x.error}`);
        assert.strictEqual(x.status, 200, `${x.url}: HTTP ${x.status}`);
        const size = fs.statSync(path.join(OUT, x.url)).size;
        assert.strictEqual(x.bytes, size, `${x.url}: ${x.bytes} of ${size} bytes`);
        if (x.url.endsWith('.wasm')) assert.deepStrictEqual(x.head, [0, 0x61, 0x73, 0x6d], `${x.url}: not WebAssembly`);
      }
    },
    'no request leaves the site': () => assert.deepStrictEqual(r.offsite, []),
    'the _headers cross-origin isolation reaches the page': () => {
      const h = r.main.headers();
      assert.strictEqual(h['cross-origin-opener-policy'], 'same-origin');
      assert.strictEqual(h['cross-origin-embedder-policy'], 'require-corp');
    },
  };
}

/** @returns {string[]} the names of the checks that failed, each printed with its reason */
function run(checks, only, indent = '  ') {
  const failed = [];
  for (const [name, fn] of Object.entries(checks)) {
    if (only && !only.includes(name)) continue;
    try { fn(); console.log(`${indent}ok   ${name}`); } catch (e) {
      failed.push(name);
      console.log(`${indent}FAIL ${name}\n${String(e.message).replace(/^/gm, `${indent}     `)}`);
    }
  }
  return failed;
}

async function main() {
  const argv = process.argv.slice(2);
  const files = argv.includes('--no-build')
    ? walk(OUT, () => true).map((f) => path.relative(OUT, f).replace(/\\/g, '/'))
    : await buildWeb();
  const site = staticServer(OUT);
  const problems = [];
  let browser = null;
  let failure = null;
  try {
    const port = await bindSafePort(site.server);
    const origin = `http://127.0.0.1:${port}`;
    const { chromium } = playwright();
    browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
    console.log('the built site');
    const r = await load(browser, origin, site.served, EARLY_MS);
    problems.push(...run(checksOf(r, EARLY_MS)));
    const results = await Promise.all(files.map(async (f) => [f, (await r.page.request.get(`${origin}/${f}`)).status()]));
    problems.push(...run({ [`every staged file is served (${files.length})`]: () => assert.deepStrictEqual(results.filter(([, s]) => s !== 200), []) }));
    const escapes = await Promise.all(['/..%2Fpackage.json', '/media/..%2F..%2Fpackage.json'].map(async (u) => [u, (await r.page.request.get(`${origin}${u}`)).status()]));
    problems.push(...run({ 'the server never answers outside the site': () => assert.deepStrictEqual(escapes.filter(([, s]) => s !== 404), []) }));
    await r.page.close();

    // Fault cases: each must make its named check fail, or the check could not catch that fault.
    const wasm = files.find((f) => EARLY[3].test(f));
    const cases = [
      { name: 'main.js missing', missing: ['/main.js'], red: 'the page starts and reports ready' },
      { name: 'a page bundle missing', missing: ['/media/dist/session-core.js'], red: 'the page starts and reports ready' },
      { name: 'the WebAssembly missing', missing: [`/${wasm}`], red: 'the four early decoder fetches finish with HTTP 200 and complete bodies' },
      { name: 'the WebAssembly slower than the bound', delay: [`/${wasm}`, 4000], earlyMs: 1500, red: 'the four early decoder fetches finish with HTTP 200 and complete bodies' },
    ];
    for (const c of cases) {
      site.reset();
      for (const m of c.missing || []) site.faults.missing.add(m);
      if (c.delay) site.faults.delayMs.set(c.delay[0], c.delay[1]);
      console.log(`fault: ${c.name} (expect red: ${c.red})`);
      const f = await load(browser, origin, site.served, c.earlyMs || EARLY_MS);
      const red = run(checksOf(f, c.earlyMs || EARLY_MS), [c.red], '    ');
      await f.page.close();
      problems.push(...run({ [`${c.name} turns "${c.red}" red`]: () => assert.deepStrictEqual(red, [c.red]) }));
    }
  } catch (e) {
    failure = e;
  }
  try { await browser?.close(); } catch (e) {
    if (failure) console.error(`web smoke: closing the browser also failed: ${e && e.message || e}`);
    else failure = e;
  }
  site.close();
  if (failure) throw failure;
  console.log(problems.length ? `web smoke: ${problems.length} failed` : 'web smoke: all passed');
  return problems.length ? 1 : 0;
}

module.exports = { parseHeaders, headersFor };

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web smoke: ${e && e.stack || e}`); process.exitCode = 1; });
}
