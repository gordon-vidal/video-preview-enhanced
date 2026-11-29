'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('../lib');
const { check, generated, seek } = require('../thin-actions');

const file = generated('s_h264.mp4');
const settings = { 'videoPreviewEnhanced.advancedMode': true };

async function directory(h, key, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-thin-export-'));
  try {
    await h.hook({ env: { [key]: dir } });
    await run(dir);
  } finally {
    await h.hook({ env: { [key]: null } });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function mark(P, end) {
  P.key('a');
  await seek(P, end);
  P.key('b');
  await P.waitState((s) => s.abRange?.b > s.abRange?.a, { what: 'A?B range' });
}

async function exported(vs, P, total) {
  return lib.waitProbe(() => lib.hostState(vs, P.name),
    (s) => s.viewers.some((v) => v.exported?.done === total && v.exported?.total === total), 'PNG export complete');
}

module.exports = [
  check('ab-png', file, async (P, vs, h) => directory(h, 'VPE_EXPORT_DIR', async (dir) => {
    await mark(P, 4);
    vs.send({ command: 'videoPreviewEnhanced.exportRange' });
    await exported(vs, P, 5);
    assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith('.png')).length, 5);
  }), { settings }),
  check('save-frame', file, async (P, _, h) => directory(h, 'VPE_SAVE_DIR', async (dir) => {
    P.key('s');
    const files = await lib.waitProbe(() => fs.readdirSync(dir), (names) =>
      names.some((name) => name.endsWith('.png')), 'saved PNG');
    assert.equal(files.length, 1);
  }), { settings }),
  check('lossless-clip', file, async (P, vs, h) => directory(h, 'VPE_CLIP_EXPORT_DIR', async (dir) => {
    await h.hook({ env: { VPE_CLIP_EXPORT_CONFIRM: '1' } });
    await mark(P, 15);
    vs.send({ command: 'videoPreviewEnhanced.exportVideoRange' });
    try {
      await lib.waitProbe(() => fs.readdirSync(dir), (files) => files.some((f) => f.endsWith('.mp4')),
        'clip export completes');
    } finally { await h.hook({ env: { VPE_CLIP_EXPORT_CONFIRM: null } }); }
  }), { settings, ffmpeg: true }),
  check('hidden-export', generated('long_20s.mp4'), async (P, vs, h) => directory(h, 'VPE_EXPORT_DIR', async () => {
    const total = 90;
    await mark(P, total - 1);
    vs.send({ command: 'videoPreviewEnhanced.exportRange' });
    await lib.waitProbe(() => lib.hostState(vs, P.name), (s) => s.viewers[0]?.exported?.done > 0,
      'export starts', 12000);
    await h.openClip(vs, generated('rotated.mp4')());
    const hidden = await lib.waitProbe(() => lib.hostState(vs, P.name), (s) => s.viewers[0]?.exportPaused,
      'export pauses while the player is hidden', 12000);
    assert.ok(hidden.viewers[0].exported.done < total);
    vs.send({ command: 'workbench.action.closeActiveEditor' });
    await exported(vs, P, total);
  }), { settings }),
];
