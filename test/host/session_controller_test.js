'use strict';
// node test/run.js unit --grep session_controller: the headless session (media/session/, ADR 0005) driven only
// through ISessionController (execute, handleHostEvent, handlePlaybackEvent). Assertions read its public signals,
// the HostCommands it sends and the IMediaEngine calls it makes.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Session = require('../../media/dist/session-core');

const { SessionController, LOADING_DELAY_MS, TOAST_MS } = Session;
const { createVirtualClock } = require('../lib/virtual-clock');
const { FakeMediaEngine, FakePlatformHost, WEB, clip } = require('./fakes/session-fakes');

function setup(o = {}) {
  const engine = new FakeMediaEngine({ facets: o.facets });
  const host = new FakePlatformHost(o.capabilities, o.stored);
  const clock = createVirtualClock();
  const s = new SessionController({ engine, host, scheduler: clock });
  const clips = o.clips || [clip('a')];
  if (clips.length) host.emit({ type: 'sessionState', clips, order: clips.map((c) => c.id), capture: false, maxVideos: o.maxVideos || 8 });
  return { s, engine, host, clock, run: (...cmds) => { for (const c of cmds) s.execute(c); } };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

// ---- single video ------------------------------------------------------------------------------------------------

test('boot: ready, the clip is opened and is the clock', () => {
  const { s, engine, host } = setup();
  assert.deepStrictEqual(host.sent[0], { type: 'ready' });
  assert.deepStrictEqual(engine.callsOf('openClip'), [['a']]);
  assert.strictEqual(s.layout.value.mode, 'single');
  assert.strictEqual(s.transport.value.clockId, 'a');
  assert.strictEqual(s.transport.value.maxFrame, 249);
  assert.deepStrictEqual(host.sentOf('tiles').pop(), { type: 'tiles', tiles: ['a'], current: 'a' });
});

test('play / pause reach the engine as a plan', () => {
  const { s, engine, run } = setup();
  run({ type: 'togglePlay' });
  assert.strictEqual(s.transport.value.playing, true);
  assert.strictEqual(engine.last('setPlayback')[0].playing, true);
  run({ type: 'pause' });
  assert.strictEqual(s.transport.value.playing, false);
  assert.strictEqual(engine.last('setPlayback')[0].playing, false);
});

test('seek and step clamp to the clip, step pauses, paused seeks show the exact frame', () => {
  const { s, engine, run } = setup();
  run({ type: 'seekFrame', frame: 9999 });
  assert.strictEqual(s.transport.value.frame, 249);
  run({ type: 'seekTime', seconds: -3 });
  assert.strictEqual(s.transport.value.frame, 0);
  run({ type: 'play' }, { type: 'step', frames: 5 });
  assert.strictEqual(s.transport.value.playing, false);
  assert.strictEqual(s.transport.value.frame, 5);
  assert.deepStrictEqual(engine.last('showFrame'), ['a', 5]);
  run({ type: 'skip', seconds: 2 });
  assert.strictEqual(s.transport.value.frame, 55);
  assert.ok(Math.abs(s.transport.value.time - 2.2) < 1e-9);
});

const NTSC = 30000 / 1001;
const ntsc = (o = {}) => setup({ clips: [clip('a', { fps: NTSC, frames: 300, duration: 300 / NTSC })], ...o });
const now = (s) => [s.transport.value.frame, s.transport.value.playing];
const at = (frame, playing = false) => {
  const h = ntsc();
  if (playing) h.run({ type: 'play' });
  h.run({ type: 'seekFrame', frame });
  assert.deepStrictEqual(now(h.s), [frame, playing]);
  return h;
};

test('transport baseline: a frame step pauses and truncates signed half and fractional deltas at 29.97 fps', () => {
  for (const playing of [false, true]) {
    for (const [frames, frame] of [[0.5, 100], [-0.5, 100], [1.5, 101], [-1.5, 99], [5, 105], [-5, 95]]) {
      const { s, run } = at(100, playing);
      run({ type: 'step', frames });
      assert.deepStrictEqual(now(s), [frame, false], `step ${frames} from 100, ${playing ? 'playing' : 'paused'}`);
    }
  }
});

test('transport baseline: a timed skip keeps playing or paused and rounds the resulting frame at 29.97 fps', () => {
  const half = 0.5 / NTSC;
  for (const playing of [false, true]) {
    for (const [seconds, frame] of [[half, 101], [-half, 100], [0.02, 101], [-0.02, 99], [1, 130], [-1, 70], [5, 250], [-5, 0]]) {
      const { s, run } = at(100, playing);
      run({ type: 'skip', seconds });
      assert.deepStrictEqual(now(s), [frame, playing], `skip ${seconds} from 100, ${playing ? 'playing' : 'paused'}`);
    }
  }
});

test('transport baseline: steps and skips stop at the first and last frame; a step there still pauses', () => {
  for (const playing of [false, true]) {
    const end = at(299, playing);
    end.run({ type: 'skip', seconds: 10 });
    assert.deepStrictEqual(now(end.s), [299, playing], 'skip past the end');
    end.run({ type: 'step', frames: 1 });
    assert.deepStrictEqual(now(end.s), [299, false], 'step past the end');
    const start = at(0, playing);
    start.run({ type: 'skip', seconds: -10 });
    assert.deepStrictEqual(now(start.s), [0, playing], 'skip before the start');
    start.run({ type: 'step', frames: -1 });
    assert.deepStrictEqual(now(start.s), [0, false], 'step before the start');
  }
});

test('transport baseline: explicit seeks round to a frame, keep playing and label time from the clock rate', () => {
  for (const playing of [false, true]) {
    const { s, run } = at(0, playing);
    run({ type: 'seekFrame', frame: 12.5 });
    assert.deepStrictEqual(now(s), [13, playing]);
    run({ type: 'seekTime', seconds: 1 });
    assert.deepStrictEqual(now(s), [30, playing]);
    assert.strictEqual(s.transport.value.time, 30 / NTSC);
    run({ type: 'seekTime', seconds: 999 });
    assert.deepStrictEqual(now(s), [299, playing]);
  }
});

test('a seek while playing sends a new plan with the new frame', () => {
  const { engine, run } = setup();
  run({ type: 'play' });
  engine.clear();
  run({ type: 'seekFrame', frame: 100 });
  assert.strictEqual(engine.last('setPlayback')[0].frame, 100);
  assert.strictEqual(engine.callsOf('showFrame').length, 0);
});

test('the clock follows the frames the decoder shows', () => {
  const { s, run } = setup();
  run({ type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 42 });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'nope', frame: 7 });
  assert.strictEqual(s.transport.value.frame, 42);
});

test('speed: clamped 0.25-4 in 0.05 steps, presets walk the ladder and persist', () => {
  const { s, host, run } = setup();
  run({ type: 'setRate', rate: 9 });
  assert.strictEqual(s.transport.value.rate, 4);
  run({ type: 'setRate', rate: 0.01 });
  assert.strictEqual(s.transport.value.rate, 0.25);
  run({ type: 'setRate', rate: 1.13 });
  assert.strictEqual(s.transport.value.rate, 1.15);
  run({ type: 'stepRatePreset', direction: 1 });
  assert.strictEqual(s.transport.value.rate, 1.25);
  run({ type: 'stepRatePreset', direction: -1 }, { type: 'stepRatePreset', direction: -1 });
  assert.strictEqual(s.transport.value.rate, 0.75);
  const climb = [];
  for (let i = 0; i < 8; i++) { run({ type: 'stepRatePreset', direction: 1 }); climb.push(s.transport.value.rate); }
  assert.deepStrictEqual(climb, [1, 1.25, 1.5, 2, 3, 4, 4, 4], 'the ladder tops out at 4x');
  assert.strictEqual(s.chrome.value.toast.text, '4×');
  assert.strictEqual(Object.values(host.stored)[0].rate, 4);
});

test('volume and mute: clamped, raising the volume unmutes, the sound route follows', () => {
  const { s, engine, run } = setup();
  assert.strictEqual(s.transport.value.muted, false);
  run({ type: 'setMuted', muted: true });
  run({ type: 'setVolume', volume: 3 });
  assert.strictEqual(s.transport.value.volume, 1);
  assert.strictEqual(s.transport.value.muted, false);
  run({ type: 'toggleMute' });
  assert.deepStrictEqual(engine.last('setAudioRouting')[0], { source: 'a', volume: 1, muted: true });
});

test('blocked sound unlocks without muting or pausing', () => {
  const { s, engine, run } = setup();
  run({ type: 'setMuted', muted: false }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'audioBlocked', clipId: 'a', blocked: true });
  assert.strictEqual(s.transport.value.audioBlocked, true);
  run({ type: 'toggleMute' });
  assert.strictEqual(engine.callsOf('unlockAudio').length, 1);
  assert.strictEqual(s.transport.value.muted, false);
  assert.strictEqual(s.transport.value.playing, true);
  s.handlePlaybackEvent({ type: 'audioBlocked', clipId: 'a', blocked: false });
  assert.strictEqual(s.transport.value.audioBlocked, false);
});

test('Compare reports blocked audio for the selected sound source', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b')] });
  s.handlePlaybackEvent({ type: 'audioBlocked', clipId: 'b', blocked: true });
  assert.strictEqual(s.transport.value.audioBlocked, false);
  run({ type: 'setSound', clipId: 'b' });
  assert.strictEqual(s.transport.value.audioBlocked, true);
  run({ type: 'setSound', clipId: 'a' });
  assert.strictEqual(s.transport.value.audioBlocked, false);
});

test('prefs come back from storage, sanitized', () => {
  const first = setup();
  first.run({ type: 'setRate', rate: 2 }, { type: 'setPicture', mode: 'fill' });
  const stored = first.host.stored;
  const second = setup({ stored });
  assert.strictEqual(second.s.transport.value.rate, 2);
  assert.strictEqual(second.s.layout.value.picture.mode, 'fill');
  const key = Object.keys(stored)[0];
  const bad = setup({ stored: { [key]: { rate: 'fast', volume: -4, onEnd: 'explode', railWidth: 9000 } } });
  assert.strictEqual(bad.s.transport.value.rate, 1);
  assert.strictEqual(bad.s.transport.value.volume, 0);
  assert.strictEqual(bad.s.transport.value.onEnd, 'off');
  assert.strictEqual(bad.s.chrome.value.rail.width, 480);
});

const endOf = (s) => { const e = s.transport.value.end; return e && [e.action, e.frame]; };

test('the end: off stops on the last frame, loop starts over, next says so once and leaves the asking to the shell', () => {
  const { s, host, run } = setup();
  assert.strictEqual(s.transport.value.end, null);
  run({ type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 247 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(s.transport.value.playing, false);
  assert.deepStrictEqual(endOf(s), ['stop', 249], 'paused on the last frame');

  run({ type: 'toggleLoop' }, { type: 'play' });
  assert.strictEqual(s.transport.value.onEnd, 'loop');
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(s.transport.value.frame, 0);
  assert.strictEqual(s.transport.value.playing, true);
  assert.deepStrictEqual(endOf(s), ['loop', 0]);

  run({ type: 'setOnEnd', mode: 'next' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  const seq = s.transport.value.end.seq;
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.deepStrictEqual(endOf(s), ['next', 249]);
  assert.strictEqual(s.transport.value.end.seq, seq + 1, 'a new end, a new number');
  assert.strictEqual(s.transport.value.playing, false);
  assert.strictEqual(host.sentOf('neighbour').length, 0, 'the shell navigates (it carries its rail)');
});

test('the end belongs to its clock: another clock, or a replaced clip, starts without it', () => {
  const ended = (clips) => {
    const t = setup({ clips });
    t.run({ type: 'play' });
    t.s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
    t.s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
    assert.deepStrictEqual(endOf(t.s), ['stop', 249]);
    return t;
  };
  const cmp = ended([clip('a'), clip('b')]);
  cmp.run({ type: 'setClock', clipId: 'b' });
  assert.strictEqual(cmp.s.transport.value.end, null, 'Compare: the clock moved to b');
  const one = ended([clip('a')]);
  one.s.handleHostEvent({ type: 'replaceTile', oldId: 'a', clip: clip('c'), autoPlay: false, reload: false });
  assert.strictEqual(one.s.transport.value.end, null, 'the clip was replaced');
});

test('a seek to the end with Play next does not jump to the next file (the engine says it was no natural end)', () => {
  const { s, run } = setup();
  run({ type: 'setOnEnd', mode: 'next' }, { type: 'play' }, { type: 'seekFrame', frame: 249 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: false });
  assert.deepStrictEqual(endOf(s), ['stop', 249]);
  assert.strictEqual(s.transport.value.playing, false);
});

test('the end: Play next only for a shown single file played at speed that the engine says ran to its end', () => {
  const next = (o = {}, clips) => {
    const { s, run } = setup(clips ? { clips } : {});
    run({ type: 'setOnEnd', mode: 'next' }, { type: 'play' });
    s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
    s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true, ...o });
    return s.transport.value.end.action;
  };
  assert.strictEqual(next(), 'next');
  assert.strictEqual(next({ natural: false }), 'stop', 'the engine saw a seek onto the end');
  assert.strictEqual(next({ hidden: true }), 'stop', 'nobody watching');
  assert.strictEqual(next({ inFolder: false }), 'stop', 'a URL has no folder');
  assert.strictEqual(next({}, [clip('a'), clip('b')]), 'stop', 'Compare stays');
  assert.strictEqual(next({ reason: 'stopped', frame: 120 }), 'stopped', 'a decoder that gave up early');
});

test('the end: a decoder that gave up early pauses where it stopped, even with Loop or an A–B range', () => {
  const { s, run } = setup();
  run({ type: 'toggleLoop' }, { type: 'seekFrame', frame: 10 }, { type: 'setAbMark', end: 'a' }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 130 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: false, reason: 'stopped', frame: 128 });
  assert.deepStrictEqual(endOf(s), ['stopped', 128]);
  assert.deepStrictEqual([s.transport.value.playing, s.transport.value.frame], [false, 128]);
  s.handlePlaybackEvent({ type: 'ended', clipId: 'b', natural: true });
  assert.deepStrictEqual(endOf(s), ['stopped', 128], 'not the clock: no end');
});

test('the loading spinner shows only after the delay and goes when the wait ends', () => {
  const { s, clock } = setup();
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] });
  assert.deepStrictEqual(s.transport.value.loading, []);
  clock.advance(LOADING_DELAY_MS - 1);
  assert.deepStrictEqual(s.transport.value.loading, []);
  clock.advance(1);
  assert.deepStrictEqual(s.transport.value.loading, ['a']);
  s.handlePlaybackEvent({ type: 'waiting', clipIds: [] });
  assert.deepStrictEqual(s.transport.value.loading, []);
});

test('previewed: the clips showing a quick preview of their target, only ever among those waiting', () => {
  const { s, host, clock } = setup({ clips: [clip('a'), clip('b')] });
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a', 'b'], previewed: ['a', 'x'] });
  assert.deepStrictEqual([s.transport.value.loading, s.transport.value.previewed], [[], ['a']], 'unknown and idle ids dropped');
  clock.advance(LOADING_DELAY_MS);
  assert.deepStrictEqual([s.transport.value.loading, s.transport.value.previewed], [['a', 'b'], ['a']],
    'loading still names every owed clip');
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a', 'b'] });
  assert.deepStrictEqual(s.transport.value.previewed, [], 'no preview reported: none kept');
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a', 'b'], previewed: ['a', 'b'] });
  host.emit({ type: 'removeVideo', clipId: 'b' });
  assert.deepStrictEqual([s.transport.value.loading, s.transport.value.previewed], [['a'], ['a']], 'a removed clip leaves both');
  s.handlePlaybackEvent({ type: 'waiting', clipIds: [] });
  assert.deepStrictEqual([s.transport.value.loading, s.transport.value.previewed], [[], []]);
});

/** A scheduler whose handles count from 0, as any opaque TimerHandle may: 0 is a live timer, not "none". */
function zeroBasedClock() {
  const clock = createVirtualClock();
  return { ...clock, setTimeout: (fn, ms) => clock.setTimeout(fn, ms) - 1, clearTimeout: (id) => clock.clearTimeout(id + 1) };
}

test('handleHostEvent: a malformed event changes nothing and throws nothing', () => {
  const { s, engine, host } = setup({ clips: [clip('a'), clip('b')] });
  const snap = () => JSON.stringify([s.layout.value, s.transport.value, s.chrome.value]);
  const before = snap();
  const calls = engine.calls.length;
  const sent = host.sent.length;
  const proto = JSON.parse('{"type":"capture","__proto__":{"on":true}}');
  const bad = [
    null, undefined, 7, 'toast', [], {}, { type: 'bogus' }, { type: 'constructor' }, { type: '__proto__' },
    Object.create({ type: 'capture', on: true }), proto,
    { type: 'openVideo' }, { type: 'openVideo', clip: {} }, { type: 'openVideo', clip: { id: '' }, compare: true },
    { type: 'openVideo', clip: 'c', compare: true }, { type: 'openVideo', clip: { id: 'c' }, compare: 'yes' },
    { type: 'replaceTile', oldId: 'a' }, { type: 'replaceTile', oldId: 7, clip: { id: 'c' }, autoPlay: false, reload: false },
    { type: 'removeVideo' }, { type: 'removeVideo', clipId: {} }, { type: 'removeVideo', clipId: '' },
    { type: 'sessionState' }, { type: 'sessionState', clips: 'x', order: 7, capture: true, maxVideos: 4 },
    { type: 'sessionState', clips: [], order: [], capture: 'yes', maxVideos: 4 },
    { type: 'sessionState', clips: [], order: [], capture: false, maxVideos: NaN },
    { type: 'sessionState', clips: [], order: [], capture: false, maxVideos: 0 },
    { type: 'toast' }, { type: 'toast', text: 7 }, { type: 'notice' }, { type: 'notice', notice: { id: 7, text: 'x' } },
    { type: 'notice', notice: { id: 'n', text: 7 } }, { type: 'notice', notice: { id: '', text: 'x' } },
    { type: 'hideNotice' }, { type: 'capture', on: 'yes' }, { type: 'fullscreen', active: 1 },
    { type: 'goto', frame: NaN }, { type: 'goto', frame: -1 }, { type: 'goto', frame: 1.5 }, { type: 'goto', frame: Infinity },
    { type: 'goto', frame: 3, clipId: 7 }, { type: 'prefs' }, { type: 'prefs', prefs: 'x' }, { type: 'prefs', prefs: [1] },
  ];
  for (const e of bad) assert.doesNotThrow(() => s.handleHostEvent(e), JSON.stringify(e));
  assert.strictEqual(snap(), before, 'no state changed');
  assert.strictEqual(engine.calls.length, calls, 'the engine heard nothing');
  assert.strictEqual(host.sent.length, sent, 'the host heard nothing');
  s.handleHostEvent({ type: 'removeVideo', clipId: 'b' });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['a'], 'a well-formed event still lands');
});

test('timers with handle 0: the loading timer and the toast timer are cancelled like any other', () => {
  const clock = zeroBasedClock();
  const host = new FakePlatformHost();
  const s = new SessionController({ engine: new FakeMediaEngine(), host, scheduler: clock });
  host.emit({ type: 'sessionState', clips: [clip('a')], order: ['a'], capture: false, maxVideos: 8 });
  s.execute({ type: 'toggleLoop' });
  clock.advance(TOAST_MS - 10);
  s.execute({ type: 'toggleLoop' });
  clock.advance(20);
  assert.strictEqual(s.chrome.value.toast && s.chrome.value.toast.text, 'Loop off', "the first toast's timer does not hide the next one");
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] });
  s.dispose();
  assert.strictEqual(clock.pending(), 0, 'dispose cancels every timer it started');
});

// ---- A-B loop ----------------------------------------------------------------------------------------------------

test('A-B: set, swap when B is before A, wrap while playing, clear', () => {
  const { s, engine, run } = setup();
  run({ type: 'seekFrame', frame: 100 }, { type: 'toggleAbMark', end: 'a' });
  assert.strictEqual(s.chrome.value.toast.text, 'Range start 0:04.000 (B sets the end)');
  run({ type: 'seekFrame', frame: 50 }, { type: 'toggleAbMark', end: 'b' });
  const ab = s.transport.value.ab;
  assert.deepStrictEqual([ab.a.frame, ab.b.frame, ab.isRange], [50, 100, true]);
  assert.strictEqual(engine.last('setPlayback')[0].loop, false);

  run({ type: 'seekFrame', frame: 60 }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 100 });
  assert.strictEqual(s.transport.value.frame, 50);
  assert.strictEqual(engine.last('setPlayback')[0].frame, 50);

  run({ type: 'toggleAbMark', end: 'a' });
  assert.strictEqual(s.transport.value.ab.a, null);
  run({ type: 'clearAb' });
  assert.deepStrictEqual(s.transport.value.ab, { a: null, b: null, isRange: false, endTarget: null });
  assert.strictEqual(s.chrome.value.toast.text, 'A–B range cleared');
});

test('A-B: the end of the file goes back to A even with Loop off', () => {
  const { s, run } = setup();
  run({ type: 'seekFrame', frame: 30 }, { type: 'setAbMark', end: 'a' }, { type: 'setAbMark', end: 'a' });
  assert.strictEqual(s.transport.value.ab.a.frame, 30, 'Set Loop Start never clears');
  run({ type: 'play' });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(s.transport.value.frame, 30);
  assert.strictEqual(s.transport.value.playing, true);
});

// ---- Compare -----------------------------------------------------------------------------------------------------

test('Compare: add, duplicate, the maxVideos cap, remove back to single', () => {
  const { s, engine, host, run } = setup({ maxVideos: 3 });
  run({ type: 'addClip', clip: clip('b') });
  assert.strictEqual(s.layout.value.mode, 'compare');
  assert.strictEqual(s.chrome.value.toast.text, 'Added b.mp4 (2 videos)');
  assert.deepStrictEqual(engine.clips().map((c) => c.id), ['a', 'b']);
  run({ type: 'addClip', clip: clip('b') });
  assert.strictEqual(s.chrome.value.toast.text, 'b.mp4 is already in this view');
  run({ type: 'addClip', clip: clip('c') }, { type: 'addClip', clip: clip('d') });
  assert.strictEqual(s.chrome.value.toast.text, 'Maximum 3 videos reached');
  assert.strictEqual(s.layout.value.canAdd, false);
  host.clear();
  run({ type: 'pickVideo' });
  assert.strictEqual(host.sentOf('pickVideo').length, 0);
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.letter), ['A', 'B', 'C']);

  run({ type: 'removeClip', clipId: 'c' }, { type: 'removeClip', clipId: 'b' });
  assert.strictEqual(s.layout.value.mode, 'single');
  assert.strictEqual(s.chrome.value.toast.text, 'Back to single video');
  assert.deepStrictEqual(engine.callsOf('closeClip'), [['c'], ['b']]);
  run({ type: 'removeClip', clipId: 'a' });
  assert.strictEqual(s.layout.value.mode, 'single', 'the last video stays');
});

test('Compare: the platform cap wins over the host cap', () => {
  const { s } = setup({ capabilities: WEB, maxVideos: 16, clips: [clip('a'), clip('b'), clip('c'), clip('d'), clip('e')] });
  assert.strictEqual(s.layout.value.maxVideos, 4);
  assert.strictEqual(s.layout.value.tiles.length, 4);
});

test('Compare: removing the clock tile keeps the moment on the next clock, clamped to its length', () => {
  const { s, engine, run } = setup({ clips: [clip('a', { fps: 50, frames: 500 }), clip('b', { fps: 25, frames: 100 })] });
  run({ type: 'seekFrame', frame: 100 }, { type: 'play' });
  engine.clear();
  run({ type: 'removeClip', clipId: 'a' });
  assert.deepStrictEqual([s.transport.value.clockId, s.transport.value.frame, s.transport.value.playing], ['b', 50, true], '2 s');
  assert.strictEqual(engine.callsOf('setPlayback').length, 1, 'one plan');
  {
    const r = setup({ clips: [clip('a', { fps: 25, frames: 250 }), clip('b', { fps: 25, frames: 100 })] });
    r.run({ type: 'seekFrame', frame: 200 });
    r.host.emit({ type: 'removeVideo', clipId: 'a' });
    assert.strictEqual(r.s.transport.value.frame, 99, 'past its end: its last frame');
  }
});

test('picture: a gesture measured on another tile keeps the point under the pointer on that tile', () => {
  const { s, run } = setup({ clips: [clip('w', { width: 1920, height: 1080 }), clip('t', { width: 1080, height: 1920 })] });
  // The clock is w (landscape); the pointer is over t (portrait) in a 340 x 370 area: fit 208 x 370.
  run({ type: 'setViewport', size: { w: 340, h: 370 }, source: { w: 1080, h: 1920 } }, { type: 'zoomBy', factor: 2, at: { x: 153, y: 185 } });
  const P = s.layout.value.picture;
  const w = 1080 * (370 / 1920) * 2;
  const u0 = (153 - (340 - w / 2) / 2) / (w / 2);
  assert.ok(Math.abs(170 - (P.cx - u0) * w - 153) < 1e-9, 'the point stays under the pointer');
  run({ type: 'setViewport', size: { w: 340, h: 370 } }, { type: 'resetPicture' }, { type: 'zoomBy', factor: 2, at: { x: 153, y: 185 } });
  assert.notStrictEqual(s.layout.value.picture.cx, P.cx, 'measured on the clock picture instead, the point differs');
});

test('picture: a saved view comes back clamped; a bad one changes nothing', () => {
  const { s, run } = setup();
  run({ type: 'setViewport', size: { w: 640, h: 360 } }, { type: 'setPictureView', view: { mode: 'fit', zoom: 2, cx: 0.4, cy: 0.9 } });
  assert.deepStrictEqual(s.layout.value.picture, { mode: 'fit', zoom: 2, cx: 0.4, cy: 0.75, zoomed: true, pannable: true });
  run({ type: 'setPictureView', view: { mode: 'huge', zoom: 2, cx: 0.5, cy: 0.5 } }, { type: 'setPictureView', view: { mode: 'fit', zoom: NaN, cx: 0.5, cy: 0.5 } });
  assert.strictEqual(s.layout.value.picture.cx, 0.4);
});

test('A-B: the end target loops only a range with frames in it', () => {
  const { s, run } = setup();
  const target = () => s.transport.value.ab.endTarget;
  assert.strictEqual(target(), null);
  run({ type: 'setAbMark', end: 'b', frame: 0 });
  assert.strictEqual(target(), null, 'B alone on frame 0');
  run({ type: 'clearAb' }, { type: 'setAbMark', end: 'a', frame: 249 });
  assert.strictEqual(target(), null, 'A on the last frame');
  run({ type: 'setAbMark', end: 'a', frame: 40 });
  assert.strictEqual(target(), 40, 'A alone before the end');
  run({ type: 'setAbMark', end: 'b', frame: 80 });
  assert.strictEqual(target(), 40);
});

test('Compare: pickVideo asks the host, excluding what is shown', () => {
  const { host, run } = setup();
  run({ type: 'pickVideo' });
  assert.deepStrictEqual(host.sentOf('pickVideo').pop(), { type: 'pickVideo', exclude: ['a'] });
});

test('Compare: reorder, swap, layouts and Spotlight follow the clip', () => {
  const { s, host, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  run({ type: 'moveTile', from: 0, to: 2 });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['b', 'c', 'a']);
  assert.deepStrictEqual(host.sentOf('tiles').pop().tiles, ['b', 'c', 'a']);
  run({ type: 'setLayout', layout: 'split' });
  assert.strictEqual(s.layout.value.layout, 'grid', 'Split needs exactly two');
  run({ type: 'toggleEnlarge', clipId: 'c' });
  assert.strictEqual(s.layout.value.layout, 'spotlight');
  assert.strictEqual(s.layout.value.spotlightId, 'c');
  run({ type: 'removeClip', clipId: 'c' });
  assert.strictEqual(s.layout.value.layout, 'grid', 'removing the enlarged tile collapses Spotlight');
  run({ type: 'swapSides' });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['a', 'b']);
  run({ type: 'setLayout', layout: 'split' }, { type: 'setSplit', ratio: 1.7 });
  assert.strictEqual(s.layout.value.layout, 'split');
  assert.strictEqual(s.layout.value.split, 1);
});

test('Compare: offsets map each tile to its own frame; the clock and sound can move', () => {
  const { s, engine, host, run } = setup({ clips: [clip('a'), clip('b', { fps: 50, frames: 500 })] });
  run({ type: 'nudgeOffset', clipId: 'b', direction: 1 }, { type: 'nudgeOffset', clipId: 'b', direction: 1 });
  assert.deepStrictEqual(s.layout.value.tiles[1].offset, { unit: 'frames', value: 2 });
  engine.clear();
  run({ type: 'seekFrame', frame: 25 });
  assert.deepStrictEqual(engine.callsOf('showFrame'), [['a', 25], ['b', 52]]);

  run({ type: 'setOffset', clipId: 'b', offset: { unit: 'ms', value: -40.00049 } });
  assert.deepStrictEqual(s.layout.value.tiles[1].offset, { unit: 'ms', value: -40 });
  run({ type: 'resetOffset', clipId: 'b' });
  assert.strictEqual(s.layout.value.tiles[1].offset.value, 0);

  run({ type: 'setClock', clipId: 'b' });
  assert.strictEqual(s.transport.value.clockId, 'b');
  assert.strictEqual(s.transport.value.frame, 50, 'the same moment in the new clock\'s frames');
  assert.deepStrictEqual(host.sentOf('tiles').pop(), { type: 'tiles', tiles: ['a', 'b'], current: 'b' });
  run({ type: 'setSound', clipId: 'b' });
  assert.strictEqual(engine.last('setAudioRouting')[0].source, 'b');
  assert.ok(s.layout.value.tiles[1].isClock && s.layout.value.tiles[1].isSound);
});

test('Compare: replacing a tile keeps its slot, clock and sound', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'nudgeOffset', clipId: 'a', direction: 1 }, { type: 'replaceClip', oldId: 'a', clip: clip('z') });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['z', 'b']);
  assert.strictEqual(s.layout.value.clockId, 'z');
  assert.strictEqual(s.layout.value.soundId, 'z');
  assert.strictEqual(s.layout.value.tiles[0].offset.value, 0, 'the new video starts in step');
});

test('Compare: leave keeps the clock tile and tells the host', () => {
  const { s, host, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'setClock', clipId: 'b' }, { type: 'leaveCompare' });
  assert.strictEqual(s.layout.value.mode, 'single');
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['b']);
  assert.deepStrictEqual(host.sentOf('leaveCompare').pop(), { type: 'leaveCompare', keepId: 'b', t: 0 });
});

test('host: opening a video replaces the single player, or joins while capturing', () => {
  const { s, host, run } = setup();
  run({ type: 'seekFrame', frame: 40 });
  host.emit({ type: 'openVideo', clip: clip('b'), compare: false });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['b']);
  assert.strictEqual(s.transport.value.frame, 0);
  run({ type: 'toggleCapture' });
  assert.deepStrictEqual(host.sentOf('capture').pop(), { type: 'capture', on: true });
  host.emit({ type: 'openVideo', clip: clip('c'), compare: false });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['b', 'c']);
  host.emit({ type: 'capture', on: false });
  assert.strictEqual(s.chrome.value.capture, false);
  host.emit({ type: 'removeVideo', clipId: 'b' });
  assert.strictEqual(s.transport.value.clockId, 'c');
});

test('host: Autoplay next replaces the clock tile and plays on', () => {
  const { s, host } = setup();
  host.emit({ type: 'replaceTile', oldId: 'a', clip: clip('next'), autoPlay: true });
  assert.strictEqual(s.transport.value.clockId, 'next');
  assert.strictEqual(s.transport.value.playing, true);
  assert.strictEqual(s.transport.value.frame, 0);
});

test('host: a video opened to replace the single one starts paused at its first frame', () => {
  const { s, host, run } = setup({ clips: [clip('a', { frames: 300 })] });
  run({ type: 'seekFrame', frame: 120 }, { type: 'play' });
  host.emit({ type: 'openVideo', clip: clip('b'), compare: false });
  assert.deepStrictEqual([s.transport.value.clockId, s.transport.value.playing, s.transport.value.frame], ['b', false, 0]);
  run({ type: 'play' });
  host.emit({ type: 'openVideo', clip: clip('b'), compare: false });
  assert.strictEqual(s.transport.value.playing, true, 'the same video again changes nothing');
  run({ type: 'toggleCapture' });
  host.emit({ type: 'openVideo', clip: clip('c'), compare: false });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['b', 'c'], 'in Add mode it joins');
  assert.strictEqual(s.transport.value.playing, true);
});

test('host: an Autoplay replacement of any tile starts it from the first frame, playing, and says so', () => {
  const { s, host, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'seekFrame', frame: 40 });
  host.emit({ type: 'replaceTile', oldId: 'b', clip: clip('next'), autoPlay: true, reload: false });
  assert.deepStrictEqual([s.transport.value.clockId, s.transport.value.playing, s.transport.value.frame], ['a', true, 0]);
  assert.strictEqual(s.chrome.value.toast.text, 'Replaced with next.mp4');
  run({ type: 'pause' });
  host.emit({ type: 'replaceTile', oldId: 'gone', clip: clip('x'), autoPlay: true, reload: false });
  assert.deepStrictEqual([s.transport.value.playing, s.chrome.value.toast.text], [false, 'Replaced with next.mp4'], 'an unknown tile changes nothing');
});

test('host: removeVideo says what is left, and never removes the last video', () => {
  const { s, host } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  host.emit({ type: 'removeVideo', clipId: 'c' });
  assert.strictEqual(s.chrome.value.toast.text, 'Removed from Compare');
  host.emit({ type: 'removeVideo', clipId: 'b' });
  assert.strictEqual(s.chrome.value.toast.text, 'Back to single video');
  s.execute({ type: 'dismissToast' });
  host.emit({ type: 'removeVideo', clipId: 'a' });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['a'], 'the page never shows no video');
  assert.strictEqual(s.chrome.value.toast, null);
});

test('host: decoder reload preserves position and playback intent', () => {
  const host = new Session.VsCodeHostAdapter({ port: { post() {} } });
  const engine = new FakeMediaEngine();
  const s = new SessionController({ engine, host, scheduler: createVirtualClock() });
  host.receive({ type: 'openVideo', clipId: 'a', clip: clip('a', { fps: 25 }) });
  s.execute({ type: 'seekFrame', frame: 50 });
  s.execute({ type: 'play' });
  host.receive({ type: 'replaceTile', oldId: 'a', newId: 'b', reload: true, clip: { fps: 30, duration: 10 } });
  assert.deepStrictEqual([s.transport.value.clockId, s.transport.value.frame, s.transport.value.playing],
    ['b', 60, true]);
  assert.strictEqual(engine.last('setPlayback')[0].frame, 60);

  s.execute({ type: 'pause' });
  host.receive({ type: 'replaceTile', oldId: 'b', newId: 'c', reload: true });
  assert.deepStrictEqual([s.transport.value.clockId, s.transport.value.frame, s.transport.value.playing],
    ['c', 60, false]);
  s.dispose();
});

test('host: a frame link seeks paused, on the tile it names', () => {
  const { s, host, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'play' });
  host.emit({ type: 'goto', clipId: 'b', frame: 77 });
  assert.strictEqual(s.transport.value.clockId, 'b');
  assert.strictEqual(s.transport.value.frame, 77);
  assert.strictEqual(s.transport.value.playing, false);
});

test('decoder: learnt clip info shortens the clock and its range', () => {
  const { s, run } = setup();
  run({ type: 'seekFrame', frame: 200 }, { type: 'toggleAbMark', end: 'b' });
  s.handlePlaybackEvent({ type: 'clipInfo', clip: clip('a', { frames: 100 }) });
  assert.strictEqual(s.transport.value.maxFrame, 99);
  assert.strictEqual(s.transport.value.frame, 99);
  assert.strictEqual(s.transport.value.ab.b.frame, 99);
});

// ---- picture -----------------------------------------------------------------------------------------------------

test('picture: Z cycles the modes, zoomed Z goes back to Fit, the choice persists', () => {
  const { s, run } = setup();
  run({ type: 'setViewport', size: { w: 1000, h: 800 } });
  const modes = [];
  for (let i = 0; i < 4; i++) { run({ type: 'cyclePicture' }); modes.push(s.layout.value.picture.mode); }
  assert.deepStrictEqual(modes, ['fill', 'stretch', 'actual', 'fit']);
  assert.strictEqual(s.chrome.value.toast.text, 'Fit');
  run({ type: 'zoomBy', factor: 2 });
  assert.strictEqual(s.layout.value.picture.zoomed, true);
  run({ type: 'cyclePicture' });
  assert.deepStrictEqual(s.layout.value.picture, { mode: 'fit', zoom: 1, cx: 0.5, cy: 0.5, zoomed: false, pannable: false });
});

test('picture: zoom keeps the point under the pointer, pan stays inside the picture', () => {
  const { s, run } = setup();
  // 1920x1080 in 1000x800: Fit is 1000x562.5 at y 118.75.
  run({ type: 'setViewport', size: { w: 1000, h: 800 } }, { type: 'zoomBy', factor: 2, at: { x: 250, y: 400 } });
  let p = s.layout.value.picture;
  assert.strictEqual(p.zoom, 2);
  assert.ok(Math.abs(p.cx - 0.375) < 1e-9, `cx ${p.cx}`);
  assert.strictEqual(p.cy, 0.5);
  run({ type: 'panBy', dx: 100000, dy: 0 });
  p = s.layout.value.picture;
  assert.ok(Math.abs(p.cx - 0.25) < 1e-9, `pan clamps at the left edge, cx ${p.cx}`);
  run({ type: 'zoomBy', factor: 0.001 });
  assert.strictEqual(s.layout.value.picture.zoom, 1, 'never below the mode\'s own size');
  run({ type: 'setPicture', mode: 'actual' }, { type: 'zoomBy', factor: 0.001 });
  assert.strictEqual(s.layout.value.picture.zoom, 1 / 16, '100 % zooms out to a sixteenth');
  run({ type: 'resetPicture' });
  assert.strictEqual(s.layout.value.picture.zoom, 1);
});

test('picture: 100 % larger than the area pans at zoom 1; smaller, or Fill, stays put', () => {
  const { s, run } = setup();
  // 1920x1080 at 100 % in 1000x800: 920 px wider than the area, 280 px taller.
  run({ type: 'setViewport', size: { w: 1000, h: 800 }, dpr: 1 }, { type: 'setPicture', mode: 'actual' });
  let p = s.layout.value.picture;
  assert.deepStrictEqual([p.zoomed, p.pannable], [false, true], 'larger at zoom 1: not zoomed, but pannable');
  run({ type: 'panBy', dx: -200, dy: -100 });
  p = s.layout.value.picture;
  assert.ok(Math.abs(p.cx - (0.5 + 200 / 1920)) < 1e-9 && Math.abs(p.cy - (0.5 + 100 / 1080)) < 1e-9, `the drag moves the picture: ${p.cx}, ${p.cy}`);
  run({ type: 'panBy', dx: -100000, dy: 0 });
  assert.ok(Math.abs(s.layout.value.picture.cx - (1 - 500 / 1920)) < 1e-9, 'the pan stops at the right edge');
  run({ type: 'setViewport', size: { w: 2000, h: 1200 }, dpr: 1 });
  p = s.layout.value.picture;
  assert.deepStrictEqual([p.pannable, p.cx, p.cy], [false, 0.5, 0.5], 'smaller than the area: centred, nothing to pan');
  run({ type: 'setViewport', size: { w: 1000, h: 800 }, dpr: 2 });
  assert.strictEqual(s.layout.value.picture.pannable, false, 'at device pixel ratio 2 the picture is 960x540 CSS px');
  run({ type: 'setViewport', size: { w: 1000, h: 800 }, dpr: 1 }, { type: 'setPicture', mode: 'fill' });
  assert.strictEqual(s.layout.value.picture.pannable, false, 'Fill crops centred until zoomed');
});

test('picture: one view for every tile in Compare', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'setViewport', size: { w: 800, h: 450 } }, { type: 'zoomBy', factor: 1.5 });
  const before = s.layout.value.picture;
  run({ type: 'setClock', clipId: 'b' });
  assert.deepStrictEqual(s.layout.value.picture, before);
});

// ---- chrome ------------------------------------------------------------------------------------------------------

test('panels and the shortcut sheet: one at a time, Escape closes the innermost', () => {
  const { s, run } = setup();
  run({ type: 'openPanel', panel: 'settings', subpage: 'autoplay' });
  assert.deepStrictEqual(s.chrome.value.panel, { id: 'settings', subpage: 'autoplay' });
  run({ type: 'escape' });
  assert.deepStrictEqual(s.chrome.value.panel, { id: 'settings', subpage: null });
  run({ type: 'toggleShortcuts' });
  assert.strictEqual(s.chrome.value.overlay, 'shortcuts');
  assert.strictEqual(s.chrome.value.panel, null);
  run({ type: 'escape' });
  assert.strictEqual(s.chrome.value.overlay, null);
  run({ type: 'togglePanel', panel: 'speed' }, { type: 'togglePanel', panel: 'speed' });
  assert.strictEqual(s.chrome.value.panel, null);
  run({ type: 'openPanel', panel: 'sync' });
  assert.strictEqual(s.chrome.value.panel, null, 'Sync needs Compare');
});

test('notices: by priority then age, × only when dismissible, actions go to the host', () => {
  const { s, host, run } = setup();
  const n = (id, priority, dismissible = true) => ({ id, priority, text: id, actions: [{ id: 'go', label: 'Go' }], dismissible });
  host.emit({ type: 'notice', notice: n('tip', 'info') });
  host.emit({ type: 'notice', notice: n('slow', 'warning', false) });
  host.emit({ type: 'notice', notice: n('tip2', 'info') });
  assert.deepStrictEqual(s.chrome.value.notices.map((x) => x.id), ['slow', 'tip', 'tip2']);
  run({ type: 'dismissNotice', id: 'slow' });
  assert.strictEqual(s.chrome.value.notices[0].id, 'slow', 'not dismissible');
  run({ type: 'noticeAction', id: 'slow', actionId: 'go', revision: s.chrome.value.notices[0].revision });
  assert.deepStrictEqual(host.sentOf('noticeAction').pop(), { type: 'noticeAction', noticeId: 'slow', actionId: 'go' });
  run({ type: 'dismissNotice', id: 'tip' });
  host.emit({ type: 'hideNotice', id: 'tip2' });
  assert.deepStrictEqual(s.chrome.value.notices, []);
  s.handlePlaybackEvent({ type: 'error', clipId: 'a', message: 'Cannot decode' });
  assert.deepStrictEqual(s.chrome.value.notices.map((x) => [x.priority, x.text]), [['error', 'Cannot decode']]);
});

test('toasts: replace each other and go after their time', () => {
  const { s, host, clock, run } = setup();
  host.emit({ type: 'toast', text: 'one', ms: 5000 });
  clock.advance(1000);
  run({ type: 'toggleLoop' });
  assert.strictEqual(s.chrome.value.toast.text, 'Loop on');
  clock.advance(TOAST_MS - 1);
  assert.ok(s.chrome.value.toast);
  clock.advance(1);
  assert.strictEqual(s.chrome.value.toast, null);
  host.emit({ type: 'toast', text: 'two' });
  run({ type: 'dismissToast' });
  assert.strictEqual(s.chrome.value.toast, null);
});

test('folder rail, focus mode and capture on the desktop host', () => {
  const { s, host, run } = setup();
  run({ type: 'toggleRail' }, { type: 'setRailWidth', width: 50 }, { type: 'setRailColumns', columns: 3 }, { type: 'setRailLayout', layout: 'grid' });
  assert.deepStrictEqual(s.chrome.value.rail, { available: true, open: true, width: 160, columns: 3, layout: 'grid' });
  run({ type: 'nextInFolder', direction: -1 });
  assert.deepStrictEqual(host.sentOf('neighbour').pop(), { type: 'neighbour', direction: -1, auto: false });
  run({ type: 'toggleFullscreen' });
  assert.strictEqual(s.chrome.value.fullscreen, false);
  assert.deepStrictEqual(host.sentOf('fullscreen').pop(), { type: 'fullscreen' });
  host.emit({ type: 'fullscreen', active: true });
  assert.strictEqual(s.chrome.value.fullscreen, true);
  host.emit({ type: 'fullscreen', active: false });
  assert.strictEqual(s.chrome.value.fullscreen, false);
  run({ type: 'setTranscodeMode', mode: 'always' }, { type: 'setupFfmpeg' }, { type: 'copyText', text: 'x' });
  assert.deepStrictEqual(host.sentOf('transcodePref').pop(), { type: 'transcodePref', mode: 'always' });
  assert.strictEqual(host.sentOf('setupFfmpeg').length, 1);
  assert.strictEqual(s.chrome.value.transcode, 'always');
});

// ---- capabilities ------------------------------------------------------------------------------------------------

test('a web-like host hides and blocks what it cannot do', () => {
  const { s, host, run } = setup({ capabilities: WEB, facets: false });
  const a = s.chrome.value.available;
  assert.deepStrictEqual(
    [a.folderRail, a.nextInFolder, a.setupFfmpeg, a.transcode, a.fullscreen, a.subtitles, a.inspector, a.copy],
    [false, false, false, false, false, false, false, true],
  );
  host.clear();
  run(
    { type: 'toggleRail' }, { type: 'setRailWidth', width: 300 }, { type: 'nextInFolder', direction: 1 },
    { type: 'setOnEnd', mode: 'next' }, { type: 'toggleFullscreen' }, { type: 'setTranscodeMode', mode: 'always' },
    { type: 'setupFfmpeg' }, { type: 'openPanel', panel: 'tracks' }, { type: 'openPanel', panel: 'inspect' },
  );
  assert.deepStrictEqual(host.sent, []);
  assert.strictEqual(s.chrome.value.rail.open, false);
  assert.strictEqual(s.chrome.value.rail.width, 240);
  assert.strictEqual(s.transport.value.onEnd, 'off');
  assert.strictEqual(s.chrome.value.fullscreen, false);
  assert.strictEqual(s.chrome.value.transcode, 'auto');
  assert.strictEqual(s.chrome.value.panel, null);
  assert.strictEqual(s.capabilities.folderRail, false);
  assert.throws(() => { s.capabilities.folderRail = true; }, TypeError);
});

test('desktop capabilities with an engine lacking transcode keep the transcode action hidden', () => {
  const { s } = setup({ facets: false });
  assert.strictEqual(s.chrome.value.available.transcode, false);
  assert.strictEqual(s.chrome.value.available.folderRail, true);
});

// ---- Compare chrome and partial clips (ADR 0005) ---------------------------------------------------------------------

const ids = (s) => s.layout.value.tiles.map((t) => t.clipId);
const statsOf = (s) => s.layout.value.tiles.filter((t) => t.statsOpen).map((t) => t.clipId);
const confirmOf = (s) => (s.layout.value.tiles.find((t) => t.removeConfirm) || { clipId: null }).clipId;

test('Spotlight: the dock side and main tile size, clamped, kept across layouts', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  assert.deepStrictEqual([s.layout.value.dock, s.layout.value.heroRatio], ['top', Session.HERO_DEFAULT]);
  run({ type: 'setDock', dock: 'left' }, { type: 'setDock', dock: 'middle' });
  assert.strictEqual(s.layout.value.dock, 'left', 'an unknown edge is ignored');
  for (const [ratio, want] of [[0.5, 0.5], [0.95, Session.HERO_MAX], [0.01, Session.HERO_MIN], [NaN, Session.HERO_MIN]]) {
    run({ type: 'setHeroRatio', ratio });
    assert.strictEqual(s.layout.value.heroRatio, want, `ratio ${ratio}`);
  }
  run({ type: 'toggleEnlarge', clipId: 'b' }, { type: 'setLayout', layout: 'grid' }, { type: 'leaveCompare' });
  assert.deepStrictEqual([s.layout.value.dock, s.layout.value.heroRatio], ['left', Session.HERO_MIN]);
});

test('Spotlight: a drag of the main tile size never reaches the engine', () => {
  const { engine, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'toggleEnlarge', clipId: 'a' }, { type: 'play' });
  engine.clear();
  for (const ratio of [0.3, 0.5, 0.8]) run({ type: 'setHeroRatio', ratio });
  run({ type: 'setDock', dock: 'right' });
  assert.deepStrictEqual(engine.callsOf('setPlayback'), []);
});

test('offsets: frames <-> ms keeps the moment and is lossless at 23.976 / 29.97', () => {
  for (const fps of [23.976, 29.97, 25, 50]) {
    const { s, engine, run } = setup({ clips: [clip('a'), clip('b', { fps })] });
    run({ type: 'setOffset', clipId: 'b', offset: { unit: 'frames', value: 3 } });
    engine.clear();
    run({ type: 'setOffsetUnit', clipId: 'b', unit: 'ms' });
    const ms = s.layout.value.tiles[1].offset;
    assert.strictEqual(ms.unit, 'ms');
    assert.strictEqual(ms.value, Math.round((3 / fps) * 1e6) / 1000, `${fps} fps in ms`);
    run({ type: 'setOffsetUnit', clipId: 'b', unit: 'frames' });
    assert.deepStrictEqual(s.layout.value.tiles[1].offset, { unit: 'frames', value: 3 }, `${fps} fps round trip`);
    assert.deepStrictEqual(engine.callsOf('showFrame'), [], 'the same moment: nothing to redraw');
  }
});

test('offsets: the unit switch of a tile with no known rate uses the clock rate; a single video has none', () => {
  const { s, run } = setup({ clips: [clip('a', { fps: 50, frames: 500 })] });
  run({ type: 'setOffsetUnit', clipId: 'a', unit: 'ms' });
  assert.deepStrictEqual(s.layout.value.tiles[0].offset, { unit: 'frames', value: 0 }, 'a single video is in step');
  run({ type: 'addClip', clip: { id: 'raw' } });
  run({ type: 'setOffset', clipId: 'raw', offset: { unit: 'frames', value: 5 } });
  run({ type: 'setOffsetUnit', clipId: 'raw', unit: 'ms' });
  assert.deepStrictEqual(s.layout.value.tiles[1].offset, { unit: 'ms', value: 100 });
});

test('Split toggle: two videos only, back to Grid, drops Spotlight and an armed remove', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  run({ type: 'toggleSplit' });
  assert.strictEqual(s.layout.value.layout, 'grid', 'three videos cannot split');
  run({ type: 'removeClip', clipId: 'c' }, { type: 'toggleEnlarge', clipId: 'b' }, { type: 'setRemoveConfirm', clipId: 'a' });
  run({ type: 'toggleSplit' });
  assert.deepStrictEqual([s.layout.value.layout, s.layout.value.spotlightId, confirmOf(s)], ['split', null, null]);
  run({ type: 'toggleSplit' });
  assert.strictEqual(s.layout.value.layout, 'grid');
});

test('tile details cards: per tile, follow the clip, gone with it', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  run({ type: 'toggleTileStats', clipId: 'b' }, { type: 'toggleTileStats', clipId: 'c' }, { type: 'toggleTileStats', clipId: 'x' });
  assert.deepStrictEqual(statsOf(s), ['b', 'c']);
  run({ type: 'moveTile', from: 2, to: 0 });
  assert.deepStrictEqual(statsOf(s), ['c', 'b'], 'the card stays on its video');
  run({ type: 'toggleTileStats', clipId: 'b' });
  assert.deepStrictEqual(statsOf(s), ['c']);
  run({ type: 'replaceClip', oldId: 'c', clip: clip('z') });
  assert.deepStrictEqual(statsOf(s), [], 'a new video in the slot starts closed');
  run({ type: 'toggleTileStats', clipId: 'a' }, { type: 'removeClip', clipId: 'a' });
  assert.deepStrictEqual(statsOf(s), []);
  run({ type: 'toggleTileStats', clipId: 'b' }, { type: 'leaveCompare' });
  assert.deepStrictEqual(statsOf(s), [], 'leaving Compare closes every card');
});

test('remove confirm: one tile at a time, disarmed by layout changes and by removing', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  run({ type: 'setRemoveConfirm', clipId: 'a' }, { type: 'setRemoveConfirm', clipId: 'b' });
  assert.strictEqual(confirmOf(s), 'b');
  run({ type: 'setRemoveConfirm', clipId: 'nope' });
  assert.strictEqual(confirmOf(s), null, 'an unknown tile disarms');
  run({ type: 'setRemoveConfirm', clipId: 'c' }, { type: 'toggleEnlarge', clipId: 'a' });
  assert.strictEqual(confirmOf(s), null, 'entering Spotlight disarms');
  run({ type: 'setRemoveConfirm', clipId: 'c' }, { type: 'toggleEnlarge', clipId: 'b' });
  assert.strictEqual(confirmOf(s), 'c', 'promoting a strip tile keeps it');
  run({ type: 'toggleEnlarge', clipId: 'b' });
  assert.strictEqual(confirmOf(s), null, 'collapsing Spotlight disarms');
  run({ type: 'setRemoveConfirm', clipId: 'c' }, { type: 'setLayout', layout: 'spotlight' });
  assert.strictEqual(confirmOf(s), null);
  run({ type: 'setRemoveConfirm', clipId: 'c' }, { type: 'replaceClip', oldId: 'c', clip: clip('z') });
  assert.strictEqual(confirmOf(s), null, 'replacing the armed tile disarms');
  run({ type: 'setRemoveConfirm', clipId: 'z' }, { type: 'removeClip', clipId: 'a' });
  assert.strictEqual(confirmOf(s), null);
  run({ type: 'setRemoveConfirm', clipId: 'z' }, { type: 'setRemoveConfirm', clipId: null });
  assert.strictEqual(confirmOf(s), null);
});

test('sync mode: Compare only, off again in the single player', () => {
  const { s, run } = setup();
  run({ type: 'toggleSyncMode' });
  assert.strictEqual(s.layout.value.syncMode, false);
  run({ type: 'addClip', clip: clip('b') }, { type: 'toggleSyncMode' });
  assert.strictEqual(s.layout.value.syncMode, true);
  run({ type: 'removeClip', clipId: 'b' });
  assert.strictEqual(s.layout.value.syncMode, false);
  run({ type: 'addClip', clip: clip('b') });
  assert.strictEqual(s.layout.value.syncMode, false, 'not remembered across the single player');
});

test('partial clips: an id alone plays as unknown until the decoder reports it', () => {
  const { s, engine, host } = setup({ clips: [] });
  host.emit({ type: 'openVideo', clip: { id: 'v' }, compare: false });
  assert.deepStrictEqual(engine.clips().map((c) => [c.id, c.name, c.fps, c.frames]), [['v', 'v', 0, 0]]);
  assert.deepStrictEqual([s.transport.value.maxFrame, s.transport.value.fps, s.transport.value.duration], [0, 30, 0], 'unknown rate: FALLBACK_FPS');
  s.handlePlaybackEvent({ type: 'clipInfo', clip: { id: 'v', fps: 25, duration: 10, width: 640, height: 360 } });
  const t = s.transport.value;
  assert.deepStrictEqual([t.maxFrame, t.fps, t.duration], [249, 25, 10]);
  s.handlePlaybackEvent({ type: 'clipInfo', clip: { id: 'v', codec: 'vp8', fps: 0 } });
  assert.deepStrictEqual([s.transport.value.fps, s.transport.value.maxFrame], [25, 249], 'unknown fields keep what was known');
  assert.strictEqual(s.layout.value.tiles[0].name, 'v');
});

test('partial clips: real metadata arriving later keeps the user\'s Compare state', () => {
  const { s, run } = setup({ clips: [clip('a')] });
  run({ type: 'addClip', clip: { id: 'b', name: 'b.mkv' } });
  run(
    { type: 'nudgeOffset', clipId: 'b', direction: 1 }, { type: 'toggleEnlarge', clipId: 'b' },
    { type: 'toggleTileStats', clipId: 'b' }, { type: 'toggleSyncMode' }, { type: 'setSound', clipId: 'b' },
    { type: 'setDock', dock: 'right' },
  );
  const before = s.layout.value;
  s.handlePlaybackEvent({ type: 'clipInfo', clip: clip('b', { name: '', fps: 30, frames: 300 }) });
  const after = s.layout.value;
  for (const k of ['layout', 'spotlightId', 'soundId', 'clockId', 'syncMode', 'dock']) assert.deepStrictEqual(after[k], before[k], k);
  assert.deepStrictEqual(after.tiles.map((x) => [x.clipId, x.name, x.offset, x.statsOpen]),
    before.tiles.map((x) => [x.clipId, x.name, x.offset, x.statsOpen]));
});

test('partial clips: a frame rate learnt late keeps the position\'s moment', () => {
  const { s, host, run } = setup({ clips: [] });
  host.emit({ type: 'openVideo', clip: { id: 'v', duration: 20 }, compare: false });
  s.handlePlaybackEvent({ type: 'clipInfo', clip: { id: 'v', fps: 24 } });
  run({ type: 'seekTime', seconds: 4 });
  s.handlePlaybackEvent({ type: 'clipInfo', clip: { id: 'v', fps: 48 } });
  assert.deepStrictEqual([s.transport.value.frame, s.transport.value.time], [192, 4]);
});

test('host: reorders tell the host the new order; a no-op tells nothing', () => {
  const { host, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  host.clear();
  run({ type: 'moveTile', from: 0, to: 0 }, { type: 'moveTile', from: 0, to: 9 }, { type: 'swapSides' });
  assert.deepStrictEqual(host.sentOf('tileOrder'), []);
  run({ type: 'moveTile', from: 2, to: 0 });
  assert.deepStrictEqual(host.sentOf('tileOrder'), [{ type: 'tileOrder', order: ['c', 'a', 'b'], current: 'a' }]);
  run({ type: 'removeClip', clipId: 'c' }, { type: 'swapSides' });
  assert.deepStrictEqual(host.sentOf('tileOrder').pop(), { type: 'tileOrder', order: ['b', 'a'], current: 'a' });
});

test('host: Replace video asks for a pick for that slot, excluding what is shown', () => {
  const { host, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'pickReplacement', clipId: 'nope' });
  assert.deepStrictEqual(host.sentOf('replaceVideo'), []);
  run({ type: 'pickReplacement', clipId: 'b' });
  assert.deepStrictEqual(host.sentOf('replaceVideo'), [{ type: 'replaceVideo', oldId: 'b', exclude: ['a', 'b'] }]);
});

test('host: leaving Compare tells where the kept video goes on', () => {
  const { host, run } = setup({ clips: [clip('a'), clip('b', { fps: 50, frames: 500 })] });
  run({ type: 'seekFrame', frame: 60 }, { type: 'leaveCompare', keepId: 'b' });
  assert.deepStrictEqual(host.sentOf('leaveCompare').pop(), { type: 'leaveCompare', keepId: 'b', t: 2.4 });
});

// A walk of Compare actions through SessionController ends in the expected arrangement.
test('Compare walk: reorder, spotlight, offsets, replace, remove, split and swap end consistently', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  run(
    { type: 'moveTile', from: 0, to: 2 },
    { type: 'toggleEnlarge', clipId: 'c' },
    { type: 'setDock', dock: 'left' },
    { type: 'setHeroRatio', ratio: 0.97 },
    { type: 'setRemoveConfirm', clipId: 'b' },
    { type: 'toggleEnlarge', clipId: 'a' },
    { type: 'toggleTileStats', clipId: 'b' },
    { type: 'toggleTileStats', clipId: 'a' },
    { type: 'toggleSyncMode' },
    { type: 'nudgeOffset', clipId: 'b', direction: 1 },
    { type: 'setOffsetUnit', clipId: 'b', unit: 'ms' },
    { type: 'nudgeOffset', clipId: 'b', direction: -1 },
    { type: 'setClock', clipId: 'c' },
    { type: 'setSound', clipId: 'b' },
    { type: 'replaceClip', oldId: 'a', clip: clip('z') },
    { type: 'removeClip', clipId: 'c' },
    { type: 'toggleSplit' },
    { type: 'setSplit', ratio: 0.3 },
    { type: 'swapSides' },
    { type: 'setRemoveConfirm', clipId: 'z' },
    { type: 'setLayout', layout: 'grid' },
  );
  const l = s.layout.value;
  assert.deepStrictEqual(ids(s), ['z', 'b']);
  assert.deepStrictEqual(
    {
      layout: l.layout, spotlightId: l.spotlightId, clockId: l.clockId, soundId: l.soundId,
      offsets: l.tiles.map((x) => x.offset), split: l.split, dock: l.dock, heroRatio: l.heroRatio,
      statsOpen: statsOf(s), removeConfirm: confirmOf(s), syncMode: l.syncMode,
    },
    {
      layout: 'grid', spotlightId: null, clockId: 'b', soundId: 'b',
      offsets: [{ unit: 'frames', value: 0 }, { unit: 'ms', value: 30 }],
      split: 0.3, dock: 'left', heroRatio: 0.9, statsOpen: ['b'], removeConfirm: null, syncMode: true,
    },
  );
});

// ---- lifecycle ---------------------------------------------------------------------------------------------------

const TAB = Object.freeze({
  clips: [clip('a'), clip('b', { fps: 50, frames: 500 })], capture: true, maxVideos: 8,
  offsets: { b: { unit: 'ms', value: 120 } }, statsOpen: ['b'], clockId: 'b', soundId: 'b', layout: 'spotlight',
  spotlightId: 'b', dock: 'left', heroRatio: 0.6, split: 0.5, syncMode: true, removeConfirmId: null,
  prefs: { rate: 1.5, onEnd: 'loop' }, clock: { fps: 50, frames: 500 }, frame: 200, playing: true,
  viewport: { size: { w: 640, h: 360 }, dpr: 1 }, picture: { mode: 'fit', zoom: 2, cx: 0.4, cy: 0.5 },
});

test('tabs: a tab is taken over in one step: one plan, one tiles message naming its clock, no toast', () => {
  const { s, engine, host } = setup();
  engine.clear();
  host.clear();
  s.adoptTab(TAB);
  const L = s.layout.value;
  assert.deepStrictEqual([L.mode, L.layout, L.clockId, L.soundId, L.spotlightId, L.dock, L.heroRatio, L.split, L.syncMode],
    ['compare', 'spotlight', 'b', 'b', 'b', 'left', 0.6, 0.5, true]);
  assert.deepStrictEqual(L.tiles.map((t) => [t.clipId, t.offset.unit, t.offset.value, t.statsOpen]),
    [['a', 'frames', 0, false], ['b', 'ms', 120, true]]);
  assert.deepStrictEqual([L.picture.zoom, L.picture.cx], [2, 0.4]);
  const T = s.transport.value;
  assert.deepStrictEqual([T.clockId, T.frame, T.playing, T.rate, T.onEnd, T.maxFrame], ['b', 200, true, 1.5, 'loop', 499]);
  assert.strictEqual(s.chrome.value.capture, true);
  assert.strictEqual(s.chrome.value.toast, null);
  const plans = engine.callsOf('setPlayback').map(([p]) => p);
  assert.strictEqual(plans.length, 1, `one plan: ${JSON.stringify(plans)}`);
  assert.deepStrictEqual([plans[0].clockId, plans[0].frame, plans[0].playing], ['b', 200, true]);
  assert.deepStrictEqual(host.sentOf('tiles'), [{ type: 'tiles', tiles: ['a', 'b'], current: 'b' }]);
});

test('tabs: the next tab starts clean: no A–B marks, no end, its own frame and view', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'seekFrame', frame: 20 }, { type: 'setAbMark', end: 'a' }, { type: 'seekFrame', frame: 40 },
    { type: 'setAbMark', end: 'b' }, { type: 'setLayout', layout: 'split' }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: false, reason: 'stopped' });
  s.adoptTab({ ...TAB, clips: [clip('a')], clockId: 'a', soundId: 'a', spotlightId: null, offsets: {}, statsOpen: [],
    layout: 'grid', clock: null, frame: 7, playing: false, picture: { mode: 'fill', zoom: 1, cx: 0.5, cy: 0.5 } });
  const T = s.transport.value;
  assert.deepStrictEqual([T.ab.a, T.ab.b, T.end, T.frame, T.playing], [null, null, null, 7, false]);
  assert.deepStrictEqual([s.layout.value.mode, s.layout.value.layout, s.layout.value.picture.mode], ['single', 'grid', 'fill']);
});

test('dispose: unsubscribes from the host, stops timers and ignores later input', () => {
  const { s, engine, host, clock, run } = setup();
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] });
  run({ type: 'toggleLoop' });
  s.dispose();
  assert.strictEqual(host.listeners.size, 0);
  assert.strictEqual(clock.pending(), 0);
  const before = { transport: s.transport.value, layout: s.layout.value, chrome: s.chrome.value };
  host.clear(); engine.clear();
  host.emit({ type: 'openVideo', clip: clip('b'), compare: true });
  run({ type: 'play' }, { type: 'pickVideo' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 10 });
  s.handleHostEvent({ type: 'toast', text: 'late' });
  assert.deepStrictEqual({ transport: s.transport.value, layout: s.layout.value, chrome: s.chrome.value }, before);
  assert.deepStrictEqual(host.sent, []);
  assert.deepStrictEqual(engine.calls, []);
  s.dispose();
});

// ---- review regressions ------------------------------------------------------------------------------------------

test('bundles: the page entry reuses the signals runtime the session bundle registered', () => {
  const ctx = vm.createContext({});
  const key = Symbol.for('vpe.preact-signals-core@1');
  const load = (f) => vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dist', f), 'utf8'), ctx, { filename: f });
  load('session-core.js');
  const runtime = vm.runInContext('globalThis', ctx)[key];
  assert.strictEqual(typeof runtime?.effect, 'function', 'the session registers its runtime');
  load('page-entry.js');
  assert.strictEqual(vm.runInContext('globalThis', ctx)[key], runtime, 'the page bundle takes it, not a copy of its own');
  assert.ok(fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dist', 'page-entry.js'), 'utf8').includes('vpe.preact-signals-core@1'));
});

test('bundles: the session bundle works alone', () => {
  const ctx = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dist', 'session-core.js'), 'utf8'), ctx);
  ctx.deps = { engine: new FakeMediaEngine(), host: new FakePlatformHost(), scheduler: createVirtualClock() };
  assert.strictEqual(vm.runInContext('new VpeSession.SessionController(deps).transport.value.rate', ctx), 1);
});

test('A-B: switching to a clock at another frame rate keeps the marks at their moments', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('b', { fps: 50, frames: 500 })] });
  run({ type: 'seekFrame', frame: 50 }, { type: 'toggleAbMark', end: 'a' });
  run({ type: 'seekFrame', frame: 100 }, { type: 'toggleAbMark', end: 'b' }, { type: 'setClock', clipId: 'b' });
  const ab = s.transport.value.ab;
  assert.deepStrictEqual([ab.a.frame, ab.a.time, ab.b.frame, ab.b.time], [100, 2, 200, 4]);
  run({ type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'b', frame: 150 });
  assert.strictEqual(s.transport.value.frame, 150, 'no wrap at the old B frame');
  s.handlePlaybackEvent({ type: 'frame', clipId: 'b', frame: 200 });
  assert.strictEqual(s.transport.value.frame, 100, 'wraps at B, back to A');
});

test('A-B: a shorter clock pulls the marks inside it', () => {
  const { s, run } = setup({ clips: [clip('a'), clip('short', { frames: 75, duration: 3 })] });
  run({ type: 'seekFrame', frame: 50 }, { type: 'toggleAbMark', end: 'a' });
  run({ type: 'seekFrame', frame: 100 }, { type: 'toggleAbMark', end: 'b' }, { type: 'setClock', clipId: 'short' });
  const ab = s.transport.value.ab;
  assert.deepStrictEqual([ab.a.frame, ab.b.frame, ab.b.time], [50, 74, 74 / 25]);
  run({ type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'short', frame: 74 });
  assert.strictEqual(s.transport.value.frame, 50, 'B is reachable');
});

/** An engine that reports the plan's frame back at once, as a decoder with the frame cached may. */
class EchoEngine extends FakeMediaEngine {
  setPlayback(plan) {
    super.setPlayback(plan);
    if (this.session && plan.playing && plan.clockId) {
      if (this.callsOf('setPlayback').length > 50) throw new Error('runaway setPlayback');
      this.session.handlePlaybackEvent({ type: 'frame', clipId: plan.clockId, frame: plan.frame });
    }
  }
}

test('A-B: a range with nothing between its ends never loops (no runaway with an echoing engine)', () => {
  const engine = new EchoEngine();
  const host = new FakePlatformHost();
  const s = new SessionController({ engine, host, scheduler: createVirtualClock() });
  engine.session = s;
  host.emit({ type: 'sessionState', clips: [clip('a')], order: ['a'], capture: false, maxVideos: 8 });
  s.execute({ type: 'seekFrame', frame: 100 });
  s.execute({ type: 'setAbMark', end: 'a' });
  s.execute({ type: 'setAbMark', end: 'b' });
  assert.strictEqual(s.transport.value.ab.isRange, true, 'still a one-frame export range');
  s.execute({ type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 100 });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 101 });
  assert.strictEqual(s.transport.value.frame, 101, 'plays on past the empty range');
  assert.ok(engine.callsOf('setPlayback').length < 10);

  s.execute({ type: 'clearAb' });
  s.execute({ type: 'seekFrame', frame: 0 });
  s.execute({ type: 'setAbMark', end: 'b' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 0 });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 5 });
  assert.strictEqual(s.transport.value.frame, 5, 'B alone on frame 0 does not loop');
  assert.strictEqual(engine.last('setPlayback')[0].loop, false);
  s.execute({ type: 'setOnEnd', mode: 'loop' });
  assert.strictEqual(engine.last('setPlayback')[0].loop, true, 'Loop is not overridden by an empty range');
});

test('A-B: A on the last frame does not restart the end over and over', () => {
  const { s, run } = setup();
  run({ type: 'seekFrame', frame: 249 }, { type: 'setAbMark', end: 'a' }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(s.transport.value.playing, false);
});

test('dispose during playback stops the engine and closes every clip; a second dispose does nothing', () => {
  const { s, engine, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'play' });
  engine.clear();
  s.dispose();
  assert.strictEqual(engine.last('setPlayback')[0].playing, false);
  assert.strictEqual(engine.open.size, 0);
  assert.deepStrictEqual(engine.callsOf('closeClip').map((c) => c[0]).sort(), ['a', 'b']);
  engine.clear();
  s.dispose();
  assert.deepStrictEqual(engine.calls, []);
});

test('host: the session order decides the tiles and the clock', () => {
  const { s, host } = setup({ clips: [] });
  host.emit({ type: 'sessionState', clips: [clip('a'), clip('b')], order: ['b', 'a'], capture: false, maxVideos: 8 });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['b', 'a']);
  assert.strictEqual(s.transport.value.clockId, 'b');
  host.emit({ type: 'sessionState', clips: [clip('a'), clip('b'), clip('c')], order: ['c', 'a', 'b'], capture: false, maxVideos: 2 });
  assert.deepStrictEqual(s.layout.value.tiles.map((t) => t.clipId), ['c', 'a'], 'order first, then the cap');
});

test('host: a picture preference change applies live; other preferences keep the zoom', () => {
  const { s, host, run } = setup();
  run({ type: 'setViewport', size: { w: 1000, h: 800 } });
  host.emit({ type: 'prefs', prefs: { picture: 'fill' } });
  assert.strictEqual(s.layout.value.picture.mode, 'fill');
  assert.strictEqual(Object.values(host.stored)[0].picture, 'fill');
  run({ type: 'zoomBy', factor: 2 });
  host.emit({ type: 'prefs', prefs: { rate: 2 } });
  host.emit({ type: 'prefs', prefs: { picture: 'fill' } });
  assert.strictEqual(s.layout.value.picture.zoom, 2);
  assert.strictEqual(s.transport.value.rate, 2);
});

test('loading: a tile removed before or after the delay never shows or keeps a spinner', () => {
  const { s, host, clock, run } = setup({ clips: [clip('a'), clip('b'), clip('c')] });
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['b'] });
  run({ type: 'removeClip', clipId: 'b' });
  clock.advance(LOADING_DELAY_MS * 2);
  assert.deepStrictEqual(s.transport.value.loading, [], 'removed before the delay');
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['c'] });
  clock.advance(LOADING_DELAY_MS);
  assert.deepStrictEqual(s.transport.value.loading, ['c']);
  host.emit({ type: 'removeVideo', clipId: 'c' });
  assert.deepStrictEqual(s.transport.value.loading, [], 'removed after the delay');
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] });
  clock.advance(LOADING_DELAY_MS);
  host.emit({ type: 'replaceTile', oldId: 'a', clip: clip('a'), autoPlay: false });
  assert.deepStrictEqual(s.transport.value.loading, [], 'a reload ends the old wait');
  s.execute({ type: 'dismissToast' });
  assert.strictEqual(clock.pending(), 0, 'no spinner timer left');
});

test('snapshots and retained inputs cannot change session state', () => {
  const { s, host, run } = setup({ clips: [] });
  const a = clip('a');
  const b = clip('b');
  host.emit({ type: 'sessionState', clips: [a, b], order: ['a', 'b'], capture: false, maxVideos: 8 });
  const offset = { unit: 'frames', value: 3 };
  run({ type: 'setOffset', clipId: 'b', offset }, { type: 'seekFrame', frame: 10 }, { type: 'toggleAbMark', end: 'a' });
  const notice = { id: 'n', priority: 'info', text: 'hello', actions: [{ id: 'go', label: 'Go' }], dismissible: true };
  host.emit({ type: 'notice', notice });

  a.frames = 1; a.name = 'hacked';
  offset.value = 99;
  notice.text = 'changed'; notice.actions[0].label = 'changed'; notice.actions.push({ id: 'x', label: 'x' });
  assert.strictEqual(s.transport.value.maxFrame, 249);
  assert.strictEqual(s.layout.value.tiles[0].name, 'a.mp4');
  assert.strictEqual(s.layout.value.tiles[1].offset.value, 3);
  assert.deepStrictEqual(s.chrome.value.notices[0].actions, [{ id: 'go', label: 'Go' }]);
  assert.strictEqual(s.chrome.value.notices[0].text, 'hello');

  const t = s.transport.value;
  const l = s.layout.value;
  const c = s.chrome.value;
  assert.throws(() => { t.ab.a.frame = 0; }, TypeError);
  assert.throws(() => { l.tiles[0].offset.value = 5; }, TypeError);
  assert.throws(() => { l.tiles.push({}); }, TypeError);
  assert.throws(() => { c.notices[0].actions[0].label = 'x'; }, TypeError);
  assert.throws(() => { c.rail.width = 1; }, TypeError);
  assert.throws(() => { l.picture.zoom = 9; }, TypeError);
  assert.strictEqual(s.transport.value.ab.a.frame, 10);
});

test('malformed clip metadata never poisons the clock; corrected metadata takes over', () => {
  const { s, run } = setup({ clips: [clip('bad', { frames: NaN, fps: -1, duration: Infinity, width: NaN, height: -5 })] });
  run({ type: 'seekFrame', frame: 10 }, { type: 'skip', seconds: 1 }, { type: 'setViewport', size: { w: 800, h: 450 } });
  run({ type: 'zoomBy', factor: 2 }, { type: 'toggleAbMark', end: 'a' });
  const t = s.transport.value;
  for (const k of ['frame', 'maxFrame', 'fps', 'time', 'duration']) assert.ok(Number.isFinite(t[k]), `${k} ${t[k]}`);
  assert.strictEqual(t.frame, 0);
  assert.ok(Number.isFinite(s.layout.value.picture.zoom));
  s.handlePlaybackEvent({ type: 'clipInfo', clip: clip('bad', { frames: 100.7, fps: 25, duration: 4 }) });
  run({ type: 'seekFrame', frame: 500 });
  assert.strictEqual(s.transport.value.maxFrame, 99, 'a fractional count is whole frames');
  assert.strictEqual(s.transport.value.frame, 99);
  s.handlePlaybackEvent({ type: 'clipInfo', clip: clip('bad', { frames: 0, fps: 25, duration: 4 }) });
  assert.strictEqual(s.transport.value.maxFrame, 99, 'an unknown count comes from the duration');
});

test('picture: 100 % follows the display scale', () => {
  const { s, run } = setup();
  // 1920 video px at DPR 2 is 960 CSS px: it fits a 1000 px area, so it cannot be dragged sideways.
  run({ type: 'setPicture', mode: 'actual' }, { type: 'setViewport', size: { w: 1000, h: 800 }, dpr: 2 });
  run({ type: 'panBy', dx: -300, dy: 0 });
  assert.strictEqual(s.layout.value.picture.cx, 0.5);
  run({ type: 'setViewport', size: { w: 1000, h: 800 }, dpr: 1 }, { type: 'panBy', dx: -300, dy: 0 });
  assert.ok(Math.abs(s.layout.value.picture.cx - (0.5 + 300 / 1920)) < 1e-9, `cx ${s.layout.value.picture.cx}`);
  run({ type: 'setViewport', size: { w: 1000, h: 800 }, dpr: 2 });
  assert.strictEqual(s.layout.value.picture.cx, 0.5, 'back to fitting: centred again');
});

test('cosmetic changes while playing send no playback commands; seeks carry a new seekId', () => {
  const { engine, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'setLayout', layout: 'split' }, { type: 'play' });
  const id = engine.last('setPlayback')[0].seekId;
  engine.clear();
  for (const ratio of [0.1, 0.3, 0.5, 0.7, 0.9]) run({ type: 'setSplit', ratio });
  run(
    { type: 'setRailWidth', width: 300 }, { type: 'togglePanel', panel: 'speed' }, { type: 'toggleShortcuts' },
    { type: 'setViewport', size: { w: 640, h: 360 } }, { type: 'zoomBy', factor: 2 }, { type: 'setVolume', volume: 0.5 },
  );
  assert.deepStrictEqual(engine.callsOf('setPlayback'), []);
  run({ type: 'seekFrame', frame: 30 });
  const plans = engine.callsOf('setPlayback');
  assert.strictEqual(plans.length, 1);
  assert.deepStrictEqual([plans[0][0].seekId > id, plans[0][0].frame], [true, 30]);
  run({ type: 'setRate', rate: 2 });
  assert.strictEqual(engine.last('setPlayback')[0].seekId, plans[0][0].seekId, 'a speed change is not a seek');
});

test('dispose: a throwing cleanup stops none of the later ones; the first error is rethrown', () => {
  const { s, engine, host } = setup();
  const subscribe = host.subscribe.bind(host);
  host.subscribe = (l) => { subscribe(l); return () => { throw new Error('unsubscribe failed'); }; };
  const s2 = new SessionController({ engine, host, scheduler: createVirtualClock() });
  host.emit({ type: 'sessionState', clips: [clip('a')], order: ['a'], capture: false, maxVideos: 8 });
  s.dispose();
  engine.calls.length = 0;
  assert.throws(() => s2.dispose(), /unsubscribe failed/);
  assert.strictEqual((engine.last('setPlayback') || [])[0]?.playing, false, 'playback stops');
  assert.deepStrictEqual(engine.callsOf('closeClip'), [['a']], 'the clip is closed');
});

test('the bundle exposes the session facade, VS Code and web adapters and subtitle APIs', () => {
  assert.deepStrictEqual(Object.keys(Session).sort(), [
    'DROPPED', 'HERO_DEFAULT', 'HERO_MAX', 'HERO_MIN', 'Lifetime', 'LOADING_DELAY_MS', 'MAX_VIDEOS_LIMIT', 'PageMediaEngineAdapter', 'PageSession',
    'RATE_MAX', 'RATE_MIN', 'RATE_PRESETS', 'SessionController', 'RESUME_AUTOPLAY_WAIT_MS', 'StartTarget', 'TOAST_MS', 'VSCODE_DESKTOP', 'VsCodeHostAdapter',
    'VsCodePagePlatform', 'VsCodeWebviewPort', 'decideEnd', 'pageAudioOf', 'pageSchedulerOf', 'sharedPrefsOf', 'savedOf', 'WebPagePlatform', 'WEB_BROWSER',
    'FolderRail', 'FolderRailWire', 'folderRailEventOf', 'PLATFORM_WIRE_TYPES', 'platformWireOf',
    'SESSION_MESSAGE_TYPES', 'IGNORED_HOST_TYPES', 'TILE_MESSAGE_TYPES', 'routeHostMessage', 'tileMessageOf',
    'PAGE_ROOT_TYPES', 'isPageRootType', 'pageRootMessageOf', 'applyTileMessage', 'movesTo',
    'fmtDuration', 'fmtSize', 'fmtModified', 'colText', 'filterEntries',
    'posText', 'capsuleShown', 'clampWidth', 'hoverLines',
    'SubtitleSession', 'SubtitleSettings', 'TrackCatalog', 'CueIndex', 'BitmapCueIndex', 'bitmapRgba', 'bitmapBox',
    'parse', 'parseSrt', 'parseVtt', 'parseAss', 'parseTime', 'decode', 'detectFormat', 'embeddedCue', 'cueText',
    'languageName', 'matchesUiLanguage', 'streamLabel', 'channelLabel', 'subtitleSizeOf', 'subtitleBackgroundOf',
    'SUB_DELAY_STEP_MS', 'SUB_SIZE_DEFAULT', 'SUB_SIZE_MAX', 'SUB_SIZE_MIN', 'SUB_SIZE_STEP',
    'NoticeCenter', 'NOTICE_PRIORITY', 'slowNotice', 'reducedResNotice', 'clipRefusalNotice',
    'captureAbMark', 'compareClipRanges', 'BrowserImageClipboard', 'formatClock',
    'languageBadge', 'PolledValue', 'TranscodePort', 'TrackPort', 'ToolListPort', 'QuickActionListPort',
    'InspectionStatePort', 'MediaInfoPort', 'QualityPort', 'SourcePort', 'LiveTranscode', 'PlayerViewPorts', 'inspectToolRows',
  ].sort());
  assert.ok(Object.isFrozen(Session.RATE_PRESETS));
  assert.ok(Object.isFrozen(Session.VSCODE_DESKTOP));
  assert.deepStrictEqual([Session.RATE_MIN, Session.RATE_MAX], [0.25, 4]);
});

test('reloading the same session notifies the engine of the frame-0 discontinuity', () => {
  const { s, engine, host, run } = setup({ clips: [clip('a')] });
  run({ type: 'seekFrame', frame: 12 });
  const beforeId = engine.last('setPlayback')[0].seekId;
  engine.clear();
  host.emit({ type: 'sessionState', clips: [clip('a')], order: ['a'], capture: false, maxVideos: 8 });
  assert.strictEqual(s.transport.value.frame, 0);
  const plans = engine.callsOf('setPlayback');
  assert.strictEqual(plans.length, 1);
  assert.strictEqual(plans[0][0].frame, 0);
  assert.ok(plans[0][0].seekId > beforeId);
});

test('replaceClip with the same id clears a pending loading spinner', () => {
  const { s, clock, run } = setup({ clips: [clip('a')] });
  s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] });
  run({ type: 'replaceClip', oldId: 'a', clip: clip('a', { frames: 120 }) });
  clock.advance(Session.LOADING_DELAY_MS + 50);
  assert.deepStrictEqual(s.transport.value.loading, []);
});

test('overflowing derived clip metadata never produces Infinity', () => {
  const { s } = setup({ clips: [clip('a')] });
  s.handlePlaybackEvent({ type: 'clipInfo', clip: clip('a', { frames: 0, duration: 1e308, fps: 25 }) });
  assert.ok(Number.isFinite(s.transport.value.maxFrame), `maxFrame ${s.transport.value.maxFrame}`);
  assert.strictEqual(s.transport.value.maxFrame, 0);
});

test('partial clipInfo with duration only preserves an explicit frame count and position when fps is unknown', () => {
  const { s, run } = setup({ clips: [{ id: 'a', name: 'a.mp4', frames: 250, fps: 0, duration: 0 }] });
  run({ type: 'seekFrame', frame: 40 });
  assert.deepStrictEqual([s.transport.value.maxFrame, s.transport.value.frame], [249, 40]);
  s.handlePlaybackEvent({ type: 'clipInfo', clip: { id: 'a', duration: 10 } });
  assert.deepStrictEqual([s.transport.value.maxFrame, s.transport.value.frame], [249, 40]);
});

test('setOffsetUnit keeps the exact same displayed frame when follower fps is pending', () => {
  const { engine, run } = setup({
    clips: [clip('a', { fps: 25, frames: 250 }), { id: 'b', name: 'b.mp4', frames: 250, fps: 0, duration: 0 }],
  });
  run({ type: 'setOffset', clipId: 'b', offset: { unit: 'frames', value: 5 } }, { type: 'seekFrame', frame: 20 });
  const before = engine.callsOf('showFrame').filter(([id]) => id === 'b').at(-1)[1];
  engine.clear();
  run({ type: 'setOffsetUnit', clipId: 'b', unit: 'ms' }, { type: 'seekFrame', frame: 21 }, { type: 'seekFrame', frame: 20 });
  const after = engine.callsOf('showFrame').filter(([id]) => id === 'b').at(-1)[1];
  assert.strictEqual(before, 25);
  assert.strictEqual(after, before);
});

test('UI-only Compare updates do not resend setAudioRouting', () => {
  const { engine, run } = setup({ clips: [clip('a'), clip('b')] });
  run({ type: 'toggleEnlarge', clipId: 'a' });
  engine.clear();
  run(
    { type: 'setHeroRatio', ratio: 0.6 },
    { type: 'setDock', dock: 'right' },
    { type: 'toggleTileStats', clipId: 'a' },
    { type: 'toggleSyncMode' },
  );
  assert.deepStrictEqual(engine.callsOf('setAudioRouting'), []);
});

let failed = 0;
for (const c of cases) {
  try {
    c.fn();
    console.log(`ok   ${c.name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL ${c.name}\n${err && err.stack}`);
  }
}
if (failed) {
  console.error(`${failed} of ${cases.length} session cases failed`);
  process.exitCode = 1;
} else {
  finish(`session_controller: ${cases.length} cases passed`);
}
