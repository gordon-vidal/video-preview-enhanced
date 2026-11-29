'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const lib = require('../lib');
const { check, generated, withMjpegFrames } = require('../thin-actions');

const advanced = { settings: { 'videoPreviewEnhanced.advancedMode': true } };
const bars = generated('bars75_709.mp4');
async function waveform(P) {
  P.key('w');
  const out = await lib.waitProbe(() => P.ask('scopesDump'), (s) => s.wave, 'waveform sample');
  assert.equal(out.mode, 'waveform');
  return out;
}

module.exports = [
  ...[['709', 709], ['untagged', 601]].map(([kind, matrix]) =>
    check(`matrix-${matrix}`, generated(`bars75_sd_${kind}.mp4`), async (P, _, h) => {
      const pts = [[40, 90], [360, 90], [600, 90]];
      const reference = spawnSync(h.ffmpeg, ['-v', 'error', '-i', P.file, '-frames:v', '1',
        '-vf', `scale=in_color_matrix=bt${matrix},format=rgb24`, '-f', 'rawvideo', '-'],
      { windowsHide: true }).stdout;
      assert.equal(reference.length, 640 * 360 * 3);
      const { rgb } = await P.ask('pixels', { pts });
      for (const [[x, y], pixel] of pts.map((pt, i) => [pt, rgb[i]])) {
        const offset = (y * 640 + x) * 3;
        assert.ok(pixel.every((value, i) => Math.abs(value - reference[offset + i]) <= 6),
          `pixel ${x},${y}: ${pixel} vs ${[...reference.subarray(offset, offset + 3)]}`);
      }
      assert.equal((await waveform(P)).matrix, matrix);
    }, advanced)),
  check('gpu-waveform', bars, async (P) => {
    const out = await waveform(P);
    [235, 168, 145, 133, 63, 51, 28, 16].forEach((code, i) =>
      assert.ok(Math.abs(out.wave[i][0] - code) <= 5, JSON.stringify(out.wave[i])));
  }, advanced),
  check('frame-player-scopes', null, async (_, vs, h) => withMjpegFrames(vs, h, async (P) => {
    const out = await waveform(P);
    assert.equal(out.waveN, out.w * out.h);
    assert.ok(out.w > 0);
  }), advanced),
  check('rotation', generated('rotated.mp4'), async (P) => {
    const [, , w, h] = P.first.video;
    assert.ok(h > w, JSON.stringify(P.first.video));
  }),
  check('hdr-tone-map', () => path.join(lib.media.hdr(['hevc10_pq.mp4']), 'hevc10_pq.mp4'), async (P, _, h) => {
    const [width, height] = P.first.canvas;
    const pts = [120, 360, 600].map((x) => [x, 540]);
    const ref = spawnSync(h.ffmpeg, ['-v', 'error', '-i', P.file, '-frames:v', '1',
      '-vf', 'zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,format=gbrpf32le',
      '-f', 'rawvideo', '-'], { maxBuffer: 32 * 1024 ** 2, windowsHide: true });
    assert.equal(ref.status, 0, ref.stderr.toString());
    assert.equal(ref.stdout.length, width * height * 12);
    const { rgb } = await P.ask('pixels', { pts });
    // The 5, 20 and 50 nit grey patches are below the tone-mapping knee.
    pts.forEach(([x, y], i) => {
      const linear = ref.stdout.readFloatLE((y * width + x) * 4);
      const expected = Math.round(255 * Math.max(0, linear) ** (1 / 2.4));
      assert.ok(rgb[i].every((channel) => Math.abs(channel - expected) <= 6),
        `patch ${i}: ${rgb[i]} vs ${expected}`);
    });
  }),
];
