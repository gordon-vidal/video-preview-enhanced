'use strict';
// The clip surfaces the page root hands its view (media/ui/view-mount.ts ClipSurfacePort): the playback clock moves
// with playback and rests when it does; the seek preview reaches the engine only for a shown clip while the mount
// lives; a dispose leaves the page as it was.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('page surfaces: all tests ran'));
const U = require('../../media/dist/page-entry');
const { NullVideoSink } = require('../../media/dist/engine-core');
const { watchTeardown } = require('../lib/teardown');
const { withPage, stubPlayer, fakeSvelteUi } = require('./unified-page-fixture');

/** Surfaces over a tile list the test changes. */
function surfacesOver(tiles, engine) {
  const scope = new AbortController();
  const state = { tiles: [...tiles] };
  const surfaces = new U.ClipSurfaces({
    canvasOf: () => null,
    tiles: () => state.tiles,
    feed: new U.PlaybackClockFeed(),
    presentations: { picture: () => null, onPicture: () => () => {} },
    engine,
  }, scope.signal);
  return { surfaces, state, scope };
}

test('the clock feed tells its watchers only of a change', () => {
  const feed = new U.PlaybackClockFeed();
  const seen = [];
  const off = feed.clock.subscribe((c) => seen.push(c.frame));
  const at = (frame, playing = false) => ({ ...U.STOPPED_CLOCK, frame, fps: 25, frames: 250, playing });
  feed.update(at(3));
  feed.update(at(3));
  feed.update(at(4, true));
  off();
  assert.deepEqual(seen, [0, 3, 4]);
});

/** A Svelte player stand-in that keeps the view context each mount gets. */
function contextSpy() {
  const ui = fakeSvelteUi();
  return { get contexts() { return ui.mounts.map((m) => m.ctx); }, widgets: { VpeSvelteUi: ui } };
}

/** Stub decoders with a canvas, as the real ones have. */
const withCanvas = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), { cv: { width: 2, height: 1 } });

test('the page: the surfaces give each shown clip its decoder canvas', () => {
  const spy = contextSpy();
  withPage(({ app, send }) => {
    send({ type: 'open' });
    const { surfaces } = spy.contexts[0];
    assert.equal(surfaces.canvasOf('A'), app.players.get('A').cv, 'the decoder canvas');
    assert.equal(surfaces.canvasOf('nope'), null);
  }, { extraWidgets: spy.widgets, createPlayer: withCanvas });
});

test('the page: a dispose ends the mount the surfaces belong to and leaves nothing running', () => {
  const spy = contextSpy();
  let watch = null;
  withPage(({ app, send }) => {
    send({ type: 'open' });
    app.dispose();
    assert.equal(spy.contexts[0].scope.signal.aborted, true, 'the mount scope the surfaces live in ended');
  }, {
    extraWidgets: spy.widgets, createPlayer: withCanvas,
    beforeBoot: (dom) => { watch = watchTeardown(dom); },
  });
  watch.assertClean('the page is as it was before the boot');
});

test('the page: a reboot gives the new mount its own surfaces', () => {
  const spy = contextSpy();
  withPage(({ app, send }) => {
    send({ type: 'open' });
    app.dispose();
  }, { extraWidgets: spy.widgets, createPlayer: withCanvas });
  withPage(({ app, send }) => {
    send({ type: 'open' });
    assert.notEqual(spy.contexts[1].surfaces, spy.contexts[0].surfaces);
    assert.equal(spy.contexts[1].surfaces.canvasOf('A'), app.players.get('A').cv);
  }, { extraWidgets: spy.widgets, createPlayer: withCanvas });
});

test('the page: the clock moves with play and frames, and rests with no frame asked while paused', () => {
  const spy = contextSpy();
  withPage(({ app, made, frames, rafQueue, send }) => {
    send({ type: 'open' });
    const { surfaces } = spy.contexts[0];
    const seen = [];
    const off = surfaces.clock.subscribe((c) => seen.push([c.frame, c.playing]));
    seen.length = 0;
    app.ui.dispatch('playPause');
    made[0].hooks.onFrame(5);
    frames(5);
    app.ui.dispatch('playPause');
    frames(50);
    assert.equal(rafQueue.length, 0, 'paused, the page asks for no frame');
    const rested = seen.length;
    frames(50);
    assert.equal(seen.length, rested, 'and the clock does not move');
    off();
    assert.deepEqual(seen.filter(([, playing]) => playing).length > 0, true, `it played: ${JSON.stringify(seen)}`);
    assert.deepEqual(seen.at(-1)[1], false, 'it ends paused');
    assert.ok(seen.some(([f]) => f === 5), `the decoder's frame reached the clock: ${JSON.stringify(seen)}`);
    assert.equal(surfaces.clock.peek().fps, 25);
  }, { extraWidgets: spy.widgets, raf: true });
});

test('the page: the clock of a one-frame clip has one frame, and shows frame 0', () => {
  const spy = contextSpy();
  const one = { id: 'A', name: 'one.png', fps: 25, frames: 1, width: 320, height: 180 };
  withPage(({ send }) => {
    send({ type: 'open' });
    const c = spy.contexts[0].surfaces.clock.peek();
    assert.deepEqual({ frames: c.frames, frame: c.frame, duration: c.duration }, { frames: 1, frame: 0, duration: 1 / 25 });
  }, { extraWidgets: spy.widgets, cfg: { clips: [one] } });
});

/** Stub decoders that present through a sink, as media/engine.js does. */
function presenting(clip, host, hooks) {
  const sink = new NullVideoSink();
  return Object.assign(withCanvas(clip, host, hooks), {
    sink, onPresented: (fn) => sink.onPresented(fn), committedPicture: () => sink.committed(),
    show: (sourceTime) => sink.presentYuv(null, { pts: sourceTime, srcPts: sourceTime, sourceTime, frame: 0, width: 2, height: 1,
      sourceWidth: 2, sourceHeight: 1, rotation: 0, quality: 'full', gen: 0 }),
  });
}

test('the page: a picture watcher outlives its clip\'s decoder restart and ends with the page', () => {
  const spy = contextSpy();
  const seen = [];
  let decoders = [];
  withPage(({ app, made, send }) => {
    send({ type: 'open' });
    const { surfaces } = spy.contexts[0];
    decoders = made;
    surfaces.onPicture('A', () => seen.push(surfaces.picture('A')?.sourceTime ?? null));
    made[0].show(1);
    send({ type: 'libav', clipId: 'A', key: 'A', index: 0, meta: {} });
    assert.equal(made.length, 2, 'the clip has a new decoder');
    made[1].show(2);
    assert.deepEqual(seen, [1, null, null, 2], 'each picture, and the clip bare while the decoder is replaced');
    assert.equal(surfaces.picture('A').timing, 'source');
    assert.equal(made[0].sink.listenerCount, 0, 'the old decoder is let go');
    app.dispose();
  }, { extraWidgets: spy.widgets, createPlayer: presenting });
  assert.equal(decoders[1].sink.listenerCount, 0, 'the page lets go of the last decoder too');
  const n = seen.length;
  decoders[1].show(3);
  assert.equal(seen.length, n, 'and nothing is told after it');
});

test('the seek preview goes to the engine for a clip shown, and nowhere once the mount ended', () => {
  const calls = [];
  const engine = {
    thumbnail: (...a) => { calls.push(['show', ...a]); },
    thumbnailLeave: (immediate) => { calls.push(['leave', immediate]); },
  };
  const shown = () => {};
  const { surfaces, state, scope } = surfacesOver(['A'], engine);
  const canvas = { width: 228, height: 128 };
  assert.equal(surfaces.drawPreview(canvas, 'A', -1, shown), true);
  assert.deepEqual(calls, [['show', 'A', 0, canvas, false, shown]], 'a time before the start is the first frame');
  assert.equal(surfaces.drawPreview(canvas, 'B', 1), false, 'a clip not shown');
  assert.equal(surfaces.drawPreview(canvas, 'A', Infinity), false);
  surfaces.leavePreview(false);
  assert.deepEqual(calls.at(-1), ['leave', false]);
  state.tiles = [];
  assert.equal(surfaces.drawPreview(canvas, 'A', 1), false, 'the clip left');
  state.tiles = ['A'];
  scope.abort();
  const n = calls.length;
  assert.equal(surfaces.drawPreview(canvas, 'A', 1), false);
  surfaces.leavePreview(true);
  assert.equal(calls.length, n, 'nothing reaches the engine after the mount ended');
});
