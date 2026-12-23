'use strict';
// node test/run.js unit --grep compare_prepare_test: the Compare command probes its videos side by side, keeps the
// selection's order although the last one answers first, and opens without a video it cannot read.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { load } = require('./mock_vscode');
const ff = require('../../src/ffmpeg');
const hardware = require('../../src/hardware');

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-compare-prepare-'));
  const [a, b, c] = ['a.mp4', 'b.mp4', 'c.mp4'].map((n) => {
    const file = path.join(dir, n);
    fs.writeFileSync(file, Buffer.from([0, 0, 0, 0]));
    return file;
  });
  const missing = path.join(dir, 'missing.mp4');
  const saved = { locate: ff.locateTools, probe: ff.probe, detect: hardware.detect };
  ff.locateTools = async () => ({ ffmpeg: 'fake-ffmpeg', ffprobe: 'fake-ffprobe', version: 'fake 1', gpuFilters: new Set() });
  hardware.detect = async () => ({ os: process.platform, arch: process.arch, gpus: [], nvidiaDriver: null, vaapi: false });
  // Every probe waits for the test: one clip prepared after the other would never bring the third one here.
  const waiting = [];
  let allArrived;
  const arrived = new Promise((resolve) => { allArrived = resolve; });
  ff.probe = (_tools, file) => new Promise((resolve) => {
    waiting.push({ file, answer: () => resolve({ duration: 1, video: null, audio: null }) });
    if (waiting.length === 3) allArrived(true);
  });
  const lines = [];
  let h = null;
  try {
    h = load({
      settings: { 'videoPreviewEnhanced.decoder': 'ffmpeg', 'videoPreviewEnhanced.transcode': 'off' },
      setup: (vscode) => {
        vscode.window.createOutputChannel = () => ({ appendLine: (l) => lines.push(l), show() {}, dispose() {} });
      },
    });
    const panels = h.autoPanels();
    const opened = h.vscode._commands['videoPreviewEnhanced.compare'](null, [a, b, missing, c].map(h.vscode.Uri.file));
    let overlapped = false;
    process.once('beforeExit', () => {
      if (!overlapped) {
        console.error(`FAIL: only ${waiting.length} of 3 clips were being prepared at once`);
        process.exitCode = 1;
      }
    });
    overlapped = await arrived;
    for (const probe of [...waiting].reverse()) probe.answer();
    const viewer = await opened;
    assert.deepStrictEqual(viewer.session.clips.map((clip) => clip.label), ['a.mp4', 'b.mp4', 'c.mp4']);
    assert.strictEqual(panels[0].title, 'a.mp4 · b.mp4 · c.mp4');
    assert.strictEqual(lines.filter((l) => l.includes('compare: cannot open missing.mp4:')).length, 1, lines.join('\n'));
    finish('compare prepare: concurrent, in order, without the unreadable video');
  } finally {
    Object.assign(ff, { locateTools: saved.locate, probe: saved.probe });
    hardware.detect = saved.detect;
    if (h) h.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
