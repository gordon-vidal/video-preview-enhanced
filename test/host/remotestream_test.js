'use strict';
// node test/host/remotestream_test.js: the remote stream (src/remotestream.js) without VS Code.
//  - when a window streams (remoteStream off|auto|on), which files are worth it;
//  - the GPU encoder probe (fake ffmpeg) and its per-host cache;
//  - with ffmpeg on PATH: picture and sound stay in sync over 200 s clips whose sound track starts
//    late, whose picture starts late, or whose sound has a gap (flashes and beeps every 10 s, read
//    back from the H.264 and the PCM sent); seeks served from memory; after a burst of seeks the
//    last target's frame comes; nothing runs after dispose; a failing GPU encoder falls back to libx264;
//    the GPU encoder this machine's ffmpeg has (if any) streams in sync too.
// The clips are decoded again with the ffmpeg on PATH; VPE_RS_FFMPEG=<ffmpeg> streams with another one.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ff = require('../../src/ffmpeg');
const rsm = require('../../src/remotestream');
const { RemoteStream, enabled, wanted } = rsm;
const remoteAudio = require('../lib/remote_audio');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits for a state, not for a time: the deadline is only a safety net for a busy CI machine.
async function until(ready, why) {
  const end = Date.now() + 30000;
  while (!ready()) {
    assert.ok(Date.now() < end, why);
    await sleep(20);
  }
}

function unit() {
  // auto: remote windows only, and only when native ffmpeg didn't take the file.
  for (const remote of ['ssh-remote', 'wsl', 'dev-container', 'attached-container', 'tunnel', 'codespaces']) {
    assert.strictEqual(enabled({ setting: 'auto', remote, nativeChosen: false }), true, remote);
    assert.strictEqual(enabled({ setting: 'auto', remote, nativeChosen: true }), false, `${remote}, native`);
  }
  assert.strictEqual(enabled({ setting: 'auto', remote: undefined, nativeChosen: false }), false, 'local window');
  assert.strictEqual(enabled({ setting: 'on', remote: undefined, nativeChosen: true }), true);
  assert.strictEqual(enabled({ setting: 'off', remote: 'ssh-remote', nativeChosen: false }), false);
  assert.strictEqual(enabled({ setting: 'off', remote: 'wsl', nativeChosen: true }), false);
  assert.strictEqual(wanted({ video: { codec: 'h264', pixFmt: 'yuv420p' } }), false);
  assert.strictEqual(wanted({ video: { codec: 'vp8', pixFmt: 'yuv420p' } }), false);
  assert.strictEqual(wanted({ video: { codec: 'h264', pixFmt: 'yuv420p10le' } }), true);
  assert.strictEqual(wanted({ video: { codec: 'hevc', pixFmt: 'yuv420p10le' } }), true);
  assert.strictEqual(wanted({ audio: {} }), false);
  // The setting is declared, machine-scoped, auto by default.
  const pkg = require('../../package.json');
  const s = pkg.contributes.configuration.properties['videoPreviewEnhanced.remoteStream'];
  assert.ok(s && s.default === 'auto' && s.scope === 'machine' && s.enum.join() === 'auto,off,on', 'remoteStream declared');
  assert.match(s.enumDescriptions[1], /Disable remote H\.264 re-encoding\. Normal decoder selection still applies\./);
  // Encoder arguments: GPU encoders get their pixel format / upload; libx264 for anything unknown.
  assert.deepStrictEqual(rsm.encoderFrame('h264_vaapi', '/dev/dri/renderD129'), { pre: ['-vaapi_device', '/dev/dri/renderD129'], vf: 'format=nv12,hwupload' });
  assert.strictEqual(rsm.encoderFrame('h264_qsv').vf, 'format=nv12');
  assert.strictEqual(rsm.encoderFrame('libx264').vf, 'format=yuv420p');
  assert.strictEqual(rsm.encoderArgs('whatever', 30)[1], 'libx264');
  for (const e of rsm.GPU_ENCODERS) assert.ok(rsm.encoderArgs(e, 25).includes('-bf'), `${e}: no B-frames`);
}

async function probeFake() {
  const calls = [];
  const fake = (results) => async (cmd, args) => {
    calls.push(args.join(' '));
    if (args.includes('-encoders')) return { code: results.listCode ?? 0, stdout: results.list, stderr: 'listing error' };
    const enc = args[args.indexOf('-c:v') + 1];
    const dev = args.includes('-vaapi_device') ? args[args.indexOf('-vaapi_device') + 1] : '';
    const ok = results.ok.includes(dev ? `${enc} ${dev}` : enc);
    return { code: ok ? 0 : 1, stdout: '', stderr: ok ? '' : `Cannot load ${enc}` };
  };
  const list = ' V....D libx264  libx264 H.264\n V....D h264_nvenc  NVIDIA NVENC\n V....D h264_vaapi  H.264/AVC (VAAPI)\n';
  // nvenc built in but no NVIDIA driver; the second render node works.
  let r = await rsm.probeEncoder('ffmpeg', fake({ list, ok: ['h264_vaapi /dev/dri/renderD129'] }), { nodes: ['/dev/dri/renderD128', '/dev/dri/renderD129'] });
  assert.deepStrictEqual([r.encoder, r.device], ['h264_vaapi', '/dev/dri/renderD129']);
  assert.deepStrictEqual(r.tried.map((x) => x.ok), [false, false, true]);
  assert.ok(!calls.some((c) => /h264_qsv|h264_amf/.test(c)), 'encoders not built in are not tried');
  // Nothing works (or no render node): libx264.
  r = await rsm.probeEncoder('ffmpeg', fake({ list, ok: [] }), { nodes: [] });
  assert.strictEqual(r.encoder, 'libx264');
  r = await rsm.probeEncoder('ffmpeg', fake({ list: ' V....D libx264 x\n', ok: [] }), { nodes: [] });
  assert.deepStrictEqual([r.encoder, r.tried.length], ['libx264', 0]);
  // BtbN's LGPL build (src/remoteff.js) has no libx264: libopenh264, also the GPU fallback.
  r = await rsm.probeEncoder('ffmpeg', fake({ list: ' V....D libopenh264  OpenH264\n V....D h264_nvenc  NVIDIA NVENC\n', ok: [] }), { nodes: [] });
  assert.deepStrictEqual([r.encoder, r.cpu], ['libopenh264', 'libopenh264']);
  assert.strictEqual(rsm.cpuEncoder(' V....D libx264  x\n V....D libopenh264  y\n'), 'libx264', 'libx264 first');
  assert.ok(!rsm.encoderArgs('libopenh264', 30).includes('-bf'), 'OpenH264: no B-frame option');
  await assert.rejects(rsm.probeEncoder('ffmpeg', fake({ list, listCode: 1, ok: [] })), /-encoders failed.*listing error/);
  // Opus capability is an actual encode, cached per build; native Opus and s16 are fallbacks.
  for (const accepted of ['libopus', 'opus', null]) {
    const attempts = [];
    const tools = { ffmpeg: 'audio-probe', version: String(accepted) };
    const exec = async (cmd, args) => {
      const enc = args[args.indexOf('-c:a') + 1];
      attempts.push(enc);
      return { code: enc === accepted ? 0 : 1 };
    };
    assert.strictEqual(await rsm.audioEncoderFor(tools, exec), accepted);
    assert.deepStrictEqual(attempts, accepted === 'libopus' ? ['libopus'] : ['libopus', 'opus']);
    await rsm.audioEncoderFor(tools, exec);
    assert.strictEqual(attempts.length, accepted === 'libopus' ? 1 : 2, 'audio probe is cached');
  }
  // A probe that timed out or did not start says nothing about the build: the next open probes again.
  {
    const tools = { ffmpeg: 'audio-probe', version: 'transient' };
    let busy = true;
    let attempts = 0;
    const exec = async (cmd, args) => {
      attempts++;
      if (busy) return { code: null, stdout: '', stderr: '' };
      return { code: args[args.indexOf('-c:a') + 1] === 'libopus' ? 0 : 1 };
    };
    assert.strictEqual(await rsm.audioEncoderFor(tools, exec), null);
    busy = false;
    assert.strictEqual(await rsm.audioEncoderFor(tools, exec), 'libopus', 'a timed-out probe is not cached');
    const n = attempts;
    assert.strictEqual(await rsm.audioEncoderFor(tools, exec), 'libopus');
    assert.strictEqual(attempts, n, 'a definite answer is cached');
    const spawnFail = { ffmpeg: 'audio-probe', version: 'spawn-fail' };
    let fail = true;
    const exec2 = async (cmd, args) => (fail ? { code: -1, stdout: '', stderr: 'EAGAIN' } : { code: args[args.indexOf('-c:a') + 1] === 'opus' ? 0 : 1 });
    assert.strictEqual(await rsm.audioEncoderFor(spawnFail, exec2), null);
    fail = false;
    assert.strictEqual(await rsm.audioEncoderFor(spawnFail, exec2), 'opus', 'a probe that did not start is not cached');
  }
  // An ffmpeg that always hangs: two timed-out probes in a row, then no stream open waits 2 x 10 s for five minutes.
  {
    const tools = { ffmpeg: 'audio-probe', version: 'hangs' };
    let time = 0;
    let attempts = 0;
    let hung = true;
    const exec = async (cmd, args) => {
      attempts++;
      return hung ? { code: null, stdout: '', stderr: '' } : { code: args[args.indexOf('-c:a') + 1] === 'libopus' ? 0 : 1 };
    };
    const ask = () => rsm.audioEncoderFor(tools, exec, () => time);
    assert.strictEqual(await ask(), null);
    assert.strictEqual(await ask(), null);
    assert.strictEqual(attempts, 4);
    time += 5 * 60000 - 1;
    assert.strictEqual(await ask(), null);
    assert.strictEqual(attempts, 4, 'backing off after two timed-out probes');
    time += 1;
    assert.strictEqual(await ask(), null);
    assert.strictEqual(attempts, 6, 'probed again after five minutes, and back off at once');
    time += 5 * 60000;
    hung = false;
    assert.strictEqual(await ask(), 'libopus');
    time += 60 * 60000;
    assert.strictEqual(await ask(), 'libopus');
    assert.strictEqual(attempts, 7, 'a definite answer is kept');
  }
  // Keep a confirmed pick in the store. A stream failure prompts a new probe.
  const store = { data: {}, get(k) { return this.data[k]; }, async update(k, v) { this.data[k] = v; } };
  let runs = 0;
  const run = async (cmd, args) => { runs++; return args.includes('-encoders') ? { code: 0, stdout: ' V....D h264_nvenc x\n', stderr: '' } : { code: 0, stdout: '', stderr: '' }; };
  const tools = { ffmpeg: '/fake/ffmpeg', version: 'ffmpeg version test-1' };
  const saved = process.env.VPE_RS_ENCODER;
  delete process.env.VPE_RS_ENCODER;
  try {
    const pick = await rsm.encoderFor(tools, run, store);
    assert.strictEqual(pick.encoder, 'h264_nvenc');
    const n = runs;
    assert.strictEqual((await rsm.encoderFor(tools, run, store)).encoder, 'h264_nvenc');
    assert.strictEqual(runs, n, 'probed once');
    assert.strictEqual(Object.values(store.data[rsm.ENCODER_KEY])[0].encoder, 'h264_nvenc');
    rsm.encoderFailed(tools, pick);
    assert.strictEqual(Object.values(store.data[rsm.ENCODER_KEY])[0].encoder, 'h264_nvenc');
    assert.strictEqual((await rsm.encoderFor(tools, run, store)).encoder, 'h264_nvenc', 'GPU recovers after an input failure');
    assert.ok(runs > n);
    const recovered = await rsm.encoderFor(tools, run, store);
    rsm.encoderFailed(tools, recovered);
    const both = ' V....D h264_nvenc x\n V....D h264_qsv x\n';
    assert.strictEqual((await rsm.encoderFor(tools, fake({ list: both, ok: ['h264_qsv'] }), store, () => {}, { platform: 'win32' })).encoder, 'h264_qsv');
    // A failed listing, including partial stdout, must be retried on the next open.
    const other = { ...tools, version: 'ffmpeg version test-2' };
    assert.strictEqual((await rsm.encoderFor(other, fake({ list, listCode: 1, ok: [] }), store)).encoder, null);
    assert.strictEqual(Object.values(store.data[rsm.ENCODER_KEY]).length, 1, 'no persisted result from failed listing');
    assert.strictEqual((await rsm.encoderFor(other, run, store)).encoder, 'h264_nvenc');
    const busy = { ...tools, version: 'ffmpeg version test-3' };
    const now = Date.now;
    try {
      assert.strictEqual((await rsm.encoderFor(busy, fake({ list, ok: [] }), store)).encoder, 'libx264');
      assert.strictEqual(Object.values(store.data[rsm.ENCODER_KEY]).length, 2, 'failed test encode is temporary');
      assert.strictEqual((await rsm.encoderFor(busy, run, store)).encoder, 'libx264');
      Date.now = () => now() + 120000;
      assert.strictEqual((await rsm.encoderFor(busy, run, store)).encoder, 'h264_nvenc', 'test encode retried after expiry');
    } finally { Date.now = now; }
  } finally { if (saved !== undefined) process.env.VPE_RS_ENCODER = saved; }
}

/** Synthetic clips: MPEG-4 Part 2 (streamed: not H.264), a white flash and a 1 kHz beep at every 10 s of the timeline. */
function makeClips(dir) {
  const mk = (name, args) => {
    const out = path.join(dir, name);
    if (!fs.existsSync(out)) {
      // Made under a temporary name and renamed: a run that stops halfway (timeout) or another run at the same
      // time never leaves or reads a half-written clip under the final name.
      const part = `${out}.${process.pid}.part.mkv`;
      const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, '-c:v', 'mpeg4', '-q:v', '6', '-c:a', 'pcm_s16le', part], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      fs.renameSync(part, out);
    }
    return out;
  };
  const flash = (fps, shift) => `color=black:s=320x180:r=${fps}:d=200,geq=lum='if(lt(mod(T+${shift}\\,10)\\,0.039)\\,235\\,16)':cb=128:cr=128`;
  const beep = (expr, d = 200) => `aevalsrc='if(lt(mod(${expr}\\,10)\\,0.05)\\,sin(2*PI*1000*t)\\,0)':s=44100:d=${d}`;
  return {
    // The sound track starts 0.3 s after the picture (before the fix: every beep 300 ms early).
    lateAudio: mk('late_audio.mkv', ['-f', 'lavfi', '-i', flash(25, 0), '-itsoffset', '0.3', '-f', 'lavfi', '-i', beep('t+0.3'), '-map', '0', '-map', '1', '-g', '50']),
    // The picture starts 0.4 s after the sound.
    lateVideo: mk('late_video.mkv', ['-itsoffset', '0.4', '-f', 'lavfi', '-i', flash(25, 0.4), '-f', 'lavfi', '-i', beep('t'), '-map', '0', '-map', '1', '-g', '50']),
    // 29.97 fps; the sound has a 0.5 s timestamp gap at 50 s (before the fix: 500 ms early from there on).
    gapAudio: mk('gap_audio.mkv', ['-f', 'lavfi', '-i', flash('30000/1001', 0), '-f', 'lavfi', '-i', `${beep('t+if(gte(t\\,50)\\,0.5\\,0)', 199.5)},asetpts='if(gte(T\\,50)\\,PTS+0.5/TB\\,PTS)'`, '-map', '0', '-map', '1', '-g', '60']),
  };
}

/** A stream driven like the webview: a 'more' after every batch. Collects packets and sound per gen. */
function driver(tools, file, pr, opts = {}) {
  const st = { gen: 0, video: [], audio: [], seeked: [], logs: [], eof: false, fails: [], limit: 1 << 20 };
  let onEof = () => {};
  st.ended = () => new Promise((r) => { onEof = r; });
  const rs = new RemoteStream({
    tools, file, probed: pr, maxHeight: 180, log: (m) => st.logs.push(m), onFail: (e) => st.fails.push(e), ...opts,
    post: async (m) => {
      if (m.type === 'seeked') { st.seeked.push(m); if (m.gen === st.gen) setImmediate(() => st.more()); }
      if (m.type !== 'batch' || m.gen !== st.gen) return;
      const raw = m.audio;
      st.audioBytes = (st.audioBytes || 0) + raw.reduce((n, a) => n + (a.data ? a.data.byteLength : a.packets.reduce((x, p) => x + p.length, 19)), 0);
      try {
        m.audio = raw.some((a) => a.kind === 'opus') ? await remoteAudio.decode(raw) : remoteAudio.pcm(raw);
      } catch (e) { st.fails.push(e.message); onEof(); return; }
      if (m.gen !== st.gen) return;
      st.video.push(...m.video);
      st.audio.push(...m.audio);
      if (m.eof) { st.eof = true; onEof(); return; }
      // How far the sound sent runs ahead of the picture sent (capped at 2 s while ffmpeg runs).
      const lv = st.video[st.video.length - 1];
      const la = st.audio[st.audio.length - 1];
      if (lv && la && !rs.videoEnded) st.maxLead = Math.max(st.maxLead || 0, la.t + la.planes[0].length / la.sampleRate - lv.t);
      if (st.holdAt !== undefined && st.video.length && st.video[st.video.length - 1].t >= st.holdAt) { st.hold = true; st.holdAt = undefined; }
      if (!st.hold) setImmediate(() => st.more());
    },
  });
  st.rs = rs;
  st.more = () => rs.handle({ type: 'more', gen: st.gen, limit: st.limit });
  st.seek = (t) => { st.gen++; st.video = []; st.audio = []; rs.handle({ type: 'seek', gen: st.gen, t }); };
  return st;
}

function checkAudio(audio, frames, checkBatchLimit = false) {
  let n = 0;
  for (const a of audio) {
    assert.ok(Math.abs(a.t - n / 48000) < 1e-9, `PCM continuous at sample ${n}, got ${a.t} s`);
    if (checkBatchLimit) assert.ok((a.planes[0].byteLength + a.planes[1].byteLength) / 2 <= 256 * 1024, 'bounded PCM tail message');
    n += a.planes[0].length;
  }
  assert.strictEqual(n, frames, 'all PCM samples delivered');
}

/** Flash times (from the H.264, decoded again by ffmpeg) and beep onsets (from the PCM). */
function marks(video, audio) {
  const d = spawnSync('ffmpeg', ['-v', 'error', '-f', 'h264', '-i', '-', '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', '-'], { input: Buffer.concat(video.map((p) => Buffer.from(p.data))), maxBuffer: 1 << 28 });
  const lum = d.stdout;
  assert.strictEqual(lum.length, video.length, 'one decoded frame per packet');
  const flashes = [];
  for (let i = 0; i < lum.length; i++) if (lum[i] > 120 && (i === 0 || lum[i - 1] <= 120)) flashes.push(video[i].t);
  const beeps = [];
  let last = -Infinity;
  for (const a of audio) {
    const l = a.planes[0];
    for (let i = 0; i < l.length; i++) {
      if (Math.abs(l[i]) <= 0.3) continue;
      const t = a.t + i / a.sampleRate;
      if (t - last > 1) beeps.push(t);
      last = t;
    }
  }
  return { flashes, beeps };
}

function checkSync(name, video, audio, fps, from) {
  const { flashes, beeps } = marks(video, audio);
  const offsets = flashes.map((f) => { const b = beeps.find((x) => Math.abs(x - f) < 1); return b === undefined ? null : b - f; });
  const paired = offsets.filter((o) => o !== null);
  assert.ok(paired.length >= (200 - from) / 10 - 3, `${name}: ${paired.length} flash/beep pairs (${JSON.stringify({ flashes, beeps })})`);
  // Within one frame everywhere (the flash lands on the first frame at or after the beep), and no drift.
  const worst = Math.max(...paired.map(Math.abs));
  assert.ok(worst <= 1 / fps + 0.002, `${name}: sound vs picture up to ${(worst * 1000).toFixed(0)} ms (${paired.map((o) => Math.round(o * 1000)).join(' ')})`);
  // Packets are 1/fps apart from the target frame on (the stream's own timestamps).
  for (let i = 1; i < video.length; i++) assert.ok(Math.abs(video[i].t - video[i - 1].t - 1 / fps) < 1e-6, `${name}: packet ${i} spacing`);
  return { pairs: paired.length, worstMs: Math.round(worst * 1000) };
}

// A line before each real-ffmpeg part: silent, a busy machine runs this file into test/run.js's stall limit.
const step = (what) => console.log(`checking ${what}`);

async function withFfmpeg(tools) {
  const dir = path.join(os.tmpdir(), 'vpe-remotestream-test');
  fs.mkdirSync(dir, { recursive: true });
  step('the clips');
  const clips = makeClips(dir);
  const out = {};
  // 1. Sync over the whole 200 s, from the start and after a seek.
  for (const [k, file] of Object.entries(clips)) {
    const pr = await ff.probe(tools, file);
    for (const from of [0, 95.5]) {
      step(`sync ${k}@${from}`);
      const st = driver(tools, file, pr);
      await st.rs.handle({ type: 'open' });
      const done = st.ended();
      if (from) st.seek(from); else st.rs.handle({ type: 'more', gen: 0, limit: 1 << 20 });
      await done;
      st.rs.dispose();
      assert.deepStrictEqual(st.fails, []);
      // Says what the stream did when it ended without a picture (seen once on the Windows runner).
      assert.ok(st.video.length, `${k} from ${from} s: EOF without picture packets (${st.audio.length} sound items; ${st.logs.join(' / ')})`);
      const idx = Math.floor(from * pr.video.fps + 1e-6);
      assert.ok(Math.abs(st.video[0].t - idx / pr.video.fps) < 1e-9 && st.video[0].key, `${k}: first packet is the target frame's IDR`);
      if (st.audio.length) assert.ok(Math.abs(st.audio[0].t - idx / pr.video.fps) < 1e-9, `${k}: sound starts at the target`);
      assert.ok((st.maxLead || 0) <= 2 + 2 / pr.video.fps, `${k}: sound sent ${st.maxLead} s ahead of the picture`);
      out[`${k}@${from}`] = checkSync(`${k} from ${from} s`, st.video, st.audio, pr.video.fps, from);
    }
  }
  const audioEncoder = process.env.VPE_RS_TEST_AUDIO_ENCODER || await rsm.audioEncoderFor(tools);
  out.audioEncoder = audioEncoder;
  if (audioEncoder) for (const [k, file] of Object.entries(clips)) {
    const pr = await ff.probe(tools, file);
    for (const from of [0, 95.5]) {
      step(`Opus ${k}@${from}`);
      const st = driver(tools, file, pr, { audioEncoder });
      await st.rs.handle({ type: 'open' });
      const done = st.ended();
      if (from) st.seek(from); else st.more();
      await done;
      st.rs.dispose();
      assert.deepStrictEqual(st.fails, []);
      const sync = checkSync(`Opus ${k}@${from}`, st.video, st.audio, pr.video.fps, from);
      const duration = st.audio.reduce((n, a) => n + a.planes[0].length / a.sampleRate, 0);
      const kbps = st.audioBytes * 8 / duration / 1000;
      assert.ok(kbps < rsm.OPUS_KBPS, `Opus payload ${kbps} kb/s`);
      out[`Opus ${k}@${from}`] = { ...sync, kbps: Math.round(kbps * 10) / 10 };
    }
  }
  step('Opus reuse and fallback');
  if (audioEncoder) {
    const file = clips.lateAudio;
    const pr = await ff.probe(tools, file);
    const st = driver(tools, file, pr, { audioEncoder });
    try {
      st.holdAt = 3;
      await st.rs.open(); st.more();
      // Opus sound is sent in >= 0.5 s chunks and comes from its own ffmpeg, so on a slow runner the picture can
      // reach holdAt before any sound is ready. The host only answers a 'more', so a webview that is short of sound
      // asks again (as in section 2 below); a driver that stops asking at holdAt would wait for ever.
      await until(() => {
        if (st.hold && !st.audio.length) st.more();
        return st.hold && st.audio.length;
      }, 'Opus picture and sound before pause');
      const spawns = st.rs.spawns;
      st.hold = false; st.seek(2.519);
      await until(() => st.audio.length, 'Opus from memory');
      assert.strictEqual(st.rs.spawns, spawns);
      assert.strictEqual(st.audio[0].t, 2.48);
      st.holdAt = 1;
      st.seek(0);
      await until(() => st.audio.length, 'Opus loop to zero');
      assert.strictEqual(st.audio[0].t, 0);
      out.opusReuse = 'pause, memory seek, loop to zero';
    } finally { st.rs.dispose(); }
    // A runtime Opus failure restarts only the sound process in PCM.
    const fallback = driver(tools, file, pr, { audioEncoder: 'no-such-encoder' });
    try {
      await fallback.rs.open(); fallback.more();
      await until(() => fallback.audio.length, 's16 after failed Opus encoder');
      assert.strictEqual(fallback.rs.audioEncoder, null);
      assert.strictEqual(fallback.audio[0].t, 0);
      assert.strictEqual(fallback.rs.spawns, 1);
      assert.deepStrictEqual(fallback.fails, []);
      out.opusFallback = 's16 with the original video process';
    } finally { fallback.rs.dispose(); }
    // Ogg pages can span arbitrary stdout chunks. The final granule must remove padding.
    const encoded = spawnSync(tools.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
      'sine=sample_rate=48000:duration=1.003', '-ac', '2', '-c:a', audioEncoder,
      '-strict', '-2', '-b:a', '96k', '-f', 'opus', '-']);
    assert.strictEqual(encoded.status, 0, String(encoded.stderr));
    const packets = [];
    const ogg = new (require('../../src/remoteopus').OggOpus)((p) => packets.push(p));
    for (const byte of encoded.stdout) ogg.push(Buffer.from([byte]));
    assert.strictEqual(packets.at(-1).s + packets.at(-1).n, Math.round(1.003 * 48000));
    assert.ok(packets[0].s < 0, 'encoder delay is explicit');
    out.opusGranule = 'fragmented pages, delay and final padding';
  }
  step('the encoder overlap');
  const file = clips.lateAudio;
  const pr = await ff.probe(tools, file);
  {
    const st = driver(tools, file, pr, { encoder: 'libx264' });
    st.limit = 8 * 1024;
    st.holdAt = 0.5;
    try {
      await st.rs.handle({ type: 'open' });
      st.more();
      await until(() => st.hold, 'picture sent before planned overlap');
      const old = st.rs.proc;
      const audio = st.rs.audioProc;
      const aNext = st.rs.aNext;
      await st.rs.handle({ type: 'playback', playing: true });
      st.rs.setMaxBitrateMbps(1);
      const { proc, spliceT } = st.rs.overlap;
      assert.strictEqual(st.rs.proc, old);
      await until(() => st.rs.proc === proc, 'replacement encoder promoted');
      assert.strictEqual(st.rs.audioProc, audio);
      assert.strictEqual(st.rs.aNext, aNext);
      assert.strictEqual(st.rs.spawns, 2, 'no hard restart');
      st.hold = false;
      st.holdAt = spliceT + 0.5;
      st.more();
      await until(() => st.hold, 'picture sent across the overlap');
      const splice = Math.round(spliceT * pr.video.fps);
      st.video.forEach((p, i) => assert.ok(Math.abs(p.t - i / pr.video.fps) < 1e-9, `frame ${i} is continuous`));
      assert.ok(st.video[splice].idr);
      marks(st.video, []);
      assert.deepStrictEqual(st.fails, []);
      out.overlap = 'continuous decodable H.264 with the original PCM process';
    } finally {
      st.rs.dispose();
    }
  }
  step('seeks from memory');
  // 2. A seek back inside the two GOPs kept is served from memory: no new ffmpeg, from the keyframe before it.
  {
    const st = driver(tools, file, pr);
    try {
      st.limit = 8 * 1024; // a few frames per batch, as 1080p frames would be
      st.holdAt = 3; // the webview stops asking at 3 s (its queue is full)
      await st.rs.handle({ type: 'open' });
      st.rs.handle({ type: 'more', gen: 0, limit: st.limit });
      // The seek below comes from memory only once the sound, from its own ffmpeg, is held past it too.
      await until(() => st.hold && st.rs.base + st.rs.aEnd / 48000 > 3, 'picture and sound held past the seek from memory');
      const spawns = st.rs.spawns;
      st.hold = false;
      st.seek(2.519); // 1 ms before the next frame: picture and PCM must use the same floor.
      // Picture and sound come from separate ffmpeg processes; on a busy machine the sound can be behind the
      // picture, and then its first batches follow the picture's. Wait for both (as the cold seek below does).
      await until(() => st.video.length >= 30 && st.audio.length, 'picture and sound after the seek from memory');
      assert.strictEqual(st.rs.spawns, spawns, 'seek back from memory: no restart');
      assert.ok(st.logs.some((l) => /from memory/.test(l)));
      assert.deepStrictEqual(st.seeked.at(-1), { type: 'seeked', gen: st.gen, t: 2.48 });
      assert.ok(st.video[0].key && st.video[0].t <= 2.5 + 1e-9 && st.video[0].t > 0.5, `from the keyframe before 2.5 s: ${st.video[0].t}`);
      assert.ok(Math.abs(st.audio[0].t - 2.48) < 1e-9, `sound from frame 62 (2.48 s): ${st.audio[0].t}`);
      // Contiguous from there.
      for (let i = 1; i < st.video.length; i++) assert.ok(Math.abs(st.video[i].t - st.video[i - 1].t - 1 / 25) < 1e-6, `contiguous after a seek from memory (${i})`);
      // Far forward: a restart.
      st.seek(150.039);
      await until(() => st.video.length && st.audio.length, 'cold seek picture and PCM');
      assert.strictEqual(st.rs.spawns, spawns + 1);
      assert.ok(Math.abs(st.video[0].t - 150) < 1e-9 && st.video[0].key);
      assert.deepStrictEqual(st.seeked.at(-1), { type: 'seeked', gen: st.gen, t: 150 });
      assert.strictEqual(st.audio[0].t, 150);
      // A step back before the stream's start: one restart REMOTE_STEP_BACK_LEAD_S (2.5 s) earlier (sound from the target), then steps back from memory.
      st.hold = false;
      st.holdAt = 157; // paused: the webview reads 7 s past the shown frame (small packets) before it stops asking
      st.seek(149.97);
      await until(() => {
        // Only ask for another batch once sound has arrived; polling `more` while audio ffmpeg is still starting
        // on a busy CI runner pumps video past 167 s and evicts the 147.46 s lead from HISTORY_MAX_S (20 s).
        if (st.hold && !st.audio.length && st.rs.aEnd > st.rs.aNext) st.more();
        return st.hold && st.audio.length;
      }, 'packets and sound after the step back');
      assert.strictEqual(st.rs.spawns, spawns + 2);
      const { REMOTE_STEP_BACK_LEAD_S } = require('../../src/stream');
      const expectedStart = (Math.floor(149.97 * 25 + 1e-6) - Math.round(25 * REMOTE_STEP_BACK_LEAD_S)) / 25;
      assert.ok(Math.abs(st.video[0].t - expectedStart) < 1e-9 && st.video[0].key, `stream from ${REMOTE_STEP_BACK_LEAD_S} s before: ${st.video[0].t}`);
      assert.ok(Math.abs(st.audio[0].t - 149.96) < 1e-9, `sound from the target: ${st.audio[0].t}`);
      await until(() => st.rs.base + st.rs.aEnd / 48000 >= 150, 'sound held over the steps back');
      for (const t of [149.93, 149.89, 149.5, 148.0]) {
        st.seek(t);
        await until(() => st.video.length, `${t}: a picture from memory`);
        assert.ok(st.video[0].t <= t && st.video[0].key, `${t}: from a keyframe before`);
      }
      assert.strictEqual(st.rs.spawns, spawns + 2, 'steps back from memory');
    } finally {
      st.rs.dispose();
    }
  }
  step('region reuse');
  // Jump between two regions, then read past the cached picture and sound into a live continuation.
  {
    const st = driver(tools, file, pr, { encoder: 'libx264' });
    const videoEnds = [];
    const post = st.rs.post;
    st.rs.post = (m) => {
      if (m.type === 'batch' && m.gen === st.gen && m.videoEnd) videoEnds.push(m.gen);
      return post(m);
    };
    const holdAt = (t) => { st.hold = false; st.holdAt = t; };
    const ready = (t) => until(() => st.hold && st.rs.base + st.rs.aEnd / 48000 > t, `paused at ${t} with audio`);
    try {
      st.limit = 2048;
      holdAt(3);
      await st.rs.open();
      st.more();
      await ready(3);
      holdAt(153);
      st.seek(150);
      await ready(153);
      const spawns = st.rs.spawns;
      const launch = st.rs.launch;
      const launches = [];
      st.rs.launch = (t, audio) => { launches.push({ t, audio: !!audio }); return launch.call(st.rs, t, audio); };
      for (const t of [1, 151, 1]) {
        holdAt(t + 0.5);
        st.seek(t);
        await until(() => st.hold && st.audio.length, `archived picture and sound at ${t}`);
        assert.ok(st.video[0].key && st.video[0].t <= t);
        assert.strictEqual(st.audio[0].t, t);
        assert.strictEqual(st.rs.spawns, spawns);
        assert.deepStrictEqual(launches, [], 'neither ffmpeg pipe starts on a cache hit');
      }
      assert.strictEqual(st.rs.proc, null);
      assert.strictEqual(st.rs.videoEnded, false);
      const videoAt = st.rs.vBase + st.rs.frameIndex / pr.video.fps;
      const audioAt = st.rs.base + st.rs.aEnd / 48000;
      holdAt(Math.max(videoAt, audioAt) + 1);
      st.more();
      await until(() => {
        if (!st.hold) return false;
        if (st.audio.some((a) => a.t >= audioAt)) return true;
        // The independent audio process may still be starting when the picture reaches the hold point.
        if (!st.rs.audioProc || st.rs.aEnd > st.rs.aNext) st.more();
        return false;
      }, 'both pipes resume beyond their cached data');
      assert.deepStrictEqual(launches.find((p) => !p.audio), { t: videoAt, audio: false });
      assert.deepStrictEqual(launches.find((p) => p.audio), { t: audioAt, audio: true });
      for (let i = 1; i < st.video.length; i++) {
        assert.ok(Math.abs(st.video[i].t - st.video[i - 1].t - 1 / pr.video.fps) < 1e-9, 'continuation has no picture gap');
      }
      let audioT = 1;
      for (const a of st.audio) {
        assert.ok(Math.abs(a.t - audioT) < 1e-9, 'continuation has no audio gap');
        audioT += a.planes[0].length / a.sampleRate;
      }
      assert.deepStrictEqual(videoEnds, []);
      assert.strictEqual(st.eof, false);
      assert.deepStrictEqual(st.fails, []);
      out.regionReuse = 'A–B bounce without spawns, continuous picture and PCM past the cached boundary';
    } finally {
      st.rs.dispose();
    }
  }
  step('the scrub');
  // 3. Scrubbing: after a burst of seeks the last target's frame comes from real ffmpeg. How few starts a burst
  // makes is timing, pinned on a fake clock in test/vitest/encoded-stream.test.ts ("seek bursts").
  {
    const st = driver(tools, file, pr);
    // Small batches and a stop after the first: the stream must hold no target of the burst, or it rightly answers
    // that one from memory, from the keyframe before it.
    st.limit = 8 * 1024;
    st.holdAt = 0;
    await st.rs.handle({ type: 'open' });
    st.more();
    await until(() => st.hold, 'playing before the scrub');
    st.hold = false;
    const s0 = st.rs.spawns;
    for (let i = 0; i < 25; i++) st.seek(20 + i * 5.3);
    const target = Math.floor((20 + 24 * 5.3) * 25 + 1e-6) / 25;
    const t0 = Date.now();
    await until(() => st.video.length, 'the stream for the last target');
    assert.strictEqual(st.seeked.length, 25, 'every seek answered');
    assert.ok(
      st.video[0].key && Math.abs(st.video[0].t - target) < 1e-9,
      `the last target: from ${st.video[0].t} for ${target}`,
    );
    await until(() => st.video.some((p) => Math.abs(p.t - target) < 1e-9), `the frame at the last target ${target}`);
    out.scrub = { seeks: 25, starts: st.rs.spawns - s0, lastFrameMs: Date.now() - t0 };
    // 4. Nothing after dispose: no seek, more or start runs ffmpeg again.
    st.rs.dispose();
    const s1 = st.rs.spawns;
    st.seek(42);
    await st.rs.handle({ type: 'more', gen: st.gen });
    st.rs.startAt(10);
    // A deferred start would be the one way to spawn later; late events on a fake clock are in encoded-stream.test.ts.
    assert.strictEqual(st.rs.startTimer, null);
    assert.strictEqual(st.rs.admission, null);
    assert.strictEqual(st.rs.spawns, s1, 'no ffmpeg after dispose');
    assert.strictEqual(st.rs.proc, null);
  }
  step('the encoder fallback');
  // 5. A GPU encoder that fails (here VAAPI with no device) falls back to libx264 and the stream goes on.
  {
    let failedEnc = null;
    const st = driver(tools, file, pr, { encoder: 'h264_vaapi', device: path.join(dir, 'no-such-device'), onEncoderFail: (e) => { failedEnc = e; } });
    await st.rs.handle({ type: 'open' });
    st.rs.handle({ type: 'more', gen: 0, limit: 1 << 20 });
    await until(() => st.video.length >= 50 || st.fails.length, '50 packets after the fallback');
    st.rs.dispose();
    assert.strictEqual(failedEnc, 'h264_vaapi');
    assert.strictEqual(st.rs.encoder, 'libx264');
    assert.deepStrictEqual(st.fails, []);
    assert.ok(st.video.length >= 50 && st.video[0].t === 0 && st.video[0].key, `${st.video.length} packets after the fallback`);
  }
  step('the long sound tail');
  const tail = path.join(dir, 'short_picture_long_pcm.mkv');
  // Like makeClips: another run may be reading this clip in the shared folder, so it is never rewritten in place.
  const tailPart = `${tail}.${process.pid}.part.mkv`;
  const made = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=48000:duration=28', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le', tailPart], { encoding: 'utf8' });
  assert.strictEqual(made.status, 0, made.stderr);
  try { fs.renameSync(tailPart, tail); } catch (e) {
    if (!fs.existsSync(tail)) throw e;
    fs.rmSync(tailPart, { force: true });
  }
  const tailProbe = await ff.probe(tools, tail);
  // A pending read wakes when only PCM arrives. With reads withheld, host PCM stays bounded.
  {
    const st = driver(tools, tail, tailProbe);
    await st.rs.handle({ type: 'open' });
    const pcm = st.rs.audioProc.stdout;
    pcm.pause();
    st.more();
    await until(() => st.rs.videoEnded && st.rs.waiting, 'picture EOF independently of the held PCM pipe');
    assert.strictEqual(st.video.length, 25);
    st.hold = true;
    pcm.resume();
    await until(() => st.audio.length > 0, 'PCM wakes a pending read after picture EOF');
    await until(() => pcm.isPaused(), 'PCM backpressure with no renderer reads');
    const queued = (st.rs.aEnd - st.rs.aNext) * 4;
    assert.ok(queued >= 4 * 48000 * 4 && queued <= 4 * 48000 * 4 + 128 * 1024, `${queued} PCM bytes queued`);
    assert.strictEqual(st.eof, false);
    st.hold = false;
    st.more();
    await until(() => st.eof, 'EOF after all the PCM tail batches');
    checkAudio(st.audio, 28 * 48000, true);
    assert.ok(st.rs.aStore[0].s >= 7 * 48000, 'audio history rolls forward during a long tail');
    assert.deepStrictEqual(st.fails, []);
    st.rs.dispose();
    out.audioTail = '25 frames + 28 s PCM';
  }
  step('the hardware retry');
  // Reproduce a hardware failure after some picture has been sent and PCM has only been read.
  // Use real libx264 output for the first child too, so the regression needs no working GPU.
  {
    const st = driver(tools, file, pr);
    st.holdAt = 0.5;
    await st.rs.handle({ type: 'open' });
    const audio = st.rs.audioProc;
    audio.stdout.pause();
    st.more();
    await until(() => st.hold, 'video sent before PCM');
    assert.strictEqual(st.rs.aNext, 0);
    audio.stdout.resume();
    await until(() => st.rs.aEnd >= 48000, 'PCM buffered across video restart point');
    st.rs.encoder = 'h264_nvenc'; // exercise the hardware retry on this real child's close event
    const next = st.video.length;
    st.rs.proc.kill("SIGKILL"); // SIGTERM is ignored by an ffmpeg blocked on a full pipe (Linux)
    await until(() => st.rs.spawns === 2, 'signal-killed GPU stream retries on CPU');
    assert.strictEqual(st.rs.audioProc, audio, 'the original PCM process survives the retry');
    st.hold = false;
    st.more();
    await until(() => st.video.length >= next + 5 && st.audio.length, 'picture and PCM after fallback');
    assert.ok(st.video[next].key && Math.abs(st.video[next].t - next / 25) < 1e-9, 'CPU splice starts at first unsent frame');
    assert.strictEqual(st.audio[0].t, 0, 'unsent audio before video splice is preserved');
    checkAudio(st.audio, st.rs.aNext);
    assert.deepStrictEqual(st.fails, []);
    st.rs.dispose();
    out.splice = 'contiguous video and PCM';
  }
  {
    const st = driver(tools, file, pr, { encoder: 'libx264' });
    await st.rs.handle({ type: 'open' });
    st.rs.proc.kill("SIGKILL"); // SIGTERM is ignored by an ffmpeg blocked on a full pipe (Linux)
    st.more();
    await until(() => st.fails.length, 'signal-killed CPU stream reports a failure');
    assert.match(st.fails[0], /signal SIGKILL/);
    assert.strictEqual(st.eof, false);
    st.rs.dispose();
    out.signal = 'failure, not EOF';
  }
  // 6. This machine's own ffmpeg: what the probe picks (informational: any answer is valid).
  const pick = await rsm.probeEncoder(tools.ffmpeg, ff.run);
  out.encoderHere = `${pick.encoder}${pick.device ? ` ${pick.device}` : ''} (${pick.tried.map((x) => `${x.encoder} ${x.ok ? 'ok' : 'no'}`).join(', ') || 'no GPU encoder built in'})`;
  if (pick.encoder !== 'libx264') {
    // The GPU encoder's stream is in sync too.
    const st = driver(tools, clips.gapAudio, await ff.probe(tools, clips.gapAudio), { encoder: pick.encoder, device: pick.device });
    await st.rs.handle({ type: 'open' });
    const done = st.ended();
    st.rs.handle({ type: 'more', gen: 0, limit: 1 << 20 });
    await done;
    st.rs.dispose();
    assert.strictEqual(st.rs.encoder, pick.encoder, 'no fallback');
    out[`gapAudio@0 ${pick.encoder}`] = checkSync(`gapAudio with ${pick.encoder}`, st.video, st.audio, 30000 / 1001, 0);
  }
  return out;
}

(async () => {
  unit();
  await probeFake();
  // VPE_RS_FFMPEG: another ffmpeg for the stream (e.g. one whose GPU encoder works with this driver).
  const tools = await ff.locateTools(process.env.VPE_RS_FFMPEG || '', '');
  if (!tools) { finish('remotestream_test: ok (unit only; no ffmpeg on PATH)'); return; }
  const out = await withFfmpeg(tools);
  console.log(JSON.stringify(out));
  finish('remotestream_test: ok');
})().catch((e) => { console.error(e); process.exitCode = 1; }).finally(() => remoteAudio.close());
