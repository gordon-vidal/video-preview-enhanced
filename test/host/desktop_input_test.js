'use strict';
const noVideo = require('../lib/no_video_guard').guardNoVideo();
const { finish } = require('../lib/finish');
// Millisecond tests for the desktop input adapter (media/ui/DesktopInputAdapter.ts, bundled in media/dist/webview-ui.js)
// on the strict fake DOM (test/host/fake-dom.js): per surface, DOM events in and the sink's commands out. The bar: seek
// hover and scrub (with the SeekTip view), the speed wheel. The stage: wheel step, Ctrl+wheel zoom, drag to pan, the
// Spotlight splitter and the Split Wipe divider. The tiles: drag to reorder / swap / dock, hover, right-click. Clocks are
// injected; there is no layout, so every rect comes from setRect. Nothing decodes video.
const assert = require('assert');
const { DesktopInputAdapter, SeekTip, SeekBarMapper, formatSeekAria } = require('../../media/dist/webview-ui');
const PUI = require('../../media/player-ui');
const Grid = require('../../media/compare-grid');
const { createDom, listenerCensus } = require('./fake-dom');

let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};
const diff = (a, b) => Object.keys({ ...a, ...b }).filter((k) => (a[k] || 0) !== (b[k] || 0));

// ---- the bar ----

function barSetup() {
  const dom = createDom('<div id="bar"><input id="seek" type="range" min="0" max="99"><div id="tip" hidden></div><button id="rate">1×</button></div>');
  const { win, $, setRect } = dom;
  const seek = $('seek'), tip = $('tip');
  seek.max = '99';
  setRect(seek, { left: 100, width: 400 });
  const s = { info: { frames: 100, fps: 25, duration: 4, formatTime: (t) => `${t.toFixed(2)}s` }, points: [], hides: [], rates: [] };
  const view = new SeekTip({
    seek, tip, mapper: new SeekBarMapper(), getInfo: () => s.info,
    onPoint: (t, scrub, place) => s.points.push({ t, scrub, place }), onHide: (imm) => s.hides.push(imm),
  });
  const input = new DesktopInputAdapter();
  const bar = input.bindBar({ seek, rate: $('rate'), win }, { scrub: view, rateWheel: (dir, fine) => s.rates.push([dir, fine]) });
  return { ...dom, seek, tip, s, input, bar };
}

test('seek hover: the tip names time and frame, clamped 30 px from the ends; the thumbnail follows', () => {
  const { seek, tip, s } = barSetup();
  seek.fire('mousemove', { clientX: 300 });
  assert.deepStrictEqual([tip.hidden, tip.textContent, tip.style.left], [false, '2.00s · #51', '200px']);
  assert.deepStrictEqual(s.points.at(-1), { t: 2, scrub: false, place: { px: 200, width: 400 } });
  seek.fire('mousemove', { clientX: 105 });
  assert.strictEqual(tip.style.left, '30px');
  seek.fire('pointermove', { clientX: 499 });
  assert.strictEqual(tip.style.left, '370px');
  seek.fire('mousemove', { clientX: 50 });
  assert.strictEqual(tip.textContent, '0.00s · #1', 'left of the bar: the first frame');
  s.info = { ...s.info, letter: 'A' };
  seek.fire('mousemove', { clientX: 500 });
  assert.strictEqual(tip.textContent, 'A 3.96s · #100', 'Compare: the clock tile\'s letter first');
  s.info = { frames: 0, fps: 25, duration: 10, formatTime: (t) => `${t}s` };
  seek.fire('mousemove', { clientX: 200 });
  assert.strictEqual(tip.textContent, '2.5s', 'frames unknown yet: the time alone');
  s.info = null;
  tip.textContent = 'old';
  seek.fire('mousemove', { clientX: 200 });
  assert.strictEqual(tip.textContent, 'old', 'nothing to show yet');
  seek.fire('mouseleave');
  seek.fire('pointerleave');
  assert.deepStrictEqual([tip.hidden, s.hides], [true, [false, false]], 'leaving hides it, not at once');
});

test('seek scrub: follows the slider, off the bar too; release or pointercancel off the bar hides; cancel() is immediate', () => {
  const { seek, tip, s, win, bar } = barSetup();
  seek.fire('pointerdown', { button: 0, clientX: 300 });
  assert.ok(bar.scrubbing());
  assert.strictEqual(s.points.at(-1).scrub, true, 'a press asks for scrub thumbnails');
  seek.fire('mousemove', { clientX: 120 });
  assert.strictEqual(tip.textContent, '2.00s · #51', 'the pointer is ignored while scrubbing');
  seek.value = '99';
  seek.fire('input');
  assert.deepStrictEqual([tip.textContent, s.points.at(-1).scrub], ['3.96s · #100', true]);
  seek.fire('mouseleave');
  assert.strictEqual(tip.hidden, false, 'scrubbing off the bar keeps the tip');
  win.fire('pointerup');
  assert.deepStrictEqual([bar.scrubbing(), tip.hidden], [false, true], 'released off the bar: hidden');
  seek.fire('pointerdown', { button: 0, clientX: 300 });
  seek.fire('mousemove', { clientX: 300 });
  win.fire('pointercancel');
  assert.deepStrictEqual([bar.scrubbing(), tip.hidden], [false, false], 'ended over the bar: the tip stays for the next move');
  seek.value = '0';
  seek.fire('input');
  assert.strictEqual(tip.textContent, '2.00s · #51', 'input after the scrub does not move the tip');
  seek.fire('pointerdown', { button: 2 });
  assert.ok(!bar.scrubbing(), 'a right press is no scrub');
  seek.fire('pointerdown', { button: 0 });
  bar.cancel();
  assert.deepStrictEqual([bar.scrubbing(), s.hides.at(-1)], [false, true]);
  assert.strictEqual(formatSeekAria({ letter: 'A', timeText: '0:01.000', durText: '0:10.000', frame: 29 }), 'A 0:01.000 of 0:10.000, frame 30');
  assert.strictEqual(formatSeekAria({ timeText: '0:01.000', durText: '0:10.000' }), '0:01.000 of 0:10.000');
});

test('speed wheel: a notch is one preset step, Shift a fine step (deltaX on Windows); touchpad deltas add up', () => {
  const { $, s } = barSetup();
  const wheel = (init) => $('rate').fire('wheel', init);
  assert.ok(wheel({ deltaY: -100 }).defaultPrevented);
  wheel({ deltaY: 0, deltaX: 120, shiftKey: true });
  assert.ok(!wheel({ deltaY: 0 }).defaultPrevented, 'no delta: the page keeps it');
  wheel({ deltaY: 20, deltaMode: 0 });
  wheel({ deltaY: 20, deltaMode: 0 });
  assert.strictEqual(s.rates.length, 2, 'under a notch: nothing yet');
  wheel({ deltaY: 20, deltaMode: 0 });
  wheel({ deltaY: 1, deltaMode: 1 });
  assert.deepStrictEqual(s.rates, [[1, false], [-1, true], [-1, false], [-1, false]], 'line mode: every tick steps');
});

// ---- the stage ----

function stageSetup(extra = {}) {
  const dom = createDom('<div id="stage"><canvas id="cv"></canvas><button id="btn">x</button><div class="pill" data-zoom-drag="1">'
    + '<span id="grip">::</span></div><div id="splitter"></div><div id="divider" role="slider" tabindex="0"></div></div>');
  const { win, $ } = dom;
  const s = { playing: false, zoomed: false, blocked: false, refuse: false, t: 1000, steps: [], zooms: [], pans: [], starts: 0, ratios: [], keys: [] };
  const input = new DesktopInputAdapter({ now: () => s.t });
  const binding = input.bindStage({ stage: $('stage'), splitter: $('splitter'), divider: $('divider'), win }, {
    isPlaying: () => s.playing, isZoomed: () => s.zoomed, isBlocked: () => s.blocked,
    stepWheel: (d, sh) => s.steps.push([d, sh]), zoomWheel: (f, x, y) => s.zooms.push([f, x, y]),
    panStart: () => { s.starts++; return !s.refuse; }, panMove: (dx, dy) => s.pans.push([dx, dy]),
    splitter: {
      canStart: () => !extra.noSplitter, dragTo: (at) => s.ratios.push(['spl', at.clientY]),
      key: (e) => e.key === 'Home' && !!s.keys.push('spl Home'), reset: () => s.keys.push('spl reset'),
    },
    divider: { dragTo: (at) => s.ratios.push(['div', at.clientX]), key: (e) => e.key === 'End' && !!s.keys.push('div End') },
  });
  return { ...dom, s, input, binding, stage: $('stage') };
}

test('wheel: paused steps (Shift bigger, deltaX on Windows); playing leaves it; Ctrl/Meta zoom; blocked eats it', () => {
  const { $, s } = stageSetup();
  const wheel = (init) => $('cv').fire('wheel', init);
  assert.ok(wheel({ deltaY: 100 }).defaultPrevented);
  wheel({ deltaY: -3 });
  wheel({ deltaY: 100, shiftKey: true });
  wheel({ deltaY: 0, deltaX: -120, shiftKey: true });
  wheel({ deltaY: 0, deltaX: 120 });
  assert.deepStrictEqual(s.steps, [[1, false], [-1, false], [1, true], [-1, true]], 'one step per tick; a plain horizontal scroll is none');
  s.playing = true;
  assert.ok(!wheel({ deltaY: 100 }).defaultPrevented);
  assert.strictEqual(s.steps.length, 4);
  assert.ok(wheel({ deltaY: -100, ctrlKey: true, clientX: 10, clientY: 20 }).defaultPrevented, 'zoom also while playing');
  assert.ok(Math.abs(s.zooms[0][0] - Math.exp(0.2)) < 1e-12);
  assert.deepStrictEqual(s.zooms[0].slice(1), [10, 20]);
  wheel({ deltaY: 5000, metaKey: true });
  assert.ok(Math.abs(s.zooms[1][0] - Math.exp(-0.6)) < 1e-12, 'deltaY clamped to 300');
  s.playing = false;
  s.blocked = true;
  assert.ok(wheel({ deltaY: 100 }).defaultPrevented);
  wheel({ deltaY: 100, ctrlKey: true });
  assert.deepStrictEqual([s.steps.length, s.zooms.length], [4, 2], 'a tile drag owns the pointer');
});

test('pan: only zoomed, past 4 px, one pointer; the click after is guarded 300 ms; Esc and pointer loss cancel', () => {
  const { $, s, win, stage, binding } = stageSetup();
  const cv = $('cv');
  cv.fire('pointerdown', { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  cv.fire('pointermove', { pointerId: 1, clientX: 50, clientY: 0 });
  assert.deepStrictEqual([s.starts, s.pans.length], [0, 0], 'not zoomed: no pan');
  s.zoomed = true;
  cv.fire('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
  cv.fire('pointermove', { pointerId: 1, clientX: 102, clientY: 102 });
  assert.deepStrictEqual([s.starts, s.pans.length, stage.hasPointerCapture(1)], [1, 0, false], 'under 4 px');
  cv.fire('pointermove', { pointerId: 2, clientX: 200, clientY: 200 });
  assert.strictEqual(s.pans.length, 0, 'another pointer is ignored');
  cv.fire('pointermove', { pointerId: 1, clientX: 104, clientY: 100 });
  assert.deepStrictEqual(s.pans, [[4, 0]]);
  assert.ok(stage.hasPointerCapture(1) && stage.classList.contains('panning') && binding.panning());
  cv.fire('pointermove', { pointerId: 1, clientX: 90, clientY: 130 });
  assert.deepStrictEqual(s.pans.at(-1), [-10, 30], 'from the press');
  s.t = 2000;
  cv.fire('pointerup', { pointerId: 1 });
  assert.ok(!stage.classList.contains('panning') && !stage.hasPointerCapture(1));
  assert.ok(binding.wasRecentPan(2299) && !binding.wasRecentPan(2300), 'click guard 300 ms');
  assert.ok(binding.wasRecentDrag());
  s.t = 5000;
  cv.fire('pointerdown', { button: 0, pointerId: 3, clientX: 0, clientY: 0 });
  cv.fire('pointerup', { pointerId: 3 });
  assert.ok(!binding.wasRecentPan(5001), 'a press with no move is a click');
  const before = s.starts;
  cv.fire('pointerdown', { button: 2, pointerId: 4 });
  $('btn').fire('pointerdown', { button: 0, pointerId: 4 });
  $('grip').fire('pointerdown', { button: 0, pointerId: 4 });
  assert.strictEqual(s.starts, before, 'right button, controls and the ⋮⋮ grip do not pan');
  s.refuse = true;
  cv.fire('pointerdown', { button: 0, pointerId: 9, clientX: 0, clientY: 0 });
  cv.fire('pointermove', { pointerId: 9, clientX: 40, clientY: 0 });
  assert.ok(!binding.panning(), 'the sink can refuse');
  s.refuse = false;
  cv.fire('pointerdown', { button: 0, pointerId: 5, clientX: 0, clientY: 0 });
  cv.fire('pointermove', { pointerId: 5, clientX: 10, clientY: 0 });
  const esc = win.fire('keydown', { key: 'Escape' });
  assert.ok(esc.defaultPrevented && esc.propagationStopped, 'the Esc that ends a pan is not a player key');
  assert.ok(!binding.wasRecentPan(s.t + 1) && !stage.classList.contains('panning'));
  cv.fire('pointermove', { pointerId: 5, clientX: 50, clientY: 0 });
  assert.deepStrictEqual(s.pans.at(-1), [10, 0], 'no moves after a cancel');
  cv.fire('pointerdown', { button: 0, pointerId: 6, clientX: 0, clientY: 0 });
  assert.ok(!win.fire('keydown', { key: 'Escape' }).defaultPrevented, 'Esc before a move is the page\'s');
  for (const type of ['pointercancel', 'lostpointercapture']) {
    cv.fire('pointerdown', { button: 0, pointerId: 7, clientX: 0, clientY: 0 });
    cv.fire('pointermove', { pointerId: 7, clientX: 0, clientY: 9 });
    stage.fire(type, { pointerId: 7 });
    const n = s.pans.length;
    cv.fire('pointermove', { pointerId: 7, clientX: 0, clientY: 40 });
    assert.ok(!binding.panning() && s.pans.length === n, type);
  }
  cv.fire('pointerdown', { button: 0, pointerId: 8, clientX: 0, clientY: 0 });
  cv.fire('pointermove', { pointerId: 8, clientX: 0, clientY: 9 });
  binding.cancel();
  assert.ok(!binding.panning() && !stage.classList.contains('panning'), 'cancel() lets go');
});

test('Split Wipe divider: the press stays on it, one pointer drags, keys move it, a moved release guards the click', () => {
  const d = createDom('<div id="stage"><div class="cell split"><div id="divider" role="slider" tabindex="0"></div></div></div>');
  const dv = d.$('divider');
  const stageRect = { left: 50, top: 0, width: 800, height: 400 };
  const pic = { x: 100, w: 600 };
  let split = 0.5;
  let t = 0;
  let stageClicks = 0;
  d.$('stage').addEventListener('click', () => stageClicks++);
  const input = new DesktopInputAdapter({ now: () => t });
  const binding = input.bindStage({ stage: d.$('stage'), divider: dv, win: d.win }, {
    isPlaying: () => false, isZoomed: () => false, isBlocked: () => false, stepWheel() {}, zoomWheel() {}, panStart: () => false, panMove() {},
    divider: {
      dragTo: (at) => { const r = PUI.splitRatioAt(at.clientX, stageRect, pic); if (r !== null) split = r; },
      key: (e) => { const n = PUI.splitKeyRatio(e, split); if (n === null) return false; split = Math.max(0, Math.min(1, n)); return true; },
    },
  });
  dv.fire('pointerdown', { button: 2, pointerId: 7, clientX: 450 });
  dv.fire('pointermove', { pointerId: 7, clientX: 250 });
  assert.strictEqual(split, 0.5, 'a right-button press is not a drag');
  const down = dv.fire('pointerdown', { button: 0, pointerId: 7, clientX: 450 });
  assert.ok(down.defaultPrevented && down.propagationStopped && dv.hasPointerCapture(7));
  dv.fire('pointerdown', { button: 0, pointerId: 8, clientX: 60 });
  dv.fire('pointermove', { pointerId: 8, clientX: 60 });
  dv.fire('pointerup', { pointerId: 8 });
  assert.strictEqual(split, 0.5, 'a second pointer neither moves nor ends the drag');
  dv.fire('pointermove', { pointerId: 7, clientX: 50 + 250 });
  assert.strictEqual(split, 0.25, 'over the letterboxed picture');
  dv.fire('pointermove', { pointerId: 7, clientX: 50 + 799 });
  assert.strictEqual(split, 1);
  t = 100;
  dv.fire('pointerup', { pointerId: 7 });
  dv.fire('pointermove', { pointerId: 7, clientX: 50 + 400 });
  assert.strictEqual(split, 1, 'no move after the release');
  assert.ok(binding.wasRecentDrag(), 'the click that ends the drag is not a tile click');
  dv.fire('click', { button: 0 });
  assert.strictEqual(stageClicks, 0, 'a click on the divider stays there');
  t = 1000;
  dv.fire('pointerdown', { button: 0, pointerId: 9, clientX: 450 });
  dv.fire('pointerup', { pointerId: 9 });
  assert.ok(!binding.wasRecentDrag(), 'a release without a move guards nothing');
  const key = (k, shiftKey = false) => dv.fire('keydown', { key: k, shiftKey });
  key('Home');
  key('ArrowLeft');
  assert.strictEqual(split, 0);
  assert.ok(key('ArrowRight', true).propagationStopped && Math.abs(split - 0.1) < 1e-9, 'Shift+→ 10 %, not also a player key');
  assert.strictEqual(key('Enter').defaultPrevented, false, 'other keys go on');
});

test('Spotlight splitter: only when the sink allows, dragging class, any release guards, double-click resets', () => {
  const { $, s, binding } = stageSetup();
  const spl = $('splitter');
  s.t = 0;
  spl.fire('pointerdown', { button: 0, pointerId: 4, clientY: 37 });
  assert.ok(spl.classList.contains('dragging') && spl.hasPointerCapture(4));
  spl.fire('pointermove', { pointerId: 9, clientY: 300 });
  spl.fire('pointermove', { pointerId: 4, clientY: 100 });
  assert.deepStrictEqual(s.ratios, [['spl', 100]]);
  spl.fire('pointercancel', { pointerId: 4 });
  spl.fire('pointermove', { pointerId: 4, clientY: 200 });
  assert.ok(!spl.classList.contains('dragging') && !spl.hasPointerCapture(4) && s.ratios.length === 1, 'pointercancel ends it');
  s.t = 1000;
  spl.fire('pointerdown', { button: 0, pointerId: 5, clientY: 37 });
  spl.fire('pointerup', { pointerId: 5 });
  assert.ok(binding.wasRecentDrag(), 'a release, moved or not');
  assert.ok(spl.fire('keydown', { key: 'Home' }).defaultPrevented);
  assert.ok(!spl.fire('keydown', { key: 'x' }).defaultPrevented);
  spl.fire('dblclick');
  assert.deepStrictEqual(s.keys, ['spl Home', 'spl reset']);
  const n = stageSetup({ noSplitter: true });
  n.$('splitter').fire('pointerdown', { button: 0, pointerId: 1, clientY: 37 });
  assert.ok(!n.$('splitter').classList.contains('dragging'), 'not in Spotlight: no drag');
});

test('Spotlight splitter and Split Wipe divider: losing the pointer capture ends the drag like pointercancel', () => {
  const { $, s, binding } = stageSetup();
  for (const [id, name] of [['splitter', 'spl'], ['divider', 'div']]) {
    const el = $(id);
    s.ratios.length = 0;
    el.fire('pointerdown', { button: 0, pointerId: 6, clientX: 10, clientY: 37 });
    el.fire('pointermove', { pointerId: 6, clientX: 50, clientY: 100 });
    el.fire('lostpointercapture', { pointerId: 6 });
    el.fire('pointermove', { pointerId: 6, clientX: 90, clientY: 200 });
    assert.strictEqual(s.ratios.length, 1, `${name}: no move after the capture is lost`);
    assert.ok(!el.classList.contains('dragging'), `${name}: no dragging class`);
    assert.ok(binding.wasRecentDrag(), `${name}: guards the next tile click`);
    el.fire('pointerdown', { button: 0, pointerId: 7, clientX: 10, clientY: 37 });
    el.fire('pointermove', { pointerId: 7, clientX: 60, clientY: 120 });
    assert.strictEqual(s.ratios.length, 2, `${name}: the next press drags again`);
    el.fire('pointerup', { pointerId: 7 });
  }
});

// ---- the tiles ----

const W = 800, H = 600;
/** Grid 2x2 (cells by order index) or Spotlight (main on `dock` + a strip of the rest). */
function cellsFor(order, dock, mode) {
  if (mode === 'spotlight') {
    const main = { top: [0, 0, W, 400], bottom: [0, 200, W, 400], left: [0, 0, 560, H], right: [240, 0, 560, H] }[dock];
    const strip = { top: [0, 400, W, 200], bottom: [0, 0, W, 200], left: [560, 0, 240, H], right: [0, 0, 240, H] }[dock];
    const n = order.length - 1;
    const horiz = dock === 'top' || dock === 'bottom';
    const cells = [{ x: main[0], y: main[1], w: main[2], h: main[3], tiles: [order[0]] }];
    order.slice(1).forEach((v, k) => {
      const [sx, sy, sw, sh] = strip;
      cells.push(horiz ? { x: sx + (sw / n) * k, y: sy, w: sw / n, h: sh, tiles: [v] } : { x: sx, y: sy + (sh / n) * k, w: sw, h: sh / n, tiles: [v] });
    });
    return cells;
  }
  return order.map((v, k) => ({ x: (k % 2) * 400, y: Math.floor(k / 2) * 300, w: 400, h: 300, tiles: [v] }));
}

function tileSetup({ mode = 'grid', order = [0, 1, 2, 3], dock = 'top', zoomed = false, menu = true } = {}) {
  const dom = createDom(
    '<div id="stage"><div id="cells"></div><div id="splitter"></div><div id="menu" hidden></div></div><button id="other">x</button>',
  );
  const { win, $, setRect } = dom;
  const stage = $('stage'), cellsEl = $('cells');
  setRect(stage, { left: 100, top: 50, width: W, height: H });
  const st = { mode, order: order.slice(), dock, zoomed, split: null };
  const els = {};
  for (const c of cellsFor(st.order, st.dock, st.mode)) {
    const v = c.tiles[0];
    cellsEl.insertAdjacentHTML('beforeend',
      `<div class="cell" data-tile="${v}"><div class="ov"><div class="pill"><span class="grip" data-zoom-drag="1">⋮⋮</span>`
      + `<button class="mute-mini" data-act="mute" data-i="${v}">s</button></div></div>`
      + `<div class="move"><button data-act="move" data-i="${v}" data-d="-1">u</button></div><div class="pic"></div></div>`);
    els[v] = cellsEl.lastElementChild;
    setRect(els[v], { left: 100 + c.x, top: 50 + c.y, width: c.w, height: c.h });
  }
  const log = [];
  let clock = 1000;
  const input = new DesktopInputAdapter({ now: () => clock });
  const drag = input.bindTiles({ stage, cells: cellsEl, win }, {
    layout: () => ({ mode: st.mode, dock: st.dock }),
    order: () => st.order,
    cellsFor: (o, d) => cellsFor(o, d, st.mode),
    isZoomed: () => st.zoomed,
    detectEdgeDock: Grid.detectEdgeDock,
    moveTile: Grid.moveTile,
    split: () => st.split,
    preview: (p) => log.push(['preview', p]),
    commitOrder: (o, f, t) => log.push(['order', o, f, t]),
    commitDock: (e) => log.push(['dock', e]),
    busy: (b) => log.push(['busy', b]),
    cancel: () => log.push(['cancel']),
    hoverChange: (n, p) => log.push(['hover', n, p]),
    openMenu: (tile, x, y) => menu && !!log.push(['menu', tile, x, y]),
  });
  const at = (x, y) => ({ clientX: 100 + x, clientY: 50 + y, pointerId: 7, button: 0 });
  const press = (el, x, y, init = {}) => el.fire('pointerdown', { ...at(x, y), ...init });
  const move = (x, y) => stage.fire('pointermove', at(x, y));
  const up = (x, y) => stage.fire('pointerup', at(x, y));
  const previews = () => log.filter((l) => l[0] === 'preview').map((l) => l[1]);
  const commits = () => log.filter((l) => l[0] !== 'preview' && l[0] !== 'hover');
  return { dom, win, stage, cellsEl, els, st, drag, input, log, press, move, up, previews, commits, tick: (ms) => { clock += ms; } };
}

test('tile drag: under 6 px is a click; past it the tile lifts, previews and commits on drop', () => {
  const s = tileSetup();
  s.press(s.els[0].querySelector('.pic'), 50, 50);
  s.move(53, 54);
  s.up(53, 54);
  assert.deepStrictEqual([s.drag.isDragging(), s.commits(), s.drag.wasRecentDrag()], [false, [], false], 'a click, not a drop');
  s.press(s.els[0].querySelector('.pic'), 50, 50);
  s.move(60, 50);
  assert.ok(s.drag.isDragging() && s.drag.liftedVideo() === 0);
  assert.ok(s.stage.classList.contains('tile-dragging') && s.els[0].classList.contains('lifted') && s.stage.hasPointerCapture(7));
  assert.deepStrictEqual(s.commits()[0], ['busy', true]);
  s.move(600, 450);
  const p = s.previews().pop();
  assert.deepStrictEqual([p.order, p.changed, p.skeleton.label, [p.skeleton.rect.x, p.skeleton.rect.y], [p.dx, p.dy]],
    [[1, 2, 3, 0], true, 'Move here', [400, 300], [550, 400]]);
  s.move(601, 451);
  assert.strictEqual(s.previews().pop().changed, false, 'same target: no relayout');
  s.up(600, 450);
  assert.deepStrictEqual(s.commits().slice(-2), [['busy', false], ['order', [1, 2, 3, 0], 0, 3]], 'one commit');
  assert.ok(!s.drag.isDragging() && !s.stage.classList.contains('tile-dragging') && !s.stage.hasPointerCapture(7));
  assert.ok(s.drag.wasRecentDrag());
  s.tick(300);
  assert.ok(!s.drag.wasRecentDrag(), 'the release guard lasts 300 ms');
  assert.ok(s.stage.fire('dragstart').defaultPrevented, 'no native drag ghost');
});

test('tile drag: off-tile reverts; Spotlight swap and dock; back on its dock is no change', () => {
  const g = tileSetup({ order: [0, 1, 2] });
  g.press(g.els[0].querySelector('.pic'), 50, 50);
  g.move(450, 50);
  g.move(600, 450);
  const p = g.previews().pop();
  assert.deepStrictEqual([p.order, p.skeleton, p.changed], [[0, 1, 2], null, true]);
  g.up(600, 450);
  assert.deepStrictEqual(g.commits().slice(-2), [['busy', false], ['cancel']]);

  const sw = tileSetup({ mode: 'spotlight', order: [0, 1, 2, 3] });
  sw.press(sw.els[2].querySelector('.pic'), 400, 500);
  sw.move(400, 200);
  const q = sw.previews().pop();
  assert.deepStrictEqual([q.order, q.skeleton.label, [q.skeleton.rect.w, q.skeleton.rect.h]], [[2, 1, 0, 3], 'Swap into Spotlight', [800, 400]]);
  sw.move(50, 500);
  assert.deepStrictEqual(sw.previews().pop().order, [0, 2, 1, 3], 'along the strip: a move');
  sw.move(400, 200);
  sw.up(400, 200);
  assert.deepStrictEqual(sw.commits().pop(), ['order', [2, 1, 0, 3], 2, 0]);

  const dk = tileSetup({ mode: 'spotlight', order: [0, 1, 2], dock: 'top' });
  dk.press(dk.els[0].querySelector('.pic'), 400, 200);
  dk.move(400, 300);
  assert.deepStrictEqual([dk.previews().at(-1).dock, dk.previews().at(-1).skeleton.label], ['top', 'Spotlight (top)']);
  dk.move(40, 300);
  const r = dk.previews().pop();
  assert.deepStrictEqual([r.dock, r.skeleton.label, r.skeleton.sub], ['left', 'Dock Spotlight left', { x: 560, y: 0, w: 240, h: H }]);
  dk.move(400, 590);
  dk.up(400, 590);
  assert.deepStrictEqual(dk.commits().slice(-2), [['busy', false], ['dock', 'bottom']]);

  const back = tileSetup({ mode: 'spotlight', order: [0, 1], dock: 'top' });
  back.press(back.els[0].querySelector('.pic'), 400, 200);
  back.move(400, 30);
  back.up(400, 30);
  assert.deepStrictEqual(back.commits().pop(), ['cancel']);
});

test('tile drag: Escape, pointercancel, lostpointercapture and cancel() revert; nothing commits after', () => {
  for (const how of ['escape', 'pointercancel', 'lostpointercapture', 'api']) {
    const s = tileSetup();
    s.press(s.els[0].querySelector('.pic'), 50, 50);
    s.move(600, 450);
    if (how === 'escape') {
      const e = s.win.fire('keydown', { key: 'Escape' });
      assert.ok(e.defaultPrevented && e.propagationStopped, 'the drag\'s Escape, not the page\'s');
    } else if (how === 'api') s.drag.cancel();
    else s.stage.fire(how, { pointerId: 7 });
    assert.ok(!s.drag.isDragging() && !s.stage.classList.contains('tile-dragging') && !s.els[0].classList.contains('lifted'), how);
    assert.deepStrictEqual(s.commits().slice(-2), [['busy', false], ['cancel']], how);
    s.up(600, 450);
    assert.strictEqual(s.commits().filter((l) => l[0] === 'order').length, 0, `${how}: the later release commits nothing`);
    assert.strictEqual(s.win.listenerCount('keydown'), 0, `${how}: the Escape listener is gone`);
    assert.ok(!s.win.fire('keydown', { key: 'Escape' }).defaultPrevented, 'Escape is the page\'s again');
  }
});

test('tile drag: one pointer; zoomed only the grip; never from buttons, the splitter, the menu, Split Wipe or one tile', () => {
  const s = tileSetup();
  s.press(s.els[0].querySelector('.pic'), 50, 50);
  s.stage.fire('pointermove', { clientX: 700, clientY: 500, pointerId: 9 });
  s.stage.fire('pointercancel', { pointerId: 9 });
  s.move(600, 450);
  assert.ok(s.drag.isDragging(), 'another pointer neither moves nor ends it');
  s.up(600, 450);
  const z = tileSetup({ zoomed: true });
  z.press(z.els[0].querySelector('.pic'), 50, 50);
  z.move(600, 450);
  assert.ok(!z.drag.isDragging(), 'zoomed: the picture pans');
  z.up(600, 450);
  z.press(z.els[0].querySelector('.grip'), 50, 50);
  z.move(600, 450);
  assert.ok(z.drag.isDragging(), 'the grip lifts');
  const b = tileSetup();
  for (const el of [b.els[0].querySelector('.mute-mini'), b.els[0].querySelector('[data-act="move"]'), b.dom.$('splitter'), b.dom.$('menu')]) {
    b.press(el, 50, 50);
    b.move(600, 450);
    assert.ok(!b.drag.isDragging(), el.className || el.id);
    b.up(600, 450);
  }
  b.press(b.els[0].querySelector('.pic'), 50, 50, { button: 2 });
  b.move(600, 450);
  assert.deepStrictEqual([b.drag.isDragging(), b.commits()], [false, []], 'right button: the menu, not a drag');
  for (const o of [{ mode: 'split' }, { order: [0] }]) {
    const t = tileSetup(o);
    t.press(t.els[0].querySelector('.pic'), 50, 50);
    t.move(600, 450);
    assert.ok(!t.drag.isDragging(), JSON.stringify(o));
  }
});

test('tile hover and right-click: the tile under the pointer, Split Wipe by the divider', () => {
  const s = tileSetup({ order: [2, 3] });
  const pic = (v) => s.els[v].querySelector('.pic');
  pic(2).fire('pointermove', { clientX: 150 });
  pic(2).fire('pointermove', { clientX: 155 });
  pic(3).fire('pointermove', { clientX: 600 });
  assert.strictEqual(s.drag.hovered(), 3);
  s.cellsEl.fire('pointerleave', { bubbles: false });
  assert.strictEqual(s.drag.hovered(), null);
  assert.deepStrictEqual(s.log.filter((l) => l[0] === 'hover'), [['hover', 2, null], ['hover', 3, 2], ['hover', null, 3]]);
  const menu = pic(3).fire('contextmenu', { clientX: 600, clientY: 70 });
  assert.ok(menu.defaultPrevented && menu.propagationStopped, 'the tile menu opened: the page\'s stays shut');
  assert.deepStrictEqual(s.log.pop(), ['menu', 3, 600, 70]);
  assert.ok(!s.dom.$('splitter').fire('contextmenu', { clientX: 1 }).defaultPrevented, 'not on a tile: the page\'s menu');
  const single = tileSetup({ order: [2], menu: false });
  assert.ok(!single.els[2].querySelector('.pic').fire('contextmenu', { clientX: 150 }).defaultPrevented, 'the sink declined');

  s.els[2].setAttribute('data-tile', 'split');
  s.st.split = { tiles: [4, 5], picX: 0, picW: 800, ratio: 0.25 };
  pic(2).fire('pointermove', { clientX: 100 + 199 });
  assert.strictEqual(s.drag.hovered(), 4);
  pic(2).fire('pointermove', { clientX: 100 + 201 });
  assert.strictEqual(s.drag.hovered(), 5);
  s.st.split = null;
  pic(2).fire('pointermove', { clientX: 100 + 201 });
  assert.strictEqual(s.drag.hovered(), null, 'Split Wipe without geometry');
});

test('a bar binding also ends with the signal of the bar, while the adapter lives on', () => {
  const dom = createDom('<div id="bar"><input id="seek" type="range" min="0" max="99"><div id="tip" hidden></div><button id="rate">1×</button></div>');
  const { win, $, setRect } = dom;
  setRect($('seek'), { left: 100, width: 400 });
  const rates = [];
  const tip = new SeekTip({ seek: $('seek'), tip: $('tip'), mapper: new SeekBarMapper(), getInfo: () => ({ frames: 100, fps: 25, duration: 4, formatTime: (t) => `${t}s` }) });
  const input = new DesktopInputAdapter();
  const before = listenerCensus(dom);
  const life = new AbortController();
  input.bindBar({ seek: $('seek'), rate: $('rate'), win, signal: life.signal }, { scrub: tip, rateWheel: (d) => rates.push(d) });
  $('rate').fire('wheel', { deltaY: -100 });
  life.abort();
  $('rate').fire('wheel', { deltaY: -100 });
  $('seek').fire('mousemove', { clientX: 300 });
  assert.deepStrictEqual([rates, $('tip').hidden], [[1], true]);
  assert.deepStrictEqual(diff(before, listenerCensus(dom)), [], 'every listener is given back');
  input.bindBar({ seek: $('seek'), rate: $('rate'), win }, { scrub: tip, rateWheel: (d) => rates.push(d) });
  $('rate').fire('wheel', { deltaY: -100 });
  assert.deepStrictEqual(rates, [1, 1], 'the adapter binds again');
  input.dispose();
});

test('dispose during a seek hover hides the tip and its picture', () => {
  const { seek, tip, s, input } = barSetup();
  seek.fire('mousemove', { clientX: 300 });
  assert.strictEqual(tip.hidden, false);
  input.dispose();
  assert.deepStrictEqual([tip.hidden, s.hides], [true, [true]], 'gone at once, as a leave with no delay');
});

test('dispose gives back every listener and ends a drag', () => {
  const s = tileSetup();
  const st = stageSetup();
  const before = { tiles: listenerCensus(createDom('<div id="stage"><div id="cells"></div><div id="splitter"></div><div id="menu" hidden></div></div><button id="other">x</button>')) };
  s.press(s.els[0].querySelector('.pic'), 50, 50);
  s.move(600, 450);
  s.input.dispose();
  assert.ok(!s.stage.classList.contains('tile-dragging'), 'the drag ended');
  assert.deepStrictEqual(diff(before.tiles, listenerCensus(s.dom)), [], 'tiles');
  st.s.zoomed = true;
  st.$('cv').fire('pointerdown', { button: 0, pointerId: 1, clientX: 0, clientY: 0 });
  st.$('cv').fire('pointermove', { pointerId: 1, clientX: 40, clientY: 0 });
  const splitter = st.$('splitter');
  splitter.fire('pointerdown', { button: 0, pointerId: 2, clientX: 0, clientY: 0 });
  assert.ok(splitter.classList.contains('dragging') && splitter.hasPointerCapture(2));
  st.input.dispose();
  assert.ok(!st.stage.classList.contains('panning'), 'the pan ended');
  assert.deepStrictEqual([splitter.classList.contains('dragging'), splitter.hasPointerCapture(2)], [false, false],
    'the splitter drag ended');
  assert.ok(st.binding.wasRecentDrag(), 'like pointercancel: the splitter still guards the next tile click');
  assert.deepStrictEqual(st.s.ratios, [], 'nothing committed');
  assert.deepStrictEqual(Object.keys(listenerCensus(st)), [], 'stage');
  const b = barSetup();
  b.seek.fire('pointerdown', { button: 0, clientX: 300 });
  assert.strictEqual(b.tip.hidden, false);
  b.input.dispose();
  assert.deepStrictEqual([b.bar.scrubbing(), b.tip.hidden, b.s.hides.at(-1)], [false, true, true], 'the scrub ended at once');
  assert.deepStrictEqual(Object.keys(listenerCensus(b)), [], 'bar');
  const k = createDom('<div id="k"></div>');
  const input = new DesktopInputAdapter();
  input.bindKeyboard(k.$('k'), { ownsKey: () => false });
  input.dispose();
  input.dispose();
  assert.deepStrictEqual(Object.keys(listenerCensus(k)), [], 'keys; dispose twice is fine');
});

test('after dispose the same adapter binds again, and the next dispose ends only the new bindings', () => {
  const k = createDom('<div id="k"></div>');
  const sent = [];
  const routing = {
    ownsKey: () => false, handleToolKey: () => false, onUnhandledEscape: () => {},
    dispatch: (cmd) => !!sent.push(cmd.action),
  };
  const input = new DesktopInputAdapter();
  input.bindKeyboard(k.$('k'), routing);
  input.dispose();
  k.$('k').fire('keydown', { key: ',' });
  assert.deepStrictEqual(sent, [], 'disposed: deaf');
  input.bindKeyboard(k.$('k'), routing);
  k.$('k').fire('keydown', { key: '.' });
  assert.deepStrictEqual(sent, ['nextFrame'], 'bound again');
  const st = stageSetup();
  st.input.dispose();
  st.input.bindStage({ stage: st.stage, win: st.win }, {
    isPlaying: () => false, isZoomed: () => false, isBlocked: () => false,
    stepWheel: (d) => sent.push(`step ${d}`), zoomWheel: () => {}, panStart: () => true, panMove: () => {},
  });
  st.$('cv').fire('wheel', { deltaY: 100 });
  assert.deepStrictEqual(sent, ['nextFrame', 'step 1'], 'the stage too');
  input.dispose();
  st.input.dispose();
  assert.deepStrictEqual([...Object.keys(listenerCensus(k)), ...Object.keys(listenerCensus(st))], []);
});

const ms = noVideo.assertNoVideo('input is checked without playing video');
finish(`desktop_input_test: ${count} tests ok (${ms} ms, no video decoded)`);
