'use strict';
// node test/run.js unit --grep decoder_port: the DecoderPort contract (test/lib/decoder_port_contract.js) on the
// simulator's FakeDecoderPort and on the frame player (media/frame-player.js) with a stub canvas and host, both on
// a virtual clock; the facts normalizer for decoders without portFacts().
const assert = require('node:assert/strict');
const { runDecoderPortContract } = require('../lib/decoder_port_contract');
const { createVirtualClock, mulberry32 } = require('../lib/virtual-clock');
const { createFakeDecoder } = require('../sim/fake-decoder');
const { createFramePlayer } = require('../../media/frame-player');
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
  await runDecoderPortContract('FakeDecoderPort', async () => {
    const clock = createVirtualClock(0);
    const hooks = { wake() {}, onReady() {}, onMeta() {}, onEnded() {} };
    const port = createFakeDecoder({ clip: { id: 'A', fps: 30, frames: 90 } }, mulberry32(7), clock, hooks);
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
  // The host answers each 'frames' request with the JPEGs a little later.
  const vscode = {
    postMessage: (m) => {
      if (m.type !== 'frames') return;
      clock.setTimeout(() => { for (const i of m.indices) port.onFrame(i, { index: i }); }, 5);
    },
  };
  const FramePlayer = createFramePlayer({
    canvas, vscode, clock, log() {}, showMessage() {}, setMute() {},
    getRate: () => 1, getMuted: () => true, getVolume: () => 1,
  });
  port = new FramePlayer({ frames: 60, fps: 30, width: 320, height: 180 }, null);
  return port;
}

async function framePlayerContract() {
  const RealBlob = globalThis.Blob;
  // The stub bitmap knows its frame: onFrame's Blob of the "JPEG" carries the index through.
  globalThis.Blob = class { constructor(parts) { this.index = parts[0] && parts[0].index; } };
  try {
    await runDecoderPortContract('FramePlayer', async () => {
      const clock = createVirtualClock(0);
      return driver(clock, framePlayer(clock));
    });
  } finally { globalThis.Blob = RealBlob; }
}

function testLegacyFacts() {
  const { factsOf } = decoderPort;
  // A page stub with the engine's old fields: a seek on its way, no settled().
  const stub = { firstShown: true, seekTarget: 12, shownStale: true, n: 30, currentFrame: () => 4, isPlaying: () => false };
  const f = factsOf(stub);
  assert.equal(f.presented, true);
  assert.equal(f.pendingSeek, true);
  assert.equal(f.owesFrame, true);
  assert.equal(f.busy, true);
  assert.equal(f.shown, 4);
  assert.equal(f.frames, 30);
  // A decoder that throws knows nothing yet; none at all neither.
  const bad = { currentFrame() { throw new Error('gone'); } };
  assert.equal(factsOf(bad).presented, false);
  assert.equal(factsOf(null).frame, NaN);
  // A stub that is ready and counts no pictures.
  assert.deepEqual([factsOf({ ready: true }).ready, factsOf({ ready: true }).reportsPictures], [true, false]);
  // A full port's own facts win.
  const own = { portFacts: () => ({ ...f, frame: 9 }), currentFrame: () => 1 };
  assert.equal(factsOf(own).frame, 9);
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

(async () => {
  testLegacyFacts();
  testPortEvents();
  await fakeContract();
  await framePlayerContract();
  console.log('decoder_port_test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
