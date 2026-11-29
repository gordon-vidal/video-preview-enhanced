'use strict';
const assert = require('node:assert/strict');
const lib = require('../lib');
const { check, media, generated, advance, tile } = require('../thin-actions');

const file = media('hevc_10_2160p.mp4');
const native = { ffmpeg: true, settings: { 'videoPreviewEnhanced.decoder': 'ffmpeg' } };

module.exports = [
  ...[['http', 'http'], ['ws', 'ws'], ['fail', 'message']].map(([mode, transport]) =>
    check(`transport-${transport}`, file, async (P, vs) => {
      await advance(P);
      const state = await tile(vs, P);
      assert.equal(state.decision, 'native');
      assert.equal(state.transport, transport);
    }, { ...native, env: { VPE_NATIVE_TRANSPORT: mode } })),
  check('resize', file, async (P, vs) => {
    const before = await tile(vs, P);
    P.act({ action: 'stageSize', w: 3840, h: 2160 });
    await lib.waitProbe(() => tile(vs, P), (s) => s?.size?.[0] > before.size[0] && !s.pendingRestart,
      'native frames grow');
  }, native),
  check('hidden-stops-ffmpeg', file, async (P, vs, h) => {
    await advance(P);
    await lib.waitProbe(() => tile(vs, P), (s) => s?.ffmpegProcesses > 0, 'native process running');
    await h.openClip(vs, generated('s_h264.mp4')());
    await lib.waitProbe(() => tile(vs, P), (s) => s?.ffmpegProcesses === 0, 'hidden decoder stops');
  }, native),
  check('ten-bit', media('hevc_10_pq_2160p.mp4'), async (P) => {
    await P.waitState((s) => s.playback?.nativeDepth === 10, { what: '10-bit native frame' });
  }, { ...native, env: { VPE_HDR_FORCE: '1' } }),
  check('wheel-notch', generated('step4k_hevc10.mp4'), async (P) => {
    const [x, y, w, h] = P.first.canvasRect;
    const frame = P.first.frame;
    P.dom('wheel', x + w / 2, y + h / 2, { deltaY: 100 });
    await P.waitState((s) => s.frame === frame + 1, { what: 'next frame after wheel notch' });
  }, native),
];
