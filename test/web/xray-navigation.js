#!/usr/bin/env node
'use strict';
// The Codec X-ray strip on the assembled static web app (tools/build-web.js) in headless Chromium, through WebCodecs
// (H.264) and the WebAssembly decoder (MPEG-4 Part 2): a click on the strip is the player's own paused seek. While
// playing, the bar's button turns from Pause to Play, the clicked picture shows and stays, and the clock names it;
// paused, the next click seeks again and the button stays Play.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/xray-navigation.js [--no-build]

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { CLIPS, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const FRAMES = 120;
const strip = (p) => p.page.locator('#vpe-svelte [data-xray-strip]');

/** Clicks the strip at `share` of its width; returns the frame of the 120-frame clip under that point. */
async function clickStrip(p, share) {
  const box = await strip(p).boundingBox();
  await strip(p).click({ position: { x: box.width * share, y: box.height / 2 } });
  return Math.floor(share * FRAMES);
}

/** Paused on the clicked picture: the button offers Play, the picture stays and the clock names it. */
async function pausedAt(p, frame, what) {
  await p.button('Play').waitFor({ state: 'visible', timeout: 3000 })
    .catch(() => assert.fail(`${what}: the bar still offers Pause, the player did not pause`));
  await p.settledAt(frame, what);
  assert.strictEqual(await p.button('Pause').count(), 0, `${what}: no Pause button`);
}

function checksOf(file) {
  return (p) => [
    ['Shift+X mounts the X-ray strip', async () => {
      await chooseFile(p, file);
      await p.settledAt(0, 'after open');
      await p.page.keyboard.press('Shift+X');
      await strip(p).waitFor({ state: 'visible', timeout: 5000 });
    }],
    ['a click on the strip while playing pauses the player on the clicked picture', async () => {
      await p.button('Play').click();
      await p.button('Pause').waitFor({ state: 'visible', timeout: 3000 });
      await p.until((n) => n >= 3, 'playback under way');
      const frame = await clickStrip(p, 0.754);
      await pausedAt(p, frame, 'the click while playing');
    }],
    ['a click on the strip while paused seeks to the clicked picture', async () => {
      const frame = await clickStrip(p, 0.254);
      await pausedAt(p, frame, 'the click while paused');
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-xray-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--autoplay-policy=no-user-gesture-required'] });
  const problems = [];
  try {
    for (const clip of CLIPS) {
      console.log(clip.name);
      const file = makeClip(dir, clip);
      problems.push(...(await runCase(browser, clip, file, checksOf(file))).map((n) => `${clip.name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web xray navigation: ${problems.length} failed` : 'web xray navigation: all passed');
  return problems.length ? 1 : 0;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web xray navigation: ${e && e.stack || e}`); process.exitCode = 1; });
}
