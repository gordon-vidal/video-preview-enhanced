#!/usr/bin/env node
'use strict';
// Where Play starts on the assembled static web app (tools/build-web.js) in headless Chromium, through the player's
// own transport buttons and keys, on a numbered clip with a 440 Hz tone, through WebCodecs (H.264) and the
// WebAssembly decoder (MPEG-4 Part 2). Every time the bar's timecode changes is recorded in the page:
// - at the last picture, Previous frame then Play in one go (before the step can land) plays on from the picture
//   before and ends on the last one: the timecode never shows the start; the same once the step has landed;
// - after that natural end, Play with nothing between starts over at frame 0 and plays on;
// - End (a seek to the last picture), then Play, starts over at frame 0;
// - a seek, Next, Next, Play, Pause in one go rests paused two pictures after the seek, and the tone never sounds.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/play-start.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { audioTap, tone } = require('./hardening');
const { CLIPS, NUMBERED, chooseFile, playwright, runCase } = require('./local-session');

const FRAMES = 120;
const LAST = FRAMES - 1;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

/** Records every text the bar's timecode shows from now on, as frames at 30 fps. */
function watchTimecode() {
  const seen = [];
  const frameOf = (text) => {
    const m = /(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)/.exec(String(text || '').split('/')[0]);
    return m ? Math.round((Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 30) : null;
  };
  let observer = null;
  Object.defineProperty(window, '__vpeTimecode', {
    value: {
      start() {
        seen.length = 0;
        const el = document.querySelector('#vpe-svelte [data-timecode]');
        seen.push(frameOf(el.textContent));
        observer?.disconnect();
        observer = new MutationObserver(() => seen.push(frameOf(el.textContent)));
        observer.observe(el, { childList: true, characterData: true, subtree: true });
      },
      get seen() { return seen.slice(); },
    },
  });
}

/**
 * Clicks the named transport buttons in one task: nothing the engine answers can come between them. 'Play / Pause' is
 * the one play button (its label follows the session only after this task).
 */
const clickAll = (p, names) => p.page.evaluate((list) => {
  const byName = (name) => (name === 'Play / Pause' ? document.querySelector('#vpe-svelte [data-testid="play"]')
    : [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === name || b.textContent.trim() === name));
  for (const name of list) {
    const b = byName(name);
    if (!b) throw new Error(`no ${name} button`);
    b.click();
  }
}, names);

const playing = (p) => p.button('Pause').isVisible();
const paused = (p) => p.button('Play').waitFor({ timeout: 8000 });
const seen = (p) => p.page.evaluate(() => window.__vpeTimecode.seen);

async function atEnd(p) {
  await p.page.keyboard.press('End');
  await p.settledAt(LAST, 'End');
}

function startChecks(file) {
  return (p) => [
    ['at the last picture, Previous frame then Play in one go plays on from the picture before, never from 0', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      await atEnd(p);
      await p.page.evaluate(() => window.__vpeTimecode.start());
      await clickAll(p, ['Previous frame', 'Play / Pause']);
      await paused(p);
      await p.settledAt(LAST, 'played on to the end');
      const frames = await seen(p);
      assert.ok(frames.includes(LAST - 1), `the bar showed ${LAST - 1}: ${frames}`);
      assert.ok(frames.every((f) => f >= LAST - 1), `the bar showed a picture before ${LAST - 1}: ${frames}`);
    }],
    ['after that natural end, Play starts over at 0 and plays on', async () => {
      await p.page.evaluate(() => window.__vpeTimecode.start());
      await p.button('Play').click();
      await p.until((n) => n >= 20 && n < 60, 'playback from the start', 8000);
      assert.ok(await playing(p), 'playing');
      await p.button('Pause').click();
      await paused(p);
      const frames = await seen(p);
      assert.ok(frames.slice(1).length > 0 && frames.slice(1)[0] < 5, `Play started over: ${frames.slice(0, 8)}`);
    }],
    ['at the last picture, Previous frame, then Play once it landed, plays on from the picture before', async () => {
      await atEnd(p);
      await p.button('Previous frame').click();
      await p.settledAt(LAST - 1, 'Previous frame');
      await p.page.evaluate(() => window.__vpeTimecode.start());
      await p.button('Play').click();
      await paused(p);
      await p.settledAt(LAST, 'played on to the end');
      const frames = await seen(p);
      assert.ok(frames.every((f) => f >= LAST - 1), `the bar showed a picture before ${LAST - 1}: ${frames}`);
    }],
    ['End, then Play, starts over at 0', async () => {
      await p.page.keyboard.press('Home');
      await p.settledAt(0, 'Home');
      await atEnd(p);
      await p.page.evaluate(() => window.__vpeTimecode.start());
      await p.button('Play').click();
      await p.until((n) => n >= 10 && n < 60, 'playback from the start', 8000);
      await p.button('Pause').click();
      await paused(p);
      const frames = await seen(p);
      assert.ok(frames.slice(1)[0] < 5, `Play started over: ${frames.slice(0, 8)}`);
    }],
    ['a seek, Next, Next, Play, Pause in one go rests paused two pictures on, and the tone never sounds', async () => {
      await p.page.keyboard.press('Home');
      await p.settledAt(0, 'Home');
      await p.page.keyboard.press('3');
      await clickAll(p, ['Next frame', 'Next frame', 'Play / Pause', 'Play / Pause']);
      const loud = [];
      const t0 = Date.now();
      while (Date.now() - t0 < 1500) {
        const all = await p.page.evaluate(() => window.__vpeAudio());
        for (const s of all) if (tone(440)(s)) loud.push(s);
        await sleep(30);
      }
      // The 3 key seeks to 30 % of the 4 s clip: frame 36.
      await p.settledAt(38, 'paused two pictures after the seek');
      assert.strictEqual(await playing(p), false, 'paused');
      assert.deepStrictEqual(loud, [], 'the tone sounded');
      // Control: the tone is heard once Play is pressed alone, so the tap does hear this clip.
      await p.button('Play').click();
      const t1 = Date.now();
      let heard = false;
      while (!heard && Date.now() - t1 < 5000) {
        heard = (await p.page.evaluate(() => window.__vpeAudio())).some(tone(440));
        await sleep(50);
      }
      await p.button('Pause').click();
      assert.ok(heard, 'the tone never sounded after Play alone');
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-play-start-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const problems = [];
  try {
    for (const clip of CLIPS) {
      console.log(clip.name);
      const file = makeClip(dir, clip);
      problems.push(...(await runCase(browser, clip, file, startChecks(file), { init: [audioTap, watchTimecode] }))
        .map((n) => `${clip.name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web play start: ${problems.length} failed` : 'web play start: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web play start: ${e && e.stack || e}`); process.exitCode = 1; });
}

module.exports = { watchTimecode };
