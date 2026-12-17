#!/usr/bin/env node
'use strict';
// The built web app in headless Chromium: the precision page's detail ruler over a real numbered clip (pictures read
// off the screen as in test/web/local-session.js). Labels, zoom, drag, click, keys, resize and clip replacement; over a
// variable-rate clip its plain arrows step the file's own pictures.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/detail-ruler.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, NUMBERED, VFR_CLIPS, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 420, height: 720 };
const SHORT_FRAMES = 45;
const START_HEIGHT = 56;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeShortClip(dir) {
  const file = path.join(dir, 'numbered_short.mp4');
  const r = spawnSync(process.env.VPE_FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=gray:s=320x180:r=30:d=${SHORT_FRAMES / 30}`,
    '-vf', NUMBERED, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-bf', '0', '-crf', '10', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`ffmpeg could not make the short clip: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

/** The ruler as the screen shows it: scale, unit, value, label boxes and the playhead's lane. */
function ruler(p) {
  return p.page.evaluate(() => {
    const root = document.querySelector('[data-detail-ruler]');
    const track = root.querySelector('[data-ruler-track]');
    const box = (el) => el.getBoundingClientRect().toJSON();
    const labels = [...root.querySelectorAll('[data-ruler-label]')].map((t) => ({ text: t.textContent, ...box(t) }));
    const html = document.documentElement;
    return {
      unit: root.dataset.unit, px: Number(track.dataset.pxPerFrame), cursor: getComputedStyle(track).cursor,
      now: Number(track.getAttribute('aria-valuenow')), max: Number(track.getAttribute('aria-valuemax')),
      track: box(track), root: box(root), playhead: box(root.querySelector('[data-ruler-playhead]')), labels,
      font: labels.length ? parseFloat(getComputedStyle(root.querySelector('[data-ruler-label]')).fontSize) : 0,
      scroll: { width: html.scrollWidth, height: html.scrollHeight }, view: { width: innerWidth, height: innerHeight },
    };
  });
}

function steadyLabels(r, what) {
  assert.ok(r.labels.length >= 2, `${what}: fewer than two labels`);
  const seen = r.labels.filter((l) => l.right > r.track.left && l.left < r.track.right).sort((a, b) => a.left - b.left);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i].left >= seen[i - 1].right, `${what}: labels "${seen[i - 1].text}" and "${seen[i].text}" overlap`);
  for (const l of r.labels) assert.ok(l.bottom <= r.playhead.top + 0.5, `${what}: label "${l.text}" reaches into the playhead's lane`);
  const pattern = r.unit === 'frames' ? /^\d+$/ : /^\d+:\d\d\.\d\d$/;
  for (const l of r.labels) assert.match(l.text, pattern, `${what}: a ${r.unit} label`);
}

/** Drags the ruler from its centre by `dxs` (CSS px, in order), checking `during(i)` after each move, then releases. */
async function drag(p, dxs, during) {
  const r = await ruler(p);
  const x = r.track.left + r.track.width / 2, y = r.track.top + r.track.height / 2;
  await p.page.mouse.move(x, y);
  await p.page.mouse.down();
  for (const [i, dx] of dxs.entries()) {
    await p.page.mouse.move(x + dx, y, { steps: 4 });
    if (during) await during(i);
  }
  await p.page.mouse.up();
}

async function at(p, size) {
  await p.page.setViewportSize(size);
  await p.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const r = await ruler(p);
  assert.ok(r.scroll.width <= r.view.width && r.scroll.height <= r.view.height, `${size.width}×${size.height}: the page scrolls (${r.scroll.width}×${r.scroll.height})`);
  assert.ok(r.root.top >= 0 && r.root.bottom <= r.view.height + 0.5 && r.root.right <= r.view.width + 0.5, `${size.width}×${size.height}: the ruler leaves the window`);
  const next = await p.button('Next frame').boundingBox();
  assert.ok(next && next.y + next.height <= r.view.height + 0.5, `${size.width}×${size.height}: Next frame leaves the window`);
  return r;
}

function checks(file, short) {
  return (p) => [
    ['opens at frame 0 with Time labels and frame ticks, steady and clear of the playhead', async () => {
      await p.page.setViewportSize(WIDE);
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      const r = await ruler(p);
      assert.deepStrictEqual([r.unit, r.max, r.px, r.cursor], ['time', 119, 10, 'default'], 'Time, 120 frames, 10 px a frame, a resting arrow');
      steadyLabels(r, 'time at the start');
      assert.ok(await p.page.locator('[data-ruler-tick="minor"]').count() >= 20, 'a tick on every frame');
    }],
    ['Frames labels stay chosen and steady across zoom levels, and zooming never changes the picture', async () => {
      await p.page.locator('[data-detail-ruler]').getByText('Frames', { exact: true }).click();
      let r = await ruler(p);
      assert.strictEqual(r.unit, 'frames');
      steadyLabels(r, 'frames at the start');
      const scales = [r.px];
      for (const [name, times] of [['Zoom ruler in', 6], ['Zoom ruler out', 14]]) {
        for (let i = 0; i < times && await p.button(name).isEnabled(); i++) {
          await p.button(name).click();
          r = await ruler(p);
          assert.strictEqual(r.unit, 'frames', 'the unit survives zoom');
          steadyLabels(r, `frames at ${r.px.toFixed(2)} px/frame`);
          scales.push(r.px);
        }
      }
      assert.ok(Math.max(...scales) > 30 && Math.min(...scales) < 10, `the buttons zoomed: ${scales.map((s) => s.toFixed(1)).join(', ')}`);
      assert.strictEqual(await p.shown(), 0, 'the picture is still frame 0');
      assert.strictEqual(r.now, 0);
      await p.page.locator('[data-detail-ruler]').getByText('Time', { exact: true }).click();
    }],
    ['the wheel over the ruler zooms in and out without seeking; Ctrl+wheel is left to the browser', async () => {
      const r0 = await ruler(p);
      await p.page.mouse.move(r0.track.left + r0.track.width / 2, r0.track.top + r0.track.height / 2);
      await p.page.mouse.wheel(0, -300);
      await sleep(150);
      const up = await ruler(p);
      assert.ok(up.px > r0.px, `wheel up zooms in: ${r0.px} -> ${up.px}`);
      await p.page.mouse.wheel(0, 600);
      await sleep(150);
      const down = await ruler(p);
      assert.ok(down.px < up.px, `wheel down zooms out: ${up.px} -> ${down.px}`);
      steadyLabels(down, 'time after the wheel');
      const wheel = (ctrlKey) => p.page.evaluate((ctrl) => document.querySelector('[data-ruler-track]')
        .dispatchEvent(new WheelEvent('wheel', { deltaY: -300, ctrlKey: ctrl, bubbles: true, cancelable: true })), ctrlKey);
      assert.strictEqual(await wheel(true), true, 'Ctrl+wheel is not taken from the browser');
      await sleep(100);
      assert.strictEqual((await ruler(p)).px, down.px, 'Ctrl+wheel leaves the scale alone');
      assert.strictEqual(await wheel(false), false, 'a plain wheel is taken');
      await sleep(100);
      assert.ok((await ruler(p)).px > down.px, 'and zooms');
      assert.strictEqual(await p.shown(), 0, 'the wheel never seeks');
    }],
    ['a drag left shows later pictures, right earlier ones; the release lands at once on the nearest', async () => {
      const px = (await ruler(p)).px;
      let grabbing = '';
      await drag(p, [-5.4 * px, -9.2 * px, -2.6 * px, -2.6 * px, -2.4 * px], async (i) => {
        if (i === 0) { grabbing = (await ruler(p)).cursor; await p.until((n) => n === 5, 'dragged 5.4 frames left'); }
        if (i === 1) await p.until((n) => n === 9, 'dragged on to 9.2 frames');
        if (i === 3) {
          await p.until((n) => n === 3, 'reversed to 2.6 frames');
          assert.strictEqual(await p.shown(), 3, 'the same position twice holds the picture');
        }
      });
      assert.strictEqual(grabbing, 'grabbing', 'grabbing once the drag began');
      const r = await ruler(p);
      assert.strictEqual(r.now, 2, 'the ruler settled on the nearest frame at release');
      assert.strictEqual(r.cursor, 'default');
      await p.settledAt(2, 'released 2.4 frames left');
      const head = r.playhead.left + r.playhead.width / 2;
      assert.ok(Math.abs(head - (r.track.left + r.track.width / 2)) < 1.5, 'the playhead stayed in the centre');
    }],
    ['a click lands on the frame under the pointer; the clip ends hold under a drag', async () => {
      const r = await ruler(p);
      await p.page.mouse.click(r.track.left + r.track.width / 2 + 4 * r.px, r.track.top + r.track.height / 2);
      await p.settledAt(6, 'clicked 4 frames right of the playhead');
      await drag(p, [80 * r.px]);
      await p.settledAt(0, 'dragged far right: the first frame');
      await p.page.locator('[data-ruler-track]').focus();
      await p.page.keyboard.press('End');
      await p.settledAt(119, 'End');
      await drag(p, [-80 * r.px]);
      await p.settledAt(119, 'dragged far left: the last frame');
    }],
    ['the focused ruler steps by keys: a frame, ten with Shift, Home; + and - zoom', async () => {
      await p.page.locator('[data-ruler-track]').focus();
      for (const [key, n] of [['Home', 0], ['ArrowRight', 1], ['Shift+ArrowRight', 11], ['ArrowLeft', 10]]) {
        await p.page.keyboard.press(key);
        await p.settledAt(n, key);
      }
      const before = (await ruler(p)).px;
      await p.page.keyboard.press('+');
      assert.ok((await ruler(p)).px > before, '+ zooms in');
      await p.page.keyboard.press('-');
      assert.ok(Math.abs((await ruler(p)).px - before) < 1e-6, '- zooms back out');
      await p.settledAt(10, 'zoom keys never seek');
    }],
    ['the top handle resizes by pointer and keys, labels grow, and the player stays in one viewport', async () => {
      const handle = p.page.locator('[data-ruler-resize]');
      for (const size of [WIDE, NARROW]) {
        const r0 = await at(p, size);
        assert.strictEqual(Math.round(r0.root.height), START_HEIGHT, 'the start height');
        const hb = await handle.boundingBox();
        await p.page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
        await p.page.mouse.down();
        await p.page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2 - 60, { steps: 5 });
        await p.page.mouse.up();
        const tall = await at(p, size);
        assert.ok(Math.abs(tall.root.height - (START_HEIGHT + 60)) < 1.5, `${size.width}: dragged 60 px taller: ${tall.root.height}`);
        assert.ok(tall.font > r0.font, `${size.width}: labels grow with the ruler (${r0.font} -> ${tall.font})`);
        assert.strictEqual(tall.px, r0.px, 'the height leaves the scale alone');
        steadyLabels(tall, `${size.width}: tall`);
        await handle.dblclick();
        assert.strictEqual(Math.round((await at(p, size)).root.height), START_HEIGHT, 'a double-click resets');
        await handle.focus();
        for (const key of ['ArrowUp', 'ArrowUp']) await p.page.keyboard.press(key);
        assert.strictEqual(Math.round((await at(p, size)).root.height), START_HEIGHT + 16, 'ArrowUp twice');
        await p.page.keyboard.press('End');
        steadyLabels(await at(p, size), `${size.width}: tallest`);
        for (const key of ['ArrowDown', 'Home']) await p.page.keyboard.press(key);
        assert.strictEqual(Math.round((await at(p, size)).root.height), START_HEIGHT, 'Home resets');
      }
      await p.page.setViewportSize(WIDE);
      await p.page.mouse.move(10, 10);
      await p.settledAt(10, 'resizing never seeks');
    }],
    ['a replacement clip resets the ruler to its own bounds and start scale', async () => {
      for (let i = 0; i < 3; i++) await p.button('Zoom ruler in').click();
      await chooseFile(p, short);
      await p.page.waitForFunction((max) => document.querySelector('[data-ruler-track]')?.getAttribute('aria-valuemax') === String(max), SHORT_FRAMES - 1, { timeout: 20000 });
      await p.settledAt(0, 'the replacement');
      const r = await ruler(p);
      assert.strictEqual(r.now, 0);
      assert.ok(Math.abs(r.px - r.track.width / SHORT_FRAMES) < 0.5, `a short clip fits the width: ${r.px} px/frame`);
      steadyLabels(r, 'after the replacement');
      assert.ok(r.labels.every((l) => /^0:0[01]\.\d\d$/.test(l.text)), `labels inside the short clip: ${r.labels.map((l) => l.text).join(' ')}`);
      await drag(p, [-80 * r.px]);
      await p.settledAt(SHORT_FRAMES - 1, 'the new last frame holds');
    }],
  ];
}

const range = (from, to) => Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + Math.sign(to - from) * i);

/** Variable rate (15, 30, then 60 fps): the focused ruler's plain arrows step every picture, as Next and Previous frame do. */
function vfrChecks(file) {
  return (p) => [
    ['the focused ruler steps every picture across 30 to 60 fps: 43 to 50 and back to 38', async () => {
      await chooseFile(p, file);
      await p.stays(0, 'after open');
      const from = await p.seekKey('5', 'the 50 % seek');
      assert.ok(from >= 15 && from < 43, `the 50 % seek lands in the 30 fps stretch, not on ${from}`);
      await p.page.locator('[data-ruler-track]').focus();
      for (const [key, pictures] of [['ArrowRight', range(from + 1, 50)], ['ArrowLeft', range(49, 38)]]) {
        for (const n of pictures) {
          await p.page.keyboard.press(key);
          await p.stays(n, `${key} on the focused ruler`, 150);
        }
      }
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-ruler-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  let problems = [];
  try {
    const file = makeClip(dir, CLIPS[0]);
    const short = makeShortClip(dir);
    console.log('the detail ruler');
    problems = await runCase(browser, null, null, checks(file, short), { viewport: WIDE });
    console.log('the detail ruler over a variable-rate clip');
    const vfr = makeClip(dir, VFR_CLIPS[0]);
    problems.push(...await runCase(browser, null, null, vfrChecks(vfr), { viewport: WIDE }));
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web detail ruler: ${problems.length} failed` : 'web detail ruler: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web detail ruler: ${e && e.stack || e}`); process.exitCode = 1; });
}
