'use strict';
// node test/run.js unit --grep ffmpeg_offered: "Set Up ffmpeg" through the mock vscode (src/extension.js setupFfmpeg) when
// the only ffmpeg is in a folder that is offered but never used by itself (Windows: Chocolatey's bin, C:\ffmpeg): the list
// shows it as an entry; picking it asks in a modal first; Use saves it, Download instead goes to the download, closing it
// changes nothing. Nothing there runs before it is picked.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { load } = require('./mock_vscode');

(async () => {
  if (process.platform !== 'win32') { finish('ffmpeg offered: skipped (offer-only folders are Windows only)'); return; }
  const ff = require('../../src/ffmpeg');
  const setup = require('../../src/setup');
  const hardware = require('../../src/hardware');
  const localff = require('../../src/localff');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-offered-'));
  const bin = path.join(tmp, 'chocolatey', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const n of ['ffmpeg.exe', 'ffprobe.exe']) fs.writeFileSync(path.join(bin, n), '');
  const keys = ['ProgramData', 'LOCALAPPDATA', 'USERPROFILE', 'ProgramFiles', 'SystemDrive', 'VPE_FFMPEG_SEARCH'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const orig = { locate: ff.locateTools, choose: setup.chooseBuild, detect: hardware.detect, resolve: localff.resolveLocal };
  const h = load({});
  try {
    Object.assign(process.env, { ProgramData: tmp, LOCALAPPDATA: path.join(tmp, 'none'), USERPROFILE: path.join(tmp, 'none'),
      ProgramFiles: path.join(tmp, 'none'), SystemDrive: path.join(tmp, 'none') });
    delete process.env.VPE_FFMPEG_SEARCH;
    ff.locateTools = async () => null;
    setup.chooseBuild = async () => ({ source: 'BtbN/FFmpeg-Builds', label: 'ffmpeg 8.1 (win64, LGPL)', sizeMB: 77, licence: 'LGPL', files: [{ name: 'x.zip' }] });
    hardware.detect = async () => ({ os: 'win32', arch: 'x64', gpus: [], nvidiaDriver: null, vaapi: false, status: 'detected' });
    const resolved = [];
    localff.resolveLocal = async (picked) => { resolved.push(picked); return { ffmpeg: picked, ffprobe: '', version: 'ffmpeg version 8.1' }; };
    h.vscode.ProgressLocation = { Notification: 15 };
    h.vscode.window.withProgress = (_o, fn) => fn({ report() {} });
    let lists = [];
    h.vscode.window.showQuickPick = async (items) => { lists.push(items); return items.find((i) => i.id === 'offered'); };
    let shown;
    let answers;
    h.vscode.window.showInformationMessage = async (...a) => { shown.push(a); return answers.shift(); };
    const saves = () => h.vscode._updates.filter((u) => u[0] === 'videoPreviewEnhanced.ffmpegPath');
    const run = async (...queue) => { shown = []; lists = []; answers = queue; await h.vscode._commands['videoPreviewEnhanced.setupFfmpeg'](); return shown; };

    let s = await run(undefined);
    assert.strictEqual(lists.length, 1, 'the setup list');
    assert.deepStrictEqual(lists[0].map((i) => i.id), ['build', 'offered', 'pickFile', 'pickFolder', 'pm', 'keep']);
    assert.strictEqual(lists[0][1].label, `$(file-binary) Use the ffmpeg in ${bin}`);
    assert.deepStrictEqual(resolved, [], 'nothing there runs before it is picked');
    assert.strictEqual(s[0][0], `Use the ffmpeg in ${bin}?`, 'picked: asked before anything there runs');
    assert.strictEqual(s[0][1].modal, true);
    assert.match(s[0][1].detail, /another user of this PC could have put it there/i);
    assert.match(s[0][1].detail, /Settings/);
    assert.deepStrictEqual(s[0].slice(2), ['Use', 'Download instead']);
    assert.deepStrictEqual([s.length, resolved, saves()], [1, [], []], 'closed: nothing used, saved or asked next');

    s = await run('Download instead', undefined);
    assert.strictEqual(s[1][0], 'Download portable ffmpeg?', 'straight to the download, with its file and checksum');
    assert.deepStrictEqual([resolved, saves()], [[], []]);

    s = await run('Use');
    assert.deepStrictEqual(resolved, [path.join(bin, 'ffmpeg.exe')], 'run only after Use');
    assert.deepStrictEqual(saves().map((u) => u[1]), [path.join(bin, 'ffmpeg.exe')]);
  } finally {
    Object.assign(ff, { locateTools: orig.locate });
    setup.chooseBuild = orig.choose;
    hardware.detect = orig.detect;
    localff.resolveLocal = orig.resolve;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    h.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  finish('ffmpeg offered: ok (asked first; Use saves it, Download instead downloads, closing changes nothing)');
})().catch((e) => { console.error(e); process.exit(1); });
