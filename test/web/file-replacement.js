#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: replacing the file that plays with another
// through the Open video… button. Each check reads the frame number off the picture on screen (test/web/local-session.js
// numbers each frame). A replacement starts at frame 0, paused, whatever the previous clip showed, from WebCodecs to the
// WebAssembly decoder and back, and with Compare's add mode on (Shift+D) it still replaces, never joins. Cancelling the file chooser while the clip is paused or playing changes nothing. A file
// that cannot play leaves the previous clip on screen at its frame, still steppable, with a status beside the button
// (a live region that stays mounted, with a Dismiss button); a valid file after it replaces as usual. No request leaves the site, names a file or carries a body, and no file
// name reaches localStorage or sessionStorage.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/file-replacement.js [--no-build]

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, ORIGIN, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const STEP_TO = 10;

/** The decoder the info panel names. */
async function playedBy(p) {
  await p.page.keyboard.press('i');
  await p.page.getByText('Played by', { exact: true }).waitFor({ timeout: 5000 });
  const text = await p.page.locator('body').innerText();
  await p.page.keyboard.press('i');
  await p.page.getByText('Played by', { exact: true }).waitFor({ state: 'hidden', timeout: 5000 });
  const by = /Played by\s*\n\s*([^\n]+)/.exec(text);
  assert.ok(by, `no "Played by" in the info panel:\n${text.slice(0, 600)}`);
  return by[1];
}

function assertDecoder(by, clip) {
  if (clip.software) assert.match(by, /WebAssembly/, `${clip.name} is played by ${by}`);
  else assert.match(by, /^your GPU\b/, `${clip.name} is played by ${by}`);
}

/** Opens `clip`, then steps to frame STEP_TO with Next frame, paused. */
async function openAt(p, clip) {
  await chooseFile(p, clip.file);
  await p.settledAt(0, `${clip.name} after open`);
  for (let i = 1; i <= STEP_TO; i++) {
    await p.button('Next frame').click();
    await p.until((n) => n === i, `${clip.name}: Next frame to ${i}`);
  }
  await p.settledAt(STEP_TO, `${clip.name} stepped`);
}

async function paused(p, what) {
  await p.button('Play').waitFor({ timeout: 5000 }).catch(() => assert.fail(`${what}: not paused (no Play button)`));
}

function status(p) {
  return p.page.locator('.vpe-web-status');
}

/** No file name in any request, in localStorage or in sessionStorage. */
function privacyCheck(p, requests, names) {
  return ['no request leaves the site or names a file; no file name is stored', async () => {
    assert.ok(requests.length > 0, 'the router saw no request');
    const offsite = requests.filter((u) => !u.startsWith(`${ORIGIN}/`) && !/^(blob|data):/.test(u));
    assert.deepStrictEqual(offsite, []);
    const stems = names.map((n) => path.parse(n).name);
    const named = requests.filter((u) => stems.some((s) => decodeURIComponent(u).includes(s)));
    assert.deepStrictEqual(named, []);
    const stored = await p.page.evaluate(() => {
      const all = (s) => Array.from({ length: s.length }, (_, i) => `${s.key(i)}=${s.getItem(s.key(i))}`);
      return [...all(localStorage), ...all(sessionStorage)];
    });
    assert.ok(stored.length > 0, 'the page stored nothing: the check would prove nothing');
    const leaked = stored.filter((kv) => stems.some((s) => kv.includes(s)));
    assert.deepStrictEqual(leaked, [], 'a file name was written to web storage');
  }];
}

/** A at frame STEP_TO, then B: B starts at frame 0, paused, on its own decoder. */
function replaceChecks(a, b) {
  return (p, requests) => [
    [`${a.name} stepped to frame ${STEP_TO}`, async () => {
      await openAt(p, a);
      assertDecoder(await playedBy(p), a);
    }],
    [`replacing it with ${b.name} starts at frame 0, paused, on its own decoder`, async () => {
      await chooseFile(p, b.file);
      await p.settledAt(0, `${b.name} after replacing ${a.name} at frame ${STEP_TO}`);
      await paused(p, b.name);
      assertDecoder(await playedBy(p), b);
      await p.button('Next frame').click();
      await p.settledAt(1, `${b.name} Next frame`);
    }],
    privacyCheck(p, requests, [a.name, b.name]),
  ];
}

/** A at frame STEP_TO, Shift+D (Compare's add mode), then B: B is the only video, at frame 0, paused. */
function captureChecks(a, b) {
  return (p, requests) => [
    [`${a.name} stepped to frame ${STEP_TO}, then Shift+D turns Compare's add mode on`, async () => {
      await openAt(p, a);
      await p.page.keyboard.press('Shift+D');
      await p.page.locator('[title^="Add mode active"]').first().waitFor({ timeout: 5000 })
        .catch(() => assert.fail('Shift+D: no add mode shown'));
    }],
    [`${b.name} replaces ${a.name}: one video at frame 0, paused, no Compare`, async () => {
      await chooseFile(p, b.file);
      await p.settledAt(0, `${b.name} after replacing ${a.name} in add mode`);
      await paused(p, b.name);
      const shown = await p.page.evaluate(() => ({
        compare: document.body.classList.contains('compare'),
        canvases: [...document.querySelectorAll('canvas')].filter((c) => {
          const r = c.getBoundingClientRect();
          return r.width > 100 && r.height > 100 && getComputedStyle(c).visibility !== 'hidden';
        }).length,
        adding: !!document.querySelector('[title^="Add mode active"]'),
      }));
      assert.deepStrictEqual(shown, { compare: false, canvases: 1, adding: false }, 'one video, not Compare');
      assertDecoder(await playedBy(p), b);
      await p.button('Next frame').click();
      await p.settledAt(1, `${b.name} Next frame`);
    }],
    privacyCheck(p, requests, [a.name, b.name]),
  ];
}

/** The chooser opened and closed with no file. */
async function cancelChooser(p) {
  const [chooser] = await Promise.all([p.page.waitForEvent('filechooser', { timeout: 5000 }), p.openButton().click({ timeout: 5000 })]);
  await chooser.setFiles([]);
}

function cancelChecks(a) {
  return (p, requests) => [
    [`cancelling the chooser while ${a.name} is paused keeps its frame and pause`, async () => {
      await openAt(p, a);
      await cancelChooser(p);
      await new Promise((r) => setTimeout(r, 500));
      await p.settledAt(STEP_TO, 'after cancel');
      await paused(p, 'after cancel');
      await p.button('Next frame').click();
      await p.settledAt(STEP_TO + 1, 'Next frame after cancel');
    }],
    [`cancelling the chooser while ${a.name} plays keeps it playing from where it was`, async () => {
      await p.button('Play').click();
      const from = await p.until((n) => n > STEP_TO + 3, 'playback moving on', 15000);
      await cancelChooser(p);
      const later = await p.until((n) => n > from + 5, 'playback still moving on after cancel', 15000);
      await p.button('Pause').waitFor({ timeout: 2000 }).catch(() => assert.fail('after cancel: not playing (no Pause button)'));
      assert.ok(later > from, `the picture went back from ${from} to ${later}`);
      await p.button('Pause').click();
      await paused(p, 'after Pause');
    }],
    [`${a.name} is still the clip that plays: the info panel names its decoder`, async () => {
      assertDecoder(await playedBy(p), a);
    }],
    privacyCheck(p, requests, [a.name]),
  ];
}

function failedChecks(a, broken, b, { dismiss = false } = {}) {
  return (p, requests) => [
    [`${a.name} stepped to frame ${STEP_TO}; the status live region is mounted before any message`, async () => {
      await openAt(p, a);
      assert.strictEqual(await status(p).locator('[role="status"]').count(), 1, 'one live region, there while empty');
      assert.strictEqual(await p.button('Dismiss message').count(), 0, 'no Dismiss button without a message');
    }],
    [`${broken.name}, which cannot play, leaves ${a.name} at frame ${STEP_TO} with a status beside the button`, async () => {
      await chooseFile(p, broken.file);
      await status(p).filter({ hasText: 'Still showing' }).waitFor({ timeout: 20000 })
        .catch(async () => assert.fail(`no status beside the button; body: ${(await p.page.locator('body').innerText()).slice(0, 600)}`));
      const text = await status(p).innerText();
      assert.ok(text.includes(broken.name) && text.includes(a.name), `the status names both files: ${text}`);
      await p.settledAt(STEP_TO, `${a.name} back after ${broken.name}`);
      await paused(p, `${a.name} back`);
      assertDecoder(await playedBy(p), a);
    }],
    [`${a.name} is still steppable, with no message over its picture`, async () => {
      await p.button('Next frame').click();
      await p.settledAt(STEP_TO + 1, 'Next frame after the failed replacement');
      await p.button('Previous frame').click();
      await p.settledAt(STEP_TO, 'Previous frame after the failed replacement');
      const overlay = await p.page.evaluate(() => {
        const shown = (el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        return [...document.querySelectorAll('#vpe-svelte *')]
          .filter((el) => !el.closest('.vpe-web-status') && /could not be opened/.test(el.textContent || '') && el.children.length === 0 && shown(el))
          .map((el) => el.textContent);
      });
      assert.deepStrictEqual(overlay, [], `the failed file's message still shows over ${a.name}`);
    }],
    ...(dismiss ? [[`Dismiss message clears the status and keeps ${a.name} at its frame`, async () => {
      await p.button('Dismiss message').click();
      await p.button('Dismiss message').waitFor({ state: 'hidden', timeout: 2000 });
      assert.strictEqual((await status(p).innerText()).trim(), '', 'the status is empty');
      assert.strictEqual(await status(p).locator('[role="status"]').count(), 1, 'the live region stays mounted');
      await p.settledAt(STEP_TO, 'after Dismiss');
    }]] : []),
    [`a valid file after it (${b.name}) replaces as usual and clears the status`, async () => {
      await chooseFile(p, b.file);
      await p.settledAt(0, `${b.name} after the failed replacement`);
      await paused(p, b.name);
      assertDecoder(await playedBy(p), b);
      assert.strictEqual((await status(p).innerText().catch(() => '')).trim(), '', 'the status clears on the next file');
    }],
    privacyCheck(p, requests, [a.name, broken.name, b.name]),
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-replace-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    for (const clip of CLIPS) clip.file = makeClip(dir, clip);
    const broken = { name: 'cannot_play.mp4', file: path.join(dir, 'cannot_play.mp4') };
    fs.writeFileSync(broken.file, Buffer.alloc(256 * 1024, 'not a video '));
    const [h264, mpeg4] = CLIPS;
    const cases = [
      [`${h264.name} -> ${mpeg4.name}`, replaceChecks(h264, mpeg4)],
      [`${mpeg4.name} -> ${h264.name}`, replaceChecks(mpeg4, h264)],
      [`${h264.name} -> Shift+D -> ${mpeg4.name}`, captureChecks(h264, mpeg4)],
      [`cancel on ${h264.name}`, cancelChecks(h264)],
      [`${h264.name} -> ${broken.name} -> ${mpeg4.name}`, failedChecks(h264, broken, mpeg4)],
      [`${mpeg4.name} -> ${broken.name} -> ${h264.name}`, failedChecks(mpeg4, broken, h264, { dismiss: true })],
    ];
    for (const [name, checks] of cases) {
      console.log(name);
      problems.push(...(await runCase(browser, null, null, checks)).map((n) => `${name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web file replacement: ${problems.length} failed` : 'web file replacement: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web file replacement: ${e && e.stack || e}`); process.exitCode = 1; });
}
