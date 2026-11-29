'use strict';
const assert = require('node:assert/strict');
const { AudioOutput } = require('../../media/dist/playback-core');
const { createVirtualClock } = require('../lib/virtual-clock');

async function main() {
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
        reset() { origin = undefined; },
        setRate() {},
        push: (planes, time) => ({ planes, time: origin ??= time }),
      };
    },
  });
  output.setVolume(0.4, true);
  output.attach({
    get state() { return state; },
    get currentTime() { return currentTime; },
    suspend: async () => { state = 'suspended'; },
    resume: () => new Promise((resolve) => { resume = () => { state = 'running'; resolve(); }; }),
    close: async () => { closes++; },
    setGain: (value) => { gain = value; },
    makeBuffer: (planes, rate) => buffer(planes.length, planes[0].length, rate),
    start(buf, when, offset, ended) {
      const source = { buf, when, offset, ended, stopped: false, stop() { this.stopped = true; } };
      starts.push(source);
      return source;
    },
  });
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
  assert.equal(starts[1].when, 3.5);
  assert.equal(starts[1].buf.duration, 1.25);
  currentTime = 4;
  assert.equal(output.mediaTime(), 11.75);

  output.onAnchor({ mediaT: 11.75, at: clock.now(), rate: 2 });
  output.schedule(11.75);
  assert.equal(starts[1].stopped, true);
  assert.deepEqual([starts[2].when, starts[2].offset], [4, 0], 'a new anchor resets the stretch origin');
  starts[2].ended();
  output.updateLive(12);
  clock.advance(500);
  output.updateLive(12);
  assert.equal(output.running(), true);
  clock.advance(1);
  output.updateLive(12);
  assert.equal(output.mediaTime(), null);
  output.updateLive(11.75);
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
  console.log('audio output clock, scheduling, and lifecycle passed');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
