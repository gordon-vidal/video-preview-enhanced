#!/usr/bin/env node
'use strict';
// The assembled static site (tools/build-web.js) in headless Chromium. The landing page at / loads clean with no script
// and no player file, links to the player, and names itself (canonical, description, Open Graph, JSON-LD) as
// sitemap.xml and robots.txt do. The player at /frame-by-frame-player starts on its own, with no editor host,
// mounts the page, the head's four early decoder fetches all finish with HTTP 200 and a complete body, every staged
// file is served, no request leaves the site and apps/web/public/_headers applies. It proves the decoder's files
// arrive, not that a decoder starts (W2a opens a file). Each fault case (a missing start script, page bundle or
// WebAssembly, a WebAssembly slower than the bound) must turn the matching check red, so a blank page cannot pass.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/smoke.js [--no-build]
// Chromium for Playwright, once per machine: cd ui && npx playwright install chromium

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { buildWeb, OUT, PLAYER, SITE } = require('../../tools/build-web');
const { walk } = require('../../tools/host-js');
const { bindSafePort } = require('../twin/unsafe-ports');
const { createSiteServer } = require('../../tools/static-site');

const ROOT = path.resolve(__dirname, '..', '..');
const START_MS = 20000;
const EARLY_MS = 20000;
const EARLY = [/^\/media\/decoder-worker\.js$/, /^\/media\/libav-vpe\/libav-[\d.]+-vpe\.js$/, /^\/media\/libav-vpe\/libav-[\d.]+-vpe\.wasm\.js$/, /^\/media\/libav-vpe\/libav-[\d.]+-vpe\.wasm\.wasm$/];

/**
 * The site's files as a static host serves them; `served` records every path asked for. `faults` (changed per case)
 * answers a path with 404 (`missing`) or holds its response back (`delayMs`).
 */
function staticServer(dir) {
  const served = [];
  const faults = { missing: new Set(), delayMs: new Map() };
  const timers = new Set();
  const server = createSiteServer(dir, {
    hook: (urlPath, send, res) => {
      served.push(urlPath);
      if (faults.missing.has(urlPath)) { res.writeHead(404); res.end(); return true; }
      const delay = faults.delayMs.get(urlPath);
      if (!delay) return false;
      const t = setTimeout(() => { timers.delete(t); send(); }, delay);
      timers.add(t);
      return true;
    },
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
async function load(browser, origin, served, earlyMs, route = PLAYER) {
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
    const main = await page.goto(`${origin}${route}`, { waitUntil: 'load' });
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

/** What a page's head says about itself, and every link on it. */
function headOf(page) {
  return page.evaluate(() => {
    const meta = (name) => document.querySelector(`meta[name="${name}"], meta[property="${name}"]`)?.getAttribute('content') ?? null;
    const graph = JSON.parse(document.querySelector('script[type="application/ld+json"]')?.textContent || '{}')['@graph'] || [];
    return {
      title: document.title, h1: [...document.querySelectorAll('h1')].map((x) => x.textContent),
      canonical: [...document.querySelectorAll('link[rel="canonical"]')].map((l) => l.getAttribute('href')),
      description: meta('description'), ogUrl: meta('og:url'), ogTitle: meta('og:title'), ogDescription: meta('og:description'), ogType: meta('og:type'), ogImage: meta('og:image'), ogImageAlt: meta('og:image:alt'), card: meta('twitter:card'),
      icons: [...document.querySelectorAll('link[rel="icon"]')].map((l) => l.getAttribute('href')),
      graph, sections: [...document.querySelectorAll('h2')].map((x) => x.id),
      links: [...document.querySelectorAll('a')].map((a) => a.getAttribute('href')),
      current: [...document.querySelectorAll('header a[aria-current="page"]')].map((a) => a.getAttribute('href')),
      buttons: document.querySelectorAll('button, [role="button"], input').length,
      scripts: [...document.scripts].filter((s) => s.type !== 'application/ld+json').length,
    };
  });
}

/** @returns {Record<string, () => void>} */
function headChecks(h, route, { title, h1, types }) {
  return {
    [`${route} names itself: one h1, title, description, canonical, Open Graph and JSON-LD`]: () => {
      const address = `${SITE}${route}`;
      assert.deepStrictEqual([h.title, h.h1, h.canonical, h.ogUrl, h.current], [title, [h1], [address], address, [route]]);
      assert.ok(h.description, 'a description');
      assert.deepStrictEqual([h.ogTitle, h.ogDescription], [h.title, h.description]);
      assert.deepStrictEqual([h.ogType, h.ogImage, h.card, h.icons], ['website', `${SITE}/og-preview.jpg`, 'summary_large_image', ['/mark.svg']]);
      assert.ok(h.ogImageAlt, 'a description of the picture');
      assert.deepStrictEqual(h.graph.map((x) => x['@type']), types);
    },
  };
}

// One search each: the landing page is the brand and playing local files, the player's page is frame stepping.
const PAGES = {
  landing: { title: 'VEK Player: play local video files in your browser', h1: 'Play local video in your browser, without uploading it', types: ['WebSite', 'WebApplication', 'SoftwareSourceCode', 'Person'] },
  player: { title: 'Frame-by-frame video player online, forward and backward | VEK Player', h1: 'Frame-by-frame video player', types: ['WebPage', 'FAQPage'] },
};

/** Where a main button's label ends along its gradient, and the contrast of its white text there. */
function labelContrast(locator) {
  return locator.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents([...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.data.trim()));
    const box = el.getBoundingClientRect();
    const end = (range.getBoundingClientRect().right - box.left) / box.width;
    const style = getComputedStyle(el);
    const c = new OffscreenCanvas(1000, 1).getContext('2d');
    const m = /linear-gradient\(90deg, (rgb\([^)]*\)) ([\d.]+)%, (rgb\([^)]*\))\)/.exec(style.backgroundImage);
    if (!m) return { background: style.backgroundImage };
    const g = c.createLinearGradient(0, 0, 1000, 0);
    g.addColorStop(Number(m[2]) / 100, m[1]);
    g.addColorStop(1, m[3]);
    c.fillStyle = g;
    c.fillRect(0, 0, 1000, 1);
    const [r, gr, b] = [...c.getImageData(Math.min(999, Math.round(end * 1000)), 0, 1, 1).data].map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; });
    return { color: style.color, end, contrast: 1.05 / (0.2126 * r + 0.7152 * gr + 0.0722 * b + 0.05) };
  });
}
function readableLabel(l) {
  assert.strictEqual(l.color, 'rgb(255, 255, 255)', JSON.stringify(l));
  assert.ok(l.contrast >= 4.5, `the label's last letter: ${JSON.stringify(l)}`);
}

/** The landing page, sitemap.xml and robots.txt. */
async function landingChecks(browser, origin, served) {
  served.length = 0;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) errors.push(`console: ${m.text()}`); });
  page.on('requestfailed', (r) => errors.push(`${r.url()} (${r.failure()?.errorText})`));
  page.on('response', (r) => { if (r.status() >= 400) errors.push(`${r.url()} (HTTP ${r.status()})`); });
  page.on('request', (r) => { if (!r.url().startsWith(origin)) errors.push(`offsite: ${r.url()}`); });
  try {
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    const files = [...served];
    const h = await headOf(page);
    const open = page.getByRole('link', { name: 'Open Frame-by-Frame Player', exact: true });
    const label = await labelContrast(open);
    const folds = [];
    for (const [width, height] of [[1280, 720], [1440, 900]]) {
      await page.setViewportSize({ width, height });
      const parts = { button: open, picture: page.locator('.vpe-bezel'), step: page.getByText('Exact VFR step').first(), ruler: page.getByText('Zoomable detail ruler').first(), credit: page.locator('.vpe-shot figcaption') };
      for (const [name, part] of Object.entries(parts)) {
        const b = await part.boundingBox();
        if (!b || b.y < 0 || b.x < 0 || b.y + b.height > height || b.x + b.width > width) folds.push(`${name} at ${width}x${height}: ${JSON.stringify(b)}`);
      }
    }
    const figure = await page.locator('.vpe-shot').evaluate((el) => ({
      wrapped: !!el.closest('a, button'), links: [...el.querySelectorAll('a')].map((a) => a.getAttribute('href')), cursor: getComputedStyle(el.querySelector('img')).cursor,
    }));
    const tilts = [];
    const shown = () => page.locator('.vpe-shot img').evaluate(async (/** @type {HTMLImageElement} */ i) => {
      await i.decode();
      return { file: new URL(i.currentSrc).pathname, alt: i.alt, sharp: i.naturalWidth / i.offsetWidth, stretch: (i.naturalWidth / i.naturalHeight) / (i.offsetWidth / i.offsetHeight) };
    });
    const wide = await shown();
    const local = await Promise.all([...new Set(h.links.filter((u) => u.startsWith('/')))].map(async (u) => [u, (await page.request.get(`${origin}${u}`)).status()]));
    const sideways = [];
    for (const width of [360, 390, 768, 960, 961, 1100, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      const wide = await page.evaluate(() => document.documentElement.scrollWidth);
      if (wide > width) sideways.push(`${wide} > ${width}`);
      tilts.push([width, await page.locator('.vpe-bezel').evaluate((el) => getComputedStyle(el).transform !== 'none')]);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector('.vpe-shot img').currentSrc.includes('narrow'), null, { timeout: 5000 }).catch(() => {});
    const narrow = await shown();
    const sitemap = await page.request.get(`${origin}/sitemap.xml`);
    const robots = await page.request.get(`${origin}/robots.txt`);
    const texts = [await sitemap.text(), await robots.text()];
    await page.setViewportSize({ width: 1440, height: 900 });
    await open.click();
    const reached = await page.waitForFunction(() => document.documentElement.dataset.vpeWeb === 'ready', null, { timeout: START_MS })
      .then(() => new URL(page.url()).pathname, (e) => String(e.message));
    return {
      'the landing page loads with no error, warning, failed or offsite request': () => assert.deepStrictEqual(errors, []),
      'the landing page loads no script and no player file': () => {
        assert.strictEqual(h.scripts, 0);
        assert.ok(files.includes('/site.css') && files.includes('/landing.css'), `served: ${files.join(', ')}`);
        assert.deepStrictEqual(files.filter((f) => f.startsWith('/media/') || f.endsWith('.js')), []);
      },
      ...headChecks(h, '/', PAGES.landing),
      'the app and the extension\'s source share their author and claim no other tie': () => {
        const by = (type) => h.graph.find((x) => x['@type'] === type);
        const person = by('Person');
        assert.deepStrictEqual([person['@id'], person.name, person.url], ['https://gordonvidal.dev/#person', 'Gordon Vidal', 'https://gordonvidal.dev/']);
        assert.deepStrictEqual([by('WebApplication')['@id'], by('WebApplication').author], [`${SITE}/#app`, { '@id': person['@id'] }]);
        assert.deepStrictEqual([by('SoftwareSourceCode')['@id'], by('SoftwareSourceCode').author], ['https://github.com/gordon-vidal/video-preview-enhanced#code', { '@id': person['@id'] }]);
        assert.doesNotMatch(JSON.stringify(h.graph), /isRelatedTo|sameAs/);
      },
      'the landing page has the sections the player\'s page links to': () => {
        for (const id of ['player', 'privacy', 'formats', 'vscode']) assert.ok(h.sections.includes(id), `#${id}: ${h.sections.join(', ')}`);
      },
      'the main link\'s label is readable on its gradient': () => readableLabel(label),
      'the landing page\'s main link starts the player': () => {
        assert.strictEqual(reached, PLAYER);
      },
      'every control on the landing page is a link that goes somewhere': () => {
        assert.strictEqual(h.buttons, 0);
        assert.deepStrictEqual(h.links.filter((u) => !u || !/^(\/|https:\/\/)/.test(u)), []);
        assert.deepStrictEqual(local.filter(([, s]) => s !== 200), []);
      },
      'the picture of the player is sharp, described and unstretched, and a narrow page gets the narrow player': () => {
        assert.deepStrictEqual([wide.file, narrow.file], ['/player-preview.webp', '/player-preview-narrow.webp']);
        for (const x of [wide, narrow]) assert.ok(x.alt.length > 40 && x.sharp >= 1.9 && Math.abs(x.stretch - 1) < 0.01, JSON.stringify(x));
      },
      'at 1280x720 and 1440x900 the first screen holds the button and the whole annotated picture': () => assert.deepStrictEqual(folds, []),
      'the picture is a figure, not a link: only its credit has links': () => {
        assert.deepStrictEqual(figure, { wrapped: false, links: ['https://mango.blender.org/', 'https://creativecommons.org/licenses/by/3.0/'], cursor: 'auto' });
      },
      'the picture is tilted beside the text and flat below it': () => assert.deepStrictEqual(tilts, [[360, false], [390, false], [768, false], [960, false], [961, true], [1100, true], [1440, true]]),
      'the landing page never scrolls sideways': () => assert.deepStrictEqual(sideways, []),
      'sitemap.xml lists both pages and robots.txt names it': () => {
        assert.match(sitemap.headers()['content-type'], /xml/);
        assert.deepStrictEqual([...texts[0].matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]), [`${SITE}/`, `${SITE}${PLAYER}`]);
        assert.ok(texts[1].includes(`Sitemap: ${SITE}/sitemap.xml`) && !/^Disallow: *\//m.test(texts[1]), texts[1]);
      },
    };
  } finally {
    await page.close();
  }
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
    console.log('the landing page');
    problems.push(...run(await landingChecks(browser, origin, site.served)));
    site.reset();
    console.log('the player');
    const r = await load(browser, origin, site.served, EARLY_MS);
    const open = await labelContrast(r.page.getByRole('button', { name: 'Open video…' }));
    problems.push(...run({ ...checksOf(r, EARLY_MS), ...headChecks(await headOf(r.page), PLAYER, PAGES.player), 'the Open video… label is readable on its gradient': () => readableLabel(open) }));
    const slash = await load(browser, origin, site.served, EARLY_MS, `${PLAYER}/`);
    console.log('the player at the address with a trailing slash');
    problems.push(...run(checksOf(slash, EARLY_MS)));
    await slash.page.close();
    const pages = files.filter((f) => f !== '_headers');
    const results = await Promise.all(pages.map(async (f) => [f, (await r.page.request.get(`${origin}/${f}`)).status()]));
    problems.push(...run({ [`every staged file is served (${pages.length})`]: () => assert.deepStrictEqual(results.filter(([, s]) => s !== 200), []) }));
    const escapes = await Promise.all(['/..%2Fpackage.json', '/media/..%2F..%2Fpackage.json', '/_headers'].map(async (u) => [u, (await r.page.request.get(`${origin}${u}`)).status()]));
    problems.push(...run({ 'the server never answers outside the site': () => assert.deepStrictEqual(escapes.filter(([, s]) => s !== 404), []) }));
    await r.page.close();

    // Fault cases: each must make its named check fail, or the check could not catch that fault.
    const wasm = files.find((f) => EARLY[3].test(`/${f}`));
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

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web smoke: ${e && e.stack || e}`); process.exitCode = 1; });
}
