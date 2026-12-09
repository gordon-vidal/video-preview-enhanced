'use strict';
// node test/run.js unit --grep notices_extension: the NoticeCoordinator wired into src/extension.js (ADR 0009), with
// the mock vscode, a real ffmpeg (on PATH, or VPE_FFMPEG) and the coordinator's clock run fast (VPE_NOTICE_SPEED):
// the NVENC driver notice from a Live transcode start (a warning, stored when shown, once per ffmpeg and driver), a
// driver notice queued behind the setup list that expires once the setup changed ffmpeg, an archive picked in the setup
// whose earlier unpacked copies go only after the new path is saved, and an error toast the setup awaits that parks in the notification centre: the setup's hold then ends after the showing budget.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ff = require('../../src/ffmpeg');
const setup = require('../../src/setup');
const hardware = require('../../src/hardware');
const localff = require('../../src/localff');
const transcodeProbe = require('../../src/transcode_probe');
const { DRIVER_NOTICE_KEY } = require('../../src/notices/driver-notice');
const { SET_UP } = require('../../src/notices/ffmpeg-prompt');
const { load } = require('./mock_vscode');

const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
const facts = { requiredApi: '13.1', foundApi: '13.0', minDriver: '610.00' };
const SPEED = 1000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, pred, ms = 15000) => {
  for (const t0 = Date.now(); !pred();) {
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${what}`);
    await wait(10);
  }
};
const isDriver = (a) => /^GPU video encoding \(NVENC\) isn't available/.test(a[0]);

function start(settings) {
  const logPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-notices-')), 'log.txt');
  const h = load({ settings, env: { VPE_LOG: logPath, VPE_NOTICE_SPEED: String(SPEED) } });
  const shown = { info: [], warning: [], error: [] };
  const answers = { info: () => undefined, warning: () => undefined, error: () => undefined };
  for (const kind of ['info', 'warning', 'error']) {
    const method = { info: 'showInformationMessage', warning: 'showWarningMessage', error: 'showErrorMessage' }[kind];
    h.vscode.window[method] = (...a) => { shown[kind].push(a); return Promise.resolve(answers[kind](a)); };
  }
  h.vscode.window.withProgress = (_o, fn) => fn({ report() {} }, { onCancellationRequested() {} });
  return { h, shown, answers, logPath };
}

async function openVideo(h) {
  const s = h.open(clip);
  await s.send({ type: 'ready' });
  await s.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
  return s;
}

(async () => {
  const tools = await ff.locateTools(process.env.VPE_FFMPEG || '', '');
  if (!tools) { console.log('SKIP no ffmpeg (VPE_FFMPEG or PATH)'); finish('notices through the extension: skipped'); return; }
  const orig = { choose: setup.chooseBuild, detect: hardware.detect, resolve: localff.resolveLocal, prune: localff.pruneUnpacked, encoder: transcodeProbe.encoderFor };
  setup.chooseBuild = async () => null;
  hardware.detect = async () => ({ os: process.platform, arch: process.arch, gpus: [], nvidiaDriver: '581.15', vaapi: false, status: 'detected' });
  transcodeProbe.encoderFor = async () => ({ encoder: 'libx264', hw: false, cpu: 'libx264', tried: [], driverNotice: facts });
  const streaming = { 'videoPreviewEnhanced.ffmpegPath': tools.ffmpeg, 'videoPreviewEnhanced.transcode': 'always' };
  try {
    {
      // A Live transcode start that found NVENC needing a newer driver: one warning, stored when it shows.
      const x = start({ ...streaming });
      const s = await openVideo(x.h);
      await until('the driver notice', () => x.shown.warning.some(isDriver));
      const notice = x.shown.warning.find(isDriver);
      assert.match(notice[0], /this ffmpeg needs NVIDIA driver 610 or newer, and this computer has 581\.15\./);
      assert.deepStrictEqual(notice.slice(1), ['Set up matching ffmpeg', 'Update NVIDIA driver', 'Keep CPU encoding']);
      assert.strictEqual(x.shown.info.filter(isDriver).length, 0, 'a warning, not an info');
      const seen = x.h.context.globalState.get(DRIVER_NOTICE_KEY);
      assert.deepStrictEqual(Object.keys(seen || {}), [`${tools.ffmpeg}|${tools.version}|581.15`], 'stored when shown');
      const s2 = await openVideo(x.h);
      await wait(300);
      assert.strictEqual(x.shown.warning.filter(isDriver).length, 1, 'once per ffmpeg and driver');
      s.panel.dispose(); s2.panel.dispose(); x.h.dispose();
    }
    {
      // Queued behind the setup list; the user picks another ffmpeg there: the notice about the old one expires.
      const settings = { ...streaming };
      const x = start(settings);
      let pickFile;
      x.h.vscode.window.showQuickPick = (items) => new Promise((resolve) => { pickFile = () => resolve(items.find((i) => i.id === 'pickFile')); });
      x.h.vscode.window.showOpenDialog = async () => [x.h.vscode.Uri.file(path.join(os.tmpdir(), 'other-ffmpeg'))];
      const gone = path.join(__dirname, 'no-such-ffmpeg.exe');
      localff.resolveLocal = async () => { settings['videoPreviewEnhanced.ffmpegPath'] = gone; return { ffmpeg: gone, ffprobe: '', version: 'ffmpeg version 0' }; };
      const setupDone = x.h.vscode._commands['videoPreviewEnhanced.setupFfmpeg']();
      await until('the setup list', () => pickFile);
      const s = await openVideo(x.h);
      await until('the transcode start asked for the notice', () => /\[live transcode\]|decoder: remote stream/.test(fs.readFileSync(x.logPath, 'utf8')));
      await wait(200);
      assert.strictEqual(x.shown.warning.filter(isDriver).length, 0, 'waits while the setup list is up');
      pickFile();
      await setupDone;
      await wait(300);
      assert.strictEqual(x.shown.warning.filter(isDriver).length, 0, 'ffmpeg changed: the notice expired');
      assert.strictEqual(x.h.context.globalState.get(DRIVER_NOTICE_KEY), undefined, 'nothing stored');
      s.panel.dispose(); x.h.dispose();
    }
    {
      // An archive picked in the setup: earlier unpacked copies go only once the new ffmpegPath is saved.
      const x = start({ 'videoPreviewEnhanced.ffmpegPath': path.join(__dirname, 'no-such-ffmpeg.exe') });
      x.h.vscode.window.showQuickPick = async (items) => items.find((i) => i.id === 'pickFile');
      x.h.vscode.window.showOpenDialog = async () => [x.h.vscode.Uri.file(path.join(os.tmpdir(), 'ffmpeg-9.0.zip'))];
      const fresh = path.join(os.tmpdir(), 'vpe-unpacked', 'ffmpeg.exe');
      localff.resolveLocal = async () => ({ ffmpeg: fresh, ffprobe: '', version: 'ffmpeg version 0', unpackedTo: path.dirname(fresh) });
      const pruned = [];
      localff.pruneUnpacked = async (_dir, keep) => {
        pruned.push([keep, x.h.vscode._updates.filter((u) => u[0] === 'videoPreviewEnhanced.ffmpegPath').map((u) => u[1])]);
        return [];
      };
      await x.h.vscode._commands['videoPreviewEnhanced.setupFfmpeg']();
      assert.deepStrictEqual(pruned, [[path.dirname(fresh), [fresh]]], 'pruned before the new path was saved');
      x.h.dispose();
    }
    {
      // The setup awaits an error toast ("Choose Another…") that the user lets park: the hold ends after the budget.
      const x = start({ 'videoPreviewEnhanced.ffmpegPath': path.join(__dirname, 'no-such-ffmpeg.exe') });
      x.h.vscode.window.showQuickPick = async (items) => items.find((i) => i.id === 'pickFile');
      x.h.vscode.window.showOpenDialog = async () => [x.h.vscode.Uri.file(path.join(os.tmpdir(), 'not-ffmpeg.txt'))];
      localff.resolveLocal = async () => { throw new Error('not an ffmpeg'); };
      x.answers.error = (a) => (/can't use that ffmpeg/.test(a[0]) ? new Promise(() => {}) : undefined);
      void x.h.vscode._commands['videoPreviewEnhanced.setupFfmpeg']();
      await until('the parked error toast', () => x.shown.error.length);
      const s = await openVideo(x.h);
      await until('the ffmpeg prompt after the budget', () => x.shown.info.some((a) => a[1] === SET_UP), 24000 / SPEED + 5000);
      s.panel.dispose(); x.h.dispose();
    }
  } finally {
    Object.assign(setup, { chooseBuild: orig.choose });
    Object.assign(hardware, { detect: orig.detect });
    Object.assign(localff, { resolveLocal: orig.resolve, pruneUnpacked: orig.prune });
    Object.assign(transcodeProbe, { encoderFor: orig.encoder });
  }
  finish('notices through the extension: ok');
})().catch((e) => { console.error(e); process.exit(1); });
