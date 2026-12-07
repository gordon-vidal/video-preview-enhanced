'use strict';
const assert = require('node:assert/strict');
const { check, media, generated, seek, advance, decode } = require('../thin-actions');

const h264 = generated('s_h264.mp4');
const openAndPlay = (name, clip, seeks = false, options) => check(name, clip, async (P) => {
  await decode(P, 'webcodecs');
  await advance(P, (s) => s.firstShown);
  if (seeks) {
    P.pause();
    await seek(P, 12);
    await seek(P, 5);
  }
}, options);

module.exports = [
  check('wcprobe', h264, async (P) => {
    const caps = await P.ask('wcprobe');
    for (const where of [caps.page, caps.worker]) {
      assert.ok(where.h264.includes('Y') && where.vp8.includes('Y'), JSON.stringify(where));
    }
  }),
  ...['avi', 'm2ts', 'mkv', 'mov', 'flv'].map((ext) =>
    openAndPlay(ext, media(`containers/h264_aac.${ext}`), true)),
  openAndPlay('mp4', h264, true),
  openAndPlay('ts', generated('thin_h264_ac3.ts'), true, {
    settings: { 'workbench.editorAssociations': { '*.ts': 'videoPreviewEnhanced.playerOptional' } },
  }),
  openAndPlay('mts', generated('fmt/h264_ac3.mts'), true),
  ...['h264_vfr.mkv', 'h264_noaudio.mp4', 'h264_ac3_51.mkv', 'vp8_vorbis.webm'].map((file) =>
    openAndPlay(file.split('.')[0].replaceAll('_', '-'), generated(`fmt/${file}`))),
  check('step-exact', h264, async (P) => {
    await decode(P, 'webcodecs');
    const before = await seek(P, 30);
    P.step(-1);
    await P.waitState((s) => s.frame === 29 && s.playback?.shownFrame === 29
      && s.shownCount > before.shownCount && !s.playing, { what: 'previous frame displayed' });
  }),
  check('edges', h264, async (P) => {
    P.key('End');
    await P.waitState((s) => s.frame === s.n - 1, { what: 'last frame' });
    P.key('Home');
    await P.waitState((s) => s.frame === 0, { what: 'first frame' });
  }),
  check('vp8-end-flush', generated('vp8_2s.webm'), async (P) => {
    P.play();
    await P.waitState((s) => s.eof && s.frame === s.n - 1, { what: 'VP8 last frame at EOF' });
  }),
  check('open-gop-fallback', generated('s_h264_opengop.mkv'), async (P) => {
    const first = await decode(P, 'webcodecs');
    P.play();
    await P.waitState((s) => s.frame >= 60, { what: 'past the open-GOP seek target' });
    P.pause();
    await P.waitState((s) => !s.playing, { what: 'paused before backward seek' });
    // The whole 4 s clip is in RAM (one read at open, spilled to YUV): force the seek to the decoder, whose
    // keyframe at 30 is a non-IDR I-frame.
    P.seek(45.5 / first.fps, { force: true });
    await P.waitState((s) => s.vmode === 'soft' && s.frame === 45, { what: 'software fallback lands on frame 45' });
  }),
  check('damaged-picture', generated('damaged_h264.mkv'), async (P) => {
    P.play();
    await P.waitState((s) => s.frame > 80, { what: 'pictures after damaged frame 75' });
  }),
];
