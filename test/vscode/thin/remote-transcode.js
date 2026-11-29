'use strict';
const assert = require('node:assert/strict');
const lib = require('../lib');
const { check, media, generated, seek, advance, tile } = require('../thin-actions');

const remote = {
  ffmpeg: true,
  env: { VPE_RS_ENCODER: 'libx264' },
  settings: { 'videoPreviewEnhanced.remoteStream': 'on', 'videoPreviewEnhanced.sizeFramesToView': false },
};
const file = media('hevc_8_1080p.mp4');

module.exports = [
  check('play-seek', file, async (P, vs) => {
    const state = await advance(P);
    assert.equal(state.vmode, 'webcodecs');
    assert.equal((await tile(vs, P)).decision, 'stream');
    P.pause();
    await seek(P, 15);
  }, remote),
  check('size-to-picture', media('hevc_10_2160p.mp4'), async (P, vs) => {
    P.act({ action: 'stageSize', w: 1920, h: 1080 });
    await P.waitState((s) => s.canvas[1] === 1080, { what: '1080p stream' });
    await seek(P, 36);
    P.act({ action: 'stageSize', w: 640, h: 360 });
    await lib.waitProbe(() => tile(vs, P), (s) => s?.pendingRestart && s.stream?.targetSize?.[1] === 540,
      '540p resize is queued until a seek');
    assert.equal((await P.state()).canvas[1], 1080);
    await seek(P, 12);
    await P.waitState((s) => s.canvas[1] === 540, { what: '540p stream after seek' });
  }, {
    ...remote,
    settings: {
      ...remote.settings, 'videoPreviewEnhanced.sizeFramesToView': true,
      'videoPreviewEnhanced.liveTranscodeCacheMB': 0,
    },
  }),
  check('hdr-host-tone-map', media('hevc_10_pq_2160p.mp4'), async (P, vs) => {
    assert.equal((await P.state()).vmode, 'webcodecs');
    assert.equal((await tile(vs, P)).decision, 'stream');
    assert.ok((await tile(vs, P)).tonemap, 'host HDR tone mapper delivered a frame');
  }, remote),
  check('slow-link-first-picture', file, async (P, vs) => {
    assert.equal((await P.state()).vmode, 'webcodecs');
    assert.ok((await lib.hostState(vs, P.name)).link?.downBytes > 0);
  }, { ...remote, env: { ...remote.env, VPE_SIMULATE_LINK: 'mbps=1,rtt=150,jitter=30', VPE_SIMULATE_REMOTE: 'ssh-remote' } }),
  check('compare-transcode', null, async (_, vs, h) => {
    vs.send({ compareFiles: [generated('s_h264.mp4')(), file(h)] });
    await lib.waitProbe(() => lib.hostState(vs), (s) => s.viewers.some((v) =>
      v.tiles.length === 2 && v.tiles.some((t) => t.decision === 'stream')), 'transcoded compare tile');
    await lib.waitProbe(() => lib.compareState(vs), (s) => s?.tiles.every((t) => t.frame !== null), 'compare pictures');
  }, remote),
  check('ffmpeg-exit', generated('thin_remote_exit.mkv'), async (P, vs) => {
    await advance(P);
    await lib.waitProbe(() => tile(vs, P), (s) => s?.ffmpegProcesses > 0, 'active live encoder');
    P.act({ action: 'remoteStreamKill' });
    await P.waitState((s) => s.firstShown && s.vmode === 'soft', { what: 'fallback to the built-in decoder' });
  }, remote),
  check('exact-grab', media('hevc_10_2160p.mp4'), async (P) => {
    await seek(P, 15);
    P.key('x');
    const state = await P.waitState((s) => s.playback?.exactSize?.[1] === 2160,
      { what: 'pixel inspector gets the original-size frame' });
    assert.equal(state.vmode, 'webcodecs');
    assert.equal(state.frame, 15);
  }, { ...remote, settings: { ...remote.settings, 'videoPreviewEnhanced.advancedMode': true } }),
];
