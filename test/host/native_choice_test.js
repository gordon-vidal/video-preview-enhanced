'use strict';
// node test/run.js unit --grep native_choice: the viewer's decoder choice per file (src/extension.js nativeFor) end
// to end with the mock vscode and a real ffmpeg (on PATH, or VPE_FFMPEG): with stored probe results the file goes to
// native ffmpeg with the probed method; WSL plays native, SSH and containers stream (remoteStream auto) or stay
// built-in (off); "Use full resolution" (pixel tools) switches the clip to the built-in decoder. Skipped without ffmpeg.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ff = require('../../src/ffmpeg');
const { load } = require('./mock_vscode');

const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tools = await ff.locateTools(process.env.VPE_FFMPEG || '', '');
  if (!tools) { finish('native choice: skipped (no ffmpeg)'); return; }
  const settings = { 'videoPreviewEnhanced.ffmpegPath': tools.ffmpeg };
  const record = {
    fp: 'whatever', complete: true, ffmpeg: tools.version, ffmpegPath: tools.ffmpeg, gpus: [], at: 1, maxHeight: 1440,
    results: { 'hevc/10/2160': { method: 'dxva2', fps: 64, realtimeFactor: 2.1, sw: 142, tried: [{ method: 'd3d11va', ok: true, fps: 58 }, { method: 'dxva2', ok: true, fps: 64 }, { method: 'none', ok: true, fps: 142 }] } },
  };
  const start = async (remote, file = clip) => {
    const h = load({ settings });
    h.vscode.window.withProgress = async () => null; // no background probe in this test
    h.vscode.env.remoteName = remote;
    await h.context.globalState.update('videoPreviewEnhanced.probe', record);
    const s = h.open(file);
    await s.send({ type: 'ready' });
    await s.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
    return { h, s };
  };
  const logOf = (h) => h.context.subscriptions.find((x) => x && Array.isArray(x.lines)).lines.join('\n');

  let { h, s } = await start(undefined);
  let meta = s.cfg().clips[0];
  assert.strictEqual(meta.native, true, 'local: native ffmpeg');
  assert.match(logOf(h), /decoder: native ffmpeg \(dxva2\): hevc\/10\/2160: ffmpeg dxva2 ~32 fps .*capped by sending 2160p frames/, "local: full size over the frame server");
  // Pixel tools: switch to the built-in decoder, kept for this tab.
  s.posted.length = 0;
  await s.send({ type: 'action', id: 'fullRes' });
  await s.until((p) => p.some((m) => m.type === 'replaceTile'), 15000);
  meta = s.posted.find((m) => m.type === 'replaceTile').clip;
  assert.ok(!meta.native, 'full resolution: built-in');
  assert.match(logOf(h), /full resolution: built-in decoder/);
  s.panel.dispose(); h.dispose();

  // Live transcode (ADR 0002): WSL plays native ffmpeg (no stream); with transcode: auto,
  // SSH and containers stream; remoteStream off (migrated) keeps SSH built-in.
  for (const [remote, want, tc, rs] of [
    ['wsl', 'native', 'auto', undefined],
    ['ssh-remote', 'stream', 'auto', undefined],
    ['dev-container', 'stream', 'auto', undefined],
    ['ssh-remote', 'builtin', undefined, 'off'],
  ]) {
    if (tc) settings['videoPreviewEnhanced.transcode'] = tc; else delete settings['videoPreviewEnhanced.transcode'];
    if (rs) settings['videoPreviewEnhanced.remoteStream'] = rs; else delete settings['videoPreviewEnhanced.remoteStream'];
    ({ h, s } = await start(remote));
    meta = s.cfg().clips[0];
    const log = logOf(h);
    const got = !meta.native ? 'builtin' : /live transcode on|decoder: remote stream/.test(log) ? 'stream' : 'native';
    assert.strictEqual(got, want, `${remote}${rs ? ` (remoteStream ${rs})` : ''}: ${want}
${log}`);
    s.panel.dispose(); h.dispose();
  }
  delete settings['videoPreviewEnhanced.transcode'];
  delete settings['videoPreviewEnhanced.remoteStream'];

  // Over SSH an 8-bit H.264 file plays directly unless it crosses the bit rate cap; its direct reads carry its sound
  // too, so 0.3 Mb/s of video with 1.5 Mb/s of PCM goes Live under a 1 Mb/s cap.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-native-choice-'));
  const pcm = path.join(dir, 'h264_pcm.mov');
  execFileSync(tools.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=25:d=2',
    '-f', 'lavfi', '-i', 'sine=f=440:r=48000:d=2', '-ac', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-b:v', '300k',
    '-c:a', 'pcm_s16le', '-y', pcm], { timeout: 30000 });
  settings['videoPreviewEnhanced.transcodeMaxBitrate'] = 1;
  {
    const h2 = load({ settings });
    h2.vscode.window.withProgress = async () => null;
    h2.vscode.env.remoteName = 'ssh-remote';
    await h2.context.globalState.update('videoPreviewEnhanced.probe', record);
    const s2 = h2.open(pcm);
    await s2.send({ type: 'ready' });
    await s2.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
    const log = logOf(h2);
    assert.match(log, /decoder: remote stream/, `the whole file's rate crosses the 1 Mb/s cap
${log}`);
    s2.panel.dispose(); h2.dispose();
  }
  delete settings['videoPreviewEnhanced.transcodeMaxBitrate'];
  // Played directly over SSH, its seek-bar previews still come from the ffmpeg next to the file, not over the link.
  for (const [transcode, decoder, made] of [['auto', 'auto', true], ['off', 'auto', true], ['auto', 'builtin', false]]) {
    settings['videoPreviewEnhanced.transcode'] = transcode;
    settings['videoPreviewEnhanced.decoder'] = decoder;
    const { h: h3, s: s3 } = await start('ssh-remote', pcm);
    const direct = s3.cfg().clips[0];
    const what = `transcode ${transcode}, decoder ${decoder}`;
    assert.deepStrictEqual([direct.native, direct.hostPreviews === true], [false, made], what);
    s3.posted.length = 0;
    await s3.send({ type: 'thumb', clipId: direct.clipId ?? direct.id, id: 1, t: 1, w: 160, h: 120, mode: 'key' });
    await s3.until((p) => p.some((m) => m.type === 'thumb'), 15000);
    const reply = s3.posted.find((m) => m.type === 'thumb');
    assert.deepStrictEqual([reply.id, reply.fmt], [1, made ? 'jpeg' : undefined], what);
    s3.panel.dispose(); h3.dispose();
  }
  delete settings['videoPreviewEnhanced.transcode'];
  delete settings['videoPreviewEnhanced.decoder'];
  fs.rmSync(dir, { recursive: true, force: true });
  await wait(10);
  finish('native choice: ok');
})().catch((e) => { console.error(e); process.exit(1); });
