#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: the shared speed, volume, mute, picture zoom
// and pan controls drive the real session and engine, and the browser keeps its own zoom.
// - Speed: the bar's presets, `]` / `[` and the reset change how fast the clock runs (measured against wall time),
//   the speed slider says its rate, and the rate holds across Pause / Play and a replaced file;
// - Volume and mute: `M` and the mute button silence and restore the clip's real 440 Hz tone (an analyser on the
//   page's own audio output, as test/web/hardening.js), the volume slider attenuates it and says its percentage, and
//   the volume popover of a narrow bar opens without moving the transport;
// - Zoom and pan: `+` / `-` scale the picture on screen, a drag pans it, `Z` and the zoom chip return it to Fit, also
//   after a replaced file; the shortcuts sheet lists the keys;
// - Browser zoom: Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+wheel over the picture, speed and volume are never taken and
//   change neither picture, speed nor volume;
// - Screen readers: every change made from the keyboard alone is announced in the polite live region or by the
//   control's own state (aria-pressed, aria-valuenow, aria-valuetext).
//   npm ci && npm --prefix ui ci && npm run build && node test/web/controls.js [--no-build] [--only <case name part>]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, NUMBERED: VF, chooseFile, playwright, runCase } = require('./local-session');
const { audioTap, soundUntil, tone } = require('./hardening');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUIET = 0.005;

/** A numbered H.264 clip with a 440 Hz tone, long enough to measure a rate at 0.5x. */
function makeClip(dir, name, seconds) {
  const file = path.join(dir, name);
  const ff = process.env.VPE_FFMPEG || 'ffmpeg';
  const r = spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=30:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${seconds}`, '-c:a', 'aac', '-b:a', '128k',
    '-vf', VF, ...CLIPS[0].codec, '-shortest', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`${ff} could not make ${name}: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

const live = (p) => p.page.locator('[data-testid="toast-live"]').innerText();
async function announced(p, re, what) {
  await p.page.waitForFunction((src) => new RegExp(src).test(document.querySelector('[data-testid="toast-live"]')?.textContent || ''),
    re.source, { timeout: 3000 }).catch(async () => assert.fail(`${what}: the live region says ${JSON.stringify(await live(p))}`));
}

/** Clock seconds per wall second over `ms` of playback. */
async function measuredRate(p, ms = 1500) {
  const a = await p.clock();
  const t0 = Date.now();
  await sleep(ms);
  const b = await p.clock();
  return (b.now - a.now) / ((Date.now() - t0) / 1000);
}
const near = (rate, want, what) => assert.ok(Math.abs(rate - want) < want * 0.2, `${what}: the clock ran at ${rate.toFixed(2)}x, not ${want}x`);

const picture = (p) => p.page.evaluate(() => {
  const r = document.querySelector('#vpe-svelte canvas').getBoundingClientRect();
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
});
const speedText = (p) => p.button('Playback speed').innerText();
const thumb = (p, name) => p.page.getByRole('slider', { name, exact: true });
const thumbState = (p, name) => thumb(p, name).evaluate((el) => ({ now: el.getAttribute('aria-valuenow'), text: el.getAttribute('aria-valuetext') }));

async function pickSpeed(p, label) {
  await p.button('Playback speed').click();
  await p.button(label).click();
  assert.strictEqual(await p.button(label).getAttribute('aria-pressed'), 'true', `${label} is pressed`);
  await p.page.keyboard.press('Escape');
}

async function playing(p, what, run) {
  await p.button('Play').click();
  await sleep(300);
  try { return await run(); } finally {
    await p.button('Pause').click();
    await p.button('Play').waitFor({ timeout: 5000 });
    await p.page.keyboard.press('Home');
    await p.settledAt(0, `${what}: back to the start`);
  }
}

function speedChecks(file) {
  return (p) => [
    ['the 2x and 0.5x presets play twice and half as fast as 1x', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      near(await playing(p, '1x', () => measuredRate(p)), 1, '1x');
      await pickSpeed(p, '2×');
      near(await playing(p, '2x', () => measuredRate(p)), 2, '2x');
      await pickSpeed(p, '0.5×');
      near(await playing(p, '0.5x', () => measuredRate(p)), 0.5, '0.5x');
    }],
    ['0.5x holds across Pause / Play and a replaced file', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'the replacement');
      assert.strictEqual(await speedText(p), '0.5×');
      near(await playing(p, 'replaced', () => measuredRate(p)), 0.5, '0.5x after the replacement');
    }],
    ['] and [ step the rate by 0.05 and say so; the reset returns 1x', async () => {
      await p.page.locator('body').click({ position: { x: 5, y: 5 } });
      await p.page.keyboard.press('Home');
      for (let i = 0; i < 30; i++) await p.page.keyboard.press(']');
      await announced(p, /2×/, '] to 2x');
      assert.strictEqual(await speedText(p), '2×');
      await p.page.keyboard.press('[');
      await announced(p, /1\.95×/, '[ to 1.95x');
      await p.page.keyboard.press(']');
      near(await playing(p, '] 2x', () => measuredRate(p)), 2, '2x by ]');
      await p.button('Reset speed to 1×').click();
      assert.strictEqual(await speedText(p), '1×');
      near(await playing(p, 'reset', () => measuredRate(p)), 1, 'after the reset');
    }],
    ['by keyboard alone: Tab, Enter on Playback speed, the slider says its rate and the arrows move it', async () => {
      await p.page.evaluate(() => document.activeElement?.blur());
      for (let i = 0; i < 40 && (await p.page.evaluate(() => document.activeElement?.getAttribute('aria-label'))) !== 'Playback speed'; i++) {
        await p.page.keyboard.press('Tab');
      }
      await p.page.keyboard.press('Enter');
      await thumb(p, 'Playback speed slider').focus();
      assert.deepStrictEqual(await thumbState(p, 'Playback speed slider'), { now: '20', text: '1×' });
      await p.page.keyboard.press('ArrowRight');
      assert.deepStrictEqual(await thumbState(p, 'Playback speed slider'), { now: '21', text: '1.05×' });
      await p.page.keyboard.press('Escape');
      assert.strictEqual(await speedText(p), '1.05×');
      await p.button('Reset speed to 1×').click();
    }],
  ];
}

function volumeChecks(file) {
  return (p) => [
    ['M and the mute button silence and restore the real 440 Hz tone, and say so', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      await p.button('Play').click();
      await soundUntil(p, tone(440), '440 Hz after Play');
      await p.page.keyboard.press('m');
      await announced(p, /^Muted/, 'M');
      assert.strictEqual(await p.button('Unmute').getAttribute('aria-pressed'), 'true');
      await soundUntil(p, (s, all) => all.every((x) => x.rms < QUIET), 'silence after M', 5000);
      await p.page.keyboard.press('m');
      await announced(p, /^Unmuted/, 'M again');
      assert.strictEqual(await p.button('Mute').getAttribute('aria-pressed'), 'false');
      await soundUntil(p, tone(440), '440 Hz after M again');
      await p.button('Mute').click();
      await soundUntil(p, (s, all) => all.every((x) => x.rms < QUIET), 'silence after the mute button', 5000);
      await p.button('Unmute').click();
      await soundUntil(p, tone(440), '440 Hz after the unmute button');
    }],
    ['the volume slider says its percentage and turns the tone down by keyboard', async () => {
      await thumb(p, 'Volume level').focus();
      await p.page.keyboard.press('End');
      assert.deepStrictEqual(await thumbState(p, 'Volume level'), { now: '100', text: '100%' });
      await sleep(400);
      const full = await soundUntil(p, tone(440), '440 Hz at 100 %');
      for (let i = 0; i < 8; i++) await p.page.keyboard.press('PageDown');
      assert.deepStrictEqual(await thumbState(p, 'Volume level'), { now: '20', text: '20%' });
      const low = await soundUntil(p, (s) => tone(440)(s) && s.rms < full.rms * 0.5, `the tone below half of ${full.rms.toFixed(3)} at 20 %`);
      assert.ok(low.rms > QUIET, 'still audible at 20 %');
      await p.page.keyboard.press('Home');
      assert.strictEqual((await thumbState(p, 'Volume level')).text, '0%');
      await soundUntil(p, (s, all) => all.every((x) => x.rms < QUIET), 'silence at 0 %', 5000);
      await p.page.keyboard.press('End');
      await p.button('Pause').click();
    }],
  ];
}

function popoverChecks(file) {
  return (p) => [
    ['a narrow bar: the Volume popover opens above the bar without moving the transport', async () => {
      await chooseFile(p, file);
      // A portrait stage letterboxes the picture past what the picture reader looks at: wait for the canvas instead.
      await p.page.locator('#vpe-svelte canvas').first().waitFor({ timeout: 20000 });
      await sleep(500);
      const names =['Previous frame', 'Play', 'Next frame', 'Playback speed', 'Settings'];
      const boxes = () => Promise.all(names.map((n) => p.button(n).boundingBox()));
      const before = await boxes();
      await p.button('Volume').click();
      await thumb(p, 'Volume level').waitFor({ timeout: 3000 });
      assert.deepStrictEqual(await boxes(), before, 'a bar control moved when the popover opened');
      await thumb(p, 'Volume level').focus();
      await p.page.keyboard.press('ArrowLeft');
      assert.deepStrictEqual(await thumbState(p, 'Volume level'), { now: '84', text: '84%' });
      await p.page.keyboard.press('Escape');
      assert.deepStrictEqual(await boxes(), before, 'a bar control moved when the popover closed');
    }],
  ];
}

function zoomChecks(file) {
  return (p) => [
    ['+ and - scale the picture on screen and say the zoom; Z returns to Fit', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      const fit = await picture(p);
      await p.page.keyboard.press('+');
      await announced(p, /^Zoom 125%/, '+');
      const big = await picture(p);
      assert.ok(Math.abs(big.w / fit.w - 1.25) < 0.02, `+ scales the picture 1.25x: ${JSON.stringify({ fit, big })}`);
      assert.strictEqual(await p.page.locator('[data-picture-chip]').innerText(), '125%');
      await p.page.keyboard.press('+');
      await p.page.keyboard.press('-');
      await announced(p, /^Zoom 125%/, '+ then -');
      assert.deepStrictEqual(await picture(p), big);
      await p.page.keyboard.press('z');
      await announced(p, /^Fit/, 'Z');
      assert.deepStrictEqual(await picture(p), fit, 'Z returns to the exact fit');
      assert.strictEqual(await p.page.locator('[data-picture-chip]').count(), 0);
      await p.settledAt(0, 'back at Fit');
    }],
    ['a drag pans the zoomed picture by the pointer\'s distance; the zoom chip returns to Fit', async () => {
      const fit = await picture(p);
      for (let i = 0; i < 3; i++) await p.page.keyboard.press('+');
      const zoomed = await picture(p);
      const cx = fit.x + fit.w / 2, cy = fit.y + fit.h / 2;
      await p.page.mouse.move(cx, cy);
      await p.page.mouse.down();
      await p.page.mouse.move(cx + 60, cy + 30, { steps: 6 });
      await p.page.mouse.up();
      await sleep(200);
      const panned = await picture(p);
      assert.ok(panned.x - zoomed.x > 30 && panned.y - zoomed.y > 10 && panned.w === zoomed.w, `the drag pans: ${JSON.stringify({ zoomed, panned })}`);
      assert.ok(await p.button('Play').isVisible(), 'the drag did not start playback');
      await p.page.locator('[data-picture-chip]').click();
      assert.deepStrictEqual(await picture(p), fit, 'the chip returns to the exact fit');
    }],
    ['after a replaced file + zooms and Z fits again', async () => {
      const fit = await picture(p);
      await chooseFile(p, file);
      await p.settledAt(0, 'the replacement');
      await p.page.keyboard.press('+');
      assert.ok((await picture(p)).w > fit.w * 1.2, 'the replacement zooms');
      await p.page.keyboard.press('z');
      assert.deepStrictEqual(await picture(p), fit);
      await p.settledAt(0, 'back at Fit after the replacement');
    }],
    ['Settings: Zoom in, its level and Reset; the shortcuts sheet lists + and -', async () => {
      await p.button('Settings').click();
      await p.button('Zoom in').click();
      const level = p.page.locator('[data-zoom-level]');
      assert.strictEqual(await level.innerText(), '125%');
      assert.strictEqual(await level.evaluate((el) => el.tagName), 'OUTPUT', 'the level is a status output');
      await p.button('Reset').click();
      assert.strictEqual(await level.innerText(), '100%');
      await p.page.keyboard.press('Escape');
      await p.page.keyboard.press('?');
      await p.page.getByText('Zoom in / out', { exact: true }).waitFor({ timeout: 3000 });
      await p.page.keyboard.press('Escape');
    }],
  ];
}

function browserZoomChecks(file) {
  return (p) => [
    ['Ctrl+= / Ctrl+- / Ctrl+0 and Ctrl+wheel over the picture, speed and volume stay the browser\'s', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      const state = async () => ({ picture: await picture(p), speed: await speedText(p), volume: (await thumbState(p, 'Volume level')).now, chip: await p.page.locator('[data-picture-chip]').count() });
      const before = await state();
      await p.page.evaluate(() => {
        window.__vpeTaken = [];
        for (const type of ['keydown', 'wheel']) addEventListener(type, (e) => setTimeout(() => window.__vpeTaken.push({ type, key: e.key, at: e.target.getAttribute?.('aria-label') || e.target.tagName, taken: e.defaultPrevented })), { capture: true, passive: true });
      });
      for (const combo of ['Control+Equal', 'Control+Minus', 'Control+0', 'Meta+Equal', 'Meta+Minus']) await p.page.keyboard.press(combo);
      // Headless Chromium has no page zoom: it scrolls the page instead, which each check starts from the top again.
      const toTop = () => p.page.evaluate(() => scrollTo(0, 0));
      const over = async (locator) => {
        await toTop();
        const b = await locator.boundingBox();
        await p.page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
        for (const mod of ['Control', 'Meta']) {
          await p.page.keyboard.down(mod);
          await p.page.mouse.wheel(0, -100);
          await p.page.mouse.wheel(0, 100);
          await p.page.keyboard.up(mod);
        }
      };
      await over(p.page.locator('#vpe-svelte canvas').first());
      await over(p.button('Playback speed'));
      await over(p.button('Mute'));
      await over(thumb(p, 'Volume level'));
      await sleep(200);
      const seen = await p.page.evaluate(() => window.__vpeTaken);
      assert.strictEqual(seen.filter((e) => e.type === 'wheel').length, 16, 'every wheel reached the page');
      assert.deepStrictEqual(seen.filter((e) => e.taken && !['Control', 'Meta'].includes(e.key)), [], 'a browser zoom gesture was taken');
      await toTop();
      assert.deepStrictEqual(await state(), before, 'a browser zoom gesture changed the player');
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-controls-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const file = makeClip(dir, 'numbered_tone.mp4', 6);
    const cases = [
      ['speed', speedChecks(file), {}],
      ['volume and mute', volumeChecks(file), { init: [audioTap] }],
      ['volume popover, 420x720', popoverChecks(file), { viewport: { width: 420, height: 720 } }],
      ['picture zoom and pan', zoomChecks(file), {}],
      ['browser zoom', browserZoomChecks(file), {}],
    ];
    const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : '';
    for (const [name, checks, options] of cases.filter(([name]) => name.includes(only))) {
      console.log(name);
      problems.push(...(await runCase(browser, null, null, checks, options)).map((n) => `${name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web controls: ${problems.length} failed` : 'web controls: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web controls: ${e && e.stack || e}`); process.exitCode = 1; });
}
