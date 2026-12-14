'use strict';
// node test/run.js unit --grep decoder_port: the DecoderPort contract (test/lib/decoder_port_contract.js) on the
// simulator's FakeDecoderPort and on the frame player (media/playback/frame-player.ts) with a stub canvas and host, both on
// a virtual clock; the playback core over each of them through failure, fallback and teardown (test/lib/core_route_checks.js).
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { runDecoderPortContract } = require('../lib/decoder_port_contract');
const { runCoreRouteChecks } = require('../lib/core_route_checks');
const { createVirtualClock, mulberry32 } = require('../lib/virtual-clock');
const { createFakeDecoder } = require('../sim/fake-decoder');
const { createFramePlayer } = require('../../media/dist/playback-core');
const { decoderPort } = require('../../media/dist/playback-core');

const STEP_MS = 1000 / 60;

/** Moves the clock in vsync steps, ticking the port, until cond() holds; lets promise callbacks run between steps. */
function driver(clock, port) {
  const step = async () => {
    clock.advance(STEP_MS);
    port.tick(clock.now());
    await new Promise((r) => setImmediate(r));
  };
  return {
    port,
    async until(cond, what, ms = 10000) {
      const end = clock.now() + ms;
      while (!cond()) {
        if (clock.now() >= end) throw new Error(`${what}: not after ${ms} virtual ms`);
        await step();
      }
    },
    async wait(ms) { const end = clock.now() + ms; while (clock.now() < end) await step(); },
  };
}

async function fakeContract() {
  await runDecoderPortContract('FakeDecoderPort', async (initialize) => {
    const clock = createVirtualClock(0);
    const hooks = { wake() {}, onReady() {}, onMeta() {}, onEnded() {} };
    const port = createFakeDecoder({ clip: { id: 'A', fps: 30, frames: 90 } }, mulberry32(7), clock, hooks);
    initialize(port);
    return driver(clock, port);
  });
}

function framePlayer(clock) {
  const canvas = { width: 0, height: 0, hidden: true, getContext: () => ({ drawImage() {} }) };
  /** @type {any} */
  let port = null;
  globalThis.createImageBitmap = async (blob) => {
    const i = Number(blob.index);
    return { index: i, width: 320, height: 180, close() {} };
  };
  // The host answers each 'frames' request later than a hide and show take, echoing its req.
  const vscode = {
    postMessage: (m) => {
      if (m.type !== 'frames') return;
      clock.setTimeout(() => { for (const i of m.indices) port.onFrame(i, { index: i }, m.req); }, 60);
    },
  };
  const FramePlayer = createFramePlayer({
    canvas, vscode, clock, log() {}, showMessage() {}, setMute() {},
    getRate: () => 1, getMuted: () => true, getVolume: () => 1,
  });
  port = new FramePlayer({ frames: 60, fps: 30, width: 320, height: 180 }, null);
  return port;
}

/** The fake's ports on one virtual clock, for the core checks. */
function fakeRoute() {
  const clock = createVirtualClock(0);
  const hooks = { wake() {}, onReady() {}, onMeta() {}, onEnded() {} };
  let seed = 7;
  return {
    clock, frames: 90, fps: 30,
    makePort: () => createFakeDecoder({ clip: { id: 'A', fps: 30, frames: 90 } }, mulberry32(seed++), clock, hooks),
    async step() { clock.advance(STEP_MS); await new Promise((r) => setImmediate(r)); },
  };
}

async function framePlayerContract() {
  const RealBlob = globalThis.Blob;
  // The stub bitmap knows its frame: onFrame's Blob of the "JPEG" carries the index through.
  globalThis.Blob = class { constructor(parts) { this.index = parts[0] && parts[0].index; } };
  try {
    await runDecoderPortContract('FramePlayer', async (initialize) => {
      const clock = createVirtualClock(0);
      const port = framePlayer(clock);
      initialize(port);
      return driver(clock, port);
    });
    const clock = createVirtualClock(0);
    await runCoreRouteChecks('FramePlayer', {
      clock, frames: 60, fps: 30,
      makePort: () => framePlayer(clock),
      async step() { clock.advance(STEP_MS); await new Promise((r) => setImmediate(r)); },
    });
  } finally { globalThis.Blob = RealBlob; }
}

function testFactsOf() {
  const { factsOf } = decoderPort;
  const own = { gen: 3, frame: 9 };
  assert.equal(factsOf({ portFacts: () => own }), own, 'a port\'s own facts');
  // A port that throws knows nothing yet; no port neither.
  const unknown = factsOf({ portFacts() { throw new Error('gone'); } });
  assert.deepEqual([unknown.presented, unknown.ready, unknown.shown], [false, false, null]);
  assert.ok(Number.isNaN(factsOf(null).frame));
}

function testPortEvents() {
  const ev = decoderPort.createPortEvents();
  const got = [];
  const off = ev.on('picture', (e) => got.push(e.frame));
  ev.emit('picture', { frame: 1 });
  off();
  ev.emit('picture', { frame: 2 });
  ev.on('end', (e) => got.push(e.reason));
  ev.clear();
  ev.emit('end', { reason: 'natural' });
  assert.deepEqual(got, [1]);
}

function testListenerIsolation() {
  const reported = [];
  const ev = decoderPort.createPortEvents({ onListenerError: (e) => reported.push(e.message) });
  const got = [];
  ev.on('end', () => { throw new Error('first listener'); });
  ev.on('end', (e) => got.push(e.reason));
  ev.emit('end', { reason: 'natural' });
  assert.deepEqual([got, reported], [['natural'], ['first listener']], 'the second listener still runs');
  const closing = decoderPort.createPortEvents();
  const after = [];
  closing.on('end', () => closing.clear());
  closing.on('end', () => after.push('called'));
  closing.emit('end', { reason: 'natural' });
  assert.deepEqual(after, [], 'a close() inside a listener stops the delivery');
}

/** A frame player whose createImageBitmap calls wait until the test resolves them. */
function heldFramePlayer(o = {}) {
  const clock = createVirtualClock(0);
  const sent = [];
  const pending = [];
  globalThis.createImageBitmap = () => new Promise((resolve) => {
    const bmp = { width: 320, height: 180, closed: false, close() { this.closed = true; } };
    pending.push(() => { resolve(bmp); return bmp; });
  });
  const FramePlayer = createFramePlayer({
    canvas: { width: 0, height: 0, getContext: () => ({ drawImage() {} }) }, vscode: { postMessage: (m) => sent.push(m) },
    clock, log() {}, showMessage() {}, setMute() {}, getRate: () => o.rate || 1, getMuted: () => true, getVolume: () => 1,
  });
  return { p: new FramePlayer({ frames: 60, fps: 30, width: 320, height: 180 }, o.wav || null), pending, sent, clock };
}

async function testFramePlayerHiddenReplies() {
  const { p, pending } = heldFramePlayer();
  p.onFrame(5, new Uint8Array([5]));
  assert.equal(pending.length, 1);
  p.setHidden(true);
  p.onFrame(6, new Uint8Array([6]));
  assert.equal(pending.length, 1, 'a reply while hidden is not decoded');
  p.setHidden(false);
  assert.ok(p.inflight.has(5), 'shown again: frame 5 asked for anew');
  const bmp = pending[0]();
  await new Promise((r) => setImmediate(r));
  assert.equal(p.bitmaps.has(5), false, 'the decode started before the hide does not enter the cache');
  assert.equal(bmp.closed, true, 'and its bitmap is closed');
  assert.ok(p.inflight.has(5), 'the new request for frame 5 is still in flight');
  p.close();
}

async function testFramePlayerHiddenAudio() {
  const RealAudio = globalThis.Audio;
  const audios = [];
  globalThis.Audio = class {
    constructor() { this.paused = true; this.currentTime = 0; this.duration = 10; this.plays = 0; audios.push(this); }
    play() { this.plays++; this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
    removeAttribute() {}
    load() {}
  };
  try {
    const { p } = heldFramePlayer({ wav: new Uint8Array(64) });
    const a = audios[0];
    p.play();
    await new Promise((r) => setImmediate(r));
    assert.equal(a.paused, false, 'playing with sound');
    p.setHidden(true);
    assert.equal(a.paused, true, 'hidden: the sound pauses');
    p.setRate(2);
    p.seekFrame(10);
    p.setVolume();
    await new Promise((r) => setImmediate(r));
    assert.equal(a.paused, true, 'a rate change or seek while hidden does not start it again');
    p.setHidden(false);
    assert.equal(a.paused, false, 'shown again: the sound resumes');
    p.close();
  } finally { globalThis.Audio = RealAudio; }
}

/** The host's reply to a request sent before a hide arrives after the show, before the reply to the new request. */
async function testFramePlayerPreHideReply() {
  const { p, pending, sent, clock } = heldFramePlayer();
  const pictures = [];
  p.onPort('picture', (e) => pictures.push(e.frame));
  const old = sent.find((m) => m.type === 'frames' && m.indices.includes(0));
  assert.ok(old && Number.isSafeInteger(old.req), 'the request carries an id');
  p.setHidden(true);
  p.setHidden(false);
  const fresh = sent.filter((m) => m.type === 'frames' && m.indices.includes(0)).pop();
  assert.ok(fresh !== old && fresh.req !== old.req, 'shown again: frame 0 asked for under a new id');
  p.onFrame(0, new Uint8Array([0]), old.req);
  assert.equal(pending.length, 0, 'the reply to the request from before the hide is not decoded');
  assert.ok(p.inflight.has(0), 'and leaves the new request in flight');
  p.onFrame(0, new Uint8Array([0]), fresh.req);
  assert.equal(pending.length, 1);
  pending[0]();
  await new Promise((r) => setImmediate(r));
  assert.ok(p.bitmaps.has(0) && !p.inflight.has(0), 'the new reply fills the cache');
  p.tick(clock.now() + 16);
  assert.deepEqual(pictures, [0], 'and is the picture presented');
  p.close();
}

/** A paused seek to the frame already on screen completes at once. */
async function testFramePlayerSameFrameSeek() {
  const { p, pending, sent, clock } = heldFramePlayer();
  const seeked = [];
  p.onPort('seeked', (e) => seeked.push([e.gen, e.frame]));
  p.onFrame(0, new Uint8Array([0]), sent[0].req);
  pending[0]();
  await new Promise((r) => setImmediate(r));
  p.tick(clock.now() + 16);
  assert.equal(p.shown, 0);
  p.seekFrame(0);
  p.tick(clock.now() + 32);
  assert.deepEqual(seeked, [[p.gen, 0]], 'seeked with the new generation at the asked frame');
  p.close();
}

/** Playing, a seek to the frame on screen lands there, not on the next picture the clock reaches. */
async function testFramePlayerSameFrameSeekPlaying() {
  const { p, pending, sent, clock } = heldFramePlayer();
  const seeked = [];
  p.onPort('seeked', (e) => seeked.push([e.gen, e.frame]));
  for (const i of [0, 1, 2]) p.onFrame(i, new Uint8Array([i]), sent[0].req);
  for (const resolve of pending) resolve();
  await new Promise((r) => setImmediate(r));
  p.tick(clock.now());
  assert.equal(p.shown, 0);
  p.play();
  p.seekFrame(0);
  const gen = p.gen;
  for (let k = 1; k <= 4; k++) p.tick(clock.now() + k * 20);
  assert.ok(p.shown >= 1, 'playback moved on');
  assert.deepEqual(seeked, [[gen, 0]], 'one seeked, at frame 0');
  p.close();
}

/** A 'seeked' listener that closes or hides the player: that tick asks the host for nothing more. */
async function testFramePlayerClosedBySeekedListener() {
  for (const how of ['close', 'hide']) {
    const { p, pending, sent, clock } = heldFramePlayer();
    p.onFrame(0, new Uint8Array([0]), sent[0].req);
    pending[0]();
    await new Promise((r) => setImmediate(r));
    p.tick(clock.now());
    p.onPort('seeked', () => { if (how === 'close') p.close(); else p.setHidden(true); });
    p.seekFrame(30); // away from the window asked for, so a tick that went on would ask again
    p.seekFrame(0);
    sent.length = 0;
    p.tick(clock.now() + 16);
    assert.deepEqual(sent.filter((m) => m.type === 'frames'), [], `${how} in the listener: no request after it`);
    p.close();
  }
}

(async () => {
  testFactsOf();
  await testFramePlayerClosedBySeekedListener();
  await testFramePlayerSameFrameSeekPlaying();
  await testFramePlayerPreHideReply();
  await testFramePlayerSameFrameSeek();
  testPortEvents();
  testListenerIsolation();
  await testFramePlayerHiddenReplies();
  await testFramePlayerHiddenAudio();
  await fakeContract();
  await runCoreRouteChecks('FakeDecoderPort', fakeRoute());
  await framePlayerContract();
  finish('decoder_port_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
