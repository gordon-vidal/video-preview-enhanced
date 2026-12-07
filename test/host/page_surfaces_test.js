'use strict';
// The clip surfaces the page root hands its view (media/ui/view-mount.ts ClipSurfacePort): a read of a clip's pixels
// answers only while that clip is still the one shown and the mount still lives; the playback clock moves with
// playback and rests when it does; a dispose in the middle of a read or a drag leaves the page as it was.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('page surfaces: all tests ran'));
const U = require('../../media/dist/page-entry');
const PUI = require('../../media/player-ui');
const S = require('../../media/player-state');
const { watchTeardown } = require('../lib/teardown');
const { withPage, stubPlayer, CLIPS } = require('./unified-page-fixture');

/** A reader whose reads wait until the test answers them; `seen` keeps each read's abort signal. */
function heldReader() {
  const pending = [];
  return {
    pending,
    read: (canvas, signal) => new Promise((resolve) => pending.push({ canvas, signal, resolve })),
    answerAll: (pixels) => { for (const p of pending.splice(0)) p.resolve(pixels); },
  };
}

const PIXELS = Object.freeze({ width: 2, height: 1, data: new Uint8ClampedArray(8) });

/** Surfaces over a tile list and decoders the test changes. */
function surfacesOver(tiles, reader = heldReader(), preview = null) {
  const scope = new AbortController();
  const state = { tiles: [...tiles], decoders: new Map(tiles.map((id) => [id, { id }])) };
  const surfaces = new U.ClipSurfaces({
    decoderOf: (id) => state.decoders.get(id) || null,
    canvasOf: (id) => (state.decoders.has(id) ? { width: 2, height: 1 } : null),
    tiles: () => state.tiles,
    feed: new U.PlaybackClockFeed(),
    reader,
    preview,
  }, scope.signal);
  return { surfaces, state, scope, reader };
}

test('a read of the clip still shown gives its pixels', async () => {
  const { surfaces, reader } = surfacesOver(['A']);
  const read = surfaces.readPixels('A');
  reader.answerAll(PIXELS);
  assert.equal(await read, PIXELS);
});

test('a clip replaced during the read gives null', async () => {
  const { surfaces, state, reader } = surfacesOver(['A']);
  const read = surfaces.readPixels('A');
  state.tiles = ['B'];
  reader.answerAll(PIXELS);
  assert.equal(await read, null);
});

test('a clip that left and came back during the read gives null: it is a new one', async () => {
  const { surfaces, state, reader } = surfacesOver(['A', 'B']);
  const read = surfaces.readPixels('A');
  state.tiles = ['B'];
  surfaces.tilesChanged();
  state.tiles = ['A', 'B'];
  surfaces.tilesChanged();
  reader.answerAll(PIXELS);
  assert.equal(await read, null);
  state.tiles = ['B'];
  assert.equal(await surfaces.readPixels('A'), null, 'a clip not shown reads nothing');
});

test('a decoder restarted under the same clip during the read gives null', async () => {
  const { surfaces, state, reader } = surfacesOver(['A']);
  const read = surfaces.readPixels('A');
  state.decoders.set('A', { id: 'A', again: true });
  reader.answerAll(PIXELS);
  assert.equal(await read, null);
});

test('a mount that ends during the read gives null, and the reader sees the end', async () => {
  const { surfaces, scope, reader } = surfacesOver(['A']);
  const read = surfaces.readPixels('A');
  scope.abort();
  assert.equal(reader.pending[0].signal.aborted, true, 'the reader can stop early');
  reader.answerAll(PIXELS);
  assert.equal(await read, null);
  assert.equal(await surfaces.readPixels('A'), null, 'and later reads give null at once');
  assert.equal(reader.pending.length, 0);
});

test('a mount that ends during a stalled read gives null without waiting for the reader', async () => {
  const { surfaces, scope, reader } = surfacesOver(['A']);
  const read = surfaces.readPixels('A');
  scope.abort();
  const settled = await Promise.race([read.then((v) => ({ v })), new Promise((r) => setTimeout(() => r('pending'), 50))]);
  assert.deepEqual(settled, { v: null }, 'the read settles with null while the reader still holds it');
  reader.answerAll(PIXELS);
});

test('no canvas, or a reader that fails, gives null', async () => {
  const { surfaces, state, reader } = surfacesOver(['A']);
  state.decoders.delete('A');
  assert.equal(await surfaces.readPixels('A'), null);
  assert.equal(reader.pending.length, 0, 'nothing is read without a canvas');
  const failing = surfacesOver(['A'], { read: () => Promise.reject(new Error('tainted')) });
  assert.equal(await failing.surfaces.readPixels('A'), null);
});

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

/** A uiApi that keeps the view context each mount gets. */
function contextSpy() {
  const contexts = [];
  return { contexts, api: { ...PUI, mountDesktop: (legacy) => (ctx) => { contexts.push(ctx); return PUI.mountDesktop(legacy)(ctx); } } };
}

/** Stub decoders with a canvas, as the real ones have. */
const withCanvas = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), { cv: { width: 2, height: 1 } });

test('the page: a read of A across a tab round trip (A, B in a new tab, A) gives null', async () => {
  const spy = contextSpy();
  const reader = heldReader();
  await withPage(async ({ app, send }) => {
    send({ type: 'open' });
    const first = S.getTab(app.ui.getState()).id;
    const read = spy.contexts[0].surfaces.readPixels('A');
    app.ui.setState(S.openVideo(app.ui.getState(), 'B', { forceNewTab: true }).state);
    assert.notEqual(S.getTab(app.ui.getState()).id, first, 'B opened in a new tab');
    app.ui.setState(S.selectTab(app.ui.getState(), first));
    assert.deepEqual(S.getTab(app.ui.getState()).tiles, ['A'], 'back on A');
    assert.ok(app.players.has('A'), 'A kept its decoder');
    reader.answerAll(PIXELS);
    assert.equal(await read, null);
  }, { uiApi: spy.api, createPlayer: withCanvas, env: { pixelReader: reader }, cfg: { clips: [CLIPS[0], CLIPS[1]] } });
});

test('the page: a read of a tile replaced during it gives null; one of the shown tile gives its pixels', async () => {
  const spy = contextSpy();
  const reader = heldReader();
  await withPage(async ({ app, send }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const { surfaces } = spy.contexts[0];
    assert.equal(surfaces.canvasOf('A'), app.players.get('A').cv, 'the decoder canvas');
    assert.equal(surfaces.canvasOf('nope'), null);
    const shown = surfaces.readPixels('B');
    const replaced = surfaces.readPixels('A');
    app.ui.dispatch('removeTile', 'A');
    reader.answerAll(PIXELS);
    assert.deepEqual([await shown, await replaced], [PIXELS, null]);
  }, { uiApi: spy.api, createPlayer: withCanvas, env: { pixelReader: reader } });
});

test('the page: a dispose in the middle of a read and a seek drag gives null and leaves nothing running', async () => {
  const spy = contextSpy();
  const reader = heldReader();
  let watch = null;
  let read = null;
  await withPage(async ({ app, $, send }) => {
    send({ type: 'open' });
    const { surfaces } = spy.contexts[0];
    read = surfaces.readPixels('A');
    $('seek').fire('pointerdown', { clientX: 300, pointerId: 1, button: 0 });
    app.dispose();
    assert.equal(reader.pending[0].signal.aborted, true, 'the read is told the mount ended');
  }, {
    uiApi: spy.api, createPlayer: withCanvas, env: { pixelReader: reader },
    beforeBoot: (dom) => { watch = watchTeardown(dom); },
  });
  reader.answerAll(PIXELS);
  assert.equal(await read, null);
  watch.assertClean('the page is as it was before the boot');
});

test('the page: a reboot mid-read gives the old read null and the new mount its own surfaces', async () => {
  const spy = contextSpy();
  const reader = heldReader();
  await withPage(async ({ app, send }) => {
    send({ type: 'open' });
    const old = spy.contexts[0].surfaces.readPixels('A');
    app.dispose();
    reader.answerAll(PIXELS);
    assert.equal(await old, null);
  }, { uiApi: spy.api, createPlayer: withCanvas, env: { pixelReader: reader } });
  await withPage(async ({ send }) => {
    send({ type: 'open' });
    const fresh = spy.contexts[1].surfaces.readPixels('A');
    reader.answerAll(PIXELS);
    assert.equal(await fresh, PIXELS);
  }, { uiApi: spy.api, createPlayer: withCanvas, env: { pixelReader: reader } });
});

test('the page: the clock moves with play and frames, and rests with no frame asked while paused', () => {
  const spy = contextSpy();
  withPage(({ $, made, frames, rafQueue, send }) => {
    send({ type: 'open' });
    const { surfaces } = spy.contexts[0];
    const seen = [];
    const off = surfaces.clock.subscribe((c) => seen.push([c.frame, c.playing]));
    seen.length = 0;
    $('play').click();
    made[0].hooks.onFrame(5);
    frames(5);
    $('play').click();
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
  }, { uiApi: spy.api, raf: true });
});

test('the page: the clock of a one-frame clip has one frame, and shows frame 0', () => {
  const spy = contextSpy();
  const one = { id: 'A', name: 'one.png', fps: 25, frames: 1, width: 320, height: 180 };
  withPage(({ send }) => {
    send({ type: 'open' });
    const c = spy.contexts[0].surfaces.clock.peek();
    assert.deepEqual({ frames: c.frames, frame: c.frame, duration: c.duration }, { frames: 1, frame: 0, duration: 1 / 25 });
  }, { uiApi: spy.api, cfg: { clips: [one] } });
});

test('the seek preview goes to the engine for a clip shown, and nowhere once the mount ended', () => {
  const calls = [];
  const preview = {
    show: (clipId, seconds, target) => { calls.push(['show', clipId, seconds, target]); return true; },
    leave: (immediate) => { calls.push(['leave', immediate]); },
  };
  const { surfaces, state, scope } = surfacesOver(['A'], heldReader(), preview);
  const canvas = { width: 228, height: 128 };
  assert.equal(surfaces.drawPreview(canvas, 'A', -1), true);
  assert.deepEqual(calls, [['show', 'A', 0, canvas]], 'a time before the start is the first frame');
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

test('without engine thumbnails there is no seek preview', () => {
  const { surfaces } = surfacesOver(['A']);
  assert.equal(surfaces.drawPreview({ width: 1, height: 1 }, 'A', 1), false);
  assert.doesNotThrow(() => surfaces.leavePreview(true));
  const none = surfacesOver(['A'], heldReader(), { show: () => false, leave: () => {} }).surfaces;
  assert.equal(none.drawPreview({ width: 1, height: 1 }, 'A', 1), false, 'an engine without thumbnails says so');
});
