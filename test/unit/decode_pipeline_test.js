'use strict';
// media/engine/decode-pipeline.ts: the decode pipeline's read, EOF, recovery, rebuffer and rendition lifecycle as one
// typed state on the EpochTracker's presentations; stale and post-dispose events drop.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createDom } = require('../host/fake-dom');
const { runTeardownContract } = require('../lib/teardown');
const { DecodePipeline, EpochTracker, FollowerHoldTracker, contiguousAudioEnd, REBUFFER_MAX_MS, REBUFFER_S } = require('../../media/dist/engine-core');

/** A TimerClock whose timers run only on run(). */
function fakeClock() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimer: (fn) => { const id = next++; pending.set(id, fn); return id; },
    clearTimer: (id) => { pending.delete(id); },
  };
}

const make = () => {
  const epochs = new EpochTracker({ clock: fakeClock() });
  return { epochs, pipe: new DecodePipeline(epochs) };
};
const deferred = () => { let res; const promise = new Promise((r) => { res = r; }); return { promise, res }; };
const settle = () => new Promise((r) => setImmediate(r));
const read = (pipe) => pipe.state.kind === 'live' ? pipe.state.read.kind : 'disposed';

let n = 0;
async function test(name, fn) { await fn(); n++; console.log(`ok - ${name}`); }

(async () => {
  await test('starts live and idle: one read at a time, answered back to idle', () => {
    const { pipe } = make();
    assert.equal(pipe.state.kind, 'live');
    assert.equal(read(pipe), 'idle');
    assert.ok(pipe.canRead && !pipe.requesting && !pipe.eof);
    assert.ok(pipe.request());
    assert.ok(pipe.requesting && !pipe.canRead);
    assert.equal(pipe.request(), false, 'a second read while one is in flight is refused');
    assert.ok(pipe.answered());
    assert.equal(read(pipe), 'idle');
    assert.equal(pipe.answered(), false, 'an answer with nothing in flight changes nothing');
  });

  await test('states are frozen snapshots: no flag can be set from outside', () => {
    const { pipe } = make();
    const s = pipe.state;
    assert.ok(Object.isFrozen(s) && Object.isFrozen(s.read));
    pipe.request();
    assert.equal(s.read.kind, 'idle', 'an old snapshot does not change under the caller');
  });

  await test('EOF: the end counts only after the decoders flushed, in the presentation it began in', () => {
    const { pipe } = make();
    pipe.request();
    pipe.answered();
    const token = pipe.beginFlush();
    assert.equal(read(pipe), 'flushing');
    assert.ok(pipe.requesting && !pipe.eof, 'no read while the decoders flush');
    assert.equal(pipe.answered(), false, 'a late answer during the flush does not reopen reads');
    assert.equal(pipe.request(), false);
    assert.equal(pipe.flushed(token), 'eof');
    assert.ok(pipe.eof && !pipe.canRead && !pipe.requesting);
    assert.equal(pipe.request(), false, 'no read past the end');
  });

  await test('a seek during the flush voids it (stale gen); the seek is the read in flight', () => {
    const { epochs, pipe } = make();
    const token = pipe.beginFlush();
    epochs.beginRequest();
    pipe.restart();
    assert.equal(pipe.flushed(token), 'stale');
    assert.equal(read(pipe), 'requesting');
    assert.ok(!pipe.eof);
  });

  await test('a rewind during the flush reads on instead of ending (a track switch)', () => {
    const { pipe } = make();
    const token = pipe.beginFlush();
    pipe.rewound();
    assert.equal(pipe.flushed(token), 'rewound');
    assert.ok(pipe.canRead && !pipe.eof);
    assert.equal(pipe.rewinds, 1);
  });

  await test('a rewind at the end reopens reads; restart clears the end', () => {
    const { pipe } = make();
    pipe.restoreRead('eof');
    assert.ok(pipe.eof);
    pipe.rewound();
    assert.ok(pipe.canRead);
    pipe.restoreRead('eof');
    pipe.restart();
    assert.ok(pipe.requesting && !pipe.eof);
  });

  await test('whenFlushed waits for every decoder flush, a rejected one counting as done', async () => {
    const { pipe } = make();
    const v = deferred();
    const outcomes = [];
    pipe.whenFlushed([v.promise, Promise.reject(new Error('closed'))], (o) => outcomes.push(o));
    await settle();
    assert.deepEqual(outcomes, []);
    assert.ok(!pipe.eof);
    v.res();
    await settle();
    assert.deepEqual(outcomes, ['eof']);
    assert.ok(pipe.eof);
  });

  await test('re-read after a WebCodecs error: reads wait, the EOF meanwhile is held, a rewind reads on', () => {
    const { pipe } = make();
    const gen = pipe.beginReread();
    assert.ok(pipe.rereading && !pipe.canRead, 'reads wait for the worker to rewind');
    const token = pipe.beginFlush();
    assert.equal(pipe.flushed(token), 'held', 'the end is held, not reached');
    assert.ok(!pipe.eof && pipe.state.reread.eofHeld);
    assert.equal(pipe.rereadDone(gen, true), 'rewound');
    assert.ok(pipe.canRead && !pipe.rereading);
    assert.equal(pipe.rewinds, 1);
  });

  await test('re-read that cannot rewind: the held EOF is reached after all; without one reads resume', () => {
    const { pipe } = make();
    let gen = pipe.beginReread();
    pipe.flushed(pipe.beginFlush());
    assert.equal(pipe.rereadDone(gen, false), 'eof');
    gen = pipe.beginReread();
    assert.equal(pipe.rereadDone(gen, false), 'resumed');
    assert.ok(pipe.canRead);
  });

  await test('a late re-read answer from an older presentation leaves the current one waiting', () => {
    const { epochs, pipe } = make();
    const old = pipe.beginReread();
    epochs.beginRequest();
    pipe.restart();
    assert.ok(!pipe.rereading, 'a seek ends the re-read');
    pipe.answered();
    const gen = pipe.beginReread();
    assert.equal(pipe.rereadDone(old, true), 'stale');
    assert.ok(pipe.rereading);
    assert.equal(pipe.rewinds, 0, 'the stale rewind counts nothing');
    assert.equal(pipe.rereadDone(gen, true), 'rewound');
  });

  await test('a loop wrap (new presentation, same request) retires a pending re-read', () => {
    const { epochs, pipe } = make();
    pipe.beginReread();
    epochs.nextPresentation();
    assert.ok(!pipe.rereading);
  });

  await test('drained: an end left from before a recovery or a re-read does not count', () => {
    const { pipe } = make();
    pipe.restoreRead('eof');
    assert.ok(pipe.eof && pipe.drained);
    assert.ok(pipe.reconfigure());
    assert.ok(pipe.eof && !pipe.drained, 'eof is stale while WebCodecs is being reconfigured');
    pipe.configured();
    assert.equal(pipe.recovery.kind, 'software');
    assert.ok(pipe.drained, 'the software decoder reached the end');
    const r = make();
    r.pipe.restoreRead('eof');
    assert.ok(r.pipe.beginReread() !== null && !r.pipe.drained, 'a re-read is pending');
  });

  await test('WebCodecs keeps failing → reconfigure to software, once; the configured reply seeks again', () => {
    const { pipe } = make();
    assert.equal(pipe.configured(), false, 'the first configured is the open, not a recovery');
    assert.ok(pipe.reconfigure());
    assert.equal(pipe.recovery.kind, 'reconfiguring');
    assert.equal(pipe.reconfigure(), false, 'a second reconfigure is dropped');
    assert.equal(pipe.switchToSoftware(), false, 'no open-GOP switch while reconfiguring');
    assert.ok(pipe.configured());
    assert.deepEqual(pipe.recovery, { kind: 'software', cause: 'decode-errors' });
    assert.equal(pipe.configured(), false);
  });

  await test('a flush that ends while WebCodecs is being reconfigured is not the end: reads reopen for the seek after', () => {
    const { pipe } = make();
    const token = pipe.beginFlush();
    assert.ok(pipe.reconfigure());
    assert.equal(pipe.flushed(token), 'held', 'the failed decoder\'s flush is not the end of the file');
    assert.ok(!pipe.eof && read(pipe) === 'idle');
    assert.equal(pipe.flushed(pipe.beginFlush()), 'held', 'a last batch read before the reconfigure is not the end either');
    assert.ok(!pipe.eof);
    pipe.configured();
    assert.equal(pipe.flushed(pipe.beginFlush()), 'eof', 'the software decoder reaches the end');
  });

  await test('a config error answering the reconfigure ends the recovery: the end of the file counts again', () => {
    const { pipe } = make();
    assert.equal(pipe.configured('no decoder'), false, 'a config error at the open is not a recovery');
    assert.deepEqual(pipe.recovery, { kind: 'none' });
    pipe.reconfigure();
    assert.ok(pipe.configured('no decoder'));
    assert.deepEqual(pipe.recovery, { kind: 'failed', error: 'no decoder' });
    assert.equal(pipe.configured(), false, 'a late configured is not a second answer');
    assert.equal(pipe.configured('again'), false, 'nor is a second error');
    assert.equal(pipe.reconfigure(), false, 'the recovery is not tried again');
    assert.equal(pipe.flushed(pipe.beginFlush()), 'eof', 'reads after the failed recovery reach the end');
    assert.ok(pipe.drained, 'no recovery is left to read the end again');
  });

  await test('a flush that ends during the open-GOP switch is not the end: reads stay closed until videoMode', () => {
    const { pipe } = make();
    pipe.switchToSoftware();
    const token = pipe.beginFlush();
    assert.equal(pipe.flushed(token), 'held');
    assert.ok(!pipe.eof && pipe.requesting && !pipe.canRead, 'no read until the worker answers');
    assert.ok(pipe.videoMode(true));
    assert.equal(pipe.flushed(pipe.beginFlush()), 'eof');
  });

  await test('open-GOP fallback: reads stop until videoMode; it happens once per player', () => {
    const { pipe } = make();
    assert.ok(pipe.switchToSoftware());
    assert.equal(pipe.recovery.kind, 'switching');
    assert.ok(pipe.requesting && !pipe.canRead, 'no read until the worker answers');
    assert.equal(pipe.switchToSoftware(), false, 'a second switch in the same batch is dropped');
    assert.ok(pipe.videoMode(true));
    assert.deepEqual(pipe.recovery, { kind: 'software', cause: 'open-gop' });
    assert.equal(pipe.switchToSoftware(), false);
    assert.equal(pipe.videoMode(true), false, 'an unasked videoMode is dropped');
  });

  await test('open-GOP fallback that fails ends in error with reads reopened', () => {
    const { pipe } = make();
    pipe.switchToSoftware();
    assert.equal(pipe.videoMode(false, 'no decoder'), false);
    assert.deepEqual(pipe.recovery, { kind: 'failed', error: 'no decoder' });
    assert.ok(pipe.canRead);
    assert.equal(pipe.reconfigure(), false);
    assert.equal(pipe.flushed(pipe.beginFlush()), 'eof');
    assert.ok(pipe.drained, 'the end after a failed switch is the end');
  });

  await test('restartLoop vs seekAbs: a wrap keeps the read state, a seek restarts it', () => {
    const { epochs, pipe } = make();
    pipe.flushed(pipe.beginFlush());
    epochs.nextPresentation(); // restartLoop: the worker is idle at EOF
    assert.ok(pipe.eof, 'the cached loop replays with the end still reached');
    epochs.beginRequest(); // seekAbs
    pipe.restart();
    assert.ok(!pipe.eof && pipe.requesting);
  });

  await test(`waitPic hysteresis: a dry stream holds until ${REBUFFER_S} s is queued`, () => {
    const { pipe } = make();
    assert.ok(pipe.holdForPicture(1000, 5));
    assert.equal(pipe.holdForPicture(1010), false, 'the wait began once');
    assert.equal(pipe.state.rebuffer.sinceMs, 1000);
    assert.equal(pipe.heldAt, 5);
    pipe.holdForPicture(1020, 5.1);
    assert.equal(pipe.heldAt, 5.1, 'a dry stream moves the hold point');
    const at = (queuedS, o = {}) => pipe.rebuffering({ nowMs: 1100, videoEnd: false, queuedS, room: true, ...o });
    assert.ok(at(null), 'an empty queue keeps waiting');
    assert.ok(at(0.1), 'the first frames back do not end the hold (no bounce)');
    assert.ok(at(REBUFFER_S - 1e-6));
    assert.ok(!at(REBUFFER_S), 'the watermark ends the hold');
    assert.ok(pipe.releasePicture());
    assert.ok(!pipe.waitingForPicture);
    assert.equal(pipe.releasePicture(), false);
  });

  await test('waitPic escapes: end of file, end of picture, no room, and the time cap', () => {
    const { pipe } = make();
    pipe.holdForPicture(0);
    const base = { nowMs: 100, videoEnd: false, queuedS: 0.1, room: true };
    assert.ok(pipe.rebuffering(base));
    assert.ok(!pipe.rebuffering({ ...base, videoEnd: true }), 'the end of the picture plays what there is');
    assert.ok(!pipe.rebuffering({ ...base, room: false }), 'a queue that cannot hold the watermark does not wait');
    assert.ok(!pipe.rebuffering({ ...base, nowMs: REBUFFER_MAX_MS }), 'a hold never lasts forever');
    assert.ok(pipe.rebuffering({ ...base, nowMs: REBUFFER_MAX_MS - 1 }));
    pipe.restoreRead('eof');
    assert.ok(!pipe.rebuffering(base), 'the end of the file plays what there is');
  });

  await test('rendition changes are explicit events; the same one again is not', () => {
    const { pipe } = make();
    const r = { width: 1920, height: 1080, lossy: false, route: 'webcodecs' };
    assert.equal(pipe.rendition, null);
    assert.ok(pipe.setRendition(r));
    assert.equal(pipe.setRendition({ ...r }), false);
    assert.ok(Object.isFrozen(pipe.rendition));
    assert.ok(pipe.setRendition({ ...r, route: 'wasm' }), 'WebCodecs → software is a new rendition');
    assert.ok(pipe.setRendition({ ...r, route: 'wasm', width: 960, height: 540, lossy: true }), 'a resize is one');
    assert.deepEqual(pipe.rendition, { width: 960, height: 540, lossy: true, route: 'wasm' });
  });

  await test('dispose ends the EpochTracker and drops every later event', () => {
    const { epochs, pipe } = make();
    const gen = pipe.beginReread();
    const token = pipe.beginFlush();
    pipe.dispose();
    assert.ok(pipe.disposed && epochs.disposed);
    assert.deepEqual(pipe.state, { kind: 'disposed' });
    assert.equal(pipe.flushed(token), 'stale');
    assert.equal(pipe.rereadDone(gen, true), 'stale');
    for (const ev of [() => pipe.request(), () => pipe.restart(), () => pipe.rewound(), () => pipe.reconfigure(),
      () => pipe.switchToSoftware(), () => pipe.holdForPicture(0), () => pipe.setRendition({ width: 1, height: 1, lossy: false, route: 'native' })]) {
      assert.equal(ev(), false);
    }
    assert.equal(pipe.beginFlush(), null);
    assert.equal(pipe.beginReread(), null);
    assert.ok(!pipe.requesting && !pipe.eof && !pipe.canRead && !pipe.waitingForPicture);
    pipe.dispose();
    assert.equal(new DecodePipeline(epochs).state.kind, 'disposed', 'a pipeline on a disposed tracker starts disposed');
  });

  await test('teardown contract: a flush answered after dispose has no effect', async () => {
    let outcomes = [];
    let flush;
    const ran = await runTeardownContract(() => ({
      dom: createDom(''),
      mount: () => { outcomes = []; return make(); },
      interact: ({ pipe }) => {
        flush = deferred();
        pipe.whenFlushed([flush.promise], (o) => outcomes.push(o));
        return () => flush.res();
      },
      effects: ({ pipe }) => ({ outcomes, state: pipe.state }),
      dispose: ({ pipe }) => pipe.dispose(),
      works: async ({ pipe }) => {
        const d = deferred();
        pipe.whenFlushed([d.promise], (o) => outcomes.push(o));
        d.res();
        await settle();
        assert.deepEqual(outcomes, ['eof']);
      },
    }));
    assert.equal(ran.length, 4);
  });

  await test('overlapping or superseded flush returns stale', () => {
    const { pipe } = make();
    const first = pipe.beginFlush();
    const second = pipe.beginFlush();
    assert.equal(pipe.flushed(first), 'stale', 'older flush token does not resolve as eof');
    assert.equal(pipe.flushed(second), 'eof');
    const third = pipe.beginFlush();
    pipe.restart();
    assert.equal(pipe.flushed(third), 'stale', 'restart supersedes an active flush in the same presentation');
  });

  await test('videoMode(false) preserves eof and flushing read states', () => {
    const { pipe } = make();
    pipe.switchToSoftware();
    pipe.restoreRead('eof');
    assert.equal(pipe.videoMode(false, 'unsupported'), false);
    assert.ok(pipe.eof, 'failed open-GOP switch does not reopen reads past eof');
  });

  await test('second beginReread in the same gen preserves eofHeld', () => {
    const { pipe } = make();
    const gen = pipe.beginReread();
    const flush = pipe.beginFlush();
    assert.equal(pipe.flushed(flush), 'held');
    assert.equal(pipe.beginReread(), gen);
    assert.equal(pipe.rereadDone(gen, false), 'eof', 'held EOF survives a second same-gen reread');
  });

  await test('disposing EpochTracker directly disposes the pipeline without split-brain', () => {
    const { epochs, pipe } = make();
    epochs.dispose();
    assert.ok(pipe.disposed && !pipe.canRead);
    assert.equal(pipe.request(), false);
  });

  await test('FollowerHoldTracker holds on standstill, resumes on motion, and ignores short backward wraps', () => {
    const t = new FollowerHoldTracker(120);
    assert.equal(t.step(true, 1.0, 0), 'flowing');
    assert.equal(t.step(true, 1.0, 100), 'flowing');
    assert.equal(t.step(true, 1.0, 120), 'hold');
    assert.equal(t.step(true, 1.0, 200), 'held');
    assert.equal(t.step(true, 1.05, 220), 'resume');
    assert.equal(t.step(true, 0.75, 240), 'flowing', 'short backward wrap resets without holding');
    assert.equal(t.step(false, 0.75, 500), 'flowing');
  });

  await test('contiguousAudioEnd walks contiguous chunks and stops at gaps', () => {
    assert.equal(contiguousAudioEnd(1.3, [{ t: 1, dur: 1 }, { t: 2, dur: 1 }, { t: 5, dur: 1 }]), 3);
    assert.equal(contiguousAudioEnd(1.3, []), 1.3);
  });

  finish(`${n} decode pipeline tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
