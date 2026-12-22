#!/usr/bin/env node
'use strict';
// A seek whose result is really held, on the assembled static web app (tools/build-web.js) in headless Chromium,
// through WebCodecs (H.264) and the WebAssembly decoder (MPEG-4 Part 2). The clip is large enough that a far seek
// must read the file again (a noisy band keeps each frame big). Through WebCodecs `__vpeReads.hold()` keeps that
// read waiting. A far seek through the WebAssembly decoder puts no read behind that gate (measured: none waits):
// there `__vpeFrames.hold()` keeps the page's animation frames, so its picture cannot be drawn. Either way:
// - the bar's timecode is at the asked time at once, the picture stays the confirmed one, then the asked one shows;
// - a newer seek asked while the first waits wins: once the page goes on, the bar never shows the older time.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/playback-commands.js [--no-build]

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, chooseFile, makeClip, playwright, runCase } = require('./local-session');
const { watchTimecode } = require('./play-start');

const FRAMES = 240;
const HOLD_MS = 800;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** test/web/local-session.js NUMBERED at 720p, with noise in the grey bands (within what its reader takes for grey). */
const NOISY = "geq=lum='if(gt(Y\\,H*0.15)*lt(Y\\,H*0.85)\\,if(mod(floor(N/pow(2\\,floor(X*8/W)))\\,2)\\,235\\,16)\\,113+random(1)*30)':cb=128:cr=128";
const INPUT = ['-f', 'lavfi', '-i', `color=c=gray:s=1280x720:r=30:d=${FRAMES / 30}`, '-vf', NOISY];

/**
 * Trap: the background thumbnail pass reads all over the file into the cache the player reads from, so a far seek would
 * sometimes have nothing left to read (and so nothing to hold). Its worker's script never arrives here.
 */
const noThumbnails = (page) => page.route('**/thumbs-worker.js*', () => {});

const gateOf = (clip) => (clip.software ? { name: '__vpeFrames', count: 'held' } : { name: '__vpeReads', count: 'waiting' });
const waiting = (p, gate) => p.page.evaluate((g) => window[g.name][g.count], gate);
const release = (p, gate) => p.page.evaluate((g) => window[g.name].release(), gate);
const seen = (p) => p.page.evaluate(() => window.__vpeTimecode.seen);
const barFrame = async (p) => Math.round((await p.clock()).now * 30);

/** Presses a seek key behind the gate; returns the frame the bar went to, once the seek waits there. */
async function heldSeek(p, gate, digit) {
  // Trap: hold() cannot keep a frame the page asked for before it, and that frame can run after the key and draw the
  // seek (its picture may already be decoded). Frames run in the order asked: once this one has, none is left.
  await p.page.evaluate(async (g) => {
    const asked = new Promise((r) => { requestAnimationFrame(r); });
    window[g.name].hold();
    await asked;
    window.__vpeTimecode.start();
  }, gate);
  await p.page.keyboard.press(digit);
  // Trap: the default polling asks for animation frames, which `__vpeFrames` holds too: it would check only once.
  await p.page.waitForFunction((g) => window[g.name][g.count] > 0, gate, { timeout: 5000, polling: 20 })
    .catch(() => assert.fail(`nothing of the seek of key ${digit} waits at ${gate.name}`));
  return barFrame(p);
}

function heldChecks(file, gate) {
  let far = null;
  return (p) => [
    ['while a seek is held the bar is at the asked time and the picture is the confirmed one; then the asked one', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      far = await heldSeek(p, gate, '8');
      assert.ok(Math.abs(far - FRAMES * 0.8) <= 2, `the bar is at 80 % while the seek waits: frame ${far}`);
      const t0 = Date.now();
      const held = [];
      while (Date.now() - t0 < HOLD_MS) held.push(await p.shown());
      assert.ok(await waiting(p, gate) > 0, 'the seek is still held');
      assert.deepStrictEqual([...new Set(held)], [0], `the confirmed picture stays while the seek waits: ${held.join(', ')}`);
      assert.strictEqual(await barFrame(p), far, 'the bar stays at the asked time');
      await release(p, gate);
      await p.settledAt(far, 'once the page goes on');
      const frames = (await seen(p)).slice(1);
      assert.ok(frames.every((f) => f === far), `the bar showed only the asked time: ${frames}`);
    }],
    ['a newer seek asked while the first is held wins; the bar never shows the older time again', async () => {
      // Trap: not from Home. Reading ahead from frame 0 can reach 50 % while paused; from 80 % nothing has read it yet.
      const first = await heldSeek(p, gate, '5');
      assert.ok(Math.abs(first - FRAMES * 0.5) <= 2, `the bar is at 50 %: frame ${first}`);
      assert.strictEqual(await p.shown(), far, 'the confirmed picture stays while the first seek waits');
      await p.page.evaluate(() => window.__vpeTimecode.start());
      await p.page.keyboard.press('Home');
      assert.strictEqual(await barFrame(p), 0, 'the bar is at the newer time at once');
      await release(p, gate);
      await p.settledAt(0, 'the newer seek');
      await sleep(1000);
      assert.strictEqual(await p.shown(), 0, 'the late result did not bring the older picture back');
      const frames = await seen(p);
      assert.ok(frames.every((f) => f === first || f === 0) && frames.lastIndexOf(first) <= 0, `the bar went back to the older time: ${frames}`);
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-commands-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const problems = [];
  try {
    for (const clip of CLIPS) {
      console.log(clip.name);
      const file = makeClip(dir, { ...clip, input: INPUT });
      problems.push(...(await runCase(browser, clip, file, heldChecks(file, gateOf(clip)), { init: [watchTimecode], onPage: noThumbnails }))
        .map((n) => `${clip.name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web playback commands: ${problems.length} failed` : 'web playback commands: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web playback commands: ${e && e.stack || e}`); process.exitCode = 1; });
}
