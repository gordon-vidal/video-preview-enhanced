'use strict';
// Representative traces of the independent reference player (test/lib/reference-player.ts) replayed through the
// playback core (media/playback/player.ts: OperationQueue, EnginePortAdapter, the sink's receipts) on media/engine.js
// with real WebAssembly decode, on the 15 -> 30 -> 60 fps clips (with and without B-frames) and the 500 us and 1 us
// neighbours: interrupted steps, reversals, a decoder replaced mid-step and after Play. After every settled move the
// committed receipt is the reference's picture by its own time, and the luma on screen is ffmpeg's picture there.
//   node test/run.js engine --grep frames_model_replay
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { open, checks } = require('./harness');
const { ncc } = require('../lib/frames');
const { makeStepping } = require('../media/make_heavy_media');

const c = checks('engine model replay: the reference player on real decode');

/** test/lib/reference-player.ts, compiled as the harness compiles fake-webcodecs.ts. */
function referencePlayer() {
  const sourcefile = path.join(__dirname, '..', 'lib', 'reference-player.ts');
  const { code } = require('esbuild').transformSync(fs.readFileSync(sourcefile, 'utf8'), { sourcefile, loader: 'ts', format: 'cjs', target: 'es2022' });
  const m = { exports: {} };
  vm.compileFunction(code, ['module', 'exports'], { filename: sourcefile })(m, m.exports);
  return m.exports;
}
const { ReferencePlayer } = referencePlayer();

/** The clip as the reference sees it: ffmpeg's pictures in presentation order, numbered by their order. */
const refClip = (name, refs) => ({ id: name, fps: 30, frames: refs.length, pics: refs.map((r, i) => ({ i, t: r.t })) });

/**
 * The playback core over decoders of `file` (one more per replacement), as frames_pts_step.js builds it, with the
 * reference player beside it. `run(ops)` issues operations; `settled(what)` waits until everything landed and checks
 * the committed receipt and the pixels against the reference.
 */
async function session(file, replacements = 0, virtualClock = true) {
  const { createPlayer, clock } = globalThis.VpePlayback;
  const opened = [await open(file, { virtualClock })];
  for (let i = 0; i < replacements; i++) opened.push(await open(file, { virtualClock }));
  const refs = await opened[0].refs();
  const gaps = refs.slice(1).map((r, i) => r.t - refs[i].t);
  const near = Math.min(0.00025, Math.min(...gaps) / 3);
  const ref = new ReferencePlayer(refClip(path.basename(file), refs));
  let live = opened[0];
  let next = 1;
  let tab = Object.freeze({ frame: 0, playing: false, tiles: ['A'], clockId: 'A', fps: live.fps, maxFrame: refs.length - 1 });
  let seq = 0;
  const core = createPlayer({
    clock: clock.createSystemClock(), targetOf: (t, _id, f = t.frame) => f, sharedFrameOf: (_t, _id, f) => f,
    offsetOf: () => null, rateNow: () => 1, effectiveLoop: () => false, soundIdNow: () => 'A', scheduleTick() {},
    log() {},
  });
  const commit = (over, kind) => { tab = Object.freeze({ ...tab, ...over }); core.setIntent(tab, ++seq, kind); };
  core.on('intent', ({ frame }) => commit({ frame }, 'presentation'));
  const at = (pts) => refs.findIndex((r) => Math.abs(r.t + (live.player.startT || 0) - pts) < near);
  const until = (fn, what) => live.until(() => { core.tick(performance.now()); return fn(); }, what, 10000);
  const rests = () => core.state().settled && !core.state().busy && live.player.seekTarget === null && !live.stepping();
  const s = {
    refs, ref, core, get live() { return live; },
    /** Issues the operations without waiting for any of them to land. */
    run(...ops) {
      for (const op of ops) {
        ref.apply(op, true);
        if (op.k === 'step') core.step(op.n);
        else if (op.k === 'replaceDecoder') { live = opened[next++]; core.restartTile('A', live.player); }
        else throw new Error(`no ${op.k} here`);
      }
    },
    async settled(what) {
      assert.ok(await until(rests, what), `${what}: rests`);
      ref.settle();
      const want = ref.index;
      // The core's committed picture once a move landed; before any, the one the decoder's sink committed.
      const receipt = core.committedOf('A') ?? live.player.committedPicture();
      const got = at(receipt.pts);
      assert.equal(got, want, `${what}: the committed picture is ${got} (${refs[got]?.t}), the reference's ${want} (${refs[want].t})`);
      assert.ok(Math.abs(live.player.shownT - (live.player.startT || 0) - refs[want].t) < near, `${what}: the decoder shows ${live.player.shownT}`);
      assert.ok(ncc(live.shown.y, refs[want]) > 0.98, `${what}: the pixels on screen are not ffmpeg's picture ${want}`);
    },
    /** Plays until `stop(picture)` holds; the first picture it shows after `from` (by its own time), or -1. */
    async playUntil(stop, what) {
      const from = at(live.player.shownT);
      let after = null;
      commit({ playing: true }, 'play');
      assert.ok(await until(() => {
        const k = at(live.player.shownT);
        if (after === null && k !== from) after = k;
        return stop(k);
      }, what), what);
      return after ?? -1;
    },
    /** Plays until picture `k` or a later one is on screen, then pauses; the reference rests where it does. */
    async playOnto(k, what) {
      commit({ playing: true }, 'play');
      assert.ok(await until(() => at(live.player.shownT) >= k, `${what}: plays to ${k}`), `${what}: plays to ${k}`);
      commit({ playing: false }, 'play');
      assert.ok(await until(rests, `${what}: pauses`), `${what}: pauses`);
      ref.adopt(at(live.player.shownT));
    },
    close() {
      core.dispose();
      for (const P of opened) P.close();
    },
  };
  commit({});
  core.addTile({ id: 'A' }, live.player);
  await s.settled('opened');
  return s;
}

const step = (n) => ({ k: 'step', n });

/** Interrupted steps and reversals across 15 -> 30 -> 60 fps; a replacement mid-step resumes on the reference's picture. */
async function rateChanges(file) {
  const s = await session(file, 1);
  try {
    const sixty = s.refs.findIndex((r) => r.t >= 2.5);
    s.run(step(sixty - 3));
    await s.settled('into the 30 fps stretch');
    for (const d of [1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1]) {
      s.run(step(d));
      await s.settled(`settled ${d > 0 ? '+' : ''}${d}`);
    }
    s.run(step(5), step(-1), step(1), step(1), step(-5), step(-5), step(5));
    await s.settled('seven steps before any lands');
    s.run(step(-1), step(-1), step(1));
    await s.settled('a reversal before the first lands');
    s.run(step(2), { k: 'replaceDecoder' }, step(1));
    await s.settled('replaced mid-step');
  } finally {
    s.close();
  }
}

/** Neighbours 500 us and 1 us apart: every step reaches each, both ways, settled and interrupted, and a replacement keeps it. */
async function neighbours(file) {
  const s = await session(file, 1);
  try {
    s.run(step(10));
    await s.settled('to 10');
    for (const d of [1, 1, 1, -1, -1, -1, 2, -2]) {
      s.run(step(d));
      await s.settled(`settled ${d > 0 ? '+' : ''}${d}`);
    }
    s.run(step(1), step(1), step(1), step(-1));
    await s.settled('interrupted, onto the second neighbour');
    s.run({ k: 'replaceDecoder' });
    await s.settled('replaced on the second neighbour');
  } finally {
    s.close();
  }
}

/**
 * The known issue replaceAfterPlay (test/vitest/model-oracle.test.ts) on real decode: Play and Pause on the first of two
 * pictures that share a frame number, then a new decoder for the same clip. Real time, so Pause may land on either
 * picture of a pair: it tries pairs until it rests on a first one. Pinned while it fails; the entry goes once the
 * replacement keeps the picture.
 */
async function replaceAfterPlay(file) {
  const s = await session(file, 1, false);
  try {
    const { refs } = s;
    const fps = s.live.fps;
    const label = (t) => Math.floor(t * fps + 1e-6);
    const sixty = refs.findIndex((r) => r.t >= 2.5);
    /** The first of two pictures under one label whose covering picture (the frame's middle) is the second. */
    const isFirst = (i) => i >= sixty && i + 1 < refs.length && label(refs[i].t) === label(refs[i + 1].t)
      && refs[i + 1].t <= (label(refs[i].t) + 0.5) / fps;
    const firsts = refs.map((_, i) => i).filter(isFirst);
    assert.ok(firsts.length > 0, 'pairs of pictures under one label');
    for (const first of firsts) {
      s.run(step(first - 2 - s.ref.index));
      await s.settled(`two before ${first}`);
      await s.playOnto(first, `Play and Pause at ${first}`);
      if (isFirst(s.ref.index)) {
        s.run({ k: 'replaceDecoder' });
        await s.settled(`replaced after Play and Pause on ${s.ref.index}`);
        return;
      }
    }
    assert.fail(`Pause never rested on the first of a pair (tried ${firsts.join(' ')})`);
  } finally {
    s.close();
  }
}

/**
 * The known issue playOnLastNumber on real decode: Play on the first of the pictures under the clip's last label plays
 * on to the last picture; it starts over at 0 while the end is judged by labels.
 */
async function playOnLastLabel(file) {
  const s = await session(file, 0, false);
  try {
    const { refs } = s;
    const last = refs.length - 1;
    const label = (t) => Math.floor(t * s.live.fps + 1e-6);
    const first = refs.findIndex((r) => label(r.t) === label(refs[last].t));
    assert.ok(first < last, `two pictures under the last label (${label(refs[last].t)})`);
    s.run(step(first));
    await s.settled(`the first picture of the last label, ${first}`);
    const next = await s.playUntil((k) => k === last || k < first, 'Play');
    assert.equal(next, first + 1, `Play on ${first} goes on to ${first + 1}, not to ${next}`);
  } finally {
    s.close();
  }
}

(async () => {
  const { vfr, vfrB, dense, micro } = makeStepping();
  await c.run('15 -> 30 -> 60 fps: interrupted steps, reversals, a replacement mid-step', () => rateChanges(vfr));
  await c.run('15 -> 30 -> 60 fps with B-frames: the same', () => rateChanges(vfrB));
  await c.run('500 us neighbours: each step reaches each picture, a replacement keeps it', () => neighbours(dense));
  await c.run('1 us neighbours: the same', () => neighbours(micro));
  await c.run('a decoder replaced after Play and Pause keeps the picture', () => replaceAfterPlay(vfr), {
    reason: 'replaceAfterPlay: a same-clip decoder replaced after Play resumes by frame number',
    matches: (e) => /replaced after Play and Pause on \d+: the committed picture is \d+/.test(String(e && e.message)),
  });
  await c.run('Play on the first picture of the last label plays on to the last picture', () => playOnLastLabel(vfr), {
    reason: 'playOnLastNumber: Play on a picture under the last label starts over',
    matches: (e) => /Play on \d+ goes on to \d+, not to [0-9]\b/.test(String(e && e.message)),
  });
  await c.done();
})().catch((e) => { console.error(e); process.exit(1); });
