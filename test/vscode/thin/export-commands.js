'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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
  return P.waitState((s) => s.abRange?.b > s.abRange?.a, { what: 'A?B range' });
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
    const { abRange, fps } = await mark(P, 15);
    vs.send({ command: 'videoPreviewEnhanced.exportVideoRange' });
    try {
      const done = await lib.waitProbe(() => lib.hostState(vs, P.name),
        (s) => s.viewers[0]?.clipExported != null, 'clip export completes');
      assert.equal(done.viewers[0].clipExported, 1);
      const files = fs.readdirSync(dir).filter((name) => name.endsWith('.mp4'));
      assert.equal(files.length, 1);
      const ffprobe = path.join(path.dirname(h.ffmpeg), 'ffprobe.exe');
      const result = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
        '-count_frames', '-show_streams', '-of', 'json', path.join(dir, files[0])], { windowsHide: true }));
      const [video] = result.streams;
      assert.equal(video.codec_name, 'h264');
      assert.equal(Number(video.nb_read_frames), 16);
      assert.ok(Math.abs(Number(video.duration) - (abRange.b - abRange.a + 1 / fps)) <= 1 / fps);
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
    const paused = hidden.viewers[0];
    assert.ok(paused.exported.done < total);
    const stillHidden = await lib.waitProbe(() => lib.hostState(vs, P.name),
      (s) => s.viewers[0]?.exportPaused && s.viewers[0].exportWaits > paused.exportWaits, 'another hidden wait');
    assert.deepEqual(stillHidden.viewers[0].exported, paused.exported);
    vs.send({ command: 'workbench.action.closeActiveEditor' });
    await exported(vs, P, total);
  }), { settings }),
];
