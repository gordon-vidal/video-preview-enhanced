'use strict';
const fs = require('fs');
const path = require('path');
const { writePage, W, HP } = require('./page');
const { openPage } = require('./edge');
const { encodeGif, encodeMp4 } = require('./encode');

const FPS = 15;

/**
 * Renders a timeline (a browser script driving `__stage`) frame by frame on the virtual clock and encodes the README GIF.
 * @param {{ cache: string, seq: Record<string, [string, number]>, name: string, timeline: string, out: string, side?: string, stills?: boolean }} o
 */
async function renderGif({ cache, seq, name, timeline, out, side = '', stills = false }) {
  const frames = path.join(cache, name + '-frames');
  fs.rmSync(frames, { recursive: true, force: true });
  fs.mkdirSync(frames, { recursive: true });
  const script = fs.readFileSync(path.join(__dirname, timeline), 'utf8');
  const file = writePage({ cache, name, seq, fps: FPS, side, scripts: [script] });
  const page = await openPage(file, { width: W, height: HP, profile: path.join(cache, 'browser-profile') });
  try {
    await page.waitFor('!!(window.__stage && __stage.ready() && __stage.duration > 0)');
    const n = Math.ceil((await page.evaluate('__stage.duration')) * FPS);
    console.log(`${name}: ${n} frames (${(n / FPS).toFixed(1)} s)`);
    for (let i = 0; i < n; i++) {
      const clip = await page.evaluate(`__stage.step(${1 / FPS})`);
      if (stills && i % 8 !== 0) continue;
      fs.writeFileSync(path.join(frames, String(i).padStart(4, '0') + '.png'), await page.capture(clip));
    }
  } finally {
    await page.close();
  }
  if (stills) {
    console.log(`${name}: stills in ${frames}`);
    return;
  }
  const input = ['-framerate', String(FPS), '-i', path.join(frames, '%04d.png')];
  encodeMp4(input, path.join(cache, name + '.mp4'));
  const size = encodeGif(input, out);
  console.log(`${name}: ${out} ${(size / 1e6).toFixed(2)} MB (preview MP4 in ${cache})`);
}

module.exports = { renderGif };
