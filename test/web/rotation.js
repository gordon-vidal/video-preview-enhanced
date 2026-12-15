#!/usr/bin/env node
'use strict';
// The assembled static web app (tools/build-web.js) in headless Chromium: an MP4 whose track header turns the picture
// shows upright on the stage and saves upright with S, read off four coloured quarters (red, lime, blue, yellow) and
// compared with ffmpeg's own upright first frame. One clip keeps its moov after the media data (a plain ffmpeg mux), one
// is faststart; an unrotated file replacing a turned one shows unturned and the turned one comes back turned; a turned
// file replaced while its header reads are still held never turns the file that replaced it.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/rotation.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { chooseFile, playwright, runCase } = require('./local-session');

const QUARTERS = 'color=c=red:s=320x180:r=30:d=2,'
  + 'drawbox=x=160:y=0:w=160:h=90:c=lime:t=fill,drawbox=x=0:y=90:w=160:h=90:c=blue:t=fill,drawbox=x=160:y=90:w=160:h=90:c=yellow:t=fill';

function ffmpeg(args) {
  const ff = process.env.VPE_FFMPEG || 'ffmpeg';
  const r = spawnSync(ff, ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`${ff} ${args.join(' ')}: ${r.error ? r.error.message : r.stderr}`);
}

/** The clips, and ffmpeg's upright first frame of each as the expected picture. */
function makeClips(dir) {
  const plain = path.join(dir, 'plain.mp4');
  ffmpeg(['-f', 'lavfi', '-i', QUARTERS, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0', '-movflags', '+faststart', plain]);
  const turn = (name, deg, flags) => {
    const file = path.join(dir, name);
    ffmpeg(['-display_rotation', String(deg), '-i', plain, '-c', 'copy', ...flags, file]);
    return file;
  };
  const clips = {
    plain: { file: plain },
    moovLast: { file: turn('turned_moov_last.mp4', 90, []) },
    faststart: { file: turn('turned_faststart.mp4', -90, ['-movflags', '+faststart']) },
  };
  const bytes = fs.readFileSync(clips.moovLast.file);
  assert.ok(bytes.indexOf('moov') > bytes.indexOf('mdat'), 'the plain mux keeps its moov after the media data');
  for (const [name, clip] of Object.entries(clips)) {
    clip.name = path.basename(clip.file);
    clip.upright = path.join(dir, `${name}.png`);
    ffmpeg(['-i', clip.file, '-frames:v', '1', clip.upright]);
  }
  return clips;
}

/** In the page: the box of coloured pixels in a PNG and the colour at the middle of each quarter of it. */
async function read(p, png) {
  return p.page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = new OffscreenCanvas(img.width, img.height);
    const g = c.getContext('2d');
    g.drawImage(img, 0, 0);
    const { data, width, height } = g.getImageData(0, 0, img.width, img.height);
    const at = (x, y) => { const i = 4 * (Math.round(y) * width + Math.round(x)); return [data[i], data[i + 1], data[i + 2]]; };
    const lit = (x, y) => Math.max(...at(x, y)) > 120;
    let left = width, right = -1, top = height, bottom = -1;
    for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2) {
      if (!lit(x, y)) continue;
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    if (right < left + 16 || bottom < top + 16) return null;
    const palette = { red: [255, 0, 0], lime: [0, 255, 0], blue: [0, 0, 255], yellow: [255, 255, 0] };
    const name = (rgb) => Object.entries(palette)
      .map(([n, q]) => [n, q.reduce((s, v, i) => s + (v - rgb[i]) ** 2, 0)])
      .sort((a, b) => a[1] - b[1])[0][0];
    const w = right - left, h = bottom - top;
    const quarters = [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([fx, fy]) => name(at(left + fx * w, top + fy * h)));
    return { portrait: h > w, width: img.width, height: img.height, quarters: quarters.join(' ') };
  }, png.toString('base64'));
}

/** The picture on the stage as the screen shows it (a screenshot of the largest canvas). */
async function onStage(p) {
  const box = await p.page.evaluate(() => {
    let best = null;
    for (const c of document.querySelectorAll('#vpe-svelte canvas')) {
      const r = c.getBoundingClientRect();
      if (r.width < 32 || r.height < 32 || getComputedStyle(c).visibility === 'hidden') continue;
      if (!best || r.width * r.height > best.width * best.height) best = { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    return best;
  });
  return box ? read(p, await p.page.screenshot({ clip: box, type: 'png' })) : null;
}

/** Waits until the stage shows `clip`'s upright picture; the last reading goes into the failure. */
async function showsUpright(p, clip, what) {
  const want = await read(p, fs.readFileSync(clip.upright));
  const t0 = Date.now();
  let got = null;
  while (Date.now() - t0 < 10000) {
    got = await onStage(p);
    if (got && got.portrait === want.portrait && got.quarters === want.quarters) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(got, `${what}: no picture on the stage`);
  assert.deepStrictEqual([got.portrait, got.quarters], [want.portrait, want.quarters], `${what}: the stage against ffmpeg's upright frame`);
  return want;
}

function turnedChecks(clip) {
  return (p) => [
    [`${clip.name} shows upright on the stage`, async () => {
      await chooseFile(p, clip.file);
      const want = await showsUpright(p, clip, clip.name);
      assert.ok(want.portrait, 'the turned 320x180 clip is portrait upright');
    }],
    ['S saves an upright portrait PNG', async () => {
      const [download] = await Promise.all([p.page.waitForEvent('download', { timeout: 10000 }), p.page.keyboard.press('s')]);
      const got = await read(p, fs.readFileSync(await download.path()));
      const want = await read(p, fs.readFileSync(clip.upright));
      assert.deepStrictEqual([got.width, got.height, got.quarters], [want.width, want.height, want.quarters], 'the saved PNG against ffmpeg\'s upright frame');
    }],
  ];
}

function replaceChecks(clips) {
  return (p) => [
    ['a turned clip, then an unrotated one, then the turned one again', async () => {
      await chooseFile(p, clips.moovLast.file);
      await showsUpright(p, clips.moovLast, 'turned');
      await chooseFile(p, clips.plain.file);
      assert.ok(!(await showsUpright(p, clips.plain, 'unrotated after turned')).portrait);
      await chooseFile(p, clips.faststart.file);
      await showsUpright(p, clips.faststart, 'turned after unrotated');
    }],
    ['a turned file replaced while its reads are held never turns its replacement', async () => {
      await p.page.evaluate(() => window.__vpeReads.hold());
      await chooseFile(p, clips.moovLast.file);
      await p.page.waitForFunction(() => window.__vpeReads.waiting > 0, null, { timeout: 10000 });
      await chooseFile(p, clips.plain.file);
      await p.page.evaluate(() => window.__vpeReads.release());
      await showsUpright(p, clips.plain, 'the replacement');
      await new Promise((r) => setTimeout(r, 1000));
      await showsUpright(p, clips.plain, 'the replacement a second later');
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-rotation-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const clips = makeClips(dir);
    for (const clip of [clips.moovLast, clips.faststart]) {
      console.log(clip.name);
      problems.push(...(await runCase(browser, clip, clip.file, turnedChecks(clip))).map((n) => `${clip.name}: ${n}`));
    }
    console.log('replacement');
    problems.push(...(await runCase(browser, clips.plain, clips.plain.file, replaceChecks(clips))).map((n) => `replacement: ${n}`));
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web rotation: ${problems.length} failed` : 'web rotation: all passed');
  return problems.length ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(`web rotation: ${e && e.stack || e}`); process.exitCode = 1; });
