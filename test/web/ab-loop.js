#!/usr/bin/env node
'use strict';
// The A–B loop on the assembled static web app (tools/build-web.js) in headless Chromium, on a numbered clip with a
// 440 Hz tone, through WebCodecs (H.264) and the WebAssembly decoder (MPEG-4 Part 2):
// - A by its key and B from the seek bar's menu set the marks at the paused picture, and the bar's pins say so;
// - playing, every picture the player draws (read off the canvas inside the draw call) stays within A..B: six or more
//   passes each start on A and end on B, and the tone sounds in each (test/lib/loop-passes.js). The composited frames
//   (CDP screencast) show nothing past B or before A either; it drops frames on a busy machine, so it proves no more;
// - Backspace clears the range while playing and the picture runs on past B;
// - opening another file clears the first file's range: no pin, and it plays past the old B.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/ab-loop.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { judgeLoop } = require('../lib/loop-passes');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { audioTap, tone } = require('./hardening');
const { CLIPS, NUMBERED, chooseFile, playwright, runCase } = require('./local-session');

const A = 15;
const B = 30;
const PASSES = 6;

/** A numbered clip (test/web/local-session.js) of 120 frames at 30 fps with a 440 Hz tone. */
function makeClip(dir, clip) {
  const file = path.join(dir, clip.name);
  const ff = process.env.VPE_FFMPEG || 'ffmpeg';
  const r = spawnSync(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30:d=4',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4', '-vf', NUMBERED, ...clip.codec,
    '-c:a', 'aac', '-b:a', '128k', '-shortest', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`${ff} could not make ${clip.name}: ${r.error ? r.error.message : r.stderr}`);
  return file;
}

const pins = (p) => p.page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#vpe-svelte [data-seek-pin]')]
  .map((el) => [el.getAttribute('data-seek-pin'), Number(el.getAttribute('aria-valuenow'))])));

/** Steps the paused picture to `n` with the frame keys. */
async function stepTo(p, n) {
  const at = await p.until(() => true, 'a picture to step from');
  const key = n > at ? '.' : ',';
  for (let i = 0; i < Math.abs(n - at); i++) await p.page.keyboard.press(key);
  await p.settledAt(n, `stepped to ${n}`);
}

/** A by its key at frame A, B from the seek bar's own menu at frame B. */
async function setMarks(p) {
  await stepTo(p, A);
  await p.page.keyboard.press('a');
  await stepTo(p, B);
  await p.page.getByRole('slider', { name: 'Seek', exact: true }).click({ button: 'right' });
  await p.page.getByRole('menuitem', { name: /^Set B mark/ }).click();
  await p.page.waitForFunction(() => document.querySelectorAll('#vpe-svelte [data-seek-pin]').length === 2, null, { timeout: 5000 })
    .catch(async () => assert.fail(`the seek bar shows pins ${JSON.stringify(await pins(p))}`));
  assert.deepStrictEqual(await pins(p), { a: A, b: B }, 'the seek bar pins name the marked frames');
}

/**
 * Before any page script, after audioTap: `__vpeDrawn` gets { n, ms, windowMs, loudest } for every picture drawn on
 * the player's canvas, read back inside the draw call, so no picture can be missed however busy the machine is.
 */
function drawTap() {
  const drawn = [];
  window.__vpeDrawn = drawn;
  const draw = WebGL2RenderingContext.prototype.drawArrays;
  WebGL2RenderingContext.prototype.drawArrays = function (...args) {
    draw.apply(this, args);
    if (this.getParameter(this.FRAMEBUFFER_BINDING) || !this.canvas.closest?.('[data-canvas-slot]')) return;
    const w = this.drawingBufferWidth, h = this.drawingBufferHeight;
    const rows = [0.3, 0.5, 0.7].map((fy) => {
      const row = new Uint8Array(w * 4);
      this.readPixels(0, Math.round(h * fy), w, 1, this.RGBA, this.UNSIGNED_BYTE, row);
      return row;
    });
    let n = 0;
    for (let k = 0; k < 8 && n !== null; k++) {
      const green = rows.map((row) => row[4 * Math.floor((k + 0.5) * (w / 8)) + 1]);
      if (green.every((y) => y > 170)) n |= 1 << k;
      else if (!green.every((y) => y < 70)) n = null;
    }
    const sounds = window.__vpeAudio();
    const loudest = sounds.reduce((x, y) => (y.rms > x.rms ? y : x), { rms: 0, hz: 0 });
    drawn.push({ n, ms: performance.now(), windowMs: loudest.windowMs || 0, loudest });
  };
}

/**
 * Every frame the compositor paints while `during` runs (CDP screencast), read off the picture by `decoder` (a blank
 * page of its own, so decoding never slows the player); only the clean numbers.
 */
async function screenFrames(p, decoder, during) {
  const box = await p.page.evaluate(() => {
    const c = document.querySelector('#vpe-svelte [data-canvas-slot] canvas');
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height, vw: innerWidth };
  });
  const cdp = await p.page.context().newCDPSession(p.page);
  const raw = [];
  cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
    raw.push(data);
    cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
  try { await during(); } finally {
    await cdp.send('Page.stopScreencast');
    await cdp.detach();
  }
  const out = [];
  for (const data of raw) {
    const n = await decoder.evaluate(async ({ b64, box }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const s = img.width / box.vw;
      const w = Math.round(box.width * s), h = Math.round(box.height * s);
      const g = new OffscreenCanvas(w, h).getContext('2d');
      g.drawImage(img, box.x * s, box.y * s, w, h, 0, 0, w, h);
      const { data } = g.getImageData(0, 0, w, h);
      const luma = (x, y) => { const i = 4 * (Math.round(y) * w + Math.round(x)); return 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]; };
      const grey = (x) => Math.abs(luma(x, h * 0.07) - 128) < 40;
      let left = 0, right = w - 1;
      while (left < w && !grey(left)) left++;
      while (right > left && !grey(right)) right--;
      const pw = right - left + 1;
      if (pw < 32) return null;
      let n = 0;
      for (let k = 0; k < 8; k++) {
        const ys = [0.3, 0.5, 0.7].map((fy) => luma(left + (k + 0.5) * (pw / 8), h * fy));
        if (ys.every((y) => y > 170)) n |= 1 << k;
        else if (!ys.every((y) => y < 70)) return null;
      }
      return n;
    }, { b64: data, box });
    out.push(n);
  }
  return out.filter((n) => n !== null);
}

function loopChecks(file, other, decoder) {
  return (p) => [
    [`A by its key at ${A}, B from the seek bar menu at ${B}: two pins at those frames`, async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      await setMarks(p);
    }],
    [`playing, ${PASSES}+ passes each run ${A}..${B} with no other picture, and the tone sounds in each`, async () => {
      let presented;
      const screen = await screenFrames(p, decoder, async () => {
        await p.page.evaluate(() => { window.__vpeDrawn.length = 0; });
        await p.button('Play').click();
        // A screenshot here would stall the compositor: wait on the draw record alone.
        // A wrap is a fall in the drawn numbers; a timeout is left to the verdict, which names what was drawn.
        await p.page.waitForFunction((wraps) => window.__vpeDrawn.filter((f, i, all) => i && f.n < all[i - 1].n).length >= wraps,
          PASSES + 2, { timeout: 30000 }).catch((e) => { if (e.name !== 'TimeoutError') throw e; });
        presented = await p.page.evaluate(() => window.__vpeDrawn.slice());
      });
      await p.button('Pause').click();
      assert.ok(screen.length > 20, `the screencast read ${screen.length} numbered pictures`);
      const runs = judgeLoop({ a: A, b: B, passes: PASSES, presented, screen, heard: tone(440) });
      console.log(`       ${presented.length} drawn, ${screen.length} screen frames, passes: ${runs.map((r) => `${r[0].n}..${r.at(-1).n}`).join(' ')}`);
    }],
    ['Backspace clears the range while playing: no pin, and the picture runs on past B', async () => {
      await p.button('Play').click();
      await p.until((n) => n >= A && n < B - 5, 'the picture inside the range');
      await p.page.keyboard.press('Backspace');
      assert.deepStrictEqual(await pins(p), {}, 'pins after clearing');
      await p.until((n) => n > B + 10, 'the picture past B', 10000);
      await p.button('Pause').click();
      await p.button('Play').waitFor({ timeout: 5000 });
    }],
    ['opening another file clears the range: no pin, and it plays past the old B', async () => {
      await p.page.keyboard.press('Home');
      await p.settledAt(0, 'Home');
      await setMarks(p);
      await chooseFile(p, other);
      await p.settledAt(0, 'the other file');
      assert.deepStrictEqual(await pins(p), {}, 'the first file\'s pins on the other file');
      assert.strictEqual(await p.page.locator('#vpe-svelte [data-seek-ab]').count(), 0, 'a range band on the other file');
      await p.button('Play').click();
      await p.until((n) => n > B + 10, 'the other file past the old B', 10000);
      await p.button('Pause').click();
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-ab-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const files = CLIPS.map((c) => makeClip(dir, c));
    const decoder = await (await browser.newContext()).newPage();
    for (const [i, clip] of CLIPS.entries()) {
      console.log(clip.name);
      const checks = loopChecks(files[i], files[1 - i], decoder);
      problems.push(...(await runCase(browser, null, null, checks, { init: [audioTap, drawTap] })).map((n) => `${clip.name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web A–B loop: ${problems.length} failed` : 'web A–B loop: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web A–B loop: ${e && e.stack || e}`); process.exitCode = 1; });
}
