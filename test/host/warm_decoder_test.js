'use strict';
// node test/run.js unit --grep warm_decoder: how the stream uses Live transcode's kept-running decoder
// (src/ts/decode/stream warmSegment): the GPU session, the stream's fallback to ffmpeg per seek; with ffmpeg on PATH,
// generated H.264 and HEVC clips with B-frames (HEVC: open GOP) land on the exact frame after every jump. The decoder
// (src/warm-decoder.js) on fake processes is in test/vitest/warm-decoder.test.ts.
const { finish } = require('../lib/finish');
const { removeTempDir } = require('../lib/remove-temp-dir');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { spawn, spawnSync } = require('child_process');
const W = require('../../src/warm-decoder');
const { EncodedStream } = require('../../src/stream');
const { createGpuSessions } = require('../../src/gpu-session-arbiter');

const PROBED = (over = {}) => ({
  duration: 60, audio: null, formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
  video: { index: 0, codec: 'hevc', pixFmt: 'yuv420p10le', width: 1920, height: 1080, fps: 25, cfr: true, fileStart: 0, startTime: 0, fieldOrder: 'progressive', ...over },
});

const { tsPacket } = require('../lib/ts-packet');

// ---- Fake processes ---------------------------------------------------------------------------------------------
function fakeProc(argv) {
  const p = new EventEmitter();
  Object.assign(p, { argv, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: 1 });
  p.kill = (sig) => { if (p.exitCode !== null || p.signalCode) return; p.signalCode = sig; setImmediate(() => p.emit('close', null, sig)); };
  p.exit = (code) => { p.exitCode = code; setImmediate(() => p.emit('close', code, null)); };
  return p;
}
/** One encoded frame as the warm process writes it: a video PES with its length. */
function outFrame(pts, key) {
  const au = key ? [0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 1, 0, 0, 1, 0x65, 0x88] : [0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 0x41, 1];
  const b = tsPacket(0x100, { pes: { pts }, len: 3 + 5 + au.length });
  Buffer.from(au).copy(b, 18);
  return b;
}
// A fixed sleep loses to a fake process's setImmediate close on a busy machine: the timers phase runs first.
async function until(ready, why, ms = 10000) {
  const end = Date.now() + ms;
  while (!ready()) {
    assert.ok(Date.now() < end, `${why} (waited ${ms} ms)`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

(async () => {
  // ---- The stream's use of it (fakes) ---------------------------------------------------------------------------
  /** No spawn throttle (src/ts/decode/stream SPAWN_GAP_MS): each seek starts at once. */
  const quiet = (s) => { s.lastSpawnAt = -Infinity; s.lastSeekAt = -Infinity; };
  function make({ encoder = 'libx264', probed = PROBED(), gpu = createGpuSessions(8), warm = true } = {}) {
    const logs = [];
    const s = new EncodedStream({
      tools: { ffmpeg: 'ffmpeg', gpuFilters: new Set(['scale_cuda', 'hwdownload']) }, file: 'in.mp4', post: () => {}, log: (m) => logs.push(m),
      remote: false, maxHeight: 1080, encoder, cpuEncoder: 'libx264', gpuSessions: gpu, probed, warm,
    });
    s.fps = 25;
    s.sizeVideo();
    const launched = [];
    s.launch = (t) => { const p = fakeProc([]); p.t = t; p.err = { text: '' }; launched.push(p); return p; };
    const warmProcs = [];
    s.spawnWarm = (cmd, a) => { const p = fakeProc(a); warmProcs.push(p); return p; };
    return { s, logs, launched, warmProcs };
  }
  { // A paused start comes from the warm process; a playing seek starts ffmpeg; play keeps the warm one for later.
    const { s, logs, launched, warmProcs } = make();
    s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.strictEqual(launched.length, 0, 'the paused open: no ffmpeg of its own');
    assert.strictEqual(warmProcs.length, 2, 'the warm process and its first remux');
    const argv = warmProcs[0].argv;
    assert.ok(argv.includes('pipe:0') && argv.includes('passthrough') && argv[argv.indexOf('-f', argv.indexOf('-omit_video_pes_length')) + 1] === 'mpegts', argv.join(' '));
    assert.ok(!argv.includes('-ss') && !argv.includes('-r'), 'no seek, no frame-rate conversion');
    assert.match(argv[argv.indexOf('-vf') + 1], /^select=/);
    assert.ok(argv.includes(String(Math.round(25 * 0.5))), '0.5 s keyframes (paused starts)');
    assert.ok(s.proc.warm);
    assert.ok(logs.some((l) => /kept-running decoder started/.test(l)) && logs.some((l) => /remote stream from 0\.000 s.*kept-running decoder/.test(l)));
    quiet(s); s.handle({ type: 'seek', gen: 1, t: 30, playing: false });
    assert.strictEqual(warmProcs.length, 3, 'a jump: a remux, no new process');
    assert.strictEqual(launched.length, 0);
    quiet(s); s.handle({ type: 'seek', gen: 2, t: 45, playing: true });
    assert.strictEqual(launched.length, 1, 'playing: ffmpeg as before (2 s keyframes)');
    assert.ok(s.warm && !s.warm.dead, 'kept for the next paused jump');
    quiet(s); s.handle({ type: 'seek', gen: 3, t: 12, playing: false });
    assert.strictEqual(launched.length, 1);
    assert.strictEqual(warmProcs.length, 4);
    // Compare: the page says this tile no longer sets the clock: the warm one goes at the next start.
    quiet(s); s.handle({ type: 'seek', gen: 4, t: 50, playing: false, warm: false });
    assert.strictEqual(launched.length, 2);
    assert.strictEqual(s.warm, null);
    s.dispose();
  }
  { // Sources and encoders that do not qualify start ffmpeg as before.
    for (const o of [{ probed: PROBED({ cfr: false }) }, { probed: PROBED({ codec: 'vp9' }) }, { encoder: 'h264_qsv' }, { warm: false }]) {
      const { s, launched, warmProcs } = make(o);
      s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
      assert.strictEqual(warmProcs.length, 0, JSON.stringify(o));
      assert.strictEqual(launched.length, 1);
      s.dispose();
    }
  }
  { // GPU encoder sessions: the warm process holds one; none free: ffmpeg as before.
    const gpu = createGpuSessions(1);
    const a = make({ encoder: 'h264_nvenc', gpu });
    a.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.deepStrictEqual(gpu.counts(), { warm: 1 }, 'the warm session only: the stream has no encoder of its own');
    assert.ok(a.warmProcs[0].argv.includes('-forced-idr'));
    const b = make({ encoder: 'h264_nvenc', gpu });
    b.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.strictEqual(b.warmProcs.length, 0, 'over the budget: no warm process');
    assert.strictEqual(b.launched.length, 1);
    a.s.handle({ type: 'hidden', on: true });
    assert.strictEqual(a.s.warm, null, 'hidden: the warm process stops');
    assert.deepStrictEqual(gpu.counts(), { warm: 1 }, 'its session goes back only when its processes have exited');
    await until(() => gpu.used === 0, 'the warm session back once its processes exited');
    a.s.dispose();
    b.s.dispose();
  }
  { // A failure: back to ffmpeg per seek, from the first frame not sent.
    const { s, logs, launched, warmProcs } = make();
    s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    const seg = s.proc;
    warmProcs[0].stdout.write(outFrame(seg.S, false)); // not an IDR
    await until(() => launched.length > 0, 'ffmpeg per seek after the failure');
    assert.ok(logs.some((l) => /kept-running decoder failed \(.*not an IDR/.test(l)), logs.join('\n'));
    assert.strictEqual(launched.length, 1);
    assert.strictEqual(launched[0].t, 0);
    quiet(s); s.handle({ type: 'seek', gen: 1, t: 20, playing: false });
    assert.strictEqual(launched.length, 2, 'stays off for this video');
    assert.strictEqual(warmProcs.length, 2);
    s.dispose();
  }

  { // A stall (no picture stallMs after the target was fed, as under heavy CPU load) is temporary: this seek goes to
    // ffmpeg at once, and after a while the kept-running decoder is tried again; a tone-mapper is not blamed for it.
    const stall = async (s, warmProcs, perSeek) => {
      s.warmStallMs = 30; // the stream's test hook for the 5 s stall limit
      s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
      warmProcs[0].stdin.resume();
      for (let i = 0; i <= 3; i++) warmProcs[1].stdout.write(tsPacket(0x100, { pes: { pts: W.firstS(25) + i / 25 } }));
      await until(() => perSeek.length > 0, 'ffmpeg per seek after the stall');
    };
    const { s, logs, launched, warmProcs } = make();
    await stall(s, warmProcs, launched);
    assert.ok(logs.some((l) => /no picture 30 ms/.test(l)), logs.join('\n'));
    assert.strictEqual(launched.length, 1, 'this seek: ffmpeg at once');
    assert.strictEqual(launched[0].t, 0);
    quiet(s); s.handle({ type: 'seek', gen: 1, t: 20, playing: false });
    assert.strictEqual(launched.length, 2, 'right after it: ffmpeg per seek');
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * 60 * 1000;
    try { quiet(s); s.handle({ type: 'seek', gen: 2, t: 30, playing: false }); } finally { Date.now = realNow; }
    assert.strictEqual(launched.length, 2, 'minutes later: the kept-running decoder again');
    assert.ok(s.proc && s.proc.warm);
    s.dispose();
    // HDR on a hardware tone-mapper that has not given a frame yet: a stall does not mark it bad.
    const tools = { ffmpeg: 'ffmpeg', gpuFilters: new Set(['scale_cuda', 'hwdownload', 'hwupload', 'libplacebo', 'tonemap_opencl']) };
    const h = new EncodedStream({
      tools, file: 'in.mp4', post: () => {}, log: () => {}, remote: false, maxHeight: 1080, encoder: 'h264_nvenc', cpuEncoder: 'libx264',
      gpuSessions: createGpuSessions(8), probed: PROBED({ pixFmt: 'yuv420p10le', colorTransfer: 'smpte2084', colorPrimaries: 'bt2020' }),
    });
    h.fps = 25;
    h.sizeVideo();
    const hLaunched = [];
    h.launch = (t) => { const p = fakeProc([]); p.t = t; p.err = { text: '' }; hLaunched.push(p); return p; };
    const hw = [];
    h.spawnWarm = (cmd, a) => { const p = fakeProc(a); hw.push(p); return p; };
    await stall(h, hw, hLaunched);
    assert.strictEqual(h.badTonemap.size, 0, 'the tone-mapper is not blamed for a stall');
    h.dispose();
  }

  { // Pre-target stall: if the warm process stops consuming stdin during pre-roll (backpressure before any target
    // packet is fed), the no-progress deadline still fires, releases the GPU session, and retries the seek via ffmpeg.
    const gpu = createGpuSessions(8);
    const { s, logs, launched, warmProcs } = make({ encoder: 'h264_nvenc', gpu });
    s.warmStallMs = 30;
    s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.deepStrictEqual(gpu.counts(), { warm: 1 }, 'warm process holds a GPU session');
    // Hold stdin backpressured (returns false, never emits 'drain') and feed only pre-roll packets (pts < S).
    warmProcs[0].stdin.write = () => false;
    warmProcs[1].stdout.write(tsPacket(0x100, { pes: { pts: W.firstS(25) - 2 / 25 } }));
    await until(() => launched.length > 0, 'ffmpeg per seek after the pre-target stall');
    assert.strictEqual(s.warm, null, 'warm process disposed on pre-target stall');
    await until(() => !gpu.counts().warm, 'GPU reservation released on pre-target stall, once its processes exited');
    assert.deepStrictEqual(gpu.counts(), { 'stream-priority': 1 }, 'the restart was admitted: the per-seek ffmpeg holds the stream\'s session');
    assert.strictEqual(launched.length, 1, 'pending seek retried via per-seek ffmpeg');
    assert.strictEqual(launched[0].t, 0);
    assert.ok(logs.some((l) => /kept-running decoder stalled/.test(l)), logs.join('\n'));
    s.dispose();
    assert.strictEqual(gpu.used, 0, 'dispose gives it back');
  }

  { // HDR: a hardware tone-mapper that never gave a frame fails the warm process (libplacebo without a Vulkan device, seen
    // with a 2024 ffmpeg and NVENC): the tone-mapper is dropped, not the warm process, and no per-seek ffmpeg tries it again.
    // Every stream with the same ffmpeg (one tools object per check) skips it from then on: no second failed start.
    const tools = { ffmpeg: 'ffmpeg', gpuFilters: new Set(['scale_cuda', 'hwdownload', 'hwupload', 'libplacebo', 'tonemap_opencl']) };
    const pq = PROBED({ pixFmt: 'yuv420p10le', colorTransfer: 'smpte2084', colorPrimaries: 'bt2020' });
    const mk = () => {
      const logs = [];
      const s = new EncodedStream({
        tools, file: 'in.mp4', post: () => {}, log: (m) => logs.push(m), remote: false, maxHeight: 1080, encoder: 'h264_nvenc',
        cpuEncoder: 'libx264', gpuSessions: createGpuSessions(8), probed: pq,
      });
      s.fps = 25;
      s.sizeVideo();
      const launched = [];
      s.launch = (t) => { const p = fakeProc([]); p.t = t; p.err = { text: '' }; launched.push(p); return p; };
      const warmProcs = [];
      s.spawnWarm = (cmd, a) => { const p = fakeProc(a); warmProcs.push(p); return p; };
      return { s, logs, launched, warmProcs };
    };
    const a = mk();
    a.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.match(a.warmProcs[0].argv.join(' '), /libplacebo=/);
    a.warmProcs[0].exit(4294967274); // Invalid argument, before any frame
    await until(() => a.logs.some((l) => /tone-mapping failed|kept-running decoder failed/.test(l)), 'the stream sees the exit');
    assert.ok(a.logs.some((l) => /libplacebo HDR tone-mapping failed/.test(l)), a.logs.join('\n'));
    assert.ok(!a.logs.some((l) => /kept-running decoder failed/.test(l)), 'the warm process is not blamed');
    assert.strictEqual(a.launched.length, 0, 'no per-seek ffmpeg with the failed tone-mapper');
    const again = a.warmProcs.filter((p) => p.argv.includes('pipe:0') && /tonemap_opencl/.test(p.argv.join(' ')));
    assert.strictEqual(again.length, 1, 'a new warm process with the next tone-mapper');
    const b = mk();
    b.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.ok(!/libplacebo=/.test(b.warmProcs[0].argv.join(' ')) && /tonemap_opencl/.test(b.warmProcs[0].argv.join(' ')),
      'the next video with this ffmpeg skips the failed tone-mapper');
    a.s.dispose();
    b.s.dispose();
  }

  // ---- Real ffmpeg: every landing is the exact frame ----------------------------------------------------------
  const ff = spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8', windowsHide: true });
  if (ff.status !== 0) { console.log('warm decoder: no ffmpeg on PATH, real-process checks skipped'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-warm-'));
  try {
    // Frame n shows its number in binary: 9 columns of 32 px, white for a 1. Noise on top makes frames of a real size
    // (a clip small enough to fit the pipe would reach its end at once, which ends a warm process by design).
    // 25 fps, and the NTSC-style rates whose frames are not on whole milliseconds (23.976, 47.952).
    const clips = [['h264', 'libx264', ['-bf', '3', '-g', '50', '-sc_threshold', '0'], '25'],
      ['h264', 'libx264', ['-bf', '3', '-g', '50', '-sc_threshold', '0'], '24000/1001'],
      ['h264', 'libx264', ['-bf', '3', '-g', '50', '-sc_threshold', '0'], '48000/1001']];
    // Lower CRF on x265 so 50–100 frames don't fit inside Linux's 64 KB pipe buffer and hit EOF on mid-clip jumps.
    const x265 = ['-crf', '14', '-x265-params', 'keyint=50:min-keyint=50:bframes=3:open-gop=1:scenecut=0:log-level=error'];
    if (/libx265/.test(ff.stdout)) clips.push(['hevc', 'libx265', x265, '25'], ['hevc', 'libx265', x265, '24000/1001']);
    const bits = String.raw`format=yuv420p,geq=lum='if(bitand(N\,pow(2\,floor(X/32)))\,235\,16)':cb=128:cr=128,noise=alls=30:allf=t`;
    for (const [codec, enc, opts, rate] of clips) {
      const [rn, rd = 1] = rate.split('/').map(Number);
      const fps = rn / rd;
      const file = path.join(dir, `${codec}-${rn}.mkv`);
      const mk = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `nullsrc=s=288x160:r=${rate}`, '-frames:v', '300',
        '-vf', bits, '-c:v', enc, ...opts, '-pix_fmt', 'yuv420p', file], { encoding: 'utf8', windowsHide: true });
      assert.strictEqual(mk.status, 0, mk.stderr);
      const probed = await require('../../src/ffmpeg').probe({ ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' }, file);
      assert.strictEqual(W.warmSourceRefusal(probed), '', `${codec}: ${W.warmSourceRefusal(probed)}`);
      const s = new EncodedStream({ tools: { ffmpeg: 'ffmpeg', gpuFilters: new Set() }, file, post: () => {}, log: () => {}, remote: false,
        maxHeight: 1080, encoder: 'libx264', cpuEncoder: 'libx264', gpuSessions: createGpuSessions(8), probed });
      // MKV times are whole milliseconds: its average rate can be a little off the nominal one (47.952055 for 47.952048).
      assert.ok(Math.abs(probed.video.fps / fps - 1) < 1e-5, `${rate}: probed ${probed.video.fps}`);
      s.fps = probed.video.fps;
      s.directStreamFailed = true; // a small H.264 clip would be copied (Direct Stream), not re-encoded
      s.sizeVideo();
      const argv = s.args(0, false, { warm: true });
      const make = () => new W.WarmDecoder({ ffmpeg: 'ffmpeg', argv, key: 'k', file, streamIndex: probed.video.index, fps: probed.video.fps,
        fileStart: probed.video.fileStart, duration: probed.duration, codec,
        spawn: (cmd, a) => spawn(cmd, a, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }) });
      let dec = make();
      let processes = 1;
      // Jumps whose remux fed the clip's last frame (299), read from the timeline fed to the process (S + frames past
      // the target), not from the decoder's own "ended": a process that ends early does not count.
      let toEnd = 0;
      let lastFedToEnd = false;
      try {
        // Back and forth, on keyframes (0, 50, 100), one before and after one, deep into a GOP, near the end.
        for (const n of [37, 100, 99, 151, 50, 12, 250, 201, 0, 149, 296, 120]) {
          let seg = dec.segment(n / fps);
          if (!seg) { // only the source's end may end a warm process
            assert.ok(dec.ended && lastFedToEnd, `${codec} ${rate}: the process before the jump to ${n} ended before the source's end: ${dec.err}`);
            dec.dispose(); dec = make(); processes++; seg = dec.segment(n / fps);
          }
          assert.ok(seg);
          const first = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`${codec} ${rate} frame ${n}: no picture`)), 8000);
            seg.stdout.once('data', (d) => { clearTimeout(timer); resolve(d); });
            seg.once('close', (code) => { if (code) { clearTimeout(timer); reject(new Error(`${codec} ${rate} frame ${n}: ${seg.err.text}`)); } });
          });
          seg.kill();
          lastFedToEnd = dec.fedUntil >= seg.S + (299 - n - 0.5) / probed.video.fps;
          if (lastFedToEnd) toEnd++;
          const y = spawnSync('ffmpeg', ['-v', 'error', '-f', 'h264', '-i', 'pipe:0', '-frames:v', '1', '-pix_fmt', 'yuv420p', '-f', 'rawvideo', 'pipe:1'],
            { input: first, windowsHide: true });
          const Y = y.stdout; // 288 x 160, the Y plane first
          let shown = 0;
          for (let bit = 0; bit < 9; bit++) {
            let sum = 0;
            for (let row = 40; row < 120; row++) for (let x = bit * 32 + 8; x < bit * 32 + 24; x++) sum += Y[row * 288 + x];
            if (sum / (80 * 16) > 125) shown |= 1 << bit;
          }
          assert.strictEqual(shown, n, `${codec} ${rate}: the jump to frame ${n} shows frame ${shown}`);
        }
        // How many jumps reach the source's end is the machine's timing (the remux outruns a slow reader and finishes the
        // clip before the picture is taken), so restarts are bounded by those jumps, not by a fixed count.
        assert.ok(processes - 1 <= toEnd, `${codec} ${rate}: ${processes} processes for ${toEnd} jump(s) that reached the source's end`);
        console.log(`warm decoder: ${codec} ${rate} fps (${enc}, B-frames${codec === 'hevc' ? ', open GOP' : ''}): 12 jumps on the exact frame, ${processes} process(es), ${toEnd} jump(s) to the end`);
      } finally { dec.dispose(); }
    }
  } finally { removeTempDir(dir); }
})().then(() => finish('warm_decoder_test ok'), (e) => { console.error(e); process.exit(1); });
