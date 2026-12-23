'use strict';
// node test/run.js unit --grep page_media_engine_adapter: the session's engine on the VS Code page
// (media/session/PageMediaEngineAdapter.ts) under a real SessionController. Each thing the session asks of playback
// reaches the page as one command, in the order asked and before any view hears the change; decoder events never come
// back as commands; the sound reaches the page once per change.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { PageMediaEngineAdapter, PageSession, SessionController, VsCodeHostAdapter } = require('../../media/dist/session-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { FakePlatformHost, clip } = require('./fakes/session-fakes');

const PLAY = { type: 'play' };
const PAUSE = { type: 'pause' };
const SETTINGS = { type: 'settings' };
const GROUP = { type: 'group' };
const seek = (frame) => ({ type: 'seek', frame });
const step = (frames) => ({ type: 'step', frames });

function setup(clips = [clip('a')], onCommand = () => {}) {
  const audio = [];
  const told = [];
  const h = {};
  const engine = new PageMediaEngineAdapter({
    setAudioRouting: (r) => audio.push(r),
    playback: (c) => { told.push(c); onCommand(c, h); },
  });
  const host = new FakePlatformHost();
  const s = new SessionController({ engine, host, scheduler: createVirtualClock() });
  host.emit({ type: 'sessionState', clips, order: clips.map((c) => c.id), capture: false, maxVideos: 8 });
  /** The commands told while `fn` ran. */
  const during = (fn) => { const from = told.length; fn(); return told.slice(from); };
  return Object.assign(h, {
    s, engine, host, audio, told, during,
    run: (...cmds) => during(() => { for (const c of cmds) s.execute(c); }),
  });
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('each transport action is one command of its kind', () => {
  const { run } = setup();
  assert.deepStrictEqual(run({ type: 'play' }), [PLAY]);
  assert.deepStrictEqual(run({ type: 'play' }), [], 'playing already: nothing to ask');
  assert.deepStrictEqual(run({ type: 'seekFrame', frame: 40 }), [seek(40)], 'a seek while playing');
  assert.deepStrictEqual(run({ type: 'setRate', rate: 2 }), [SETTINGS]);
  assert.deepStrictEqual(run({ type: 'toggleLoop' }), [SETTINGS], 'the decoder loops by itself now');
  assert.deepStrictEqual(run({ type: 'step', frames: 1 }), [PAUSE, step(1)], 'a step pauses, then steps a picture');
  // The step may still be landing: Home onto the frame the session shows must supersede it.
  assert.deepStrictEqual(run({ type: 'seekFrame', frame: 40 }), [seek(40)], 'a seek after a step, onto the frame shown');
  assert.deepStrictEqual(run({ type: 'seekFrame', frame: 40 }), [], 'already there: nothing to tell');
  assert.deepStrictEqual(run({ type: 'playFrom', frame: 40 }), [{ type: 'restart', frame: 40 }], 'even from the frame shown');
});

test('mixed commands keep the order they were asked in: nothing is ranked, merged or dropped', () => {
  const { s, run } = setup();
  assert.deepStrictEqual(run({ type: 'step', frames: 1 }, { type: 'step', frames: 1 }, { type: 'step', frames: -1 }),
    [step(1), step(1), step(-1)], 'a reversal never nets to +1');
  // Dense variable rate: two pictures of nominal frame 60; the session's frame repeats, the next step still goes.
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 60 });
  assert.deepStrictEqual(run({ type: 'step', frames: 1 }), [step(1)]);
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 60 });
  assert.deepStrictEqual(run({ type: 'step', frames: 1 }), [step(1)]);
  assert.deepStrictEqual(
    run({ type: 'step', frames: -3 }, { type: 'seekFrame', frame: 10 }, { type: 'step', frames: 1 }, { type: 'play' },
      { type: 'setRate', rate: 2 }, { type: 'pause' }, { type: 'seekFrame', frame: 10 }, { type: 'setRate', rate: 1 }),
    [step(-3), seek(10), step(1), PLAY, SETTINGS, PAUSE, seek(10), SETTINGS],
    'the seek after a step is news even onto the frame shown; the playback core supersedes what came before it');
});

test('nothing the decoders do not play from becomes a command', () => {
  const { run, s } = setup([clip('a'), clip('b')]);
  assert.deepStrictEqual(run({ type: 'setSplit', ratio: 0.3 }), []);
  assert.deepStrictEqual(run({ type: 'setVolume', volume: 0.4 }), []);
  assert.deepStrictEqual(run({ type: 'openPanel', panel: 'speed' }), []);
  assert.deepStrictEqual(run({ type: 'setViewport', size: { w: 640, h: 360 } }, { type: 'zoomBy', factor: 2 }), []);
  assert.strictEqual(s.layout.value.picture.zoom, 2);
  assert.deepStrictEqual(run({ type: 'nudgeOffset', clipId: 'b', direction: 1 }), [GROUP], 'an offset regroups the tiles');
  assert.deepStrictEqual(run({ type: 'resetOffset', clipId: 'a' }), [], 'an offset that stays asks nothing');
  assert.deepStrictEqual(run({ type: 'seekFrame', frame: 30 }, { type: 'setClock', clipId: 'b' }), [seek(30), seek(30)],
    'another clock re-times every tile: a new seek');
});

test('decoder frames feed the session without a command back, B and the decoder\'s own wrap to A included', () => {
  const { s, run, during } = setup();
  run({ type: 'seekFrame', frame: 10 }, { type: 'setAbMark', end: 'a' }, { type: 'seekFrame', frame: 20 }, { type: 'setAbMark', end: 'b' });
  run({ type: 'seekFrame', frame: 10 }, { type: 'play' });
  for (const f of [11, 12, 19, 20, 10])
    assert.deepStrictEqual(during(() => s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: f })), []);
  assert.strictEqual(s.transport.value.frame, 10, 'back at A');
  assert.deepStrictEqual(during(() => s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] })), [], 'a wait is no command');
});

test('the end of the file: Loop is one restart, even onto the frame it is on; a decoder that stopped is told nothing', () => {
  const { s, run, during } = setup();
  run({ type: 'toggleLoop' }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  // The decoder stopped by itself at its end; the session still says playing, so only the restart is new.
  assert.deepStrictEqual(during(() => s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true })),
    [{ type: 'restart', frame: 0 }]);
  assert.deepStrictEqual([s.transport.value.frame, s.transport.value.playing], [0, true]);
  assert.deepStrictEqual(during(() => s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true })),
    [{ type: 'restart', frame: 0 }], 'at 0 already: it restarts all the same');
  run({ type: 'pause' });
  assert.deepStrictEqual(run({ type: 'seekFrame', frame: 0 }, { type: 'play' }), [PLAY], 'already at 0: a play');
  run({ type: 'toggleLoop' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  assert.deepStrictEqual(during(() => s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true })), [],
    'no Loop: the decoder stopped by itself, nothing to command');
  assert.strictEqual(s.transport.value.playing, false);
});

test('a command is told before any view hears the change it came with', () => {
  const heard = [];
  const { s, run } = setup([clip('a')], (c, h) => { if (h.s) heard.push(`${c.type}@${h.s.transport.peek().frame}`); });
  const off = s.transport.subscribe((t) => heard.push(`view@${t.frame}`));
  heard.length = 0;
  run({ type: 'seekFrame', frame: 40 });
  assert.deepStrictEqual(heard, ['seek@40', 'view@40']);
  off();
});

test('a command the engine answers by entering again is told after the ones before it, in one pass', () => {
  const { s, told, host } = setup([clip('a')], (c, h) => {
    // The decoder lands a step at once and reports its frame; the page then asks for a seek of its own.
    if (c.type === 'step') {
      h.s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 7 });
      h.s.execute({ type: 'seekFrame', frame: 90 });
    }
  });
  const from = told.length;
  host.emit({ type: 'goto', frame: 5 });
  s.execute({ type: 'play' });
  s.execute({ type: 'step', frames: 2 });
  assert.deepStrictEqual(told.slice(from), [seek(5), PLAY, PAUSE, step(2), seek(90)]);
  assert.deepStrictEqual([s.transport.value.frame, s.transport.value.playing], [90, false]);
});

test('an engine that throws on a command: the rest of that entry is dropped, the next entry starts clean', () => {
  let fail = true;
  const { s, told } = setup([clip('a')], (c) => { if (fail && c.type === 'pause') throw new Error('decoder gone'); });
  s.execute({ type: 'play' });
  const from = told.length;
  assert.throws(() => s.execute({ type: 'step', frames: 1 }), /decoder gone/);
  fail = false;
  s.execute({ type: 'seekFrame', frame: 3 });
  assert.deepStrictEqual(told.slice(from), [PAUSE, seek(3)], 'the step behind the failed pause is not told late');
});

test('taking a tab tells the engine once where it stands', () => {
  const { s, during } = setup([clip('a')]);
  const tab = {
    clips: [clip('a'), clip('b')], capture: false, maxVideos: 8, offsets: { b: { unit: 'frames', value: 3 } }, statsOpen: [],
    clockId: 'a', soundId: 'a', layout: 'grid', spotlightId: null, dock: 'top', heroRatio: 0.72, split: 0.5, syncMode: false,
    removeConfirmId: null, prefs: { rate: 2 }, clock: null, frame: 30, playing: false, viewport: null, picture: null,
  };
  assert.deepStrictEqual(during(() => s.adoptTab(tab)), [seek(30)]);
  assert.deepStrictEqual(during(() => s.adoptTab({ ...tab, playing: true })), [{ type: 'restart', frame: 30 }]);
});

test('the sound reaches the page once per change', () => {
  const { audio, run } = setup([clip('a'), clip('b')]);
  const n = audio.length;
  run({ type: 'setVolume', volume: 0.5 });
  run({ type: 'setVolume', volume: 0.5 });
  run({ type: 'setSound', clipId: 'b' });
  assert.deepStrictEqual(audio.slice(n), [
    { source: 'a', volume: 0.5, muted: false }, { source: 'b', volume: 0.5, muted: false },
  ]);
  run({ type: 'setRate', rate: 2 });
  assert.strictEqual(audio.length, n + 2, 'a speed change routes no sound');
});

test('clips: the session opens and closes what it shows', () => {
  const { engine, s } = setup([clip('a'), clip('b')]);
  assert.deepStrictEqual(engine.clips().map((c) => c.id), ['a', 'b']);
  s.execute({ type: 'removeClip', clipId: 'b' });
  assert.deepStrictEqual(engine.clips().map((c) => c.id), ['a']);
  s.dispose();
  assert.deepStrictEqual(engine.clips(), []);
});

test('live transcode: the session offers it on a desktop host and the engine reads the page\'s streams', () => {
  const posted = [];
  const engine = new PageMediaEngineAdapter({
    setAudioRouting: () => {}, playback: () => {},
    transcode: {
      status: (id) => (id === 'a' ? { active: true, lossy: true, height: 1080 } : null),
      setResolution: (id, height) => posted.push([id, height]),
    },
  });
  const host = new FakePlatformHost();
  const s = new SessionController({ engine, host, scheduler: createVirtualClock() });
  assert.strictEqual(s.chrome.value.available.transcode, true);
  s.execute({ type: 'setTranscodeMode', mode: 'always' });
  assert.deepStrictEqual(host.sentOf('transcodePref').pop(), { type: 'transcodePref', mode: 'always' });
  assert.deepStrictEqual(engine.transcode.status('a'), { active: true, lossy: true, height: 1080 });
  assert.strictEqual(engine.transcode.status('b'), null);
  engine.transcode.setResolution('a', 720);
  assert.deepStrictEqual(posted, [['a', 720]]);
  const bare = new PageMediaEngineAdapter({ setAudioRouting: () => {}, playback: () => {} });
  assert.strictEqual(bare.transcode.status('a'), null, 'without a source no clip plays a stream');
  s.dispose();
});

// ---- PageSession: built by the composition root, lent to one view at a time ----

function pageSession() {
  const posted = [];
  const audio = [];
  const host = new VsCodeHostAdapter({ port: { post: (m) => posted.push(m) }, ready: 'page' });
  const clock = createVirtualClock();
  const session = new PageSession({ host, scheduler: clock,
    audio: { unlockAudio: () => audio.push('unlock'), setAudioRouting: (r) => audio.push(r) } });
  return { session, posted, audio, clock };
}

test('page session: host messages become session events; commands reach the one view that watches', () => {
  const { session, posted } = pageSession();
  assert.strictEqual(session.receive({ type: 'nope' }), null);
  assert.strictEqual(session.receive({ type: 'openVideo', clipId: 'a', label: 'a.mp4', clip: { fps: 25, frames: 250 } }).type,
    'openVideo');
  assert.strictEqual(session.layout.peek().mode, 'single');
  assert.deepStrictEqual(posted.filter((m) => m.type === 'tiles'), [{ type: 'tiles', tiles: ['a'], current: 'a' }]);
  const first = [];
  const off = session.watchPlayback((c) => first.push(c));
  assert.throws(() => session.watchPlayback(() => {}), /already watches/, 'one view at a time');
  session.execute({ type: 'play' });
  assert.deepStrictEqual(first, [PLAY]);
  off();
  session.execute({ type: 'pause' });
  assert.deepStrictEqual(first, [PLAY], 'an unmounted view hears nothing');
  const second = [];
  const again = session.watchPlayback((c) => second.push(c));
  session.execute({ type: 'play' });
  assert.deepStrictEqual(second, [PLAY], 'the next view takes over, with nothing kept for it from before');
  again();
  session.dispose();
  session.dispose();
  assert.strictEqual(session.receive({ type: 'toast', text: 'x' }), null, 'disposed with its host');
  assert.strictEqual(session.watchPlayback(() => {})(), undefined, 'a disposed session lends nothing');
});

test('page session: the page hears every command before it runs, also one that changes nothing', () => {
  const { session } = pageSession();
  session.receive({ type: 'openVideo', clipId: 'a', label: 'a.mp4', clip: { fps: 25, frames: 250 } });
  const heard = [];
  const off = session.watchCommands((c) => heard.push([c.type, session.transport.peek().playing]));
  assert.throws(() => session.watchCommands(() => {}), /already watches/);
  session.execute({ type: 'pause' });
  session.execute({ type: 'play' });
  session.receive({ type: 'toast', text: 'x' });
  assert.deepStrictEqual(heard, [['pause', false], ['play', false]], 'not what the host says');
  off();
  session.execute({ type: 'pause' });
  assert.strictEqual(heard.length, 2);
  session.dispose();
  assert.strictEqual(session.watchCommands(() => {})(), undefined, 'a disposed session lends nothing');
});

test("page session: a wait seen at a frame's time shows the ring from that time", () => {
  const { session, clock } = pageSession();
  session.receive({ type: 'openVideo', clipId: 'a', label: 'a.mp4', clip: { fps: 25, frames: 250 } });
  clock.advance(1000);
  session.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'], at: clock.now() - 140 });
  assert.deepStrictEqual(session.transport.peek().loading, []);
  clock.advance(10);
  assert.deepStrictEqual(session.transport.peek().loading, ['a'], 'due 150 ms after the frame, not after the call');
  session.dispose();
});

(async () => {
  let failed = 0;
  for (const c of cases) {
    try {
      await c.fn();
      console.log(`ok   ${c.name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL ${c.name}\n${err && err.stack}`);
    }
  }
  if (failed) {
    console.error(`${failed} of ${cases.length} engine bridge cases failed`);
    process.exitCode = 1;
  } else {
    finish(`page_media_engine_adapter: ${cases.length} cases passed`);
  }
})();
