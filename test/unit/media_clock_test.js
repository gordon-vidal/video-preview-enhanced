'use strict';
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const test = require('node:test');
test.after(() => finish('media clock: all tests ran'));
const { AudioOutput, MediaClock, transport } = require('../../media/dist/playback-core');
const { createVirtualClock, createFakeTimeSource } = require('../lib/virtual-clock');
const { backendLease } = require('../lib/backend_lease');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

// The real AudioOutput on an AudioContext stand-in whose currentTime drifts and whose resume takes wakeMs.
function audioRig(o = {}) {
  const clock = createVirtualClock();
  const ctx = createFakeTimeSource({ clock, running: true, ...o });
  const buf = { sampleRate: 100, numberOfChannels: 1, duration: 1000, getChannelData: () => new Float32Array(1) };
  const chunks = [{ t: 0, dur: 1000, buf }];
  const host = { playing: true };
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => host.playing, hidden: () => false, enabled: () => true, chunks: () => chunks,
    onRunning() {}, onAutoplayMute() {}, beforeWakeEnds: () => () => {},
    stretch: () => () => ({ setRate() {}, push: () => ({ planes: [], time: null }),
      flush: () => ({ planes: [], time: null }) }),
  });
  const { lease, sink } = backendLease({
    get state() { return ctx.state === 'running' ? 'running' : 'suspended'; },
    get currentTime() { return ctx.currentTime; },
    resume: async () => ctx.resume(), suspend: async () => ctx.suspend(), close: async () => {}, setGain() {},
    start: () => ({ stop() {}, fadeOut() {} }),
  });
  output.attach(lease, sink);
  const media = new MediaClock(clock, output);
  media.onAnchor((e) => output.onAnchor(e, true));
  return { clock, ctx, chunks, host, output, media };
}

test('timer master: rate, hold, follower and anchors', () => {
  const clock = createVirtualClock();
  const media = new MediaClock(clock, null);
  const events = [];
  media.onAnchor((e) => events.push(e));
  media.anchor(10, 'play');
  assert.equal(media.master(), 'timer');
  clock.advance(500);
  near(media.mediaNow(), 10.5);
  media.setRate(2);
  assert.deepEqual(events.map((e) => [e.why, e.mediaT, e.rate]), [['play', 10, 1], ['rate', 10.5, 2]]);
  media.setRate(2);
  assert.equal(events.length, 2, 'the same rate does not re-anchor');
  clock.advance(500);
  near(media.mediaNow(), 11.5);
  media.hold(3);
  clock.advance(1000);
  assert.equal(media.mediaNow(), 3);
  media.releaseHold();
  near(media.mediaNow(), 13.5);
  media.follow(() => 42);
  assert.equal(media.mediaNow(), 42);
  media.follow(null);
  near(media.mediaNow(), 13.5);
  media.anchor(1, 'seek', 0.5);
  clock.advance(1000);
  near(media.mediaNow(), 1.5);
});

test('onAnchor: a throwing listener is reported and skipped; unsubscribe stops delivery', () => {
  const clock = createVirtualClock();
  const errors = [];
  const media = new MediaClock(clock, null, (e) => errors.push(e.message));
  const got = [];
  media.onAnchor(() => { throw new Error('boom'); });
  const off = media.onAnchor((e) => got.push(e.why));
  media.anchor(0, 'seek');
  assert.deepEqual(errors, ['boom']);
  assert.deepEqual(got, ['seek']);
  off();
  media.anchor(0, 'wake');
  assert.deepEqual(got, ['seek']);
  assert.equal(errors.length, 2);
});

test('audio master follows the drifting audio clock, not the timer', () => {
  const { clock, output, media } = audioRig({ driftPpm: 1000 });
  output.updateLive(5);
  media.anchor(5, 'play');
  assert.equal(media.master(), 'audio');
  clock.advance(10000);
  near(media.mediaNow(), 5 + 10 * 1.001, 1e-6);
  assert.equal(media.syncMaster(), false, 'nothing to hand off');
  media.hold(7);
  assert.equal(media.mediaNow(), 7, 'a hold wins over the audio clock');
  media.releaseHold();
  // Twice the speed with stretched sound: the audio clock still drives it.
  media.setRate(2);
  assert.equal(media.master(), 'audio');
  const at = media.mediaNow();
  clock.advance(1000);
  near(media.mediaNow(), at + 2 * 1.001, 1e-6);
});

test('unmute after a suspended start hands the clock to audio without a jump', () => {
  const { clock, ctx, output, media } = audioRig({ running: false, wakeMs: 120, driftPpm: -500 });
  output.updateLive(0);
  media.anchor(0, 'play');
  assert.equal(media.master(), 'timer');
  clock.advance(5000);
  near(media.mediaNow(), 5);
  ctx.resume();
  clock.advance(120);
  output.stateChanged();
  output.updateLive(media.mediaNow());
  assert.equal(output.master(1), true);
  near(media.mediaNow(), 5.12, 1e-6);
  assert.equal(media.master(), 'timer', 'the outgoing clock is read until the handoff');
  const before = media.mediaNow();
  assert.equal(media.syncMaster(before), true);
  assert.equal(media.master(), 'audio');
  near(media.mediaNow(), before, 1e-9);
  clock.advance(2000);
  near(media.mediaNow(), before + 2 * (1 - 500e-6), 1e-6);
});

test('dry or suspended audio hands the clock back to the timer seamlessly', () => {
  const { clock, ctx, chunks, output, media } = audioRig({ driftPpm: 200, wakeMs: 300 });
  output.updateLive(0);
  media.anchor(0, 'play');
  clock.advance(1000);
  chunks.length = 0;
  output.updateLive(media.mediaNow());
  clock.advance(600);
  output.updateLive(media.mediaNow());
  assert.equal(output.running(), false, 'sound ran dry');
  const dry = media.mediaNow();
  near(dry, 1.6 * 1.0002, 1e-6);
  assert.equal(media.syncMaster(dry), true);
  assert.equal(media.master(), 'timer');
  near(media.mediaNow(), dry);
  clock.advance(1000);
  near(media.mediaNow(), dry + 1);
  // Suspended (rest) while playing: the timer keeps the time.
  ctx.suspend();
  output.stateChanged();
  assert.equal(media.syncMaster(), false);
  clock.advance(1000);
  near(media.mediaNow(), dry + 2);
});

test('catch-up: show every frame waits for the picture while behind', () => {
  const c = transport.createCatchUp();
  const late = (now, o = {}) => c.late({ now, whenSlow: 'every', lateBy: 0.3, soft: true, remote: false,
    fastAllowed: false, skipping: false, ...o });
  assert.equal(c.everyFrame(0, true, 'every'), false);
  assert.deepEqual(late(1000), { autoEvery: false, nonRef: null, fast: false, action: 'wait' });
  assert.equal(c.everyFrame(3999, true, 'every'), true);
  assert.equal(c.everyFrame(3999, false, 'every'), false, 'paused');
  assert.equal(c.everyFrame(4000, true, 'every'), false, 'three seconds after the last late picture');
  assert.equal(c.everyFrame(2000, true, 'skip'), false);
  assert.deepEqual(c.snapshot('every'), { mode: 'every', nonRef: false, fast: false });
});

test('catch-up: skip drops non-reference frames first, then jumps to keyframes', () => {
  const c = transport.createCatchUp();
  const late = (now, o = {}) => c.late({ now, whenSlow: 'skip', lateBy: 0.7, soft: true, remote: false,
    fastAllowed: false, skipping: false, speed: 0.9, ...o });
  assert.deepEqual(late(1000), { autoEvery: false, nonRef: true, fast: false, action: null });
  assert.equal(late(2500).action, null, 'non-reference dropping gets 2 s to help');
  assert.equal(late(3100).action, 'skip');
  assert.equal(late(3200, { lateBy: 0.5 }).action, null, 'less than 0.6 s late');
  assert.equal(late(3300, { skipping: true }).action, null, 'a skip already in flight');
  assert.equal(late(3400, { soft: false }).nonRef, null, 'already on');
  assert.deepEqual(c.snapshot('skip'), { mode: 'skip', nonRef: true, fast: false });
  // A remote stream's late picture is a link stall: no keyframe skips, no switch to every frame.
  const r = transport.createCatchUp();
  for (let t = 0; t < 5; t++) r.skipped(t);
  assert.deepEqual(r.late({ now: 10, whenSlow: 'skip', lateBy: 2, soft: false, remote: true, speed: 0.1,
    fastAllowed: false, skipping: false }), { autoEvery: false, nonRef: null, fast: false, action: null });
});

test('catch-up: too slow to skip switches to every frame until the setting changes', () => {
  const c = transport.createCatchUp();
  const late = (now, o = {}) => c.late({ now, whenSlow: 'skip', lateBy: 0.7, soft: true, remote: false,
    fastAllowed: false, skipping: false, ...o });
  late(0, { speed: 0.9 });
  assert.equal(c.state.nonRef, true);
  assert.deepEqual(late(100, { speed: 0.5 }), { autoEvery: true, nonRef: false, fast: false, action: 'wait' });
  assert.equal(late(200, { speed: 0.9 }).autoEvery, false, 'switched once');
  assert.equal(c.every('skip'), true);
  c.reset();
  assert.equal(c.every('skip'), false);
  // Three keyframe skips in 6 s: skipping does not keep up either.
  for (const t of [10000, 11000, 12000]) c.skipped(t);
  assert.equal(late(16500, { speed: null }).autoEvery, false, 'the first skip left the window');
  c.skipped(13000);
  assert.equal(late(16500, { speed: null }).autoEvery, true);
  const end = transport.createCatchUp();
  end.nothingToSkip();
  assert.equal(end.every('skip'), true);
});

test('catch-up: recovery hysteresis for non-reference dropping and fast preview', () => {
  const c = transport.createCatchUp();
  const late = (now) => c.late({ now, whenSlow: 'skip', lateBy: 0.3, soft: true, remote: false,
    fastAllowed: true, skipping: false, speed: 0.9 });
  assert.deepEqual(late(0), { autoEvery: false, nonRef: true, fast: true, action: null });
  assert.equal(late(10).fast, false, 'fast preview turns on once');
  assert.deepEqual(c.settle(8000), { nonRef: false, fast: false });
  assert.deepEqual(c.settle(8011), { nonRef: true, fast: true }, 'caught up 5 s after the last late picture');
  c.setNonRef(false, 8011);
  assert.equal(c.setFast(false), true);
  assert.equal(c.setFast(false), false);
  // Behind again within 5 s of recovering: twice as long before dropping stops.
  late(9000);
  assert.equal(c.state.nonRefHold, 10000);
  assert.deepEqual(c.settle(17001), { nonRef: false, fast: true });
  assert.equal(c.settle(22001).nonRef, true);
  for (let i = 0; i < 6; i++) { c.setNonRef(false, 30000 + i * 10); c.setNonRef(true, 30005 + i * 10); }
  assert.equal(c.state.nonRefHold, 60000, 'capped at a minute');
  c.clearBehind();
  assert.deepEqual(c.settle(30100), { nonRef: true, fast: true }, 'not behind at all');
});

test('a nested anchor supersedes the outer one for listeners that have not seen it yet', () => {
  const clock = createVirtualClock();
  const media = new MediaClock(clock, null);
  const second = [];
  let nested = false;
  media.onAnchor((e) => { if (e.mediaT === 1 && !nested) { nested = true; media.anchor(2, 'seek'); } });
  media.onAnchor((e) => second.push(e.mediaT));
  media.anchor(1, 'seek');
  assert.deepEqual(second, [2]);
  assert.equal(second.at(-1), media.mediaNow());
});

test('suspending the audio context while sound owns the clock hands over to the timer', () => {
  const { clock, ctx, output, media } = audioRig({ driftPpm: 800 });
  output.updateLive(0);
  media.anchor(0, 'play');
  assert.equal(media.master(), 'audio');
  clock.advance(4000);
  const before = media.mediaNow();
  near(before, 4 * 1.0008, 1e-6);
  ctx.suspend();
  output.stateChanged();
  assert.equal(output.running(), false);
  near(media.mediaNow(), before, 1e-9);
  assert.equal(media.syncMaster(media.mediaNow()), true);
  assert.equal(media.master(), 'timer');
  near(media.mediaNow(), before, 1e-9);
  clock.advance(1000);
  near(media.mediaNow(), before + 1);
});

test('catch-up: skip history keeps only the skips that can still count', () => {
  const c = transport.createCatchUp();
  const late = (now) => c.late({ now, whenSlow: 'skip', lateBy: 0.7, soft: false, remote: false,
    fastAllowed: false, skipping: false, speed: null });
  for (let t = 0; t < 1000; t++) c.skipped(t * 100);
  assert.ok(c.state.skips.length <= 3, `${c.state.skips.length} kept`);
  const d = transport.createCatchUp();
  for (const t of [0, 1000, 2000]) d.skipped(t);
  assert.equal(d.late({ now: 6000, whenSlow: 'skip', lateBy: 0.7, soft: false, remote: false, fastAllowed: false,
    skipping: false, speed: null }).autoEvery, false, 'a skip exactly 6 s ago no longer counts');
  d.skipped(5999);
  assert.equal(d.late({ now: 6000, whenSlow: 'skip', lateBy: 0.7, soft: false, remote: false, fastAllowed: false,
    skipping: false, speed: null }).autoEvery, true);
  assert.equal(late(99900 + 6000).action, 'skip', 'the kept skips are past the window');
});

test('catch-up: reset forgets the slow episode', () => {
  const c = transport.createCatchUp();
  c.late({ now: 0, whenSlow: 'skip', lateBy: 0.7, soft: false, remote: false, fastAllowed: false, skipping: false,
    speed: 0.1 });
  c.skipped(0);
  assert.equal(c.state.autoEvery, true);
  c.reset();
  assert.deepEqual([c.state.autoEvery, c.state.skips, c.behind(1)], [false, [], false]);
});

test('late picture: the last picture held under sound that runs on is never late', () => {
  const at = (clock, o = {}) => transport.pictureLate({ clock, picture: 1.97, eof: false, queued: 0, after: 0.25, ...o });
  assert.equal(at(1.97 + 0.2), false, 'a quarter second is not late');
  assert.equal(at(1.97 + 0.3), true, 'decoding still running: late');
  assert.equal(at(3.5, { queued: 2 }), true, 'pictures still queued behind it: late');
  assert.equal(at(3.5, { eof: true, queued: 2 }), true, 'end of file but pictures still queued: late');
  assert.equal(at(3.5, { eof: true }), false, 'fully decoded and nothing queued: the picture is held, not late');
});
