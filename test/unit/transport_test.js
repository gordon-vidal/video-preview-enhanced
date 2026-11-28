'use strict';

const assert = require('node:assert/strict');
const { transport: T } = require('../../media/dist/playback-core');
const { create } = require('../../media/abloop');

assert.equal(T.decodedEnd(5, 25, 7.96, 9), 9);
assert.equal(T.decodedEnd(5, 25, 7.96), 8);
assert.equal(T.decodedEnd(5, 25), 5);
assert.equal(T.classifyEnd(8, 5, 3, 25, true), 'natural');
assert.equal(T.classifyEnd(7.5, 5, 3, 25, true), 'natural');
assert.equal(T.classifyEnd(7.49, 5, 3, 25, true), 'stopped');
assert.equal(T.classifyEnd(7, 5, 3, 1, true), 'natural');
assert.equal(T.classifyEnd(5, 5, 0, 25, true), 'natural');
assert.equal(T.classifyEnd(8, 5, 3, 25, false), 'stopped');
assert.deepEqual(T.endReport('natural', 8, 7.75, true, false),
  { reason: 'natural', ran: 0.25, terminal: true, natural: true, stopped: false });
assert.equal(T.endReport('natural', 8, 7.8, true, false).natural, false);
assert.equal(T.endReport('natural', 8, 0, true, true).natural, false);
assert.equal(T.endReport('error', 7, 5, false, false).stopped, true);

const phase = { scrubbing: true, playing: false, follower: true, video: true, shown: false, seeking: true, waking: true };
assert.equal(T.playbackPhase(phase), 'scrubbing');
assert.equal(T.playbackPhase({ ...phase, scrubbing: false }), 'paused');
const running = { ...phase, scrubbing: false, playing: true };
assert.equal(T.playbackPhase(running), 'playing');
assert.equal(T.playbackPhase({ ...running, follower: false }), 'loading');
assert.equal(T.playbackPhase({ ...running, follower: false, shown: true }), 'seeking');
assert.equal(T.playbackPhase({ ...running, follower: false, video: false }), 'waking');
assert.equal(T.playbackPhase({ ...running, follower: false, video: false, waking: false }), 'playing');

assert.equal(T.reportedReason(), 'natural');
assert.equal(T.reportedReason({ stopped: false }), 'natural');
assert.equal(T.reportedReason({ stopped: true }), 'stopped');
assert.equal(T.reportedReason({ reason: 'error', stopped: true }), 'error');

const ending = { playing: true, queued: false, pending: false, eof: true,
  now: 8.5, decoded: 9, declared: 9, start: 5, duration: 4, fps: 25 };
assert.equal(T.decoderEnd(ending), null, 'the audio tail is still playing');
assert.equal(T.decoderEnd({ ...ending, now: 9, pending: true }), null);
assert.equal(T.decoderEnd({ ...ending, now: 9, playing: false }), null);
assert.equal(T.decoderEnd({ ...ending, now: 9, queued: true }), null);
assert.deepEqual(T.decoderEnd({ ...ending, now: 9 }), { at: 9, drained: true, reason: 'natural' });
assert.deepEqual(T.decoderEnd({ ...ending, decoded: 8 }), { at: 8, drained: true, reason: 'stopped' });
assert.deepEqual(T.decoderEnd({ ...ending, eof: false, now: 11 }), { at: 9, drained: false, reason: 'stopped' });

const errors = T.createErrorTracker();
assert.deepEqual(errors.record(0, undefined), { count: 1, action: 'retry' });
assert.deepEqual(errors.record(0, undefined), { count: 2, action: 'retry' });
assert.deepEqual(errors.record(0, 4), { count: 1, action: 'retry' });
assert.deepEqual(errors.record(1, 4), { count: 1, action: 'retry' });
assert.deepEqual(errors.record(1, 4), { count: 2, action: 'retry' });
assert.deepEqual(errors.record(1, 4), { count: 3, action: 'stop' });
assert.deepEqual(errors.record(1, 5), { count: 3, action: 'ignore' });
assert.equal(errors.stopped(1), true);
assert.equal(errors.stopped(2), false);
assert.equal(errors.record(2, 4).count, 1);

const play = { atEnd: true, pending: false, start: 0, stop: 48 };
assert.equal(T.playFrom(play), 0);
assert.equal(T.playFrom({ ...play, atEnd: false, reason: 'natural' }), 0);
assert.equal(T.playFrom({ ...play, atEnd: false }), null);
assert.equal(T.playFrom({ ...play, reason: 'stopped' }), 48);
assert.equal(T.playFrom({ ...play, reason: 'error' }), 48);
assert.equal(T.playFrom({ ...play, pending: true }), null);
assert.equal(T.playFrom({ ...play, pending: true, reason: 'error' }), 48);
assert.equal(T.playFrom({ ...play, playing: true }), null);

assert.equal(T.decoderLoop(1, 'loop'), true);
assert.equal(T.decoderLoop(1, 'loop', true), false);
assert.equal(T.decoderLoop(1, 'next'), false);
assert.equal(T.decoderLoop(2, 'loop'), false);
assert.equal(T.loopTime(8.25, 5, 8), 5.25);
assert.equal(T.loopTime(8, 8, 8), 8);
const progress = T.createLoopProgress();
assert.equal(progress(0, false), false);
assert.equal(progress(1, false), true);
assert.equal(progress(1, false), false);
assert.equal(progress(1, true), true);

const ab = create();
assert.deepEqual(T.endAction('natural', 'loop', ab), { action: 'loop', to: 0 });
assert.deepEqual(T.endAction('natural', 'off', ab), { action: 'end' });
ab.set('b', 3, 90);
assert.equal(T.abWrap(ab, 3, true), 0);
ab.set('a', 1, 30);
assert.equal(T.abWrap(ab, 3, false), null);
assert.equal(T.abWrap(ab, 2.99, true), null);
assert.equal(T.abWrap(ab, 3, true), 1);
assert.deepEqual(T.endAction('natural', 'loop', ab), { action: 'ab', to: 1 });
assert.deepEqual(T.endAction('stopped', 'loop', ab), { action: 'stopped' });
assert.deepEqual(T.endAction('error', 'next', ab), { action: 'stopped' });

ab.clear();
ab.set('a', 1, 30);
assert.deepEqual(T.endAction('natural', 'next', ab), { action: 'ab', to: 1 });

const decoderRange = { playing: true, follower: false, pending: false, eof: false, fps: 25,
  range: { start: 1, end: 2 }, now: 2.002, next: 2.004 };
assert.deepEqual(T.decoderRange(decoderRange), { limit: 2 + 1e-6, wrap: null });
assert.equal(T.decoderRange({ ...decoderRange, now: 2.004 }).wrap, 1);
assert.equal(T.decoderRange({ ...decoderRange, now: 2.004, pending: true }).wrap, null);

const rangeEOF = { ...decoderRange, eof: true, lastPicture: 2, next: undefined };
assert.equal(T.decoderRange({ ...rangeEOF, now: 2.039 }).wrap, null);
assert.equal(T.decoderRange({ ...rangeEOF, now: 2.04 }).wrap, 1);

const next = { mode: 'next', natural: true, visible: true, rate: 1, file: true };
assert.equal(T.autoplayNext(next), true);
for (const change of [{ mode: 'off' }, { natural: false }, { visible: false }, { rate: 0 }, { rate: -1 }, { file: false }]) {
  assert.equal(T.autoplayNext({ ...next, ...change }), false);
}
assert.equal(T.initialAutoplay(false, true, false), true);
assert.equal(T.initialAutoplay(true, true, true), false);
assert.equal(T.autoplayReady(true, false, true), false);
assert.equal(T.autoplayReady(true, true, false), false);
assert.equal(T.autoplayReady(true, true, true), true);

const visibility = T.createVisibilityPlayback(true);
assert.equal(visibility.update(false, false), null);
assert.equal(visibility.willResume(), false);
assert.equal(visibility.update(true, false), null);
assert.equal(visibility.update(false, true), 'pause');
assert.equal(visibility.willResume(), true);
assert.equal(visibility.update(false, false), null);
assert.equal(visibility.update(true, false), 'resume');
assert.equal(visibility.willResume(), false);
assert.equal(visibility.update(true, false), null);
assert.equal(visibility.update(false, true), 'pause');
visibility.forgetResume();
assert.equal(visibility.update(true, false), null);

console.log('transport: end, restart, loop, autoplay and visibility OK');
