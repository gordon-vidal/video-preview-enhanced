'use strict';
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
test.after(() => finish('audio transport: all tests ran'));
const {
  TransportFsm, slowTilePolicy, SLOW_TILE_DEFAULT, watermark, bufferStep, START_S, RESUME_S, DRY_MS,
  audioDemand, AUDIO_READ_LIMIT, SharedAudioContext, WorkletSink, createWorkletSink, pcmSinkSource, PCM_SINK_NAME,
  AudioOutput, BufferSourceSink,
} = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');

const flush = () => new Promise((r) => setImmediate(r));

// --- Transport FSM -------------------------------------------------------------------------------------------------

const plain = (fx) => ({ mute: fx.mute, forgetHeard: fx.forgetHeard, stopAudio: fx.stopAudio, anchor: fx.anchor && { ...fx.anchor } });
const E = (mute, forgetHeard, stopAudio, anchor) => ({ mute, forgetHeard, stopAudio, anchor });

test('transport: only a seek forgets what was heard; every other stop keeps the floor', () => {
  const fsm = new TransportFsm();
  assert.deepEqual(plain(fsm.dispatch({ type: 'play', at: 1 })), E(null, false, false, { t: 1, why: 'play' }));
  assert.equal(fsm.state, 'playing');
  assert.deepEqual(plain(fsm.dispatch({ type: 'reanchor', at: 1.5, why: 'rate' })), E(null, false, true, { t: 1.5, why: 'rate' }));
  assert.deepEqual(plain(fsm.dispatch({ type: 'seek', to: 4, playing: true })), E(null, true, true, { t: 4, why: 'seek' }));
  assert.equal(fsm.state, 'playing');
  assert.deepEqual(plain(fsm.dispatch({ type: 'pause' })), E(null, false, true, null));
  assert.equal(fsm.state, 'paused');
  assert.deepEqual(plain(fsm.dispatch({ type: 'seek', to: 2, playing: false })), E(null, true, true, { t: 2, why: 'seek' }));
  assert.equal(fsm.state, 'paused');
  fsm.dispatch({ type: 'play', at: 2 });
  assert.deepEqual(plain(fsm.dispatch({ type: 'ended' })), E(null, false, true, null));
  assert.equal(fsm.state, 'ended');
});

test('transport: onSlowTile table, mute (default) vs hold', () => {
  assert.equal(SLOW_TILE_DEFAULT, 'mute');
  assert.equal(slowTilePolicy(undefined), 'mute');
  assert.equal(slowTilePolicy('nonsense'), 'mute');
  assert.equal(slowTilePolicy('hold'), 'hold');
  const rows = [
    // [policy, events..., expected effects..., final state, muted]
    { policy: 'mute', events: [{ type: 'slow', shownT: 2 }], fx: [E(true, false, true, { t: 2, why: 'source' })], state: 'catching-up', muted: true },
    { policy: 'mute', events: [{ type: 'slow', shownT: 2 }, { type: 'slow', shownT: 2.1 }],
      fx: [E(true, false, true, { t: 2, why: 'source' }), E(null, false, false, { t: 2.1, why: 'source' })], state: 'catching-up', muted: true },
    { policy: 'mute', events: [{ type: 'slow', shownT: 2 }, { type: 'caught-up' }],
      fx: [E(true, false, true, { t: 2, why: 'source' }), E(false, false, false, null)], state: 'playing', muted: false },
    { policy: 'mute', events: [{ type: 'slow', shownT: null }], fx: [E(true, false, true, null)], state: 'catching-up', muted: true },
    { policy: 'mute', events: [{ type: 'slow', shownT: 2 }, { type: 'seek', to: 5, playing: true }],
      fx: [E(true, false, true, { t: 2, why: 'source' }), E(false, true, true, { t: 5, why: 'seek' })], state: 'playing', muted: false },
    { policy: 'mute', events: [{ type: 'slow', shownT: 2 }, { type: 'pause' }],
      fx: [E(true, false, true, { t: 2, why: 'source' }), E(false, false, true, null)], state: 'paused', muted: false },
    { policy: 'hold', events: [{ type: 'slow', shownT: 2 }], fx: [E(null, false, true, { t: 2, why: 'source' })], state: 'catching-up', muted: false },
    { policy: 'hold', events: [{ type: 'slow', shownT: 2 }, { type: 'slow', shownT: 2.1 }],
      fx: [E(null, false, true, { t: 2, why: 'source' }), E(null, false, true, { t: 2.1, why: 'source' })], state: 'catching-up', muted: false },
    { policy: 'hold', events: [{ type: 'slow', shownT: 2 }, { type: 'caught-up' }],
      fx: [E(null, false, true, { t: 2, why: 'source' }), E(null, false, false, null)], state: 'playing', muted: false },
    { policy: 'hold', events: [{ type: 'slow', shownT: null }], fx: [E(null, false, false, null)], state: 'playing', muted: false },
  ];
  for (const row of rows) {
    const fsm = new TransportFsm(row.policy);
    fsm.dispatch({ type: 'play', at: 1 });
    const got = row.events.map((e) => plain(fsm.dispatch(e)));
    const label = `${row.policy}: ${row.events.map((e) => e.type).join(' -> ')}`;
    assert.deepEqual(got, row.fx, label);
    assert.equal(fsm.state, row.state, label);
    assert.equal(fsm.soundMuted, row.muted, label);
  }
});

test('transport: the Compare group gate mutes under mute; only the gate ends its part, hold ignores it', () => {
  const muted = new TransportFsm('mute');
  muted.dispatch({ type: 'play', at: 1 });
  assert.deepEqual(plain(muted.dispatch({ type: 'group-slow' })), E(true, false, true, null), 'fades out, stops driving the clock');
  assert.deepEqual(plain(muted.dispatch({ type: 'group-slow' })), E(null, false, false, null), 'idempotent');
  assert.deepEqual(plain(muted.dispatch({ type: 'seek', to: 5, playing: true })), E(null, true, true, { t: 5, why: 'seek' }),
    'a seek leaves the group gate to the next measurement');
  assert.equal(muted.soundMuted, true);
  assert.deepEqual(plain(muted.dispatch({ type: 'slow', shownT: 5 })), E(null, false, false, { t: 5, why: 'source' }), 'already silent');
  assert.deepEqual(plain(muted.dispatch({ type: 'group-real-time' })), E(null, false, false, null), 'its own catch-up still mutes');
  assert.deepEqual(plain(muted.dispatch({ type: 'caught-up' })), E(false, false, false, null), 'both clear: heard again');
  assert.equal(muted.soundMuted, false);
  muted.dispatch({ type: 'group-slow' });
  assert.deepEqual(plain(muted.dispatch({ type: 'pause' })), E(null, false, true, null));
  assert.deepEqual(plain(muted.dispatch({ type: 'play', at: 6 })), E(null, false, false, { t: 6, why: 'play' }), 'starts silent');
  assert.deepEqual(plain(muted.dispatch({ type: 'group-real-time' })), E(false, false, false, null));

  const held = new TransportFsm('hold');
  held.dispatch({ type: 'play', at: 1 });
  assert.deepEqual(plain(held.dispatch({ type: 'group-slow' })), E(null, false, false, null), 'hold: the lockstep holds the clock');
  assert.equal(held.soundMuted, false);
});

test('transport: underrun and refilled move between playing and buffering only', () => {
  const fsm = new TransportFsm();
  fsm.dispatch({ type: 'underrun' });
  assert.equal(fsm.state, 'paused', 'no buffering while paused');
  fsm.dispatch({ type: 'play', at: 0 });
  fsm.dispatch({ type: 'underrun' });
  assert.equal(fsm.state, 'buffering');
  fsm.dispatch({ type: 'refilled' });
  assert.equal(fsm.state, 'playing');
  fsm.dispatch({ type: 'refilled' });
  assert.equal(fsm.state, 'playing');
});

test('watermark: clamped to what is left of the clip, nothing after the input ended', () => {
  assert.equal(watermark({ start: true, remainingS: 10, endOfInput: false }), START_S);
  assert.equal(watermark({ start: false, remainingS: 10, endOfInput: false }), RESUME_S);
  assert.equal(watermark({ start: false, remainingS: 0.08, endOfInput: false }), 0.08, 'a short clip or tail never waits for more than it has');
  assert.equal(watermark({ start: true, remainingS: -1, endOfInput: false }), 0);
  assert.equal(watermark({ start: false, remainingS: Infinity, endOfInput: false }), RESUME_S, 'unknown duration');
  assert.equal(watermark({ start: false, remainingS: 10, endOfInput: true }), 0, 'drains at EOF');
  assert.equal(bufferStep({ queuedS: 0.05, need: 0.1, sinceProgressMs: 0 }), 'hold');
  assert.equal(bufferStep({ queuedS: 0.1, need: 0.1, sinceProgressMs: 0 }), 'go');
  assert.equal(bufferStep({ queuedS: 0, need: 0, sinceProgressMs: 0 }), 'go');
  assert.equal(bufferStep({ queuedS: 0.05, need: 0.1, sinceProgressMs: DRY_MS + 1 }), 'give-up');
});

test('audio demand: low playing sound reads past a full picture budget, within the overshoot', () => {
  const base = { needAudio: true, soundAheadS: 0.2, rate: 1, playing: true, bytes: 100, budget: 100 };
  assert.deepEqual(audioDemand(base), { read: true, limit: AUDIO_READ_LIMIT });
  assert.equal(audioDemand({ ...base, bytes: 125 }).read, false, 'bounded: a quarter past the budget at most');
  assert.equal(audioDemand({ ...base, soundAheadS: 0.6 }).read, false, 'enough sound ahead');
  assert.equal(audioDemand({ ...base, soundAheadS: 0.6, rate: 2 }).read, true, 'faster playback needs more ahead');
  assert.equal(audioDemand({ ...base, playing: false }).read, false);
  assert.equal(audioDemand({ ...base, needAudio: false }).read, false, 'a muted Compare tile reads for pictures only');
  assert.equal(audioDemand({ ...base, budget: 0 }).read, false);
});

// --- The processor, run from its own source text as the worklet runs it --------------------------------------------

/** Evaluates pcmSinkSource() in a fresh scope, as addModule does, and returns a processor factory. */
function loadProcessor({ sampleRate = 48000 } = {}) {
  const scope = { currentFrame: 0, sampleRate, registered: new Map() };
  scope.AudioWorkletProcessor = class {
    constructor() {
      this.posted = [];
      this.port = { onmessage: null, postMessage: (m) => { this.posted.push(m); this.reply?.(m); } };
    }
  };
  scope.registerProcessor = (name, ctor) => scope.registered.set(name, ctor);
  scope.globalThis = scope;
  vm.runInNewContext(pcmSinkSource(), scope, { filename: 'pcm-sink-worklet.js' });
  const Ctor = scope.registered.get(PCM_SINK_NAME);
  assert.ok(Ctor, 'the processor registers under its name');
  const render = (proc, frames = 128) => {
    const out = [new Float32Array(frames), new Float32Array(frames)];
    proc.process([], [out]);
    scope.currentFrame += frames;
    return out;
  };
  return { scope, make: () => new Ctor(), render };
}

const ones = (n) => [Float32Array.from({ length: n }, () => 1)];

test('processor: a reset is acknowledged from the port handler, also while process() never runs (suspended)', () => {
  const { make } = loadProcessor();
  const proc = make();
  proc.port.onmessage({ data: { type: 'voice', epoch: 0, id: 1, planes: ones(480), rate: 48000, when: 0, offset: 0, ramp: null } });
  proc.port.onmessage({ data: { type: 'reset', epoch: 1, seq: 7, fade: 0 } });
  // JSON: the processor's objects come from the worklet's own realm.
  assert.equal(JSON.stringify(proc.posted), JSON.stringify([{ type: 'reset-ack', seq: 7, epoch: 1, frame: 0 }]), 'acked at once, without a render quantum');
});

test('processor: voices and fades of an older epoch are ignored after a reset', () => {
  const { make, render } = loadProcessor();
  const proc = make();
  proc.port.onmessage({ data: { type: 'reset', epoch: 2, seq: 1, fade: 0 } });
  proc.port.onmessage({ data: { type: 'voice', epoch: 1, id: 1, planes: ones(480), rate: 48000, when: 0, offset: 0, ramp: null } });
  const [l] = render(proc);
  assert.ok(l.every((v) => v === 0), 'a stale voice made sound');
  proc.port.onmessage({ data: { type: 'voice', epoch: 2, id: 2, planes: ones(4800), rate: 48000, when: 0, offset: 0, ramp: null } });
  const [l2] = render(proc);
  assert.ok(l2[127] > 0, 'the current epoch plays');
});

test('processor: back-to-back voices join on the exact frame with no fade; a cold start fades in', () => {
  const { make, render } = loadProcessor();
  const proc = make();
  const sr = 48000;
  proc.port.onmessage({ data: { type: 'voice', epoch: 0, id: 1, planes: ones(1024), rate: sr, when: 256 / sr, offset: 0, ramp: null } });
  proc.port.onmessage({ data: { type: 'voice', epoch: 0, id: 2, planes: ones(1024), rate: sr, when: 1280 / sr, offset: 0, ramp: null } });
  const out = [];
  for (let q = 0; q < 24; q++) out.push(...render(proc)[0]);
  assert.equal(out[255], 0);
  assert.ok(out[256] < 0.01, 'starts silent');
  assert.ok(out[256 + 288] > 0.99, 'full after the 6 ms fade-in');
  for (let i = 1200; i < 1360; i++) assert.equal(out[i], 1, `a dip at the joint, frame ${i}`);
  assert.ok(out[2015] > 0.99 && out[2100] < 0.75 && out[2303] < 0.01, 'the last voice fades out over its last 6 ms');
  assert.equal(out[2400], 0);
});

// --- WorkletSink over a fake AudioWorkletNode wired to a real processor ------------------------------------------

function workletWorld({ addModule = () => Promise.resolve() } = {}) {
  const { scope, make, render } = loadProcessor();
  const procs = [];
  const nodes = [];
  const ctx = fakeContext({ audioWorklet: { addModule: (url) => addModule(url) } });
  class AudioWorkletNode {
    constructor(context, name) {
      assert.equal(name, PCM_SINK_NAME);
      const proc = make();
      procs.push(proc);
      nodes.push(this);
      this.port = { onmessage: null, postMessage: (m) => queueMicrotask(() => proc.port.onmessage?.({ data: m })) };
      proc.reply = (m) => queueMicrotask(() => this.port.onmessage?.({ data: m }));
      this.connected = 0;
    }
    connect() { this.connected++; }
    disconnect() { this.connected = 0; }
  }
  const urls = [];
  const globals = {
    Blob: class { constructor(parts) { this.text = parts.join(''); } },
    URL: { createObjectURL: (b) => { urls.push(b); return `blob:${urls.length}`; }, revokeObjectURL() {} },
    AudioWorkletNode,
  };
  return { scope, ctx, procs, nodes, globals, render };
}

function fakeContext(extra = {}) {
  const gain = () => ({ gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {} }, connect() {}, disconnect() { this.disconnected = true; } });
  return {
    state: 'running', currentTime: 0, sampleRate: 48000, destination: {}, onstatechange: null, closed: 0, suspends: 0,
    resume() { this.state = 'running'; this.onstatechange?.(); return Promise.resolve(); },
    suspend() { this.suspends++; this.state = 'suspended'; this.onstatechange?.(); return Promise.resolve(); },
    close() { this.closed++; this.state = 'closed'; return Promise.resolve(); },
    createGain: gain,
    createBuffer: (ch, n, sr) => ({ numberOfChannels: ch, length: n, sampleRate: sr, duration: n / sr, copyToChannel() {}, getChannelData: () => new Float32Array(n) }),
    createBufferSource: () => ({ buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() {} }),
    ...extra,
  };
}

test('worklet sink: two sinks (two ports) on one context each get their own reset-ack, also while suspended', async () => {
  const w = workletWorld();
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const a = await shared.lease().workletSink();
  const b = await shared.lease().workletSink();
  assert.ok(a instanceof WorkletSink && b instanceof WorkletSink);
  assert.equal(w.procs.length, 2);
  w.ctx.state = 'suspended';
  const [ackA, ackB] = await Promise.all([a.reset(), b.reset()]);
  assert.deepEqual([ackA, ackB], [{ frame: 0 }, { frame: 0 }]);
  assert.equal(a.pendingResets + b.pendingResets, 0);
  // A voice sent before b's next reset still plays on a: one port's reset is not the other's.
  a.start({ numberOfChannels: 1, sampleRate: 48000, duration: 0.1, length: 4800, getChannelData: () => new Float32Array(4800).fill(1) }, 0, 0, () => {});
  await b.reset();
  await flush();
  assert.equal(w.procs[0].voices.length, 1);
  assert.equal(w.procs[1].voices.length, 0);
  shared.dispose();
});

test('worklet sink: a reset still waiting when the sink is released settles at once', async () => {
  const w = workletWorld();
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const sink = await shared.lease().workletSink();
  w.procs[0].port.onmessage = null;
  let settled = false;
  const ack = sink.reset().then((x) => { settled = true; return x; });
  await flush();
  assert.equal(settled, false, 'the processor never answered');
  sink.release();
  assert.deepEqual(await ack, { frame: 0 });
  assert.equal(w.nodes[0].connected, 0, 'disconnected');
  shared.dispose();
});

test('teardown: a lease released while addModule() is pending makes no node; the module loads once per context', async () => {
  let resolveModule;
  let adds = 0;
  const w = workletWorld({ addModule: () => { adds++; return new Promise((r) => { resolveModule = r; }); } });
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const lease = shared.lease();
  const pending = lease.workletSink();
  const second = shared.lease().workletSink();
  lease.release();
  resolveModule();
  assert.equal(await pending, null, 'a released lease gets no sink');
  assert.ok(await second instanceof WorkletSink, 'the survivor still gets its sink');
  assert.equal(adds, 1, 'one addModule per context');
  assert.equal(w.nodes.length, 1);
  shared.dispose();
});

test('teardown: AudioOutput disposed while addModule() and resume() are pending ends everything it started', async () => {
  let resolveModule;
  let resolveResume;
  const w = workletWorld({ addModule: () => new Promise((r) => { resolveModule = r; }) });
  w.ctx.state = 'suspended';
  w.ctx.resume = function resume() { return new Promise((r) => { resolveResume = () => { this.state = 'running'; r(); }; }); };
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const clock = createVirtualClock();
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => true, hidden: () => false, enabled: () => true, chunks: () => [], onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => {}, stretch: () => undefined,
  });
  output.attach(shared.lease());
  output.play();
  output.unlock();
  output.dispose();
  resolveModule();
  resolveResume();
  await flush();
  assert.equal(w.nodes.length, 0, 'no worklet node after dispose');
  assert.equal(clock.pending(), 0, 'no timer left');
  assert.equal(shared.size, 0, 'the lease is released');
  assert.equal(w.ctx.closed, 0, 'the page owns the context: one tile does not close it');
  shared.dispose();
  assert.equal(w.ctx.closed, 1);
});

test('fallback: addModule() rejecting leaves the buffer-source sink in place', async () => {
  const w = workletWorld({ addModule: () => Promise.reject(new Error('CSP')) });
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const lease = shared.lease();
  assert.equal(await createWorkletSink(lease, w.globals), null);
  const clock = createVirtualClock();
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => false, hidden: () => false, enabled: () => true, chunks: () => [], onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => {}, stretch: () => undefined,
  });
  output.attach(shared.lease());
  await flush();
  assert.equal(output.sinkKind, 'buffer-source');
  assert.equal(w.nodes.length, 0);
  output.dispose();
  shared.dispose();
  assert.ok(BufferSourceSink);
});

// --- One shared AudioContext per page ----------------------------------------------------------------------------

test('shared context: closing one Compare tile neither suspends nor closes the survivor', async () => {
  const ctx = fakeContext();
  let made = 0;
  const shared = new SharedAudioContext({ create: () => { made++; return ctx; } });
  const a = shared.lease();
  const b = shared.lease();
  assert.equal(made, 1, 'one context for both tiles');
  assert.equal(a.context, b.context);
  await b.resume();
  a.release();
  await flush();
  assert.equal(ctx.state, 'running');
  assert.equal(ctx.suspends, 0);
  assert.equal(ctx.closed, 0);
  assert.equal(shared.size, 1);
  shared.dispose();
  assert.equal(ctx.closed, 1);
});

test('shared context: it suspends only once every lease rests; state changes reach every lease', async () => {
  const ctx = fakeContext();
  const shared = new SharedAudioContext({ create: () => ctx });
  const a = shared.lease();
  const b = shared.lease();
  const seen = { a: 0, b: 0 };
  a.onStateChange(() => seen.a++);
  b.onStateChange(() => seen.b++);
  await a.suspend();
  assert.equal(ctx.state, 'running', 'b still wants sound');
  await b.suspend();
  assert.equal(ctx.state, 'suspended');
  assert.deepEqual(seen, { a: 1, b: 1 });
  await a.resume();
  assert.equal(ctx.state, 'running');
  assert.equal(a.unlocked && b.unlocked, true, 'the unlock is the context\'s, for every tile');
  // A tile-owned context (the single player) closes with its last lease.
  const own = fakeContext();
  const single = new SharedAudioContext({ create: () => own, closeWhenEmpty: true });
  single.lease().release();
  assert.equal(own.closed, 1);
  shared.dispose();
  assert.throws(() => shared.lease(), /disposed/);
});

// --- A faded reset is acknowledged once the old epoch is silent --------------------------------------------------

const onesBuf = (n) => ({ numberOfChannels: 1, sampleRate: 48000, duration: n / 48000, length: n, getChannelData: () => new Float32Array(n).fill(1) });

test('worklet sink: a faded reset on a running context acks only once the old epoch fell silent', async () => {
  const w = workletWorld();
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const sink = await shared.lease().workletSink();
  sink.start(onesBuf(48000), 0, 0, () => {});
  await flush();
  for (let q = 0; q < 4; q++) w.render(w.procs[0]);
  let acked = null;
  void sink.reset(0.006).then((x) => { acked = x; });
  let quanta = 0;
  for (await flush(); acked === null && quanta < 20; await flush()) { w.render(w.procs[0]); quanta++; }
  assert.ok(acked, 'never acked');
  assert.ok(quanta >= 2, `acked after ${quanta} quanta, before the 288-frame fade could end`);
  const [l] = w.render(w.procs[0]);
  assert.ok(l.every((v) => v === 0), `the old epoch still sounds after its ack: ${l[0]}`);
  assert.equal(sink.pendingResets, 0);
  shared.dispose();
});

test('worklet sink: a faded reset on a suspended context acks at once; a suspend mid-fade settles it silent', async () => {
  const w = workletWorld();
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const sink = await shared.lease().workletSink();
  sink.start(onesBuf(48000), 0, 0, () => {});
  await flush();
  w.render(w.procs[0]);
  w.ctx.state = 'suspended';
  let acked = null;
  void sink.reset(0.006).then((x) => { acked = x; });
  await flush();
  await flush();
  assert.ok(acked, 'a suspended context (no process()) deadlocked the faded reset');
  w.ctx.state = 'running';
  sink.start(onesBuf(48000), 0, 0, () => {});
  await flush();
  w.render(w.procs[0]);
  acked = null;
  void sink.reset(0.006).then((x) => { acked = x; });
  await flush();
  await flush();
  assert.equal(acked, null, 'running: waits for the fade');
  await w.ctx.suspend();
  await flush();
  await flush();
  assert.ok(acked, 'suspended mid-fade: still waiting');
  await w.ctx.resume();
  const [l] = w.render(w.procs[0]);
  assert.ok(l.every((v) => v === 0), 'the old epoch\'s fade resumed after the suspend');
  shared.dispose();
});

// --- The buffer-source sink a worklet upgrade retires ends with its tile -------------------------------------------

test('teardown: a sink retired by a mid-playback worklet upgrade is released on dispose, no timer left', async () => {
  const w = workletWorld();
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const clock = createVirtualClock();
  const chunks = [0, 1, 2].map((i) => ({ t: i * 0.1, dur: 0.1, buf: onesBuf(4800), src: null }));
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => true, hidden: () => false, enabled: () => true, chunks: () => chunks, onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => {}, stretch: () => undefined,
  });
  const released = [];
  const realRelease = BufferSourceSink.prototype.release;
  BufferSourceSink.prototype.release = function release() { released.push(this); return realRelease.call(this); };
  try {
    output.attach(shared.lease());
    output.play();
    output.updateLive(0);
    output.onAnchor({ mediaT: 0, at: clock.now(), rate: 1 });
    output.schedule(0);
    assert.ok(output.sources.size > 0, 'playing on the buffer-source sink');
    await flush();
    assert.equal(w.nodes.length, 1, 'the worklet sink loaded mid-playback');
    assert.equal(output.sinkKind, 'buffer-source', 'not swapped while voices play');
    output.stop();
    assert.equal(output.sinkKind, 'worklet', 'swapped at the stop');
    output.dispose();
    assert.equal(clock.pending(), 0, 'a retire timer outlived the tile');
    assert.equal(released.length, 1, 'the retired buffer-source sink was released with the tile');
    assert.equal(w.nodes[0].connected, 0, 'the worklet sink was released');
  } finally {
    BufferSourceSink.prototype.release = realRelease;
    shared.dispose();
  }
});

test('teardown: a retired sink is released as soon as its fading voices end', async () => {
  const w = workletWorld();
  const ended = [];
  w.ctx.createBufferSource = () => {
    const s = { buffer: null, onended: null, connect() {}, disconnect() {}, start() {}, stop() { ended.push(s); } };
    return s;
  };
  const shared = new SharedAudioContext({ create: () => w.ctx, worklet: w.globals });
  const clock = createVirtualClock();
  const chunks = [{ t: 0, dur: 0.1, buf: onesBuf(4800), src: null }];
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => true, hidden: () => false, enabled: () => true, chunks: () => chunks, onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => {}, stretch: () => undefined,
  });
  const released = [];
  const realRelease = BufferSourceSink.prototype.release;
  BufferSourceSink.prototype.release = function release() { released.push(this); return realRelease.call(this); };
  try {
    output.attach(shared.lease());
    output.play();
    output.updateLive(0);
    output.onAnchor({ mediaT: 0, at: clock.now(), rate: 1 });
    output.schedule(0);
    await flush();
    output.stop();
    assert.equal(released.length, 0, 'released while its voice still fades');
    for (const s of new Set(ended)) s.onended?.();
    assert.equal(released.length, 1, 'not released when its last voice ended');
    assert.equal(clock.pending(), 0, 'its fallback timer was not cleared');
    output.dispose();
    assert.equal(released.length, 1, 'released twice');
  } finally {
    BufferSourceSink.prototype.release = realRelease;
    shared.dispose();
  }
});

test('SharedAudioContext: a throwing state listener is reported and remaining listeners still run', () => {
  const ctx = fakeContext();
  const errors = [];
  const shared = new SharedAudioContext({
    create: () => ctx,
    onListenerError: (err) => errors.push(err),
  });
  const lease = shared.lease();
  const seen = [];
  lease.onStateChange(() => { throw new Error('bad listener'); });
  lease.onStateChange(() => seen.push(ctx.state));
  ctx.state = 'running';
  ctx.onstatechange?.();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /bad listener/);
  assert.deepEqual(seen, ['running']);
  shared.dispose();
});
