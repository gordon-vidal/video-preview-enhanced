#!/usr/bin/env node
'use strict';
// The built web app in headless Chromium: precision navigation under the detail ruler over real numbered clips
// (pictures read off the screen as in test/web/local-session.js). Typed positions, larger jumps, undo seek and layout.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/precision-navigation.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, NUMBERED, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 420, height: 720 };
// The numbered pattern holds 8 bits: 240 frames at 30 fps is the longest clip whose every picture reads back.
const LONG_FRAMES = 240;

function makeLongClip(dir) {
  const file = path.join(dir, 'numbered_long.mp4');
  const r = spawnSync(process.env.VPE_FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=30:d=${LONG_FRAMES / 30}`,
    '-vf', NUMBERED, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0', '-crf', '10', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`ffmpeg could not make the long clip: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

function checks(long, replacement) {
  return (p) => {
    const field = () => p.page.locator('[data-position-input]');
    const unit = (name) => p.page.locator('[data-detail-ruler]').getByText(name, { exact: true }).click();
    const size = (label) => p.page.locator('[data-precision-nav]').getByText(label, { exact: true }).click();
    const undo = () => p.button('Undo seek');
    const max = () => p.page.locator('[data-ruler-track]').getAttribute('aria-valuemax');
    async function type(text) {
      await field().click();
      await p.page.keyboard.press('Control+A');
      await p.page.keyboard.type(text);
    }
    /** What the page offers: every button's name and whether it plays, so a stray shortcut shows up as a change. */
    const offered = () => p.page.evaluate(() => [...document.querySelectorAll('button, [role="dialog"], [data-vpe-panel]')]
      .map((b) => `${b.getAttribute('aria-label') || b.textContent.trim()}:${b.getAttribute('aria-pressed')}`).join('|'));
    async function fits(viewport) {
      await p.page.setViewportSize(viewport);
      await p.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const m = await p.page.evaluate(() => {
        const html = document.documentElement;
        const nav = document.querySelector('[data-precision-nav]').getBoundingClientRect();
        const parts = [...document.querySelectorAll('[data-precision-nav] > *:not(.sr-only)')].map((e) => e.getBoundingClientRect());
        return { sw: html.scrollWidth, sh: html.scrollHeight, w: innerWidth, h: innerHeight, nav: nav.toJSON(), right: Math.max(...parts.map((r) => r.right)) };
      });
      const at = `${viewport.width}×${viewport.height}`;
      assert.ok(m.sw <= m.w && m.sh <= m.h, `${at}: the page scrolls (${m.sw}×${m.sh})`);
      assert.ok(m.nav.top >= 0 && m.nav.bottom <= m.h + 0.5, `${at}: the navigation row leaves the window`);
      assert.ok(m.right <= m.w + 0.5, `${at}: a navigation control leaves the window (${m.right})`);
      const next = await p.button('Next frame').boundingBox();
      assert.ok(next && next.y + next.height <= m.h + 0.5, `${at}: Next frame leaves the window`);
    }

    return [
      ['a typed frame or time seeks on Enter; Escape and garbage leave the picture where it was', async () => {
        await p.page.setViewportSize(WIDE);
        await chooseFile(p, long);
        await p.settledAt(0, 'after open');
        assert.strictEqual(await field().inputValue(), '0:00.000', 'Time is the default unit');
        await unit('Frames');
        assert.strictEqual(await field().inputValue(), '0');
        await type('45');
        await p.page.keyboard.press('Enter');
        await p.settledAt(45, 'typed 45 in Frames');
        assert.strictEqual(await field().inputValue(), '45');
        await unit('Time');
        assert.strictEqual(await field().inputValue(), '0:01.500');
        await type('0:02.00');
        await p.page.keyboard.press('Enter');
        await p.settledAt(60, 'typed 0:02.00 in Time');
        await type('#90');
        await p.page.keyboard.press('Escape');
        assert.strictEqual(await field().inputValue(), '0:02.000', 'Escape shows the position again');
        await p.settledAt(60, 'Escape never seeks');
        for (const bad of ['banana', '-3', '0:75']) {
          await type(bad);
          await p.page.keyboard.press('Enter');
          assert.strictEqual(await field().getAttribute('aria-invalid'), 'true', `${bad} is refused`);
          assert.match(await p.page.locator('#vpe-position-error').textContent(), /Type a time/, 'the refusal is announced');
          await p.settledAt(60, `${bad} never seeks`);
        }
        await p.page.keyboard.press('Escape');
        assert.strictEqual(await field().getAttribute('aria-invalid'), null);
        await type('#9999');
        await p.page.keyboard.press('Enter');
        await p.settledAt(LONG_FRAMES - 1, 'past the end holds at the last frame');
      }],
      ['keys typed into the field never reach the player: no play, step, mute, info or panel', async () => {
        await type('#30');
        await p.page.keyboard.press('Enter');
        await p.settledAt(30, 'typed #30');
        await field().click();
        const before = await offered();
        for (const key of ['Space', 'm', 'i', 'k', 'l', 'j', 'ArrowLeft', 'ArrowRight', 'Home', 'End', ',', '.', 'f', '?']) {
          await p.page.keyboard.press(key);
        }
        await p.page.waitForTimeout(400);
        assert.strictEqual(await offered(), before, 'the controls changed while typing');
        await p.button('Play').waitFor({ timeout: 1000 });
        await p.page.keyboard.press('Escape');
        await p.settledAt(30, 'typing never moved the picture');
      }],
      ['larger jumps move exactly 10 frames, 1 s or 5 s and hold at the clip ends; single steps stay single', async () => {
        const steps = [
          ['10 f', 'Jump forward', 40], ['10 f', 'Jump back', 30], ['1 s', 'Jump forward', 60], ['1 s', 'Jump back', 30],
          ['5 s', 'Jump forward', 180], ['5 s', 'Jump forward', LONG_FRAMES - 1], ['5 s', 'Jump back', LONG_FRAMES - 151],
          ['1 s', 'Jump back', LONG_FRAMES - 181],
        ];
        for (const [label, button, to] of steps) {
          await size(label);
          await p.button(button).click();
          await p.settledAt(to, `${button} by ${label}`);
        }
        await p.button('Next frame').click();
        await p.settledAt(LONG_FRAMES - 180, 'Next frame is still one');
        await p.button('Previous frame').click();
        await p.settledAt(LONG_FRAMES - 181, 'Previous frame is still one');
        await size('10 f');
        await type('#4');
        await p.page.keyboard.press('Enter');
        await p.settledAt(4, 'typed #4');
        await p.button('Jump back').click();
        await p.settledAt(0, 'a jump back holds at the first frame');
        assert.ok(await p.button('Jump back').isDisabled(), 'and cannot jump further back');
        await size('1 s');
        await p.page.locator('[data-ruler-track]').focus();
        await p.page.keyboard.press('Shift+ArrowRight');
        await p.settledAt(30, 'Shift+ArrowRight jumps the chosen 1 s');
        await p.page.keyboard.press('ArrowRight');
        await p.settledAt(31, 'ArrowRight still steps one');
        await p.page.keyboard.press('Shift+ArrowLeft');
        await p.settledAt(1, 'Shift+ArrowLeft jumps back 1 s');
      }],
      ['Undo seek returns to where each deliberate seek left from, newest first, and empties', async () => {
        // History so far: 0 →(Shift+Right) 30, 31 →(Shift+Left) 1, and every jump and typed position before.
        await p.button('Undo seek').click();
        await p.settledAt(31, 'undid Shift+ArrowLeft');
        await p.button('Undo seek').click();
        await p.settledAt(0, 'undid Shift+ArrowRight (the step to 31 was no deliberate seek)');
        await size('10 f');
        await p.button('Jump forward').click();
        await p.settledAt(10, 'jumped');
        const track = await p.page.locator('[data-ruler-track]').boundingBox();
        const px = Number(await p.page.locator('[data-ruler-track]').getAttribute('data-px-per-frame'));
        await p.page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
        await p.page.mouse.down();
        await p.page.mouse.move(track.x + track.width / 2 - 20 * px, track.y + track.height / 2, { steps: 6 });
        await p.page.mouse.up();
        await p.settledAt(30, 'dragged 20 frames');
        await p.button('Undo seek').click();
        await p.settledAt(10, 'undid the drag');
        await p.button('Undo seek').click();
        await p.settledAt(0, 'undid the jump');
        let left = 0;
        while (await undo().isEnabled()) {
          await undo().click();
          left++;
          assert.ok(left < 60, 'the history ends');
        }
        assert.ok(left > 0, 'the earlier typed positions and jumps were remembered');
      }],
      ['a replacement clip starts with no seek to undo', async () => {
        await p.button('Jump forward').click();
        await p.until((n) => n > 0, 'jumped before replacing');
        assert.ok(await undo().isEnabled(), 'a seek to undo before the replacement');
        await chooseFile(p, replacement);
        await p.page.waitForFunction(() => document.querySelector('[data-ruler-track]')?.getAttribute('aria-valuemax') === '119', null, { timeout: 20000 });
        await p.settledAt(0, 'the replacement');
        assert.ok(await undo().isDisabled(), 'Undo seek is off for the new clip');
        assert.strictEqual(await max(), '119');
        await p.button('Jump forward').click();
        await p.settledAt(10, 'jumped in the new clip');
        await undo().click();
        await p.settledAt(0, 'undo stays inside the new clip');
        assert.ok(await undo().isDisabled());
      }],
      ['the row fits one viewport at 420×720 and 1280×800 with no page scrollbar', async () => {
        await fits(NARROW);
        await size('5 s');
        await p.button('Jump forward').click();
        // The picture reader (local-session.js) finds no clean number at 420 px, so the frame is read back wide.
        await p.page.waitForFunction(() => document.querySelector('[data-ruler-track]').getAttribute('aria-valuenow') === '119');
        assert.strictEqual(await field().inputValue(), '0:03.967');
        await fits(WIDE);
        await p.settledAt(119, 'a 5 s jump at 420 px wide held at the last frame');
      }],
    ];
  };
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-nav-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  let problems = [];
  try {
    const long = makeLongClip(dir);
    const replacement = makeClip(dir, CLIPS[0]);
    console.log('precision navigation');
    problems = await runCase(browser, null, null, checks(long, replacement), { viewport: WIDE });
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web precision navigation: ${problems.length} failed` : 'web precision navigation: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web precision navigation: ${e && e.stack || e}`); process.exitCode = 1; });
}
