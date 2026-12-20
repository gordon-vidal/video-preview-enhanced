'use strict';
// node test/run.js unit --grep page_media_engine_adapter: the session's engine on the VS Code page
// (media/session/PageMediaEngineAdapter.ts) under a real SessionController. Each session change the page's playback
// path must hear becomes one pending commit of the right kind; decoder events never come back as commands; the sound
// reaches the page once per change; paused steps ride on the intent as pictures, after its commit.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { PageMediaEngineAdapter, PageSession, SessionController, VsCodeHostAdapter } = require('../../media/dist/session-core');
const { createVirtualClock } = require('../lib/virtual-clock');
const { FakePlatformHost, clip } = require('./fakes/session-fakes');

function setup(clips = [clip('a')]) {
  const audio = [];
  let wakes = 0;
  const engine = new PageMediaEngineAdapter({ setAudioRouting: (r) => audio.push(r), planChanged: () => { wakes++; } });
  const host = new FakePlatformHost();
  const s = new SessionController({ engine, host, scheduler: createVirtualClock() });
  host.emit({ type: 'sessionState', clips, order: clips.map((c) => c.id), capture: false, maxVideos: 8 });
  engine.take();
  const kinds = (fn) => { fn(); const i = engine.take(); return i ? i.kind : null; };
  const intent = (...cmds) => { for (const c of cmds) s.execute(c); return engine.take(); };
  return {
    s, engine, host, audio, kinds, intent,
    run: (...cmds) => kinds(() => { for (const c of cmds) s.execute(c); }),
    wakes: () => wakes,
  };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('each transport change is one commit of its kind', () => {
  const { run, engine, intent } = setup();
  assert.strictEqual(run({ type: 'play' }), 'play');
  assert.strictEqual(run({ type: 'seekFrame', frame: 40 }), 'seek', 'a seek while playing');
  assert.strictEqual(run({ type: 'setRate', rate: 2 }), 'prefs');
  assert.strictEqual(run({ type: 'toggleLoop' }), 'prefs', 'the decoder loops by itself now');
  assert.deepStrictEqual([intent({ type: 'step', frames: 1 })].map((i) => [i.kind, i.steps]), [['play', [1]]],
    'a step pauses, then steps a picture from where the decoder lands');
  assert.strictEqual(engine.take(), null, 'taken once');
  // The step may still be landing: Home onto the frame the session shows must supersede it.
  assert.strictEqual(run({ type: 'seekFrame', frame: 40 }), 'seek', 'a seek after a step, onto the frame shown');
  assert.strictEqual(run({ type: 'seekFrame', frame: 40 }), null, 'already there: nothing to tell');
});

test('paused steps: each reaches the page, a repeated frame never hides one, a newer seek drops those before it', () => {
  const { s, engine, intent, wakes } = setup();
  const w0 = wakes();
  const i = intent({ type: 'step', frames: 1 }, { type: 'step', frames: 1 });
  assert.deepStrictEqual([i.kind, i.steps, wakes() - w0], [null, [1, 1], 2], 'no commit of its own, two pictures, two wakes');
  const back = intent({ type: 'step', frames: 1 }, { type: 'step', frames: 1 }, { type: 'step', frames: -1 });
  assert.deepStrictEqual(back.steps, [1, 1, -1], 'a reversal in one landing keeps its order: it never nets to +1');
  // Dense variable rate: two pictures of nominal frame 60; the session's frame repeats, the next step still goes.
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 60 });
  assert.deepStrictEqual(intent({ type: 'step', frames: 1 }).steps, [1]);
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 60 });
  assert.deepStrictEqual(intent({ type: 'step', frames: 1 }).steps, [1]);
  const last = intent({ type: 'step', frames: -3 }, { type: 'seekFrame', frame: 10 }, { type: 'step', frames: 1 });
  assert.deepStrictEqual([last.kind, last.plan.frame, last.steps], ['seek', 10, [1]], 'the seek drops the step before it');
  assert.strictEqual(engine.take(), null);
});

test('nothing the decoders do not play from becomes a commit', () => {
  const { run, s } = setup([clip('a'), clip('b')]);
  assert.strictEqual(run({ type: 'setSplit', ratio: 0.3 }), null);
  assert.strictEqual(run({ type: 'setVolume', volume: 0.4 }), null);
  assert.strictEqual(run({ type: 'openPanel', panel: 'speed' }), null);
  assert.strictEqual(run({ type: 'setViewport', size: { w: 640, h: 360 } }, { type: 'zoomBy', factor: 2 }), null);
  assert.strictEqual(s.layout.value.picture.zoom, 2);
  assert.strictEqual(run({ type: 'setClock', clipId: 'b' }), 'seek', 'another clock re-times every tile: a new seek');
});

test('decoder frames feed the session without a command back, B and the decoder\'s own wrap to A included', () => {
  const { s, run, kinds, wakes } = setup();
  run({ type: 'seekFrame', frame: 10 }, { type: 'setAbMark', end: 'a' }, { type: 'seekFrame', frame: 20 }, { type: 'setAbMark', end: 'b' });
  run({ type: 'seekFrame', frame: 10 }, { type: 'play' });
  const before = wakes();
  for (const f of [11, 12, 19, 20, 10]) assert.strictEqual(kinds(() => s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: f })), null);
  assert.strictEqual(wakes(), before, 'no plan changed while the decoder played on');
  assert.strictEqual(s.transport.value.frame, 10, 'back at A');
  assert.strictEqual(kinds(() => s.handlePlaybackEvent({ type: 'waiting', clipIds: ['a'] })), null, 'a wait is no command');
});

test('the end of the file: Loop seeks and plays as one restart, even onto the frame it is on', () => {
  const { s, run, kinds, engine } = setup();
  run({ type: 'toggleLoop' }, { type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  engine.take();
  // The decoder stopped by itself at its end; the session still says playing, so only the seek is new.
  engine.expect('restart');
  assert.strictEqual(kinds(() => s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true })), 'restart');
  assert.strictEqual(s.transport.value.frame, 0);
  run({ type: 'pause' });
  assert.strictEqual(kinds(() => { s.execute({ type: 'seekFrame', frame: 0 }); s.execute({ type: 'play' }); }), 'play',
    'already at 0: a play');
});

test('an expectation applies only to a plan change and is gone after the take', () => {
  const { engine, run } = setup();
  engine.expect('presentation');
  assert.strictEqual(run({ type: 'setSplit', ratio: 0.4 }), null, 'no plan change: no commit');
  assert.strictEqual(run({ type: 'play' }), 'play', 'the expectation was dropped');
  engine.expect('presentation');
  assert.strictEqual(run({ type: 'pause' }), 'presentation', 'the decoder stopped by itself: nothing to command');
});

test('one wake per plan change, and the strongest kind wins until taken', () => {
  const { s, engine, wakes } = setup();
  const w0 = wakes();
  s.execute({ type: 'setRate', rate: 2 });
  s.execute({ type: 'play' });
  s.execute({ type: 'setRate', rate: 1 });
  assert.strictEqual(wakes(), w0 + 3);
  assert.strictEqual(engine.take().kind, 'play');
});

test('the sound reaches the page once per change', () => {
  const { audio, run, engine } = setup([clip('a'), clip('b')]);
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
    setAudioRouting: () => {}, planChanged: () => {},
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
  const bare = new PageMediaEngineAdapter({ setAudioRouting: () => {}, planChanged: () => {} });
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

test('page session: host messages become session events; plan changes reach the one view that watches', () => {
  const { session, posted } = pageSession();
  assert.strictEqual(session.receive({ type: 'nope' }), null);
  assert.strictEqual(session.receive({ type: 'openVideo', clipId: 'a', label: 'a.mp4', clip: { fps: 25, frames: 250 } }).type,
    'openVideo');
  assert.strictEqual(session.layout.peek().mode, 'single');
  assert.deepStrictEqual(posted.filter((m) => m.type === 'tiles'), [{ type: 'tiles', tiles: ['a'], current: 'a' }]);
  session.take();
  let wakes = 0;
  const off = session.watchPlan(() => { wakes++; });
  assert.throws(() => session.watchPlan(() => {}), /already watches/, 'one view at a time');
  session.execute({ type: 'play' });
  assert.strictEqual(wakes, 1);
  assert.strictEqual(session.take().kind, 'play');
  off();
  session.execute({ type: 'pause' });
  assert.strictEqual(wakes, 1, 'an unmounted view hears nothing');
  const again = session.watchPlan(() => { wakes++; });
  session.expect('presentation');
  session.execute({ type: 'play' });
  assert.deepStrictEqual([wakes, session.take().kind], [2, 'presentation'], 'the next view takes over');
  again();
  session.dispose();
  session.dispose();
  assert.strictEqual(session.receive({ type: 'toast', text: 'x' }), null, 'disposed with its host');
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
