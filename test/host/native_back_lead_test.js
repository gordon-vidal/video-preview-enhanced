'use strict';
// node test/run.js unit --grep native_back_lead: a paused step back asks native ffmpeg (src/native.js) for `back: n`
// pictures before its target. ffmpeg starts at the frame-aligned lead start (src/ts/back-lead.ts leadStart), the
// sound still starts at the target, the target check and overshoot retry key on the lead start, labels are
// (startIdx + i) / fps, and the picture on the target's label is the one a seek without lead shows. The real-ffmpeg
// part checks that on generated VFR and open-GOP clips, picture by picture.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { execFileSync, spawnSync } = require('child_process');
const ff = require('../../src/ffmpeg');
const { NativeDecoder } = require('../../src/native');
const { LeadResampler } = require('../../src/back-lead');
const { Resampler } = require('../../src/nativepts');

const FPS = 25;
const near = (a, b, eps, why) => assert.ok(Math.abs(a - b) <= eps, `${why}: ${a} vs ${b}`);

function fakePipe() {
  return Object.assign(new EventEmitter(), {
    paused: false, isPaused() { return this.paused; }, pause() { this.paused = true; }, resume() { this.paused = false; },
    destroy() {}, setEncoding() {},
  });
}

/** A NativeDecoder whose ffmpeg runs are fakes the test feeds with pictures, stamps and sound. */
function fakeDecoder() {
  const sent = [];
  const launches = [];
  const nd = new NativeDecoder({
    probed: { duration: 10, video: { index: 0, codec: 'h264', pixFmt: 'yuv420p', width: 2, height: 2, fps: FPS, timeBase: '1/90000' }, audio: { index: 1 } },
    method: 'none', log() {}, post() {}, postRaw: (m) => sent.push(m),
  });
  Object.assign(nd, { fps: FPS, w: 2, h: 2, stampOrigin: 0 });
  nd.launch = (t, seekAt = t) => {
    const proc = Object.assign(new EventEmitter(), {
      stdout: fakePipe(), stderr: fakePipe(), exitCode: null, signalCode: null, pid: 1, kill() { this.killed = true; },
      t, seekAt, stamped: true, timeBase: [1, 90000], method: 'none', gpuFilter: '', w: 2, h: 2, deep: false,
      startedAt: Date.now(), read: 0, err: { text: '', clipped: false }, n: 0,
    });
    proc.stdio = [null, proc.stdout, proc.stderr, fakePipe(), fakePipe()];
    launches.push(proc);
    return proc;
  };
  /** One decoded picture at source time `sec`, stamp first (a picture waits for its stamp either way). */
  const picture = (proc, sec) => {
    proc.stdio[4].emit('data', `frame:${proc.n++} pts:${Math.round(sec * 90000)} pts_time:${sec.toFixed(6)}\n`);
    proc.stdout.emit('data', Buffer.alloc(6, proc.n));
  };
  const seek = (gen, t, back) => {
    nd.handle({ type: 'seek', gen, t, ...(back !== undefined ? { back } : {}) });
    nd.credits = 1000;
  };
  const frames = (gen) => sent.filter((m) => m.type === 'ndv' && m.gen === gen);
  return { nd, sent, launches, picture, seek, frames };
}

function fakeRuns() {
  // A lead of 8 before frame 50: ffmpeg starts at frame 42, the sound at the target.
  let f = fakeDecoder();
  f.seek(1, 2.0, 8);
  let proc = f.launches.at(-1);
  assert.equal(proc.t, 42 / FPS, 'ffmpeg starts at the lead start');
  assert.equal(proc.seekAt, 42 / FPS);
  assert.equal(f.nd.audioFrom, 2.0, 'the sound starts at the target');
  assert.ok(proc.awaitingTarget, 'the target check keys on the lead start');
  assert.ok(proc.resampler instanceof LeadResampler);
  f.picture(proc, 1.64); // before the lead start (-ss decodes from the keyframe before): dropped
  for (let k = 42; k <= 55; k++) f.picture(proc, k / FPS);
  let got = f.frames(1);
  assert.deepEqual(got.map((m) => m.t), Array.from({ length: 14 }, (_, i) => (42 + i) / FPS), 'labels are (startIdx + i) / fps, exactly');
  assert.ok(got.every((m) => Math.abs(m.src - m.t) < 1e-9), 'each label carries its own picture');
  assert.equal(got.find((m) => m.t === 2.0).src, 2.0, 'the target label shows the target picture');
  // Sound decoded from the lead start: nothing before the target is sent.
  proc.stdio[3].emit('data', Buffer.alloc(48000 * 8 * 0.5));
  f.nd.flushWaiting();
  const sound = f.sent.filter((m) => m.type === 'nda' && m.gen === 1);
  assert.equal(sound.length, 1);
  near(sound[0].t, 2.0, 1 / 48000, 'the first sound sample is the target');
  assert.equal(sound[0].n, 48000 * 0.5 - Math.round((2.0 - 42 / FPS) * 48000));
  f.nd.dispose();

  // Clamped at 0: a lead longer than the frames before the target starts at the first frame.
  f = fakeDecoder();
  f.seek(1, 3 / FPS + 0.001, 8);
  proc = f.launches.at(-1);
  assert.equal(proc.t, 0, 'clamped at 0');
  assert.equal(f.nd.audioFrom, 3 / FPS);
  for (let k = 0; k <= 5; k++) f.picture(proc, k / FPS);
  assert.deepEqual(f.frames(1).map((m) => m.t), [0, 1, 2, 3, 4, 5].map((k) => k / FPS));
  f.nd.dispose();

  // Input -ss overshoots the lead start (unindexed streams): the retry backs off from the lead start, keeps the lead
  // and the sound's start at the target.
  f = fakeDecoder();
  f.seek(1, 2.0, 8);
  f.picture(f.launches.at(-1), 2.4);
  assert.equal(f.launches.length, 2, 'retried');
  proc = f.launches.at(-1);
  assert.equal(proc.t, 42 / FPS, 'the retry is still keyed to the lead start');
  assert.ok(proc.seekAt < 42 / FPS, `backed off to ${proc.seekAt}`);
  assert.equal(f.nd.audioFrom, 2.0);
  assert.ok(proc.resampler instanceof LeadResampler, 'the retry keeps the lead');
  for (let k = 30; k <= 52; k++) f.picture(proc, k / FPS);
  got = f.frames(1);
  assert.equal(got[0].t, 42 / FPS);
  assert.equal(got.find((m) => m.t === 2.0).src, 2.0);
  f.nd.dispose();

  // No lead (back absent or 0), and a later seek without one drops the lead.
  f = fakeDecoder();
  f.seek(1, 2.0, 8);
  f.seek(2, 2.0);
  proc = f.launches.at(-1);
  assert.equal(proc.t, 2.0);
  assert.equal(f.nd.audioFrom, -Infinity);
  assert.ok(proc.resampler instanceof Resampler);
  f.seek(3, 2.0, 0);
  assert.equal(f.launches.at(-1).t, 2.0);
  f.nd.dispose();

  // Unstamped / unanchored runs must never apply a lead (counting pictures across a VFR gap would shift the target).
  f = fakeDecoder();
  f.nd.noStamps = true;
  f.seek(1, 2.0, 8);
  assert.equal(f.launches.at(-1).t, 2.0, 'noStamps skips lead and launches at target');
  assert.equal(f.nd.lead, null);
  f.nd.dispose();

  f = fakeDecoder();
  f.nd.stampOrigin = NaN;
  f.seek(1, 2.0, 8);
  assert.equal(f.launches.at(-1).t, 2.0, 'non-finite stampOrigin skips lead and launches at target');
  f.nd.dispose();

  // Stamp-filter refusal during a lead restarts unstamped at the target (not the lead start).
  f = fakeDecoder();
  f.nd.tools = {};
  f.seek(1, 2.0, 8);
  proc = f.launches.at(-1);
  assert.equal(proc.t, 42 / FPS);
  proc.err.text = 'No such filter: metadata\n';
  proc.emit('close', 1, null);
  assert.equal(f.launches.length, 2, 'restarted after stamp refusal');
  assert.equal(f.launches.at(-1).t, 2.0, 'stamp refusal restarts at target, not lead start');
  assert.equal(f.nd.lead, null);
  f.nd.dispose();

  // Untrusted stamps mid-lead (before reaching the target) restart at the target.
  f = fakeDecoder();
  f.seek(1, 2.0, 8);
  proc = f.launches.at(-1);
  assert.equal(proc.t, 42 / FPS);
  f.nd.dropStamps(proc);
  assert.equal(f.launches.length, 2, 'restarted after dropStamps mid-lead');
  assert.equal(f.launches.at(-1).t, 2.0, 'dropStamps mid-lead restarts at target');
  assert.equal(f.nd.lead, null);
  f.nd.dispose();
}

/** Every picture of one native run after a seek to `t` with `back` pictures of lead: label -> { src, hash }. */
async function decode(tools, pr, file, t, back, until) {
  const fps = pr.video.fps;
  const out = new Map();
  let first = false;
  let done = false;
  const nd = new NativeDecoder({ tools, file, probed: pr, method: 'none', maxHeight: 96, maxQueued: 4, log() {},
    post: (m) => { if (m.type === 'batch' && m.eof && m.gen === 1) done = true; },
    postRaw: (m) => {
      if (m.type !== 'ndv') return;
      if (m.gen === 0) first = true;
      else if (m.gen === 1) {
        out.set(Math.round(m.t * fps), { t: m.t, src: m.src, hash: crypto.createHash('md5').update(m.data).digest('hex') });
        if (m.t >= until - 1e-9) done = true;
      }
      nd.handle({ type: 'more', gen: m.gen });
    } });
  await nd.handle({ type: 'open' });
  nd.handle({ type: 'more', gen: 0 });
  const end = Date.now() + 45000;
  // As in the player, the seek comes after the first picture (the origin of the source times) has shown.
  while (!first && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  if (t !== undefined) nd.handle({ type: 'seek', gen: 1, t, ...(back ? { back } : {}) });
  else nd.handle({ type: 'seek', gen: 1, t: 0 });
  nd.handle({ type: 'more', gen: 1 });
  while (!done && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  nd.dispose();
  assert.ok(done, `decoded to ${until} s`);
  return out;
}

/**
 * The lead slots a run from `start` should give (label index -> source time): pictures on the absolute slot grid,
 * the earlier one when two meet on a slot, a gap held by the picture before it, and slots before the first decoded
 * picture (the first at or after the lead start, where ffmpeg's -ss lands) held by that picture.
 */
function leadModel(srcs, start, target, fps) {
  const out = new Map();
  let next = start;
  let last = null;
  for (const s of srcs) {
    if (s < start / fps - 0.0005) continue;
    const reached = s >= target / fps - 0.0005;
    const slot = reached ? Math.max(next, target) : Math.min(target - 1, Math.floor(s * fps + 0.5 + 1e-6));
    if (slot < next) continue;
    for (; next < slot; next++) out.set(next, last ?? s);
    out.set(next++, s);
    last = s;
    if (reached) break;
  }
  return out;
}

async function realClips(tools, dir) {
  const make = (name, args) => {
    const file = path.join(dir, name);
    execFileSync(tools.ffmpeg, ['-v', 'error', '-y', ...args, file], { windowsHide: true });
    return file;
  };
  const pictures = (n, missing = []) => Array.from({ length: n }, (_, i) => i).filter((i) => !missing.includes(i)).map((i) => i / 25);
  const clips = {
    // VFR: pictures 25-27 (1.00-1.08 s) and 40 (1.60 s) missing.
    vfr: [make('vfr.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=25:d=3', '-vf', String.raw`select=not(between(n\,25\,27)+eq(n\,40))`,
      '-fps_mode', 'passthrough', '-c:v', 'libx264']), pictures(75, [25, 26, 27, 40])],
    // Open GOP: B pictures before each recovery point (every 25) refer to the GOP before it.
    openGop: [make('open-gop.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=160x96:r=25:d=4', '-c:v', 'libx264', '-x264-params',
      'open-gop=1:keyint=25:min-keyint=25:scenecut=0:bframes=3:b-pyramid=normal:ref=5']), pictures(100)],
  };
  for (const [name, [file, srcs]] of Object.entries(clips)) {
    const pr = await ff.probe(tools, file);
    // The VFR clip's rate is its average (~23.7 fps): its pictures fall off the slot grid, as in real VFR files.
    const fps = pr.video.fps;
    // One picture, one decoded image: whichever run decoded it, from 0, from the target or from a lead start.
    const hashes = new Map();
    const same = (run, why) => {
      for (const x of run.values()) {
        const key = x.src.toFixed(6);
        if (!hashes.has(key)) hashes.set(key, x.hash);
        assert.equal(x.hash, hashes.get(key), `${name}: picture ${key} s decodes the same (${why})`);
      }
    };
    same(await decode(tools, pr, file, undefined, 0, 2.6), 'from 0');
    // Targets around the gaps and recovery points (25, 50), leads across them; the last one is clamped at 0.
    for (const [target, back] of [[29, 8], [30, 3], [26, 2], [42, 5], [41, 1], [51, 4], [52, 8], [49, 24], [27, 30]]) {
      const t = (target + 0.5) / fps; // as a step back from target + 1 asks (media/engine.js stepFrame)
      const plain = await decode(tools, pr, file, t, 0, (target + 3) / fps);
      const led = await decode(tools, pr, file, t, back, (target + 3) / fps);
      const what = `${name}: a seek to ${target} with ${back} of lead`;
      for (let k = target; k <= target + 3; k++) assert.deepEqual(led.get(k), plain.get(k), `${what}: frame ${k} is the one without lead`);
      const start = Math.max(0, target - back);
      assert.equal(Math.min(...led.keys()), start, `${what}: the run starts at the lead start`);
      const model = leadModel(srcs, start, target, fps);
      for (let k = start; k < target; k++) {
        const got = led.get(k);
        assert.ok(got, `${what}: lead frame ${k}`);
        assert.equal(got.t, k / fps, `${what}: lead label ${k} is exact`);
        near(got.src, model.get(k), 1e-6, `${what}: lead frame ${k}`);
      }
      same(plain, `${what}, without lead`);
      same(led, what);
      console.log(`ok - ${what}`);
    }
  }
}

(async () => {
  fakeRuns();
  console.log('ok - fake ffmpeg runs');
  const tools = await ff.locateTools('', '');
  if (!tools || spawnSync(tools.ffmpeg, ['-version'], { windowsHide: true }).status !== 0) { finish('native back lead: ok (real ffmpeg part skipped)'); return; }
  const help = spawnSync(tools.ffmpeg, ['-h', 'filter=metadata'], { encoding: 'utf8', windowsHide: true }).stdout || '';
  if (tools.legacy || !/direct/.test(help)) { finish('native back lead: ok (stamped real ffmpeg part skipped)'); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-backlead-'));
  try {
    await realClips(tools, dir);
  } finally {
    // A killed ffmpeg can still hold its input for a moment on Windows: never let cleanup hide the result.
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in the temp folder */ }
  }
  finish('native back lead: ok');
})().catch((e) => { console.error(e); process.exit(1); });
