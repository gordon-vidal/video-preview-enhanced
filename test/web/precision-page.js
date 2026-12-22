#!/usr/bin/env node
'use strict';
// The player's page (/frame-by-frame-player, tools/build-web.js) in headless Chromium: its composition. The site
// header holds destinations only, the wordmark's link to the landing page first (no button, file action, file name or setting) and is the same element for element
// empty, loaded and after a file that cannot play. Below it, the player's file bar: empty, one Open video… action
// centred over the stage, reached by Tab right after the header's links; loaded, the file's name beside Open video…, the
// button whole inside the window and the name cut short first at 420×720 and at 1280×800, and one viewport holds the whole
// player either way. The reading sections below it scroll with the browser's own keys, and opening a file comes back up;
// F fills the window and gives it back. The shared transport (one Next frame, Previous frame and Play button on the page) steps and plays real numbered
// pictures (test/web/local-session.js reads the number off the screen). A cancelled chooser keeps the clip at its
// frame; a file that cannot play keeps it too, with a dismissible status inside the file bar. pagehide removes the bar.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/precision-page.js [--no-build]

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb, PLAYER } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, ORIGIN, assertOneViewport, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 420, height: 720 };
const LONG_NAME = 'a-rather-long-export-name-for-the-client-review-cut-final-final-v12.mp4';
const DESTINATIONS = [
  { text: 'VEK Player', href: `${ORIGIN}/`, current: null },
  { text: 'Frame by frame', href: `${ORIGIN}${PLAYER}`, current: 'page' },
  { text: 'VS Code', href: 'https://marketplace.visualstudio.com/items?itemName=gordon-vidal.video-preview-enhanced', current: null },
];

/** The header as the page shows it: its markup, its links and anything in it that is not a destination. */
function header(p) {
  return p.page.evaluate(() => {
    const head = document.querySelectorAll('header');
    const h = head[0];
    if (!h) return { count: 0 };
    return {
      count: head.length,
      html: h.outerHTML,
      text: h.innerText.replace(/\s+/g, ' ').trim(),
      links: [...h.querySelectorAll('a')].map((a) => ({ text: a.textContent, href: a.href, current: a.getAttribute('aria-current') })),
      controls: [...h.querySelectorAll('button, input, select, textarea, [role="button"], [role="status"]')].map((e) => e.outerHTML),
      holdsPlayer: !!h.querySelector('.vpe-web-file, #vpe-svelte'),
    };
  });
}

/** Checks the header against the empty page's, captured once per case in `seen`. */
async function sameHeader(p, seen, state) {
  const h = await header(p);
  assert.strictEqual(h.count, 1, `${state}: one header`);
  assert.deepStrictEqual(h.links, DESTINATIONS, `${state}: the header's links are the destinations`);
  assert.deepStrictEqual(h.controls, [], `${state}: no control or status in the header`);
  assert.strictEqual(h.holdsPlayer, false, `${state}: the file bar and the player are outside the header`);
  assert.strictEqual(h.text, 'VEK PLAYER Frame by frame VS Code', `${state}: the header says nothing else`);
  if (seen.html === undefined) seen.html = h.html;
  else assert.strictEqual(h.html, seen.html, `${state}: the header changed with the player's state`);
}

/** Page overflow and where the file bar's parts are, at the current window size. */
function layout(p) {
  return p.page.evaluate(() => {
    const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const name = document.querySelector('.vpe-web-file-name');
    const open = [...document.querySelectorAll('button')].filter((b) => b.textContent === 'Open video…');
    return {
      view: { width: innerWidth, height: innerHeight },
      state: document.querySelector('.vpe-web-file')?.dataset.state,
      openCount: open.length,
      open: box(open[0]),
      name: box(name),
      nameCut: name ? name.scrollWidth > name.clientWidth : false,
      nameText: name?.textContent,
      header: box(document.querySelector('header')),
      bar: box(document.querySelector('.vpe-web-file')),
      player: box(document.getElementById('vpe-svelte')),
    };
  });
}

function inside(b, view, what) {
  assert.ok(b, `${what}: not on the page`);
  assert.ok(b.width > 0 && b.height > 0, `${what}: no box`);
  assert.ok(b.left >= 0 && b.top >= 0 && b.right <= view.width + 0.5 && b.bottom <= view.height + 0.5, `${what} leaves the ${view.width}×${view.height} window: ${JSON.stringify(b)}`);
}

async function at(p, size) {
  await p.page.setViewportSize(size);
  await p.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const l = await layout(p);
  await assertOneViewport(p, `${size.width}×${size.height}`, { full: l.state === 'loaded' });
  assert.strictEqual(l.openCount, 1, 'one Open video… button');
  inside(l.open, l.view, `${size.width}×${size.height}: Open video…`);
  assert.ok(l.player.top >= l.header.bottom - 0.5, 'the player starts below the header');
  return l;
}

async function cancelChooser(p) {
  const [chooser] = await Promise.all([p.page.waitForEvent('filechooser', { timeout: 5000 }), p.openButton().click({ timeout: 5000 })]);
  await chooser.setFiles([]);
}

function status(p) {
  return p.page.locator('.vpe-web-file .vpe-web-status');
}

async function stepsTo(p, n) {
  const { now } = await p.clock();
  for (let i = Math.round(now * 30) + 1; i <= n; i++) {
    await p.button('Next frame').click();
    await p.until((x) => x === i, `Next frame to ${i}`);
  }
  await p.settledAt(n, `stepped to ${n}`);
}

function pageChecks(file, broken) {
  const seen = {};
  return (p, requests) => [
    ['empty: the header holds destinations only; one Open video… action over the stage, next in the tab order', async () => {
      await sameHeader(p, seen, 'empty');
      for (const size of [NARROW, WIDE]) {
        const l = await at(p, size);
        assert.strictEqual(l.state, 'empty');
        const mid = { x: (l.open.left + l.open.right) / 2, y: (l.open.top + l.open.bottom) / 2 };
        assert.ok(mid.y > l.player.top && mid.y < l.player.bottom && Math.abs(mid.x - l.view.width / 2) < 2, `${size.width}×${size.height}: Open video… is not centred over the stage: ${JSON.stringify(l.open)}`);
      }
      assert.ok(await p.page.locator('.vpe-web-file').getByText('never uploaded').isVisible(), 'the empty stage says the file stays here');
      await p.page.evaluate(() => { document.activeElement?.blur(); });
      const focused = [];
      for (let i = 0; i < 4; i++) {
        await p.page.keyboard.press('Tab');
        focused.push(await p.page.evaluate(() => document.activeElement?.textContent));
      }
      assert.deepStrictEqual(focused, ['VEK Player', 'Frame by frame', 'VS Code', 'Open video…'], 'Tab order: the destinations, then Open video…');
      await Promise.all([p.page.waitForEvent('filechooser', { timeout: 5000 }).then((c) => c.setFiles([])), p.page.keyboard.press('Enter')]);
    }],
    ['empty: End and Home scroll the reading sections; opening a file from down there comes back to the player', async () => {
      const scrollKey = async (key) => {
        const state = p.page.evaluate((k) => new Promise((resolve) => {
          let prevented = null;
          const onKey = (e) => { if (e.key === k) prevented = e.defaultPrevented; };
          const onEnd = () => {
            clearTimeout(timer);
            window.removeEventListener('keydown', onKey);
            resolve({ done: true, scrollY, innerHeight, scrollHeight: document.documentElement.scrollHeight, prevented });
          };
          const timer = setTimeout(() => {
            window.removeEventListener('scrollend', onEnd);
            window.removeEventListener('keydown', onKey);
            resolve({ done: false, scrollY, innerHeight, scrollHeight: document.documentElement.scrollHeight, prevented, active: `${document.activeElement?.tagName}.${document.activeElement?.className || ''}` });
          }, 5000);
          window.addEventListener('keydown', onKey);
          window.addEventListener('scrollend', onEnd, { once: true });
        }), key);
        await p.page.keyboard.press(key);
        const s = await state;
        assert.ok(s.done, `${key} did not finish scrolling: ${JSON.stringify(s)}`);
        return s;
      };
      await p.page.evaluate(() => { document.activeElement?.blur(); });
      const end1 = await scrollKey('End');
      assert.ok(end1.scrollY + end1.innerHeight >= end1.scrollHeight - 0.5, `End did not reach the bottom: ${JSON.stringify(end1)}`);
      inside(await p.page.locator('.vpe-foot').evaluate((el) => el.getBoundingClientRect().toJSON()), WIDE, 'the footer');
      const home = await scrollKey('Home');
      assert.strictEqual(home.scrollY, 0, `Home did not return to top: ${JSON.stringify(home)}`);
      const end2 = await scrollKey('End');
      assert.ok(end2.scrollY + end2.innerHeight >= end2.scrollHeight - 0.5, `second End did not reach the bottom: ${JSON.stringify(end2)}`);
      // The input itself: a click on the button would scroll it into view first.
      await p.page.locator('input[type=file]').setInputFiles(file);
      await p.page.waitForFunction(() => scrollY === 0, null, { timeout: 5000 });
    }],
    ['loaded: frame 0, the file bar names the file beside Open video…, the header is unchanged', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      const l = await layout(p);
      assert.strictEqual(l.state, 'loaded');
      assert.strictEqual(l.nameText, LONG_NAME, 'the file bar names the file');
      assert.ok(l.bar.top >= l.header.bottom - 0.5 && l.bar.bottom <= l.player.top + 0.5, 'the file bar sits between the header and the player');
      assert.ok(Math.abs((l.name.top + l.name.bottom) / 2 - (l.open.top + l.open.bottom) / 2) < 3 && l.name.right <= l.open.left, 'the name sits beside, left of, Open video…');
      await sameHeader(p, seen, 'loaded');
    }],
    ['the one shared transport steps and plays real pictures: 0, 1, 0, then on and held', async () => {
      for (const name of ['Next frame', 'Previous frame', 'Play']) assert.strictEqual(await p.button(name).count(), 1, `one ${name} button on the page`);
      await p.button('Next frame').click();
      await p.settledAt(1, 'Next frame');
      await p.button('Previous frame').click();
      await p.settledAt(0, 'Previous frame');
      await p.button('Play').click();
      await p.until((n) => n >= 10, 'playback past frame 10', 15000);
      await p.button('Pause').click();
      await p.button('Play').waitFor({ timeout: 5000 });
      let a = await p.until(() => true, 'a picture after Pause');
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        const b = await p.shown();
        if (b === a) break;
        a = b;
      }
      await p.settledAt(a, 'paused');
    }],
    ['loaded at 420×720 and 1280×800: Open video… whole, the name cut first, the whole player in one viewport', async () => {
      for (const size of [NARROW, WIDE]) {
        const l = await at(p, size);
        const next = await p.button('Next frame').boundingBox();
        inside(next && { ...next, left: next.x, top: next.y, right: next.x + next.width, bottom: next.y + next.height }, l.view, `${size.width}×${size.height}: Next frame`);
        inside(l.bar, l.view, `${size.width}×${size.height}: the file bar`);
        assert.ok(l.player.bottom <= l.view.height + 0.5, `${size.width}×${size.height}: the player runs past the window`);
        if (size === NARROW) assert.ok(l.nameCut && l.name.width > 0, `${size.width}×${size.height}: the long name is not cut short before the button: ${JSON.stringify(l.name)}`);
      }
      await sameHeader(p, seen, 'resized');
    }],
    ['F fills the window with the player, header and sections gone, and gives it back', async () => {
      const page = () => p.page.evaluate(() => {
        const f = document.querySelector('.vpe-web-frame').getBoundingClientRect();
        return { fills: f.left === 0 && f.top === 0 && f.width === innerWidth && f.height === innerHeight, around: [...document.querySelectorAll('header, .vpe-band, .vpe-foot')].filter((e) => e.getClientRects().length).length };
      });
      const before = await page();
      assert.ok(!before.fills && before.around > 2, `before F: ${JSON.stringify(before)}`);
      await p.page.keyboard.press('f');
      await p.page.waitForFunction(() => document.body.classList.contains('maxi'), null, { timeout: 5000 });
      assert.deepStrictEqual(await page(), { fills: true, around: 0 });
      await p.page.keyboard.press('f');
      await p.page.waitForFunction(() => !document.body.classList.contains('maxi'), null, { timeout: 5000 });
      await at(p, WIDE);
    }],
    ['a cancelled chooser keeps the clip at its frame', async () => {
      const n = Math.round((await p.clock()).now * 30) + 3;
      await stepsTo(p, n);
      await cancelChooser(p);
      await new Promise((r) => setTimeout(r, 500));
      await p.settledAt(n, 'after cancel');
      assert.strictEqual((await layout(p)).nameText, LONG_NAME, 'the same file is named');
      assert.strictEqual((await status(p).innerText()).trim(), '', 'no status after a cancel');
      p.at = n;
    }],
    ['a file that cannot play keeps the clip; the status shows inside the file bar, the header is unchanged', async () => {
      await chooseFile(p, broken);
      await status(p).filter({ hasText: 'Still showing' }).waitFor({ timeout: 20000 });
      await p.settledAt(p.at, 'the clip back after the failed file');
      const where = await p.page.evaluate(() => {
        const s = document.querySelector('.vpe-web-status').getBoundingClientRect();
        const bar = document.querySelector('.vpe-web-file').getBoundingClientRect();
        const player = document.getElementById('vpe-svelte').getBoundingClientRect();
        return { inBar: s.top >= bar.top && s.bottom <= bar.bottom, abovePlayer: s.bottom <= player.top + 0.5 };
      });
      assert.deepStrictEqual(where, { inBar: true, abovePlayer: true }, 'the status is at the file bar, above the player');
      assert.strictEqual((await layout(p)).nameText, LONG_NAME, 'the file bar names the clip on screen again');
      await sameHeader(p, seen, 'failed replacement');
      await at(p, WIDE);
      await p.button('Dismiss message').click();
      assert.strictEqual((await status(p).innerText()).trim(), '', 'Dismiss clears the status');
      await p.button('Next frame').click();
      await p.settledAt(p.at + 1, 'Next frame after the failed file');
    }],
    ['pagehide removes the file bar and its input; the header stays', async () => {
      await p.page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })));
      const left = await p.page.evaluate(() => ({ bar: document.querySelectorAll('.vpe-web-file').length, input: document.querySelectorAll('input[type=file]').length, header: document.querySelectorAll('header').length }));
      assert.deepStrictEqual(left, { bar: 0, input: 0, header: 1 });
    }],
    ['no request leaves the site or names a file', async () => {
      const offsite = requests.filter((u) => !u.startsWith(`${ORIGIN}/`) && !/^(blob|data):/.test(u));
      assert.deepStrictEqual(offsite, []);
      const stems = [LONG_NAME, path.basename(broken)].map((n) => path.parse(n).name);
      assert.deepStrictEqual(requests.filter((u) => stems.some((s) => decodeURIComponent(u).includes(s))), []);
    }],
  ];
}

/** A first file that cannot play: the player's error screen, the same header, the file bar still offers Open video…. */
function errorChecks(broken) {
  const seen = {};
  return (p) => [
    ['the empty header', async () => {
      await p.page.setViewportSize(WIDE);
      await sameHeader(p, seen, 'empty');
    }],
    ['a first file that cannot play: the error shows, the header is unchanged, Open video… stays', async () => {
      await chooseFile(p, broken);
      await p.page.getByText('could not be opened').first().waitFor({ timeout: 20000 });
      await sameHeader(p, seen, 'error');
      const l = await at(p, WIDE);
      assert.strictEqual(l.nameText, path.basename(broken), 'the file bar names the file that failed');
      await at(p, NARROW);
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-page-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const file = path.join(dir, LONG_NAME);
    fs.renameSync(makeClip(dir, CLIPS[0]), file);
    const broken = path.join(dir, 'cannot_play.mp4');
    fs.writeFileSync(broken, Buffer.alloc(256 * 1024, 'not a video '));
    for (const [name, checks] of [['the precision page', pageChecks(file, broken)], ['a first file that cannot play', errorChecks(broken)]]) {
      console.log(name);
      problems.push(...(await runCase(browser, null, null, checks)).map((n) => `${name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web precision page: ${problems.length} failed` : 'web precision page: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web precision page: ${e && e.stack || e}`); process.exitCode = 1; });
}
