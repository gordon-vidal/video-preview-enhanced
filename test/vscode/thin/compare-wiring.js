'use strict';
const assert = require('node:assert/strict');
const lib = require('../lib');
const { check, generated, media } = require('../thin-actions');

const a = generated('s_h264.mp4');
const b = media('hevc_8_1080p.mp4');
const at = (vs, predicate, what) => lib.waitProbe(() => lib.compareState(vs),
  (state) => state && predicate(state), what);

module.exports = [
  check('compare-with', a, async (P, vs, h) => {
    vs.send({ name: P.name, compareWith: [b(h)] });
    await at(vs, (s) => s.tiles.length === 2 && s.tiles.every((t) => t.frame !== null), 'compare pair');
    vs.send({ compare: true, action: 'leave', tile: 0 });
    await P.waitFirstFrame();
  }),
  check('compare-link', null, async (_, vs, h) => {
    const files = ['h264_aac_anim_1080p.mp4', 'vp9_opus_anim_1080p.webm']
      .map((file) => encodeURIComponent(media(file)(h)));
    vs.send({ openLink: `vscode://gordon-vidal.video-preview-enhanced/compare?frame=16&mode=split&file=${files[0]}&file=${files[1]}` });
    await at(vs, (s) => s.synced && s.tiles.length === 2 && s.tiles.every((t) => t.frame === 16), 'linked frame');
  }),
  check('explorer-capture', a, async (P, vs, h) => {
    vs.send({ compareFiles: [P.file, b(h)] });
    await at(vs, (s) => s.tiles.length === 2, 'compare pair before Explorer capture');
    vs.send({ command: 'videoPreviewEnhanced.addFromExplorer' });
    vs.send({ openFile: media('vp9_opus_anim_1080p.webm')(h), preview: true, preserveFocus: false });
    await at(vs, (s) => s.tiles.length === 3, 'Explorer preview joins Compare');
    vs.send({ openWithBurst: [media('hevc_10_1080p.mp4')(h), media('h264_8_1080p.mp4')(h)] });
    await at(vs, (s) => s.tiles.length === 5, 'Explorer burst added both tiles');
  }, { settings: { 'videoPreviewEnhanced.compare.maxVideos': 8 } }),
  check('mixed-decoder-grid', null, async (_, vs, h) => {
    vs.send({ compareFiles: [a(), b(h), media('vp9_opus_anim_1080p.webm')(h), generated('s_mjpeg.avi')()] });
    const ready = await at(vs, (s) => s.tiles.length === 4 && s.tiles.every((t) => t.frame !== null), 'four pictures');
    assert.ok(new Set(ready.tiles.map((t) => t.decision)).size > 1);
    vs.send({ compare: true, action: 'play' });
    await at(vs, (s) => s.tiles.every((t, i) => t.frame > ready.tiles[i].frame), 'four tiles advance');
  }),
  check('shared-renderer', null, async (_, vs, h) => {
    const gpu = generated('multiview_h264.mp4')();
    const soft = generated('s_vp9.webm')();
    vs.send({ compareFiles: Array.from({ length: 9 }, (_, i) => i % 3 === 2 ? soft : gpu) });
    const state = await at(vs, (s) => s.tiles.length === 9 && s.tiles.every((t) => t.frame !== null), 'nine pictures');
    assert.ok(state.contexts < 9, JSON.stringify(state));
  }, { settings: { 'videoPreviewEnhanced.compare.maxVideos': 16 } }),
  check('cell-overlays', null, async (_, vs, h) => {
    vs.send({ compareFiles: [a(), b(h)] });
    await at(vs, (s) => s.tiles.length === 2 && s.tiles.every((t) => t.frame !== null), 'compare pictures');
    vs.send({ compare: true, action: 'stageSize', w: 400, h: 240 });
    vs.send({ compare: true, action: 'syncMode', on: true });
    const { cells } = await lib.waitProbe(() => lib.probe(vs, { compare: true, action: 'ui' }, 'compare ui'),
      (s) => s.stage[2] === 400 && s.syncMode, 'compact synced layout');
    const videoCells = cells.filter((cell) => cell.tile !== 'add');
    assert.deepEqual(videoCells.map((cell) => String(cell.tile)).sort(), ['0', '1']);
    for (const { rect, pillRects, nudgeRects, tile } of videoCells) {
      const [x, y, w, h] = rect;
      for (const bounds of [pillRects[0], nudgeRects[0]]) {
        assert.ok(bounds, `tile ${tile} has no overlay`);
        const [left, top, width, height] = bounds;
        assert.ok(width > 0 && height > 0 && left >= x && top >= y && left + width <= x + w && top + height <= y + h,
          `tile ${tile}: overlay ${bounds} outside ${rect}`);
      }
    }
  }),
];
