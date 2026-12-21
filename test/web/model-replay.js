#!/usr/bin/env node
'use strict';
// The built web app in headless Chromium replays representative traces of the independent reference player
// (test/lib/reference-player.ts) through its visible controls, on numbered clips (test/web/local-session.js) whose
// pictures ffprobe lists: 15 -> 30 -> 60 fps on WebCodecs (H.264) and on the WebAssembly decoder (MPEG-4 Part 2), and
// 30 fps clips with a second picture 500 us after picture 12. Steps settled and in bursts while the page's animation
// frames are held (interrupted), reversals, Home and End, a speed change between two pictures of one frame number,
// Save frame (the downloaded PNG's own number), and another file opened in its place and back (clip replacement).
// After each settled operation the number read off the screen is the reference's picture.
//   npm ci && npm --prefix ui ci && npm run build && node test/web/model-replay.js [--no-build]

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { buildWeb } = require('../../tools/build-web');
const { removeTempDir } = require('../lib/remove-temp-dir');
const { NUMBERED, VFR_CLIPS, chooseFile, makeClip, playwright, runCase } = require('./local-session');

const FF = process.env.VPE_FFMPEG || 'ffmpeg';
const H264 = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-bf', '0', '-crf', '10'];
/** 40 numbered pictures at 30 fps on a 1/60000 timebase, picture 13 half a millisecond after picture 12. */
const DENSE = {
  name: 'dense_h264.mp4',
  input: ['-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30', '-frames:v', '40', '-vf',
    `${NUMBERED},settb=1/60000,setpts='if(gte(N\\,13)\\,N*2000-1970\\,N*2000)'`, '-fps_mode', 'passthrough',
    '-enc_time_base', '1/60000', '-video_track_timescale', '60000'],
  codec: H264,
};

/** test/lib/reference-player.ts, compiled as test/engine/harness.js compiles its TypeScript. */
function referencePlayer() {
  const sourcefile = path.join(__dirname, '..', 'lib', 'reference-player.ts');
  const { code } = require('esbuild').transformSync(fs.readFileSync(sourcefile, 'utf8'), { sourcefile, loader: 'ts', format: 'cjs', target: 'es2022' });
  const m = { exports: {} };
  vm.compileFunction(code, ['module', 'exports'], { filename: sourcefile })(m, m.exports);
  return m.exports;
}
const { ReferencePlayer } = referencePlayer();

/** ffprobe's pictures of `file` in presentation order: the reference's clip, numbered by order (the pixels' numbers). */
function probeClip(file) {
  const r = spawnSync(FF.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1'), ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'frame=best_effort_timestamp_time', '-of', 'csv=p=0', file], { windowsHide: true, encoding: 'utf8' });
  if (r.error || r.status !== 0) throw new Error(`ffprobe could not list ${file}: ${r.error ? r.error.message : r.stderr}`);
  const ts = r.stdout.split(/\r?\n/).filter(Boolean).map((line) => Number.parseFloat(line)).sort((a, b) => a - b);
  assert.ok(ts.length > 10 && ts.every(Number.isFinite), `ffprobe listed ${ts.length} pictures`);
  return { id: path.basename(file), fps: 30, frames: ts.length, pics: ts.map((t, i) => ({ i, t })) };
}

/** Runs `trigger`, waits for the browser download and returns its bytes. */
async function download(p, trigger) {
  const [dl] = await Promise.all([p.page.waitForEvent('download', { timeout: 15000 }), trigger()]);
  const file = await dl.path();
  assert.ok(file, `the download failed: ${await dl.failure()}`);
  return fs.readFileSync(file);
}

/** The number a saved numbered PNG shows (eight bands across its middle row, white = 1). */
function pngNumber(page, buf) {
  return page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    const { data, width, height } = g.getImageData(0, 0, bmp.width, bmp.height);
    let n = 0;
    for (let k = 0; k < 8; k++) {
      const i = 4 * (Math.floor(height / 2) * width + Math.floor((k + 0.5) * width / 8));
      if (data[i] > 128) n |= 1 << k;
    }
    return n;
  }, buf.toString('base64'));
}

/**
 * A trace's operations on the page, each named after the reference operation it is; `burst` presses its steps while
 * the page's animation frames are held, so none of them is drawn (or landed) before the last is asked.
 */
function driver(p, ref) {
  const press = async (op) => {
    if (op.k === 'step' && Math.abs(op.n) === 1) await p.button(op.n > 0 ? 'Next frame' : 'Previous frame').click();
    else if (op.k === 'step') await p.page.keyboard.press(op.n > 0 ? 'End' : 'Home');
    else throw new Error(`no control for ${op.k}`);
  };
  return {
    async settled(what) {
      ref.settle();
      await p.stays(ref.index, what, 250);
    },
    async step(op, what) {
      ref.apply(op);
      await press(op);
      await this.settled(what);
    },
    async burst(ops, what) {
      await p.page.evaluate(() => window.__vpeFrames.hold());
      try {
        for (const op of ops) {
          ref.apply(op, true);
          await press(op);
        }
      } finally {
        await p.page.evaluate(() => window.__vpeFrames.release());
      }
      await this.settled(what);
    },
    async speed(what) {
      for (const key of [']', '[']) {
        await p.page.keyboard.press(key);
        await this.settled(`${what}, ${key}`);
      }
    },
    async save(what) {
      ref.apply({ k: 'capture' });
      const n = await pngNumber(p.page, await download(p, () => p.page.keyboard.press('s')));
      assert.strictEqual(n, ref.index, `${what}: the saved PNG shows ${n}, the reference ${ref.index}`);
    },
  };
}

const step = (n) => ({ k: 'step', n });
const END = step(100000);
const HOME = step(-100000);

/** 15 -> 30 -> 60 fps: walks, reversals and bursts across the rate changes, End and Home, a save, a speed change. */
function vfrTrace(p, file, other) {
  const clip = probeClip(file);
  const ref = new ReferencePlayer(clip, undefined, probeClip(other));
  const d = driver(p, ref);
  const sixty = clip.pics.findIndex((x) => x.t >= 2 - 1e-6);
  return [
    ['opens on picture 0', async () => { await chooseFile(p, file); await d.settled('open'); }],
    ['Next frame walks into 30 fps and back', async () => {
      for (let i = 0; i < 17; i++) await d.step(step(1), `Next ${i + 1}`);
      for (let i = 0; i < 4; i++) await d.step(step(-1), `Previous ${i + 1}`);
    }],
    ['End, then Previous frame back across 60 to 30 fps', async () => {
      await d.step(END, 'End');
      const back = clip.pics.length - sixty + 3;
      for (let i = 0; i < back; i++) await d.step(step(-1), `Previous ${i + 1} from the end`);
    }],
    ['eight Next frame clicks before any is drawn, then a reversal burst', async () => {
      await d.burst(Array.from({ length: 8 }, () => step(1)), 'eight held clicks');
      await d.burst([step(1), step(1), step(-1), step(-1), step(-1)], 'a held reversal');
    }],
    ['Save frame saves the reference\'s picture, Home in a burst after a step', async () => {
      await d.save('after the bursts');
      await d.burst([step(1), HOME, step(1)], 'Next, Home, Next held');
      await d.save('after Home and Next');
    }],
    ['a speed change between two pictures of one frame number keeps the picture', async () => {
      await d.step(END, 'End');
      await d.step(step(-1), 'the first of the last pair');
      await d.speed('speed up and down');
    }],
    ['another file in its place opens on its picture 0, and back again on 0', async () => {
      ref.apply({ k: 'replaceClip' });
      await chooseFile(p, other);
      await d.settled('the other file');
      await d.step(step(1), 'Next in the other file');
      ref.apply({ k: 'replaceClip' });
      await chooseFile(p, file);
      await d.settled('this file again');
    }],
  ];
}

/** Two pictures half a millisecond apart: each step reaches each, settled and held, and Save frame names it. */
function denseTrace(p, file, other) {
  const ref = new ReferencePlayer(probeClip(file), undefined, probeClip(other));
  const d = driver(p, ref);
  return [
    ['opens on picture 0', async () => { await chooseFile(p, file); await d.settled('open'); }],
    ['Next frame reaches both neighbours, Previous frame both back', async () => {
      for (let i = 0; i < 15; i++) await d.step(step(1), `Next ${i + 1}`);
      for (let i = 0; i < 4; i++) await d.step(step(-1), `Previous ${i + 1}`);
    }],
    ['held steps land on the second neighbour, and Save frame names it', async () => {
      await d.burst([step(1), step(1), step(-1)], 'held Next, Next, Previous');
      await d.save('on the second neighbour');
    }],
  ];
}

async function main() {
  if (!process.argv.includes('--no-build')) await buildWeb();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-web-replay-'));
  const { chromium } = playwright();
  const browser = await chromium.launch({ headless: true, args: ['--disable-audio-output'] });
  const problems = [];
  try {
    const [h264, mpeg4] = VFR_CLIPS.map((c) => ({ ...c, file: makeClip(dir, c) }));
    const dense = { ...DENSE, file: makeClip(dir, DENSE) };
    for (const [clip, other, trace] of [[h264, mpeg4, vfrTrace], [mpeg4, h264, vfrTrace], [dense, h264, denseTrace]]) {
      console.log(clip.name);
      problems.push(...(await runCase(browser, clip, clip.file, (p) => trace(p, clip.file, other.file))).map((n) => `${clip.name}: ${n}`));
    }
  } finally {
    await browser.close();
    removeTempDir(dir);
  }
  console.log(problems.length ? `web model replay: ${problems.length} failed` : 'web model replay: all passed');
  return problems.length ? 1 : 0;
}

main().then((code) => { process.exitCode = code; }, (e) => { console.error(e); process.exitCode = 1; });
