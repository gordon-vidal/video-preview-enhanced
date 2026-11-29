'use strict';
// node test/run.js unit --grep session_controller: the headless session (media/session/, ADR 0005) driven only
// through ISessionController (execute, handleHostEvent, handlePlaybackEvent). Assertions read its public signals,
// the HostCommands it sends and the IMediaEngine calls it makes.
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
  assert.strictEqual(s.transport.value.muted, true);
  run({ type: 'setVolume', volume: 3 });
  assert.strictEqual(s.transport.value.volume, 1);
  assert.strictEqual(s.transport.value.muted, false);
  run({ type: 'toggleMute' });
  assert.deepStrictEqual(engine.last('setAudioRouting')[0], { source: 'a', volume: 1, muted: true });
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

test('the end: off stops, loop starts over, next asks the host for the folder neighbour', () => {
  const { s, host, run } = setup();
  run({ type: 'play' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(s.transport.value.playing, false);

  run({ type: 'toggleLoop' }, { type: 'play' });
  assert.strictEqual(s.transport.value.onEnd, 'loop');
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(s.transport.value.frame, 0);
  assert.strictEqual(s.transport.value.playing, true);

  run({ type: 'setOnEnd', mode: 'next' });
  s.handlePlaybackEvent({ type: 'frame', clipId: 'a', frame: 249 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.deepStrictEqual(host.sentOf('neighbour').pop(), { type: 'neighbour', direction: 1, auto: true });
});

test('a seek to the end with Play next does not jump to the next file', () => {
  const { s, host, run } = setup();
  run({ type: 'setOnEnd', mode: 'next' }, { type: 'play' }, { type: 'seekFrame', frame: 249 });
  s.handlePlaybackEvent({ type: 'ended', clipId: 'a', natural: true });
  assert.strictEqual(host.sentOf('neighbour').length, 0);
  assert.strictEqual(s.transport.value.playing, false);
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

// ---- A-B loop ----------------------------------------------------------------------------------------------------

test('A-B: set, swap when B is before A, wrap while playing, clear', () => {
  const { s, engine, run } = setup();
  run({ type: 'seekFrame', frame: 100 }, { type: 'toggleAbMark', end: 'a' });
  assert.strictEqual(s.chrome.value.toast.text, 'Range start 0:04.00 (B sets the end)');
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
  assert.deepStrictEqual(s.transport.value.ab, { a: null, b: null, isRange: false });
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
  assert.deepStrictEqual(host.sentOf('leaveCompare').pop(), { type: 'leaveCompare', keepId: 'b' });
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
  assert.deepStrictEqual(s.layout.value.picture, { mode: 'fit', zoom: 1, cx: 0.5, cy: 0.5, zoomed: false });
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
  run({ type: 'noticeAction', id: 'slow', actionId: 'go' });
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
  run({ type: 'toggleFocusMode' });
  assert.strictEqual(s.chrome.value.focusMode, true);
  assert.deepStrictEqual(host.sentOf('focusMode').pop(), { type: 'focusMode', active: true });
  host.emit({ type: 'focusMode', active: false });
  assert.strictEqual(s.chrome.value.focusMode, false);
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
    [a.folderRail, a.nextInFolder, a.setupFfmpeg, a.transcode, a.focusMode, a.subtitles, a.inspector, a.copy],
    [false, false, false, false, false, false, false, true],
  );
  host.clear();
  run(
    { type: 'toggleRail' }, { type: 'setRailWidth', width: 300 }, { type: 'nextInFolder', direction: 1 },
    { type: 'setOnEnd', mode: 'next' }, { type: 'toggleFocusMode' }, { type: 'setTranscodeMode', mode: 'always' },
    { type: 'setupFfmpeg' }, { type: 'openPanel', panel: 'tracks' }, { type: 'openPanel', panel: 'inspect' },
  );
  assert.deepStrictEqual(host.sent, []);
  assert.strictEqual(s.chrome.value.rail.open, false);
  assert.strictEqual(s.chrome.value.rail.width, 240);
  assert.strictEqual(s.transport.value.onEnd, 'off');
  assert.strictEqual(s.chrome.value.focusMode, false);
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

// ---- lifecycle ---------------------------------------------------------------------------------------------------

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

test('bundles: the session and the webview UI share one signals runtime in a page', () => {
  const ctx = vm.createContext({});
  for (const f of ['session-core.js', 'webview-ui.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', 'media', 'dist', f), 'utf8'), ctx, { filename: f });
  }
  ctx.deps = { engine: new FakeMediaEngine(), host: new FakePlatformHost(), scheduler: createVirtualClock() };
  const seen = vm.runInContext(`
    const s = new VpeSession.SessionController(deps);
    const seen = [];
    VpeWebviewUi.effect(() => { seen.push(s.transport.value.rate); });
    s.execute({ type: 'setRate', rate: 2 });
    seen;
  `, ctx);
  assert.deepStrictEqual([...seen], [1, 2]);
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
  assert.strictEqual(clock.pending(), 0);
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

test('the bundle exposes only the facade and frozen constants', () => {
  assert.deepStrictEqual(Object.keys(Session).sort(),
    ['LOADING_DELAY_MS', 'MAX_VIDEOS_LIMIT', 'RATE_MAX', 'RATE_MIN', 'RATE_PRESETS', 'SessionController', 'TOAST_MS']);
  assert.ok(Object.isFrozen(Session.RATE_PRESETS));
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
  console.log(`session_controller: ${cases.length} cases passed`);
}
