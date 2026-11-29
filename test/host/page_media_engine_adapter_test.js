'use strict';
// node test/run.js unit --grep page_media_engine_adapter: the session's engine on the VS Code page
// (media/session/PageMediaEngineAdapter.ts) under a real SessionController. Each session change the page's playback
// path must hear becomes one pending commit of the right kind; decoder events never come back as commands; the sound
// reaches the page once per change; paused frames ride on the commit, not on a second decoder call.
const assert = require('assert');
const { PageMediaEngineAdapter, SessionController } = require('../../media/dist/session-core');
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
  return {
    s, engine, host, audio, kinds,
    run: (...cmds) => kinds(() => { for (const c of cmds) s.execute(c); }),
    wakes: () => wakes,
  };
}

const cases = [];
const test = (name, fn) => cases.push({ name, fn });

test('each transport change is one commit of its kind', () => {
  const { run, engine } = setup();
  assert.strictEqual(run({ type: 'play' }), 'play');
  assert.strictEqual(run({ type: 'seekFrame', frame: 40 }), 'change', 'a seek while playing');
  assert.strictEqual(run({ type: 'setRate', rate: 2 }), 'prefs');
  assert.strictEqual(run({ type: 'toggleLoop' }), 'prefs', 'the decoder loops by itself now');
  assert.strictEqual(run({ type: 'step', frames: 1 }), 'change', 'a step pauses and seeks: one commit');
  assert.strictEqual(engine.take(), null, 'taken once');
  assert.strictEqual(run({ type: 'seekFrame', frame: 41 }), null, 'already there: nothing to tell');
});

test('nothing the decoders do not play from becomes a commit', () => {
  const { run, s } = setup([clip('a'), clip('b')]);
  assert.strictEqual(run({ type: 'setSplit', ratio: 0.3 }), null);
  assert.strictEqual(run({ type: 'setVolume', volume: 0.4 }), null);
  assert.strictEqual(run({ type: 'openPanel', panel: 'speed' }), null);
  assert.strictEqual(run({ type: 'setViewport', size: { w: 640, h: 360 } }, { type: 'zoomBy', factor: 2 }), null);
  assert.strictEqual(s.layout.value.picture.zoom, 2);
  assert.strictEqual(run({ type: 'setClock', clipId: 'b' }), 'change', 'another clock re-times every tile');
});

test('decoder frames feed the session without a command back; reaching B is one seek to A', () => {
  const { s, run, kinds, wakes } = setup();
  run({ type: 'seekFrame', frame: 10 }, { type: 'setAbMark', end: 'a' }, { type: 'seekFrame', frame: 20 }, { type: 'setAbMark', end: 'b' });
  run({ type: 'seekFrame', frame: 10 }, { type: 'play' });
  const before = wakes();
  for (let f = 11; f < 20; f++) assert.strictEqual(kinds(() => s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: f })), null);
  assert.strictEqual(wakes(), before, 'no plan changed while the decoder played on');
  assert.strictEqual(kinds(() => s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 20 })), 'change');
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

test('the sound reaches the page once per change; paused frames never call it twice', () => {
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
  return engine.showFrame('a', 7).then((f) => assert.strictEqual(f, 7));
});

test('clips: the session opens and closes what it shows', () => {
  const { engine, s } = setup([clip('a'), clip('b')]);
  assert.deepStrictEqual(engine.clips().map((c) => c.id), ['a', 'b']);
  s.execute({ type: 'removeClip', clipId: 'b' });
  assert.deepStrictEqual(engine.clips().map((c) => c.id), ['a']);
  s.dispose();
  assert.deepStrictEqual(engine.clips(), []);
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
    console.log(`page_media_engine_adapter: ${cases.length} cases passed`);
  }
})();
