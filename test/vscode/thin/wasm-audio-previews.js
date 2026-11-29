'use strict';
const assert = require('node:assert/strict');
const { clickWebview } = require('../trusted-input');
const { check, media, generated, seek, decode, withMjpegFrames } = require('../thin-actions');

module.exports = [
  ...[['hevc-4k', 'hevc_10_2160p.mp4'], ['vp9-4k', 'vp9_2160p.webm']].map(([name, file]) =>
    check(name, media(file), async (P) => {
      await decode(P, 'soft');
      await seek(P, 18);
    })),
  check('mjpeg-step', generated('s_mjpeg.avi'), async (P) => {
    const before = await P.state();
    P.step(1);
    await P.waitState((s) => s.frame === before.frame + 1, { what: 'MJPEG step' });
  }),
  check('frame-player-step', null, async (_, vs, h) => withMjpegFrames(vs, h, async (P) => {
    const before = await P.state();
    P.step(1);
    await P.waitState((s) => s.frame === before.frame + 1, { what: 'frame-player step' });
  })),
  check('audio-only', generated('fmt/audio_only.mkv'), async (P) => {
    P.play();
    await P.waitState((s) => s.t > 0.3 && s.vmode === 'none' && s.audioChunks > 0, { what: 'audio-only playback' });
  }, { fixture: { until: (s) => s.fps > 0 || s.amode === 'soft' } }),
  check('audio-clock', generated('s_h264.mp4'), async (P, vs) => {
    const [x, y, w, h] = P.first.canvasRect;
    await clickWebview(vs, x + w / 2, y + h / 2);
    const start = await P.waitState((s) => s.playing && s.audioClock?.master, { what: 'Web Audio is the master clock' });
    const next = await P.waitState((s) => s.audioClock?.contextTime > start.audioClock.contextTime + 0.3,
      { what: 'Web Audio clock advances' });
    assert.equal(next.audioClock.master, true);
    const audioElapsed = next.audioClock.contextTime - start.audioClock.contextTime;
    assert.ok(Math.abs(next.t - start.t - audioElapsed) < 0.5);
  }),
  check('truncated-mp4', generated('trunc_moov.mp4'), async (P) => {
    assert.equal(P.first.message, 'This file could not be opened.');
  }),
  check('seek-bar-preview', generated('thin_preview.mpg'), async (P) => {
    const filled = await P.waitState((s) => s.strip?.pass?.state === 'done:complete' && s.strip.bar === s.strip.n,
      { what: 'WASM preview worker fills the seek bar', timeout: 40000 });
    assert.ok(filled.strip.pass.requests > 0);
    const [x, y, w, h] = filled.seekRect;
    P.dom('mousemove', x + w * 0.55, y + h / 2);
    await P.waitState((s) => s.strip?.shown && !s.thumb.hidden && s.thumb.w > 0,
      { what: 'WASM preview worker and hover thumbnail' });
  }),
];
