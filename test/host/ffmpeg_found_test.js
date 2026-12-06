'use strict';
// node test/run.js unit --grep ffmpeg_found: src/extension.js with the mock vscode and a real ffmpeg (VPE_FFMPEG or PATH;
// skipped without) that is not on PATH but where it is usually installed (Windows: winget's Links folder; elsewhere
// ~/.local/bin, or /usr/bin itself): a video opens with it, the log names the folder and the pair is remembered; a
// remembered pair in a folder no search reaches is used first in the next window; VPE_FFMPEG_SEARCH=off turns it off.
// Until a test turns the search on, the mock vscode keeps the machine's usual folders out of it.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ff = require('../../src/ffmpeg');
const { FOUND_KEY } = require('../../src/host-context');
const { UsualFolders, nodeLocatorFs } = require('../../src/ffmpeg-places');
const { load } = require('./mock_vscode');

const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
const win = process.platform === 'win32';
const exe = (name) => (win ? `${name}.exe` : name);

function pathWithout(dir) {
  return (process.env.PATH || '').split(path.delimiter)
    .filter((d) => d && !fs.existsSync(path.join(d, exe('ffmpeg'))) && path.resolve(d) !== path.resolve(dir))
    .join(path.delimiter);
}

/** Opens the clip in a fresh window; returns the log lines, the stored state and the decoder the page got. */
async function session(state) {
  let channel;
  const h = load({ state, setup: (vscode) => {
    const make = vscode.window.createOutputChannel;
    vscode.window.createOutputChannel = (...a) => (channel = make(...a));
  } });
  h.vscode.window.withProgress = () => new Promise(() => {});
  const s = h.open(clip);
  await s.send({ type: 'ready' });
  await s.until((p) => p.some((m) => m.type === 'sessionState'), 20000);
  const lines = channel.lines.filter((l) => l.startsWith('native ffmpeg: '));
  const decoder = channel.lines.find((l) => /decoder: /.test(l)) || '';
  s.panel.dispose();
  h.dispose();
  return { lines, decoder };
}

(async () => {
  const tools = await ff.locateTools(process.env.VPE_FFMPEG || '', '');
  if (!tools || !path.isAbsolute(tools.ffmpeg)) {
    const real = tools && await ff.whichFile(tools.ffmpeg);
    if (!real) { finish('ffmpeg found: skipped (no ffmpeg)'); return; }
    tools.ffmpeg = real;
  }
  const realDir = path.dirname(tools.ffmpeg);
  if (!fs.existsSync(path.join(realDir, exe('ffprobe')))) { finish('ffmpeg found: skipped (no ffprobe beside ffmpeg)'); return; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-found-'));
  const saved = { PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, HOME: process.env.HOME, VPE_FFMPEG_SEARCH: process.env.VPE_FFMPEG_SEARCH };
  const restore = () => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
  try {
    let usual;
    if (win) {
      usual = path.join(tmp, 'Microsoft', 'WinGet', 'Links');
      fs.mkdirSync(path.dirname(usual), { recursive: true });
      fs.symlinkSync(realDir, usual, 'junction');
      process.env.LOCALAPPDATA = tmp;
    } else {
      usual = path.join(tmp, '.local', 'bin');
      fs.mkdirSync(usual, { recursive: true });
      for (const n of ['ffmpeg', 'ffprobe']) fs.symlinkSync(path.join(realDir, n), path.join(usual, n));
      process.env.HOME = tmp;
    }
    process.env.PATH = pathWithout(realDir);
    let r = await session(new Map());
    assert.deepStrictEqual(r.lines, ['native ffmpeg: not found (optional)'], 'a test sees no usual folder until it opts in');
    delete process.env.VPE_FFMPEG_SEARCH;
    const state = new Map();
    // Linux: /usr/bin and the like are usual folders themselves, ahead of ~/.local/bin.
    const places = await new UsualFolders(process.platform, process.env, nodeLocatorFs).places();
    const expected = places.find((p) => p.auto && fs.existsSync(p.ffmpeg) && fs.existsSync(p.ffprobe));
    usual = expected.dir;

    r = await session(state);
    assert.ok(r.lines.some((l) => l.includes(`[found: ${usual}]`)), r.lines.join('\n'));
    assert.match(r.decoder, /decoder: native ffmpeg \(/, 'the found ffmpeg plays the video');
    assert.deepStrictEqual(state.get(FOUND_KEY), { ffmpeg: expected.ffmpeg, ffprobe: expected.ffprobe }, 'remembered');

    // Only the memory knows this folder; the usual ones (where ffmpeg still is) come after it.
    const custom = path.join(tmp, 'custom');
    if (win) fs.symlinkSync(realDir, custom, 'junction');
    else { fs.mkdirSync(custom); for (const n of ['ffmpeg', 'ffprobe']) fs.symlinkSync(path.join(realDir, n), path.join(custom, n)); }
    assert.ok(!places.some((p) => path.resolve(p.dir) === path.resolve(custom)), 'not a usual folder');
    const pair = { ffmpeg: path.join(custom, exe('ffmpeg')), ffprobe: path.join(custom, exe('ffprobe')) };
    state.set(FOUND_KEY, pair);
    r = await session(state);
    assert.ok(r.lines.some((l) => l.includes(`[found: ${custom}]`)), r.lines.join('\n'));
    assert.deepStrictEqual(state.get(FOUND_KEY), pair, 'kept');

    process.env.VPE_FFMPEG_SEARCH = 'off';
    r = await session(state);
    assert.deepStrictEqual(r.lines, ['native ffmpeg: not found (optional)']);
    assert.doesNotMatch(r.decoder, /native ffmpeg/);
  } finally {
    restore();
    if (win) for (const j of [path.join(tmp, 'Microsoft', 'WinGet', 'Links'), path.join(tmp, 'custom')]) { try { fs.unlinkSync(j); } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  finish('ffmpeg found: ok (usual folder used, logged and remembered; a remembered pair outside them used first; VPE_FFMPEG_SEARCH=off)');
})().catch((e) => { console.error(e); process.exit(1); });
