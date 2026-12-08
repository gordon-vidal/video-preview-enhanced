'use strict';
const fs = require('fs');
const path = require('path');
const { Recorder } = require('./recorder');
const { ensureMedia, CACHE, ROOT } = require('./assets');
const { encodeGif, encodeMp4, resample, contactSheet } = require('./encode');

const OUT = path.join(ROOT, 'media', 'marketing');
const PREVIEW = path.join(__dirname, '..', 'out');
const FPS = 10;

/**
 * Records a timeline against the real player and encodes the README GIF.
 * @param {{ name: string, stage: object, run: (r: Recorder) => Promise<unknown>, file: (m: any) => string, settings?: object, env?: object }} tl
 * @param {{ stills?: boolean }} [o]
 */
async function renderGif(tl, { stills = false } = {}) {
  const media = ensureMedia();
  fs.mkdirSync(PREVIEW, { recursive: true });
  const r = await Recorder.open({ file: tl.file(media), settings: tl.settings, env: tl.env, stage: tl.stage });
  r.out = CACHE;
  try {
    await tl.run(r);
    if (r.problems.length) console.warn(tl.name + ': page errors:', r.problems.slice(0, 3));
  } finally {
    await r.close();
  }
  const n = r.frames.length;
  const seconds = r.frames[n - 1].t / 1000;
  console.log(`${tl.name}: ${n} frames over ${seconds.toFixed(1)} s (${(n / seconds).toFixed(1)} fps captured)`);
  const list = path.join(CACHE, tl.name + '-frames.txt');
  resample(r.frames, FPS, list);
  const input = ['-f', 'concat', '-safe', '0', '-i', list];
  encodeMp4(input, path.join(PREVIEW, tl.name + '.mp4'));
  contactSheet(path.join(PREVIEW, tl.name + '.mp4'), path.join(PREVIEW, tl.name + '-sheet.png'), seconds);
  if (stills) return;
  const out = path.join(OUT, tl.out || tl.name + '.gif');
  const size = encodeGif(input, out, { fps: FPS, width: tl.width || 720, colors: tl.colors || 128, lossy: tl.lossy ?? 160 });
  console.log(`${tl.name}: ${out} ${(size / 1e6).toFixed(2)} MB`);
}

module.exports = { renderGif, OUT, PREVIEW };
