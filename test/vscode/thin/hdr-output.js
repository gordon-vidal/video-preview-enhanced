'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const lib = require('../lib');
const { check, generated } = require('../thin-actions');

const forced = { env: { VPE_HDR_FORCE: '1' } };
const pattern = (kind) => () => {
  const file = `hevc10_${kind}.mp4`;
  return path.join(lib.media.hdr([file]), file);
};

async function pixels(P) {
  const [w, h] = P.first.canvas;
  return P.ask('hdrpixels', { pts: [[Math.round(w * 0.8125), Math.round(h * 0.5)]] });
}

module.exports = [
  check('display-probe', generated('s_h264.mp4'), async (P) => {
    const result = await P.ask('hdrcaps');
    assert.equal(typeof result.displayHdr, 'boolean');
  }),
  ...['pq', 'hlg'].map((kind) => check(kind, pattern(kind), async (P) => {
    const result = await lib.waitProbe(() => pixels(P), (s) => s.state?.frames > 0, 'HDR pixels');
    assert.ok(result.state.on);
    assert.ok(result.out[0].every((value) => value > 1.9 && value < 2.1), JSON.stringify(result.out));
  }, forced)),
  ...[false, true].map((ffmpeg) => check(ffmpeg ? 'native-presents' : 'builtin-presents',
    pattern('pq'), async (P) => {
      const before = await lib.waitProbe(() => pixels(P), (s) => s.state?.frames > 0, 'HDR first frame');
      P.play();
      await lib.waitProbe(() => pixels(P), (s) => s.state?.frames > before.state.frames + 1, 'HDR playback');
    }, { ...forced, ffmpeg })),
];
