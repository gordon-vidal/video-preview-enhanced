'use strict';
// node test/run.js unit --grep gpu_sessions: the host's GPU encoder sessions (src/ts/gpu-session-arbiter.ts) and how
// Live transcode uses them (src/ts/decode/stream): a foreground stream that finds every session held stops the lowest-priority
// paused job and waits a bounded time for its process to exit (else the CPU encoder, one notice per session); encoder
// starts are capped and taken clock tile first; every session is given back exactly once, when its process has exited.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const {
  createGpuSessions, GpuSessionArbiter, limitOf, DEFAULT_GPU_SESSIONS, DEFAULT_ADMISSION_WAIT_MS,
} = require('../../src/gpu-session-arbiter');
const { isGpuEncoder } = require('../../src/transcode_args');
const { EncodedStream } = require('../../src/stream');

const tick = () => new Promise((r) => setImmediate(r));

/** A deterministic clock for the arbiter: timers run only on advance(). */
function fakeClock() {
  let now = 0;
  let next = 1;
  /** @type {Map<number, { at: number, fn: () => void }>} */
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = next++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    pending: () => timers.size,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
  };
}

/** Counts each token's real release (false -> true) and any token given back twice or never. */
function ledger(arbiter) {
  const taken = new Set();
  /** @type {Map<any, number>} */
  const released = new Map();
  const acquire = arbiter.acquire.bind(arbiter);
  const request = arbiter.request.bind(arbiter);
  const release = arbiter.release.bind(arbiter);
  arbiter.acquire = (kind, hold) => { const t = acquire(kind, hold); if (t) taken.add(t); return t; };
  arbiter.request = (kind, o) => {
    const ticket = request(kind, o);
    ticket.onSettle((a) => { if (a.state === 'granted') taken.add(a.token); });
    return ticket;
  };
  arbiter.release = (t) => {
    if (t && !t.released) released.set(t, (released.get(t) || 0) + 1);
    release(t);
  };
  return {
    check(what) {
      for (const t of taken) assert.strictEqual(released.get(t) || (t.released ? 1 : 0), 1, `${what}: ${t.kind} #${t.id} released once`);
      assert.strictEqual(arbiter.used, 0, `${what}: nothing held`);
      assert.strictEqual(arbiter.waiting, 0, `${what}: nothing waiting`);
    },
  };
}

{ // The accounting.
  const g = createGpuSessions(2);
  assert.strictEqual(g.limit, 2);
  const a = g.acquire('stream');
  const b = g.acquire('fill');
  assert.ok(a && b);
  assert.strictEqual(g.acquire('sharp'), null, 'a third session over a budget of 2');
  assert.deepStrictEqual(g.counts(), { stream: 1, fill: 1 });
  g.release(a);
  g.release(a); // twice: nothing more
  g.release(null);
  a.release();
  assert.strictEqual(g.used, 1);
  const c = g.acquire('sharp');
  assert.ok(c, 'a released session is free again');
  g.setLimit(1); // lower: the running ones keep theirs, new ones wait
  assert.strictEqual(g.used, 2);
  g.release(b);
  assert.strictEqual(g.acquire('fill'), null, 'still at the new limit of 1');
  g.release(c);
  assert.ok(g.acquire('fill'));
  assert.ok(g.firstNotice());
  assert.ok(!g.firstNotice(), 'the CPU notice once per session');
}
{ // Short jobs (fills, sharp frames, quick pictures) leave the last free session to the live streams.
  const g = createGpuSessions(3);
  assert.ok(g.acquire('stream'));
  assert.ok(g.acquireShort('fill'), 'two free: a short job takes one');
  assert.strictEqual(g.acquireShort('sharp'), null, 'one free: kept for a stream');
  assert.ok(g.acquire('stream'), 'which a stream gets');
  assert.strictEqual(createGpuSessions(1).acquireShort('quick'), null, 'a budget of 1: only streams');
}
{ // Limits from the setting, and which encoders count.
  assert.strictEqual(limitOf(0), DEFAULT_GPU_SESSIONS);
  assert.strictEqual(limitOf('x'), DEFAULT_GPU_SESSIONS);
  assert.strictEqual(limitOf(3.7), 3);
  assert.strictEqual(createGpuSessions(-1).limit, DEFAULT_GPU_SESSIONS);
  for (const e of ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi', 'h264_videotoolbox', 'h264_mf']) assert.ok(isGpuEncoder(e), e);
  for (const e of ['libx264', 'libopenh264', 'copy', '', null]) assert.ok(!isGpuEncoder(e), String(e));
}

// ---- The arbiter on its own (fake clock, fake processes) -------------------------------------------------------
/** A paused job holding a session: preempt() stops its "process", which exits closeAfter ms later (null: never). */
function job(arbiter, clock, kind, { closeAfter = 0, short = true } = {}) {
  const j = { preempted: 0, closed: false, token: null };
  const hold = {
    preempt: () => {
      j.preempted++;
      if (closeAfter !== null) clock.setTimeout(() => { j.closed = true; j.token.release(); }, closeAfter);
    },
  };
  j.token = short ? arbiter.acquireShort(kind, hold) : arbiter.acquire(kind, hold);
  assert.ok(j.token, `${kind} got a session`);
  j.token.spawned();
  return j;
}
const stateOf = (ticket) => (ticket.result ? (ticket.result.state === 'granted' ? 'granted' : ticket.result.reason) : 'waiting');

{ // 8 tiles over a budget of 8, all asking while paused: the clock tile is served first, paused jobs are preempted
  // (fill, then quick, then the idle kept-running decoder) and no tile falls back to the CPU.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 8, clock });
  const book = ledger(g);
  const held = [];
  for (let i = 0; i < 5; i++) { const t = g.acquire('stream'); t.spawned(); held.push(t); }
  const warm = job(g, clock, 'warm', { short: false, closeAfter: 20 });
  const quick = job(g, clock, 'quick', { closeAfter: 10 });
  const fill = job(g, clock, 'fill', { closeAfter: 5, short: false }); // past the headroom, as a setLimit() lowering leaves it
  assert.strictEqual(g.used, 8);
  const order = [];
  const ask = (name, kind) => {
    const ticket = g.request(kind);
    ticket.onSettle((a) => order.push(`${name}:${a.state}`));
    return ticket;
  };
  const t6 = ask('tile6', 'stream');
  assert.strictEqual(fill.preempted, 1, 'the fill first');
  const t7 = ask('tile7', 'stream');
  assert.strictEqual(quick.preempted, 1, 'then the quick picture');
  const clockTile = ask('clock', 'stream-priority');
  assert.strictEqual(warm.preempted, 1, 'then the idle kept-running decoder');
  assert.deepStrictEqual([stateOf(t6), stateOf(t7), stateOf(clockTile)], ['waiting', 'waiting', 'waiting']);
  assert.strictEqual(g.used, 8, 'a preempted session is not free before its process exits');
  assert.strictEqual(g.stats().preempting, 3);
  assert.strictEqual(g.preemptions, 3);
  clock.advance(5);
  assert.deepStrictEqual(order, ['clock:granted'], 'the first freed session goes to the clock tile, though it asked last');
  clock.advance(20);
  assert.deepStrictEqual(order, ['clock:granted', 'tile6:granted', 'tile7:granted'], 'no tile on the CPU');
  assert.ok(clockTile.result.preempted >= 0 && t6.result.waitedMs === 10);
  assert.strictEqual(g.used, 8);
  assert.deepStrictEqual(g.counts(), { stream: 7, 'stream-priority': 1 });
  for (const t of [...held, t6.result.token, t7.result.token, clockTile.result.token]) t.release();
  book.check('8 tiles');
  assert.strictEqual(clock.pending(), 0, 'no timer left');
}
{ // A foreground stream never preempts another foreground stream, and a paused job never preempts anything.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 2, clock });
  const a = g.acquire('stream-priority');
  const b = g.acquire('stream');
  assert.strictEqual(stateOf(g.request('stream-priority')), 'busy', 'all foreground: the CPU at once, no wait');
  b.release();
  const f = job(g, clock, 'warm', { short: false });
  assert.strictEqual(g.acquire('fill', { preempt: () => assert.fail('never') }), null);
  assert.strictEqual(f.preempted, 0, 'a paused job takes nothing from another');
  // A kept-running decoder serving its own stream cannot be preempted.
  f.token.release();
  let serving = true;
  const w = g.acquire('warm', { preempt: () => assert.fail('it serves its stream'), canPreempt: () => !serving });
  assert.strictEqual(stateOf(g.request('stream')), 'busy');
  serving = false;
  w.release();
  a.release();
  assert.strictEqual(g.used, 0);
  assert.strictEqual(clock.pending(), 0);
}
{ // Token lifetime: the freed session is the preempted process's exit, not the preempt request; past the bounded
  // wait the stream encodes on the CPU and the late exit still gives the session back.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 1, clock });
  const book = ledger(g);
  const slow = job(g, clock, 'warm', { short: false, closeAfter: 250 });
  const ok = g.request('stream-priority');
  assert.strictEqual(slow.preempted, 1);
  clock.advance(249);
  assert.strictEqual(stateOf(ok), 'waiting', 'not before the process exits');
  assert.strictEqual(g.used, 1);
  clock.advance(1);
  assert.strictEqual(stateOf(ok), 'granted', 'its exit hands the session over');
  assert.strictEqual(ok.result.waitedMs, 250);
  ok.result.token.release();

  const stuck = job(g, clock, 'sharp', { short: false, closeAfter: 1000 });
  const late = g.request('stream');
  clock.advance(DEFAULT_ADMISSION_WAIT_MS - 1);
  assert.strictEqual(stateOf(late), 'waiting');
  clock.advance(1);
  assert.strictEqual(stateOf(late), 'timeout', `bounded: ${DEFAULT_ADMISSION_WAIT_MS} ms, then the CPU`);
  assert.strictEqual(g.used, 1, 'still held by the process that has not exited');
  assert.strictEqual(g.waiting, 0);
  clock.advance(1000);
  assert.ok(stuck.closed);
  book.check('lifetime');
  assert.strictEqual(clock.pending(), 0);
}
{ // At most 3 encoder starts at once, in priority order; a start held back past the bound goes ahead anyway.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 8, clock, maxSpawns: 3, spawnWaitMs: 500 });
  const book = ledger(g);
  const tickets = [1, 2, 3, 4, 5].map(() => g.request('stream'));
  assert.deepStrictEqual(tickets.map(stateOf), ['granted', 'granted', 'granted', 'waiting', 'waiting']);
  assert.strictEqual(g.spawning, 3);
  assert.strictEqual(g.used, 5, 'their sessions are held while they wait to start');
  const clockTile = g.request('stream-priority');
  assert.strictEqual(stateOf(clockTile), 'waiting');
  tickets[0].result.token.spawned(); // its first keyframe
  assert.strictEqual(stateOf(clockTile), 'granted', 'the clock tile starts ahead of tiles that asked before it');
  assert.deepStrictEqual(tickets.slice(3).map(stateOf), ['waiting', 'waiting']);
  tickets[1].result.token.release(); // an exit frees its start too
  assert.deepStrictEqual(tickets.slice(3).map(stateOf), ['granted', 'waiting']);
  clock.advance(500);
  assert.strictEqual(stateOf(tickets[4]), 'granted', 'bounded: it starts past the cap');
  // A stream that already holds its session only waits for a start.
  const own = tickets[0].result.token;
  const again = g.request('stream', { token: own });
  assert.strictEqual(stateOf(again), 'waiting');
  clock.advance(500);
  assert.strictEqual(again.result.token, own, 'the same session');
  for (const t of [...tickets, clockTile]) if (t.result.token) t.result.token.release();
  book.check('spawn cap');
  assert.strictEqual(clock.pending(), 0);
}
{ // Cancellation: a superseded or disposed wait takes nothing, leaks no session and leaves no timer.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 1, clock, maxSpawns: 1 });
  const book = ledger(g);
  const q = job(g, clock, 'quick', { closeAfter: 50, short: false });
  const ac = new AbortController();
  const first = g.request('stream', { signal: ac.signal });
  let called = 0;
  first.onSettle(() => called++);
  ac.abort();
  assert.strictEqual(g.waiting, 0);
  clock.advance(50);
  assert.ok(q.closed);
  assert.strictEqual(called, 0, 'a cancelled request is never answered');
  assert.strictEqual(g.used, 0, 'the freed session did not go to the cancelled request');
  // Cancelled while waiting for a start: the session taken for it goes back.
  const a = g.request('stream');
  const b = g.request('stream-priority');
  assert.strictEqual(stateOf(b), 'busy', 'one session, held by a foreground stream');
  const holder = createGpuSessions(2, { clock, maxSpawns: 1 });
  const h1 = holder.request('stream');
  const h2 = holder.request('stream');
  assert.strictEqual(stateOf(h2), 'waiting');
  assert.strictEqual(holder.used, 2);
  h2.cancel();
  h2.cancel();
  assert.strictEqual(holder.used, 1, 'its session went back');
  h1.result.token.release();
  assert.strictEqual(holder.used, 0);
  a.result.token.release();
  assert.strictEqual(stateOf(g.request('stream', { signal: AbortSignal.abort() })), 'waiting', 'aborted before: never answered');
  book.check('cancel');
  assert.strictEqual(clock.pending(), 0);
}

{ // Paused jobs and an idle kept-running decoder are not encoder starts: they never hold a start slot, so the clock
  // tile's start goes at once with sessions free.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 8, clock });
  const book = ledger(g);
  const warm = g.acquire('warm', { preempt: () => {} });
  const fill = g.acquire('fill', { preempt: () => {} });
  const sharp = g.acquireShort('sharp', { preempt: () => {} });
  const quick = g.acquireShort('quick', { preempt: () => {} });
  assert.strictEqual(g.spawning, 0, 'no start slot held by a paused job');
  const t = g.request('stream-priority');
  assert.strictEqual(stateOf(t), 'granted', 'granted at once');
  assert.strictEqual(t.result.waitedMs, 0);
  for (const x of [warm, fill, sharp, quick, t.result.token]) x.release();
  book.check('paused jobs hold no start slot');
  assert.strictEqual(clock.pending(), 0);
}
{ // A stream waiting only for a start slot (not a session) does not keep the free sessions from a kept-running decoder.
  const clock = fakeClock();
  const g = new GpuSessionArbiter({ limit: 8, maxSpawns: 3, clock });
  const book = ledger(g);
  const asks = [1, 2, 3, 4].map(() => g.request('stream'));
  assert.deepStrictEqual(asks.map(stateOf), ['granted', 'granted', 'granted', 'waiting'], '3 starts at once, the 4th waits for a slot');
  assert.strictEqual(g.used, 4);
  const warm = g.acquire('warm', { preempt: () => {} });
  assert.ok(warm, 'a kept-running decoder gets one of the 4 free sessions');
  clock.advance(1000);
  for (const x of [...asks.map((a) => a.result.token), warm]) x.release();
  book.check('spawn-stage waiter');
}

// ---- Live transcode's use of it (fake processes) ---------------------------------------------------------------
function fakeProc() {
  const proc = new EventEmitter();
  Object.assign(proc, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, err: { text: '' } });
  proc.kill = (sig) => {
    if (proc.signalCode || proc.exitCode !== null) return;
    proc.signalCode = sig;
    setImmediate(() => proc.emit('close', null, sig));
  };
  return proc;
}

function stream(gpu, { encoder = 'h264_nvenc', file = '/v/clip.mkv', allowSoftwareFallback = true } = {}) {
  const posted = [];
  const logs = [];
  const s = new EncodedStream({
    tools: { ffmpeg: 'ffmpeg' }, file, post: (m) => posted.push(m), log: (l) => logs.push(l), remote: true, maxHeight: 1080,
    encoder, cpuEncoder: 'libx264', decodeMethod: 'cuda', gpuSessions: gpu, warm: false, allowSoftwareFallback,
    probed: { duration: 60, video: { index: 0, codec: 'hevc', pixFmt: 'yuv420p10le', width: 1920, height: 1080, fps: 25 }, audio: null },
  });
  s.fps = 25;
  s.sizeVideo();
  const jobs = [];
  s.spawnJob = (argv) => { const p = fakeProc(); p.argv = argv; jobs.push(p); return p; };
  s.spawnEncoder = () => fakeProc();
  return { s, posted, logs, jobs };
}

(async () => {
  { // Live streams: the third over a budget of 2 encodes on the CPU, says so once, and gives nothing back it never took.
    const gpu = createGpuSessions(2);
    const a = stream(gpu);
    const b = stream(gpu);
    const c = stream(gpu, { file: 'C:\\v\\third.mkv' });
    const d = stream(gpu, { file: '/v/fourth.mkv' });
    for (const x of [a, b, c, d]) x.s.holdGpu();
    assert.strictEqual(gpu.used, 2);
    assert.strictEqual(a.s.encoder, 'h264_nvenc');
    assert.strictEqual(c.s.encoder, 'libx264', 'over the budget: the CPU encoder');
    assert.strictEqual(c.s.decodeMethod, 'cuda', 'decoding takes no encoder session: it stays on the GPU');
    assert.ok(c.s.args(0, false).includes('libx264'), 'its ffmpeg encodes with x264');
    const notes = [...c.posted, ...d.posted].filter((m) => m.type === 'remoteNotice');
    assert.strictEqual(notes.length, 1, 'one notice per session');
    assert.ok(/^third\.mkv is transcoded on the processor/.test(notes[0].text), notes[0].text);
    assert.ok(/GPU Encoder Sessions/.test(notes[0].text));
    assert.ok(c.logs.some((l) => /all 2 GPU encoder sessions/.test(l)));
    c.s.dispose();
    assert.strictEqual(gpu.used, 2, 'a CPU stream held none');
    a.s.dispose();
    assert.strictEqual(gpu.used, 1, 'dispose gives the session back');
    a.s.dispose();
    assert.strictEqual(gpu.used, 1);
    // Hidden: its encoder stops, so the session is free; shown again, it takes one before ffmpeg starts.
    b.s.setHidden(true);
    assert.strictEqual(gpu.used, 0);
    b.s.holdGpu();
    assert.strictEqual(gpu.used, 1);
    // An encoder that failed for good (GPU -> CPU fallback) gives its session back.
    b.s.restartVideo = () => {};
    b.s.encoderFallback('test');
    assert.strictEqual(gpu.used, 0);
  }
  { // Fills and sharp frames take a session of their own while they run; over the budget (less one kept free for a
    // stream) both are encoded on the CPU.
    const gpu = createGpuSessions(3);
    const a = stream(gpu);
    a.s.holdGpu();
    a.s.fill({ id: 1, from: 8, to: 10 });
    assert.strictEqual(a.jobs.length, 1);
    assert.deepStrictEqual(gpu.counts(), { stream: 1, fill: 1 });
    a.s.sharp({ id: 7, t: 10 });
    assert.strictEqual(a.jobs.length, 2, 'no session left: the sharp frame on the CPU');
    const cpuArgv = a.jobs[1].argv.join(' ');
    assert.ok(cpuArgv.includes('libx264') && !cpuArgv.includes('nvenc'), cpuArgv);
    assert.deepStrictEqual(gpu.counts(), { stream: 1, fill: 1 }, 'and no session taken');
    assert.deepStrictEqual([a.s.encoder, a.s.decodeMethod], ['h264_nvenc', 'cuda'], 'the live stream keeps its encoder');
    a.s.stopSharp();
    await tick();
    const strict = stream(gpu, { allowSoftwareFallback: false });
    strict.s.sharp({ id: 9, t: 10 });
    assert.deepStrictEqual(strict.posted.pop(), { type: 'sharpFrame', id: 9, done: true, error: 'busy' },
      'no CPU fallback allowed: the soft picture stays');
    strict.s.dispose();
    a.s.stopFill();
    await tick();
    assert.deepStrictEqual(gpu.counts(), { stream: 1 }, 'the killed fill gave its session back');
    a.s.sharp({ id: 8, t: 10 });
    assert.deepStrictEqual(gpu.counts(), { stream: 1, sharp: 1 });
    a.s.fill({ id: 2, from: 8, to: 10 });
    assert.ok(a.jobs.at(-1).argv.includes('libx264'), 'a fill over the budget: on the CPU');
    assert.deepStrictEqual(gpu.counts(), { stream: 1, sharp: 1 }, 'and no session taken');
    a.s.seek({ gen: 1, t: 20 }); // a seek stops the sharp encode
    await tick();
    assert.deepStrictEqual(gpu.counts(), { stream: 1 });
    a.s.dispose();
    assert.strictEqual(gpu.used, 1, 'held until its killed encoder has exited');
    await tick();
    assert.strictEqual(gpu.used, 0);
  }
  { // A fill whose arguments cannot be built (HDR with no tone-mapping filter in this ffmpeg) gives its session back and
    // says why, as a sharp frame does; nothing escapes the message handler.
    const gpu = createGpuSessions(8);
    const posted = [];
    const s = new EncodedStream({
      tools: { ffmpeg: 'ffmpeg', gpuFilters: new Set() }, file: '/v/hdr.mkv', post: (m) => posted.push(m), log: () => {}, remote: true,
      maxHeight: 1080, encoder: 'h264_nvenc', cpuEncoder: 'libx264', gpuSessions: gpu,
      probed: { duration: 60, audio: null, video: { index: 0, codec: 'hevc', pixFmt: 'yuv420p10le', width: 1920, height: 1080, fps: 25,
        colorTransfer: 'smpte2084', colorPrimaries: 'bt2020' } },
    });
    s.fps = 25;
    s.sizeVideo();
    s.spawnJob = () => { throw new Error('no ffmpeg in this test'); };
    await s.handle({ type: 'fill', id: 3, from: 8, to: 10 });
    const reply = posted.find((m) => m.type === 'fillBatch');
    assert.ok(reply && reply.done && /tone-mapping/.test(reply.error), JSON.stringify(reply));
    assert.strictEqual(gpu.used, 0, 'its session went back');
    s.dispose();
  }
  { // A stream already on the CPU encoder needs no session for its sharp frames.
    const gpu = createGpuSessions(1);
    gpu.acquire('stream');
    const a = stream(gpu, { encoder: 'libx264' });
    a.s.sharp({ id: 1, t: 4 });
    assert.strictEqual(a.jobs.length, 1);
    assert.strictEqual(gpu.used, 1);
    a.s.dispose();
  }
  // A launch's encoder: the stream keeps its GPU encoder and asks for a session at each start; only a start that cannot
  // get one (none free, no paused job to stop for it) encodes on the CPU.
  const WARM_PROBED = { duration: 60, audio: null, formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    video: { index: 0, codec: 'hevc', pixFmt: 'yuv420p', width: 1920, height: 1080, fps: 25, cfr: true, fileStart: 0, startTime: 0, fieldOrder: 'progressive' } };
  function live(gpu, { file = '/v/clip.mkv', probed, remote = false, clock = undefined } = {}) {
    const posted = [];
    const logs = [];
    const s = new EncodedStream({
      tools: { ffmpeg: 'ffmpeg', gpuFilters: new Set() }, file, post: (m) => posted.push(m), log: (l) => logs.push(l), remote,
      maxHeight: 1080, encoder: 'h264_nvenc', cpuEncoder: 'libx264', gpuSessions: gpu, warm: !!probed, clock,
      probed: probed || { duration: 60, video: { index: 0, codec: 'hevc', pixFmt: 'yuv420p', width: 1920, height: 1080, fps: 25 }, audio: null },
    });
    s.fps = 25;
    s.sizeVideo();
    const launched = [];
    // The real launch() (session, arguments, tracking); only the process is fake.
    s.spawnEncoder = (argv) => {
      const p = fakeProc();
      p.argv = argv;
      p.encoder = argv[argv.indexOf('-c:v') + 1];
      launched.push(p);
      return p;
    };
    const warmProcs = [];
    s.spawnWarm = (cmd, a) => { const p = fakeProc(); p.argv = a; p.stdin = new PassThrough(); warmProcs.push(p); return p; };
    const jobs = [];
    s.spawnJob = (argv) => { const p = fakeProc(); p.argv = argv; jobs.push(p); return p; };
    const quiet = () => { s.lastSpawnAt = -Infinity; s.lastSeekAt = -Infinity; };
    return { s, posted, logs, launched, warmProcs, jobs, quiet };
  }
  { // No session for one start: that start on the CPU; the next one with a session free is back on the GPU.
    const gpu = createGpuSessions(1);
    const other = gpu.acquire('stream'); // another video's encoder
    const a = live(gpu);
    a.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.strictEqual(a.launched[0].encoder, 'libx264', 'no session free: this start on the CPU');
    gpu.release(other);
    a.quiet(); a.s.seek({ gen: 1, t: 20, playing: true });
    assert.strictEqual(a.launched.at(-1).encoder, 'h264_nvenc', 'a session free again: the next start on the GPU');
    assert.deepStrictEqual(gpu.counts(), { stream: 1 });
    // Taken again by another video: the next start goes back to the CPU, and the notice is not shown twice.
    a.s.kill();
    a.s.releaseGpu();
    assert.strictEqual(gpu.used, 1, 'held until its killed encoder has exited');
    await tick();
    assert.strictEqual(gpu.used, 0);
    const again = gpu.acquire('stream');
    a.quiet(); a.s.seek({ gen: 2, t: 30, playing: true });
    assert.strictEqual(a.launched.at(-1).encoder, 'libx264');
    assert.strictEqual(a.posted.filter((m) => m.type === 'remoteNotice').length, 1, 'one notice');
    gpu.release(again);
    a.s.dispose();
    await tick();
    assert.strictEqual(gpu.used, 0);
  }
  { // Its own idle kept-running decoder holds the only session: a start while playing preempts it and gets its session
    // once the decoder's processes have exited, on the GPU and with no notice.
    const gpu = createGpuSessions(1);
    const a = live(gpu, { probed: WARM_PROBED });
    a.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    assert.ok(a.s.warm, 'the paused open: a kept-running decoder');
    assert.deepStrictEqual(gpu.counts(), { warm: 1 });
    a.quiet(); a.s.seek({ gen: 1, t: 30, playing: true }); // playing: ffmpeg per seek, which needs a session of its own
    assert.strictEqual(a.s.warm, null, 'the idle kept-running decoder is stopped for it');
    assert.strictEqual(a.launched.length, 0, 'the start waits for the session');
    await tick(); await tick();
    assert.strictEqual(a.launched.at(-1).encoder, 'h264_nvenc', 'still on the GPU');
    assert.deepStrictEqual(gpu.counts(), { 'stream-priority': 1 });
    assert.ok(!a.posted.some((m) => m.type === 'remoteNotice'), 'no notice');
    a.launched.at(-1).stdout.write(Buffer.from([0, 0, 0, 1, 9, 0xf0])); // its first bytes
    assert.ok(a.logs.some((l) => /seek timeline: role=clock priority=stream-priority admission=granted wait=\d+ms preempted=1 encoder=h264_nvenc first-keyframe=\d+ms/.test(l)),
      a.logs.join('\n'));
    assert.strictEqual(gpu.spawning, 0, 'its first bytes end its start');
    a.s.dispose();
    await tick();
    assert.strictEqual(gpu.used, 0);
  }
  { // The clock tile pauses with every session held: its kept-running decoder cannot start, and its stream keeps the
    // session it has (given back only once the kept-running decoder serves), so the paused start stays on the GPU.
    const gpu = createGpuSessions(2);
    const other = gpu.acquire('stream');
    const a = live(gpu, { probed: WARM_PROBED });
    a.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    a.quiet(); a.s.seek({ gen: 1, t: 30, playing: true });
    await tick(); await tick();
    assert.deepStrictEqual(gpu.counts(), { stream: 1, 'stream-priority': 1 });
    a.quiet(); a.s.seek({ gen: 2, t: 12, playing: false });
    assert.ok(a.logs.some((l) => /no GPU encoder session free for a kept-running decoder/.test(l)));
    assert.strictEqual(a.launched.at(-1).t, a.s.vBase);
    assert.strictEqual(a.launched.at(-1).encoder, 'h264_nvenc', 'the paused start on the GPU');
    assert.ok(!a.posted.some((m) => m.type === 'remoteNotice'), 'no notice');
    gpu.release(other);
    a.s.dispose();
    await tick(); await tick();
    assert.strictEqual(gpu.used, 0);
  }
  { // The notice does not count short encodes as videos.
    const gpu = createGpuSessions(3);
    gpu.acquire('stream');
    gpu.acquireShort('fill');
    gpu.acquire('stream');
    const c = live(gpu, { file: '/v/third.mkv' });
    c.s.handle({ type: 'open', view: { w: 1920, h: 1080 } });
    const note = c.posted.find((m) => m.type === 'remoteNotice');
    assert.ok(note && /^third\.mkv is transcoded on the processor/.test(note.text), note && note.text);
    assert.ok(!/encoding 3 videos/.test(note.text), note.text);
    assert.ok(/GPU Encoder Sessions/.test(note.text));
    c.s.dispose();
  }
  { // Compare, 8 tiles over 8 sessions, paused: a fill and a sharp frame of other tiles hold the last sessions when the
    // last tile and the clock tile open. Both preempt them, the clock tile's start first, and no tile is on the CPU.
    // Then all 8 seek at once: 3 starts at a time, the clock tile's among the first to go after the cap.
    const gpu = createGpuSessions(8, { maxSpawns: 3 });
    const book = ledger(gpu);
    const tiles = [1, 2, 3, 4, 5, 6].map((i) => live(gpu, { file: `/v/tile${i}.mkv`, clock: false }));
    const open = (t) => {
      t.s.handle({ type: 'open', view: { w: 960, h: 540 } });
      t.s.proc.gpuToken.spawned();
      t.s.host.started(t.s); // its first picture: until then paused extras wait
    };
    tiles.slice(0, 5).forEach(open);
    tiles[0].s.fill({ id: 1, from: 8, to: 10 });
    assert.strictEqual(tiles[0].jobs.length, 1, 'a fill on tile 1');
    tiles[1].s.sharp({ id: 2, t: 10 });
    assert.strictEqual(tiles[1].jobs.length, 1, 'a sharp frame on tile 2');
    open(tiles[5]);
    assert.strictEqual(gpu.used, 8);
    const seventh = live(gpu, { file: '/v/tile7.mkv', clock: false });
    const clockTile = live(gpu, { file: '/v/clock.mkv', clock: true });
    seventh.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    clockTile.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(seventh.launched.length + clockTile.launched.length, 0, 'both wait for a paused job to exit');
    assert.strictEqual(gpu.preemptions, 2);
    await tick(); // the killed fill and sharp frame exit, the fill first
    assert.strictEqual(clockTile.launched.length, 1);
    assert.strictEqual(seventh.launched.length, 1);
    assert.ok(clockTile.launched[0].gpuToken.id < seventh.launched[0].gpuToken.id,
      'the first freed session went to the clock tile, which asked last');
    assert.strictEqual(clockTile.launched[0].encoder, 'h264_nvenc', 'the clock tile on the GPU');
    assert.strictEqual(seventh.launched[0].encoder, 'h264_nvenc', 'tile 7 on the GPU');
    assert.deepStrictEqual(gpu.counts(), { stream: 7, 'stream-priority': 1 });
    const fillReply = tiles[0].posted.find((m) => m.type === 'fillBatch');
    assert.deepStrictEqual(fillReply, { type: 'fillBatch', id: 1, video: [], done: true, error: 'busy' }, 'a preempted fill ends as busy');
    assert.deepStrictEqual(tiles[1].posted.find((m) => m.type === 'sharpFrame'), { type: 'sharpFrame', id: 2, done: true, error: 'busy' },
      'a preempted sharp frame too: the soft picture stays');
    const all = [...tiles, seventh, clockTile];
    for (const t of all) t.s.proc.gpuToken.spawned();
    // All 8 seek while paused, the clock tile last.
    const before = all.map((t) => t.launched.length);
    for (const t of all) { t.quiet(); t.s.seek({ gen: 5, t: 42, playing: false }); }
    const startedNow = () => all.map((t, i) => t.launched.length - before[i]);
    assert.deepStrictEqual(startedNow(), [1, 1, 1, 0, 0, 0, 0, 0], '3 starts at once');
    all[0].s.proc.gpuToken.spawned(); // tile 1's first keyframe
    assert.deepStrictEqual(startedNow(), [1, 1, 1, 0, 0, 0, 0, 1], 'the freed start goes to the clock tile');
    for (const i of [1, 2, 7, 3, 4, 5, 6]) all[i].s.proc && all[i].s.proc.gpuToken.spawned();
    assert.deepStrictEqual(startedNow(), [1, 1, 1, 1, 1, 1, 1, 1], 'every tile started');
    assert.ok(all.every((t) => t.launched.at(-1).encoder === 'h264_nvenc'), 'none on the CPU');
    for (const t of all) t.s.dispose();
    await tick(); await tick();
    book.check('8 tiles, paused seeks');
  }
  { // Dispose (or a new seek) while a start waits for its session: the wait is dropped, nothing leaks, no timer left.
    const clock = fakeClock();
    const gpu = new GpuSessionArbiter({ limit: 1, clock });
    const book = ledger(gpu);
    const a = live(gpu, { clock: false });
    const b = live(gpu, { clock: true });
    a.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    a.s.proc.gpuToken.spawned();
    a.s.host.started(a.s);
    a.s.sharp({ id: 1, t: 3 }); // over the headroom of a budget of 1: on the CPU, no session
    assert.ok(a.jobs.at(-1).argv.includes('libx264'));
    assert.strictEqual(gpu.used, 1);
    // b asks; nothing paused to preempt: the CPU at once.
    b.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(b.launched.at(-1).encoder, 'libx264');
    a.s.dispose();
    await tick();
    b.s.dispose();
    await tick();
    assert.strictEqual(clock.pending(), 0);

    const g2 = new GpuSessionArbiter({ limit: 2, clock });
    const book2 = ledger(g2);
    const c = live(g2, { clock: false });
    c.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    c.s.proc.gpuToken.spawned();
    // Another tile's idle kept-running decoder, whose process ignores its kill for now (as a busy one may).
    let preempted = 0;
    const stubborn = g2.acquire('warm', { preempt: () => { preempted++; } });
    const e = live(g2, { clock: true });
    e.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(preempted, 1);
    assert.strictEqual(e.launched.length, 0, 'waiting');
    assert.strictEqual(g2.waiting, 1);
    assert.strictEqual(clock.pending(), 1, 'its bounded wait');
    e.s.dispose(); // dropped mid-wait
    assert.strictEqual(g2.waiting, 0, 'the wait is dropped');
    assert.strictEqual(clock.pending(), 0, 'and its timer');
    stubborn.release(); // its process exits
    await tick();
    assert.strictEqual(e.launched.length, 0, 'a disposed stream never starts');
    assert.deepStrictEqual(g2.counts(), { stream: 1 }, 'the freed session went to no one');
    // A seek replaces a waiting one: the new start asks again; the old answer never starts a process.
    const f = live(g2, { clock: true });
    const w2 = g2.acquire('warm', { preempt: () => {} });
    f.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(g2.waiting, 1);
    f.quiet(); f.s.seek({ gen: 2, t: 9, playing: true });
    assert.strictEqual(g2.waiting, 1, 'one wait, the new seek\'s');
    w2.release();
    await tick();
    assert.strictEqual(f.launched.length, 1, 'one start, at the new seek');
    assert.strictEqual(f.launched[0].t, 9);
    for (const x of [c, f]) x.s.dispose();
    await tick(); await tick();
    book.check('dispose mid-wait');
    book2.check('seek mid-wait');
    assert.strictEqual(clock.pending(), 0);
  }
  { // The enlarged Spotlight tile, not the clock, says so with its seek: its starts go first too.
    const gpu = createGpuSessions(8);
    const a = live(gpu, { clock: false });
    a.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(a.s.gpuPriority, 'stream');
    a.quiet(); a.s.seek({ gen: 1, t: 5, playing: true, clock: false, priority: true });
    assert.strictEqual(a.s.gpuPriority, 'stream-priority');
    a.quiet(); a.s.seek({ gen: 2, t: 6, playing: true, clock: false, priority: false });
    assert.strictEqual(a.s.gpuPriority, 'stream', 'back to a plain tile');
    a.s.dispose();
    await tick(); await tick();
    assert.strictEqual(gpu.used, 0);
  }
  /** Holds every session: streams of other tiles plus paused jobs (fill, quick, sharp) that exit a tick after a stop. */
  function saturate(gpu, streams, kinds = []) {
    const held = [];
    for (let i = 0; i < streams; i++) { const t = gpu.acquire('stream'); t.spawned(); held.push({ token: t, stopped: 0 }); }
    for (const kind of kinds) {
      const j = { stopped: 0, token: null };
      j.token = gpu.acquire(kind, { preempt: () => { j.stopped++; setImmediate(() => j.token.release()); } });
      assert.ok(j.token, `${kind} got a session`);
      held.push(j);
    }
    assert.strictEqual(gpu.used, gpu.limit, 'every session held');
    return { held, release: () => { for (const j of held) j.token.release(); } };
  }
  { // The clock tile pauses with no session of its own and every one held by other tiles' streams and paused jobs: its
    // kept-running decoder cannot start, so the start asks for admission, stops a paused job and stays on the GPU.
    const gpu = createGpuSessions(8);
    const book = ledger(gpu);
    const others = saturate(gpu, 5, ['sharp', 'quick', 'fill']);
    const a = live(gpu, { probed: WARM_PROBED, clock: true });
    a.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(a.launched.length, 0, 'the start waits for the stopped job');
    assert.strictEqual(others.held.at(-1).stopped, 1, 'the fill is stopped for it');
    await tick(); await tick();
    assert.strictEqual(a.launched.length, 1);
    assert.strictEqual(a.launched[0].encoder, 'h264_nvenc', 'the paused start on the GPU');
    assert.ok(!a.posted.some((m) => m.type === 'remoteNotice'), 'no notice');
    a.s.dispose();
    others.release();
    await tick(); await tick();
    book.check('clock tile paused at saturation');
  }
  // The kept-running decoder stalls or fails with every session held: its session is free only once its processes have
  // exited, so the restart waits for that (bounded) instead of encoding on the CPU.
  for (const how of ['warmStalled', 'warmFailed', 'tonemap']) {
    const gpu = createGpuSessions(8);
    const book = ledger(gpu);
    const a = live(gpu, { probed: WARM_PROBED, clock: true });
    a.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.ok(a.s.warm && a.s.proc && a.s.proc.warm, `${how}: the kept-running decoder serves`);
    assert.deepStrictEqual(gpu.counts(), { warm: 1 });
    const others = saturate(gpu, 6, ['fill']);
    const n = a.launched.length;
    if (how === 'tonemap') {
      a.s.disposeWarm('tone-mapping failed'); // as watchVideo's tone-mapping retry does
      a.s.restartVideo(a.s.vBase, true);
    } else a.s[how]('test');
    await tick(); await tick(); await tick();
    assert.strictEqual(a.launched.length, n + 1, `${how}: one start`);
    assert.strictEqual(a.launched.at(-1).encoder, 'h264_nvenc', `${how}: the restart on the GPU, not the CPU`);
    assert.ok(!a.posted.some((m) => m.type === 'remoteNotice'), `${how}: no notice`);
    assert.strictEqual(others.held.at(-1).stopped, 0, `${how}: the exiting decoder's session is waited for, no other tile's fill stopped`);
    a.s.dispose();
    others.release();
    await tick(); await tick();
    book.check(how);
  }
  { // A seek replaces a start that waits after a paused job was stopped for it, then the stream hides and is shown, then
    // is disposed mid-wait: no session or timer is left and no stale seek starts a process.
    const clock = fakeClock();
    const gpu = new GpuSessionArbiter({ limit: 2, clock });
    const book = ledger(gpu);
    const base = gpu.acquire('stream');
    base.spawned();
    let stops = 0;
    const stubborn = gpu.acquire('fill', { preempt: () => { stops++; } }); // exits only when told below
    const a = live(gpu, { clock: true });
    a.s.handle({ type: 'open', view: { w: 960, h: 540 } });
    assert.strictEqual(stops, 1, 'the fill is stopped for it');
    assert.strictEqual(gpu.waiting, 1);
    a.quiet(); a.s.seek({ gen: 2, t: 9, playing: false });
    a.quiet(); a.s.seek({ gen: 3, t: 14, playing: false });
    assert.strictEqual(gpu.waiting, 1, 'only the newest seek waits');
    assert.strictEqual(stops, 1, 'no second job stopped for the replaced seeks');
    stubborn.release();
    await tick();
    assert.deepStrictEqual(a.launched.map((p) => p.t), [14], 'one start, at the newest seek');
    a.launched[0].gpuToken.spawned();
    // Hidden while a start waits: the wait is dropped and nothing starts.
    const stubborn2 = gpu.acquire('fill', { preempt: () => { stops++; } });
    assert.strictEqual(stubborn2, null, 'all held');
    a.s.setHidden(true);
    await tick();
    assert.strictEqual(gpu.used, 1, 'hidden: its session back, the baseline left');
    const fill2 = gpu.acquire('fill', { preempt: () => { stops++; } });
    a.s.setHidden(false);
    a.quiet(); a.s.seek({ gen: 4, t: 20, playing: false });
    assert.strictEqual(gpu.waiting, 1, 'shown and seeking: it asks again');
    a.s.setHidden(true);
    assert.strictEqual(gpu.waiting, 0, 'hidden mid-wait: dropped');
    assert.strictEqual(clock.pending(), 0, 'and its timer');
    fill2.release();
    await tick();
    assert.strictEqual(a.launched.length, 1, 'no stale start after hiding');
    assert.strictEqual(gpu.used, 1, 'the baseline');
    const fill3 = gpu.acquire('fill', { preempt: () => { stops++; } });
    a.s.setHidden(false);
    a.quiet(); a.s.seek({ gen: 5, t: 30, playing: false });
    assert.strictEqual(gpu.waiting, 1);
    a.s.dispose();
    assert.strictEqual(gpu.waiting, 0, 'disposed mid-wait: dropped');
    fill3.release();
    await tick(); await tick();
    assert.strictEqual(a.launched.length, 1, 'no stale start after dispose');
    assert.strictEqual(gpu.used, 1, 'the baseline');
    base.release();
    book.check('supersede, hide, dispose mid-wait');
    assert.strictEqual(clock.pending(), 0);
  }
  finish('gpu sessions: ok');
})().catch((e) => { console.error(e); process.exit(1); });
