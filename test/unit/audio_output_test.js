'use strict';
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const test = require('node:test');
test.after(() => finish('audio output: all tests ran'));
const { AudioOutput } = require('../../media/dist/playback-core');
const TimeStretch = require('../../media/dist/playback-core').TimeStretch;
const { createVirtualClock } = require('../lib/virtual-clock');
const { backendLease } = require('../lib/backend_lease');

test('audio clock, scheduling, and lifecycle', async () => {
  const clock = createVirtualClock();
  let playing = false;
  let state = 'running';
  let currentTime = 3;
  let resume;
  let wakeFinished = 0;
  let closes = 0;
  let gain;
  const starts = [];
  const buffer = (channels, length, sampleRate) => ({
    numberOfChannels: channels, duration: length / sampleRate, sampleRate,
    getChannelData: () => new Float32Array(length),
  });
  const chunks = [{ t: 10, dur: 2, buf: buffer(1, 200, 100) }];
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => playing, hidden: () => false, enabled: () => true,
    chunks: () => chunks, onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => { wakeFinished++; },
    stretch: () => () => {
      let origin;
      return {
        flush: () => ({ planes: [], time: null }),
        setRate() {},
        push: (planes, time) => ({ planes, time: origin ??= time }),
      };
    },
  });
  output.setVolume(0.4, true);
  const { lease, sink } = backendLease({
    get state() { return state; },
    get currentTime() { return currentTime; },
    suspend: async () => { state = 'suspended'; },
    resume: () => new Promise((resolve) => { resume = () => { state = 'running'; resolve(); }; }),
    close: async () => { closes++; },
    setGain: (value) => { gain = value; },
    start(buf, when, offset, ended) {
      const source = { buf, when, offset, ended, stopped: false, stop() { this.stopped = true; }, fadeOut() { this.stopped = true; } };
      starts.push(source);
      return source;
    },
  });
  output.attach(lease, sink);
  assert.equal(gain, 0);
  output.setVolume(0.7, false);
  assert.equal(gain, 0.7);
  assert.equal(output.mediaTime(), null);

  output.play();
  playing = true;
  output.updateLive(10.25);
  output.onAnchor({ mediaT: 10.25, at: clock.now(), rate: 1 });
  output.schedule(10.25);
  assert.deepEqual([starts[0].when, starts[0].offset], [3, 0.25]);
  assert.equal(output.running(), true);
  currentTime = 3.5;
  assert.equal(output.mediaTime(), 10.75);

  output.onAnchor({ mediaT: 10.75, at: clock.now(), rate: 2 });
  assert.equal(starts[0].stopped, true);
  output.schedule(10.75);
  // It starts after the 6 ms fade-out (rounded up to the 10 ms sample): nothing heard plays twice.
  assert.equal(starts[1].when, 3.505);
  assert.equal(starts[1].buf.duration, 1.24);
  currentTime = 4;
  assert.equal(output.mediaTime(), 11.75);

  output.onAnchor({ mediaT: 11.75, at: clock.now(), rate: 2 });
  output.schedule(11.75);
  assert.equal(starts[1].stopped, true);
  assert.deepEqual([starts[2].when, starts[2].offset], [4.005, 0], 'a new anchor resets the stretch origin (after the heard fade)');
  starts[2].ended();
  output.updateLive(12);
  clock.advance(500);
  output.updateLive(12);
  assert.equal(output.running(), true);
  clock.advance(1);
  output.updateLive(12);
  assert.equal(output.mediaTime(), null);
  output.updateLive(11.75);
  assert.equal(output.running(), false);
  output.onAnchor({ mediaT: 11.75, at: clock.now(), rate: 2 });
  assert.equal(output.running(), true);

  playing = false;
  output.stop();
  output.restLater();
  assert.equal(output.running(), false);
  clock.advance(2999);
  assert.equal(state, 'running');
  clock.advance(1);
  assert.equal(state, 'suspended');

  output.play();
  playing = true;
  assert.equal(output.waking, true);
  clock.advance(399);
  assert.equal(output.mediaTime(), null);
  clock.advance(1);
  assert.equal(output.waking, false);
  assert.equal(wakeFinished, 1);
  resume();
  await Promise.resolve();
  assert.equal(wakeFinished, 1, 'late resume cannot complete the hold twice');

  // The last voice drained by itself: only a seek plays its sound again.
  output.forgetHeard();
  output.onAnchor({ mediaT: 11.75, at: clock.now(), rate: 1 });
  output.schedule(11.75);
  playing = false;
  output.restLater(0);
  clock.advance(0);
  output.play();
  assert.equal(output.waking, true);
  output.dispose();
  output.dispose();
  resume();
  await Promise.resolve();
  assert.equal(closes, 1);
  assert.equal(starts.at(-1).stopped, true);
  assert.equal(clock.pending(), 0);
  assert.equal(output.mediaTime(), null);
  assert.equal(wakeFinished, 1);
});


function stretchFixture(initialState = 'running', resume) {
  const clock = createVirtualClock();
  const chunks = [];
  const starts = [];
  let state = initialState;
  let audioTime = 0;
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => true, hidden: () => false, enabled: () => true,
    chunks: () => chunks, onRunning() {}, onAutoplayMute() {},
    beforeWakeEnds: () => () => {},
    stretch: () => (channels, sampleRate) => new TimeStretch({ channels, sampleRate }),
  });
  const buffer = (planes, rate) => ({
    duration: planes[0].length / rate, sampleRate: rate, numberOfChannels: planes.length,
    getChannelData: (channel) => planes[channel],
  });
  const { lease, sink } = backendLease({
    get state() { return state; },
    get currentTime() { return audioTime; },
    async resume() {
      if (resume) await resume();
      state = 'running';
    },
    suspend: async () => { state = 'suspended'; },
    close: async () => {},
    setGain() {},
    start(buf, when, offset) {
      starts.push({ when, offset, duration: buf.duration, rate: buf.sampleRate, channels: buf.numberOfChannels });
      return { stop() {} };
    },
  });
  output.attach(lease, sink);
  return {
    clock, output, starts,
    advanceAudio: (time) => { audioTime = time; },
    suspend() { state = 'suspended'; output.stateChanged(); },
    add(t, rate = 48000, channels = 1, seconds = 0.005) {
      const planes = Array.from({ length: channels }, () => new Float32Array(rate * seconds).fill(0.5));
      chunks.push({ t, dur: seconds, buf: buffer(planes, rate) });
    },
    anchor(mediaT, rate = 2) {
      output.updateLive(mediaT);
      output.onAnchor({ mediaT, at: clock.now(), rate });
    },
  };
}

test('audio unlock coalesces pending gesture resumes and can retry after rejection', async () => {
  const attempts = [];
  const { output } = stretchFixture('suspended', () => new Promise((resolve, reject) => {
    attempts.push({ resolve, reject });
  }));
  output.play();
  output.unlock();
  output.unlock();
  assert.equal(attempts.length, 2, 'one autoplay request and one activation request');
  attempts[1].reject(new Error('resume failed'));
  await new Promise((resolve) => setImmediate(resolve));
  output.unlock();
  output.unlock();
  assert.equal(attempts.length, 3, 'a later gesture can retry once');
  attempts[2].resolve();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(output.audioBlocked(), false);
  attempts[0].resolve();
});

test('unmute waits for a fresh audio anchor before publishing media time', async () => {
  const { clock, output, add, anchor, advanceAudio, suspend } = stretchFixture('suspended');
  add(0, 48000, 1, 6);
  anchor(0, 1);
  clock.advance(5000);
  output.updateLive(5);
  output.setVolume(1, false);
  await Promise.resolve();
  assert.equal(output.running(), false);
  assert.equal(output.mediaTime(), null);

  anchor(5, 1);
  advanceAudio(0.25);
  assert.equal(output.mediaTime(), 5.25);
  suspend();
  output.setVolume(1, false);
  await Promise.resolve();
  assert.equal(output.mediaTime(), null, 'an external suspension also retires the last audio anchor');
  anchor(5.25, 1);
  advanceAudio(0.5);
  assert.equal(output.mediaTime(), 5.5);
});

test('EOF flushes a short final segment exactly once', () => {
  const { output, add, anchor, starts } = stretchFixture();
  add(0);
  anchor(0);
  output.schedule(0);
  assert.deepEqual(starts, []);
  output.schedule(0, true);
  output.schedule(0, true);
  assert.deepEqual(starts, [{ when: 0, offset: 0, duration: 0.0025, rate: 48000, channels: 1 }]);
});

test('format changes flush buffered audio using its original format', () => {
  const { output, add, anchor, starts } = stretchFixture();
  add(0);
  add(0.005, 32000);
  add(0.01, 32000, 2);
  anchor(0);
  output.schedule(0);
  assert.deepEqual(starts, [
    { when: 0, offset: 0, duration: 0.0025, rate: 48000, channels: 1 },
    { when: 0.0025, offset: 0, duration: 0.0025, rate: 32000, channels: 1 },
  ]);
  output.schedule(0, true);
  assert.deepEqual(starts[2], { when: 0.005, offset: 0, duration: 0.0025, rate: 32000, channels: 2 });
});

test('a timestamp gap survives even before the first stretch output', () => {
  const { output, add, anchor, starts } = stretchFixture();
  add(0);
  add(0.25);
  anchor(0);
  output.schedule(0);
  assert.equal(starts.length, 1, 'the gap flushes the first short segment');
  output.schedule(0, true);
  assert.deepEqual(starts.map(({ when, duration }) => [when, duration]), [[0, 0.0025], [0.125, 0.0025]]);
});


test('short stretch segments respect the audio scheduling lookahead', () => {
  const { output, add, anchor, starts, advanceAudio } = stretchFixture();
  add(0);
  add(2);
  add(4);
  anchor(0);
  output.schedule(0, true);
  assert.deepEqual(starts.map((source) => source.when), [0]);

  advanceAudio(0.49);
  output.schedule(0.98, true);
  assert.deepEqual(starts.map((source) => source.when), [0]);

  advanceAudio(0.5);
  output.schedule(1, true);
  assert.deepEqual(starts.map((source) => source.when), [0, 1]);

  advanceAudio(1.5);
  output.schedule(3, true);
  assert.deepEqual(starts.map((source) => source.when), [0, 1, 2]);
});

test('de-click fades: per source, only at a discontinuity and on stop, never on dispose', () => {
  const clock = createVirtualClock();
  let state = 'running';
  let currentTime = 0;
  const gains = [];
  const starts = [];
  const buffer = (dur) => ({ numberOfChannels: 1, duration: dur, sampleRate: 100, getChannelData: () => new Float32Array(dur * 100) });
  const chunks = [0, 1, 2, 3].map((t) => ({ t, dur: 1, buf: buffer(1) }));
  const output = new AudioOutput({ ...clock, setTimer: clock.setTimeout, clearTimer: clock.clearTimeout }, {
    playing: () => true, hidden: () => false, enabled: () => true, chunks: () => chunks,
    onRunning() {}, onAutoplayMute() {}, beforeWakeEnds: () => () => {}, stretch: () => undefined,
  });
  const { lease, sink } = backendLease({
    get state() { return state; },
    get currentTime() { return currentTime; },
    suspend: async () => {}, resume: async () => {}, close: async () => {},
    setGain: (v) => gains.push(v),
    start(buf, when, offset, ended, fadeIn = 0) {
      const source = { when, offset, ended, fadeIn, stopped: false, fades: [],
        stop() { this.stopped = true; }, fadeOut(s) { this.fades.push(s); } };
      starts.push(source);
      return source;
    },
  });
  output.attach(lease, sink);
  const anchor = (mediaT) => { output.updateLive(mediaT); output.onAnchor({ mediaT, at: clock.now(), rate: 1 }); };
  anchor(0);
  output.schedule(0);
  assert.deepEqual(starts.map((s) => s.fadeIn > 0), [true, false], 'the first start fades in; the next chunk, back to back, does not');
  assert.ok(starts[0].fadeIn >= 0.004 && starts[0].fadeIn <= 0.01, 'a few milliseconds');
  currentTime = 1.05;
  output.schedule(1.05);
  assert.deepEqual(starts.map((s) => s.fadeIn > 0), [true, false, false], 'contiguous chunks: no dips');

  // A seek (stop + new anchor) mid-chunk: the playing sources fade out, the new start (offset > 0) fades in.
  const before = starts.length;
  currentTime = 1.5;
  anchor(2.5);
  assert.ok(starts.slice(0, before).every((s) => s.fades.length === 1 && !s.stopped), 'faded out, stopped by the ramp');
  assert.deepEqual(gains.slice(-1), [1], 'the volume node is never ramped');
  output.schedule(2.5);
  const resumed = starts[before];
  assert.ok(resumed.offset > 0 && resumed.fadeIn > 0, 'a start inside a chunk fades in');
  assert.equal(starts[before + 1].fadeIn, 0);

  // Not running (suspended): no fades either way.
  state = 'suspended';
  const n = starts.length;
  output.stop();
  assert.ok(starts.slice(before).every((s) => s.stopped && s.fades.length === 0), 'stopped at once when not running');
  state = 'running';
  anchor(3);
  state = 'suspended';
  output.updateLive(3);
  assert.equal(starts.length, n, 'nothing scheduled while suspended');

  // dispose() mid-fade: the fading sources stop at once, without errors.
  state = 'running';
  output.forgetHeard();
  anchor(0.2);
  output.schedule(0.2);
  const live = starts.slice(n);
  output.stop();
  assert.ok(live.every((s) => s.fades.length === 1 && !s.stopped), 'fading out');
  assert.doesNotThrow(() => output.dispose());
  assert.ok(live.every((s) => s.stopped), 'dispose ends a fade at once');
  live[0].ended();
  assert.doesNotThrow(() => output.stop());
});
