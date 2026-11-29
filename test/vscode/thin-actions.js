'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const lib = require('./lib');

const media = (file) => (h) => path.join(h.MEDIA, file);
const generated = (file) => () => lib.clip(file);

function check(name, clip, run, options = {}) {
  const { fixture, ...metadata } = options;
  return { ...metadata, name, fixture: { clip, ...fixture }, run };
}

async function seek(P, frame) {
  const before = await P.state();
  await P.waitState((s) => !s.playing, { what: 'paused before seek' });
  P.seek((frame + 0.1) / before.fps);
  return P.waitState((s) => s.frame === frame && s.playback?.shownFrame === frame && s.shownCount > before.shownCount && !s.playing,
    { what: `paused frame ${frame}` });
}

async function advance(P, predicate = () => true) {
  const before = await P.state();
  P.play();
  return P.waitState((s) => s.t > before.t + 0.15 && predicate(s), { what: 'playback advances' });
}

async function decode(P, mode) {
  const s = await P.waitFirstFrame();
  assert.equal(s.vmode, mode);
  return s;
}

async function tile(vs, P) {
  const { viewers } = await lib.hostState(vs, P.name);
  return viewers[0]?.tiles[0];
}

async function withMjpegFrames(vs, h, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-thin-sequence-'));
  try {
    const result = spawnSync(h.ffmpeg, ['-v', 'error', '-i', lib.clip('s_mjpeg.avi'), '-map', '0:v:0',
      '-frames:v', '4', '-c:v', 'copy', path.join(dir, 'frame_%04d.jpg')], {
      encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    vs.send({ command: 'videoPreviewEnhanced.playSequence', arg: dir });
    const P = new lib.Player(vs, h, path.join(dir, 'frame_####.jpg'));
    await lib.waitOpen(P, { until: (s) => !s.engine && s.frame >= 0 && s.canvas[0] > 0 });
    await run(P);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = { check, media, generated, seek, advance, decode, tile, withMjpegFrames };
