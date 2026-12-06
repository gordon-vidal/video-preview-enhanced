'use strict';
// node test/run.js unit --grep speed_samples: the extension side of the built-in speed samples (src/extension.js
// with the mock vscode): speeds stored per class, garbage from the page ignored, and no slow-playback notification
// on top of the "no ffmpeg" prompt (it already asks on every open; the player's status offers "Set up ffmpeg").
const { finish } = require('../lib/finish');
const assert = require('assert');
const path = require('path');
const { SET_UP } = require('../../src/notices/ffmpeg-prompt');
const { load } = require('./mock_vscode');

const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
const slow = { type: 'decodeSpeed', codec: 'hevc', depth: 10, width: 3840, height: 2160, fps: 30, vmode: 'soft', realtime: false, ratio: 0.7 };
const hopeless = { ...slow, ratio: 0.1 };
const fast = { ...slow, realtime: true, ratio: 1 };
const settings = { 'videoPreviewEnhanced.ffmpegPath': path.join(__dirname, 'no-such-ffmpeg.exe') }; // ffmpeg "not installed"
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function session({ remote } = {}) {
  const h = load({ settings });
  const shown = [];
  // Not the MP4/WebM default notice, not the prompt on open.
  h.vscode.window.showInformationMessage = async (...a) => { if (!a.includes('Undo') && !a.includes(SET_UP)) shown.push(a); return undefined; };
  h.vscode.env.remoteName = remote;
  const s = h.open(clip);
  return { h, s, shown };
}

(async () => {
  // Slow, fast, slow, hopeless: no notification; speeds stored per class (written in batches; flushed on deactivate).
  let { h, s, shown } = await session();
  for (const m of [slow, fast, slow, slow, hopeless, slow]) { await s.send(m); await wait(30); }
  await wait(100);
  assert.deepStrictEqual(shown, [], 'no slow-playback notification');
  s.panel.dispose(); h.dispose();
  const sp = h.context.globalState.get('videoPreviewEnhanced.builtinSpeed');
  assert.ok(sp && sp['hevc/10/2160'] && sp['hevc/10/2160'].n >= 6 && sp['hevc/10/2160'].ratio < 1, JSON.stringify(sp));
  assert.strictEqual(h.context.globalState.get('videoPreviewEnhanced.setupHint'), undefined);

  // Remote window: the same.
  ({ h, s, shown } = await session({ remote: 'ssh-remote' }));
  await s.send(slow); await s.send(slow); await wait(100);
  assert.deepStrictEqual(shown, []);
  s.panel.dispose(); h.dispose();

  // Garbage from the page is ignored.
  ({ h, s, shown } = await session({}));
  await s.send({ type: 'decodeSpeed', codec: 'hevc', width: 'x', ratio: -1 });
  await s.send({ type: 'decodeSpeed' });
  await wait(50);
  assert.deepStrictEqual(shown, []);
  s.panel.dispose(); h.dispose();
  assert.strictEqual(h.context.globalState.get('videoPreviewEnhanced.builtinSpeed'), undefined, 'nothing stored from garbage');
  finish('speed samples: ok');
})().catch((e) => { console.error(e); process.exit(1); });
