'use strict';
// Millisecond tests for the Compare tile views (media/player-ui-tiles.js, media/ui/TileMenu.ts) on the strict fake DOM
// (test/host/fake-dom.js): FLIP glide, the tiles' right-click menu, the ⓘ details card and the move-arrow helpers (the tile drag and hover are
// media/ui/DesktopInputAdapter.ts: desktop_input_test.js). Nothing decodes video; every rect comes from setRect.
const { finish } = require('../lib/finish');
const assert = require('assert');
const T = require('../../media/player-ui-tiles');
const { TileMenu, tileMenuItems } = require('../../media/dist/webview-ui');
const Grid = require('../../media/compare-grid');
const { createDom } = require('./fake-dom');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

// ---- 1. FLIP glide ----

test('glide animates position and size, then settles', () => {
  const { win, setRect, $ } = createDom('<div id="a"></div><div id="b"></div>');
  win.matchMedia = () => ({ matches: false });
  const a = $('a'), b = $('b');
  Object.assign(a.style, { left: '0px', top: '0px', width: '400px', height: '300px' });
  setRect(a, { left: 0, top: 0, width: 400, height: 300 });
  setRect(b, { left: 400, top: 0, width: 400, height: 300 });
  const g = T.createGlide({ win });
  assert.strictEqual(g.duration(), 200);
  g.capture([a, b]);
  // The new layout: a moved right and shrank; b did not move.
  setRect(a, { left: 400, top: 300, width: 200, height: 150 });
  a.style.width = '200px'; a.style.height = '150px';
  assert.strictEqual(g.play([a, b]), 1, 'only the cell that moved glides');
  assert.strictEqual(a.style.transform, '', 'played to the new place');
  assert.match(a.style.transition, /^transform 200ms cubic-bezier\(0\.2, 0, 0, 1\), width 200ms/);
  assert.strictEqual(a.style.width, '200px', 'ends at the new size');
  assert.strictEqual(b.style.transition, '');
  assert.ok(g.isActive());
  const timer = win.timers[win.timers.length - 1];
  assert.strictEqual(timer.ms, 250);
  timer.fn();
  assert.strictEqual(a.style.transition, '', 'settled: no transition left behind');
  assert.ok(!g.isActive());
});

test('glide sets the start state before the transition', () => {
  const { win, setRect, $ } = createDom('<div id="a"></div>');
  win.matchMedia = () => ({ matches: false });
  const a = $('a');
  setRect(a, { left: 10, top: 20, width: 100, height: 100 });
  const g = T.createGlide({ win });
  g.capture([a]);
  setRect(a, { left: 110, top: 70, width: 100, height: 100 });
  // Record the transform as it was at the reflow (offsetWidth read).
  let atReflow = null;
  Object.defineProperty(a, 'offsetWidth', { get() { atReflow = { t: a.style.transform, tr: a.style.transition }; return 100; } });
  g.play([a]);
  assert.deepStrictEqual(atReflow, { t: 'translate(-100px, -50px)', tr: 'none' }, 'FLIP: first jump back, then play');
  assert.match(a.style.transition, /^transform 200ms/, 'no inline size: only the transform glides');
  g.cancel();
  assert.strictEqual(a.style.transform, '');
  assert.strictEqual(a.style.transition, '');
});

test('glide with prefers-reduced-motion jumps', () => {
  const { win, setRect, $ } = createDom('<div id="a"></div>');
  win.matchMedia = (q) => ({ matches: q === '(prefers-reduced-motion: reduce)' });
  const a = $('a');
  setRect(a, { left: 0, top: 0, width: 100, height: 100 });
  const g = T.createGlide({ win });
  assert.strictEqual(g.duration(), 0);
  g.capture([a]);
  setRect(a, { left: 300, top: 0, width: 100, height: 100 });
  assert.strictEqual(g.play([a]), 0);
  assert.strictEqual(a.style.transform, '');
  assert.strictEqual(a.style.transition, '');
  assert.strictEqual(win.timers.length, 0, 'no settle timer');
});

// ---- 2. the tiles' right-click menu ----

function menuSetup() {
  const dom = createDom('<div id="stage"><button id="opener">o</button></div><div id="menu" hidden></div>');
  const { doc, win, $, setRect } = dom;
  const menuEl = $('menu');
  const acts = [], closes = [];
  const life = new AbortController();
  const m = new TileMenu({ menu: menuEl, signal: life.signal, onAction: (id, ctx) => acts.push([id, ctx.tile]), onClose: (r) => closes.push(r) });
  return { dom, doc, win, $, setRect, menuEl, m, acts, closes, life };
}
const ctx = (over = {}) => ({ tile: 1, letter: 'B', playing: false, isClock: true, isSound: false, offsetHint: '+0.20 s', timeHint: '0:01.500', dense: false, canAdd: true, ...over });
const labels = (menuEl) => [...menuEl.querySelectorAll('.vpe-mi')].map((b) => b.textContent);

test('menu items, hints and checkmarks', () => {
  const s = menuSetup();
  s.$('opener').focus();
  s.m.open(10, 10, ctx());
  assert.ok(s.m.isOpen());
  assert.strictEqual(s.menuEl.dataset.tile, '1');
  assert.strictEqual(s.menuEl.getAttribute('role'), 'menu');
  assert.deepStrictEqual(labels(s.menuEl), [
    'PlaySpace', '✓B sets the clock', 'Sound from B', 'Offset of B…+0.20 s', 'Copy frame (B)', 'Copy timestamp (B)0:01.500',
    'Replace B…', 'Remove B', 'Add video…', 'Leave compare', 'Keyboard shortcuts?', 'Settings…',
  ]);
  const clockItem = s.menuEl.querySelector('[data-action="setClock"]');
  assert.strictEqual(clockItem.getAttribute('role'), 'menuitemcheckbox');
  assert.strictEqual(clockItem.getAttribute('aria-checked'), 'true');
  assert.strictEqual(s.menuEl.querySelector('[data-action="setSound"]').getAttribute('aria-checked'), 'false');
  assert.strictEqual(s.menuEl.querySelectorAll('.vpe-msep').length, 4);
  assert.strictEqual(s.doc.activeElement, s.menuEl.querySelector('.vpe-mi'), 'the first item has focus');
});

test('menu variants: playing, dense copy, sound, no add', () => {
  const s = menuSetup();
  s.m.open(10, 10, ctx({ playing: true, dense: true, isClock: false, isSound: true, canAdd: false }));
  const l = labels(s.menuEl);
  assert.strictEqual(l[0], 'PauseSpace');
  assert.ok(l.includes('Copy tile as shown (B)'));
  assert.ok(l.includes('B sets the clock'));
  assert.ok(l.includes('✓Sound from B'));
  assert.ok(!l.includes('Add video…'));
  assert.strictEqual(tileMenuItems(ctx({ canAdd: false })).filter(Boolean).length, 11);
});

test('menu position is clamped 4 px inside the viewport', () => {
  const s = menuSetup();
  s.setRect(s.menuEl, { width: 200, height: 300 });
  s.m.open(1000, 700, ctx());
  assert.strictEqual(s.menuEl.style.left, `${1024 - 200 - 4}px`);
  assert.strictEqual(s.menuEl.style.top, `${768 - 300 - 4}px`);
  s.m.open(-20, 1, ctx());
  assert.strictEqual(s.menuEl.style.left, '4px');
  assert.strictEqual(s.menuEl.style.top, '4px');
  s.m.open(50, 60, ctx());
  assert.deepStrictEqual([s.menuEl.style.left, s.menuEl.style.top], ['50px', '60px']);
});

test('menu keyboard: arrows wrap, Home / End, Enter activates without leaking', () => {
  const s = menuSetup();
  s.m.open(10, 10, ctx());
  const items = [...s.menuEl.querySelectorAll('.vpe-mi')];
  const key = (k) => s.doc.activeElement.fire('keydown', { key: k });
  let e = key('ArrowUp');
  assert.strictEqual(s.doc.activeElement, items[items.length - 1], '↑ from the first wraps to the last');
  assert.ok(e.defaultPrevented && e.propagationStopped);
  key('ArrowDown');
  assert.strictEqual(s.doc.activeElement, items[0], '↓ from the last wraps to the first');
  key('ArrowDown');
  assert.strictEqual(s.doc.activeElement, items[1]);
  key('End');
  assert.strictEqual(s.doc.activeElement, items[items.length - 1]);
  key('Home');
  assert.strictEqual(s.doc.activeElement, items[0]);
  e = key('x');
  assert.ok(!e.defaultPrevented && !e.propagationStopped, 'other keys are not the menu\'s');
  key('ArrowDown');
  let pageKeys = 0;
  s.doc.addEventListener('keydown', () => pageKeys++);
  e = key('Enter');
  assert.deepStrictEqual(s.acts, [['setClock', 1]]);
  assert.ok(!s.m.isOpen());
  assert.strictEqual(s.menuEl.textContent, '');
  assert.strictEqual(pageKeys, 0, 'Enter did not reach the page\'s keys');
  s.m.open(10, 10, ctx());
  s.doc.activeElement.fire('keydown', { key: ' ' });
  assert.deepStrictEqual(s.acts.pop(), ['playPause', 1]);
  assert.strictEqual(pageKeys, 0, 'nor did Space');
  assert.deepStrictEqual(s.closes, ['action', 'action']);
});

test('menu Escape / Tab close and refocus the opener', () => {
  for (const k of ['Escape', 'Tab']) {
    const s = menuSetup();
    s.$('opener').focus();
    s.m.open(10, 10, ctx());
    s.doc.activeElement.fire('keydown', { key: k });
    assert.ok(!s.m.isOpen(), k);
    assert.strictEqual(s.doc.activeElement, s.$('opener'), k);
    assert.deepStrictEqual(s.closes, [k === 'Tab' ? 'tab' : 'escape']);
  }
});

test('menu click on an item runs it; a click inside does not reach the page', () => {
  const s = menuSetup();
  let pageClicks = 0;
  s.doc.addEventListener('click', () => pageClicks++);
  s.m.open(10, 10, ctx());
  s.menuEl.querySelector('[data-action="remove"]').click();
  assert.deepStrictEqual(s.acts, [['remove', 1]]);
  s.m.open(10, 10, ctx());
  s.menuEl.querySelector('.vpe-msep').click();
  assert.ok(s.m.isOpen(), 'a separator is not an item');
  assert.strictEqual(pageClicks, 0);
});

test('menu outside pointerdown and window blur close it', () => {
  const s = menuSetup();
  s.m.open(10, 10, ctx());
  s.menuEl.querySelector('.vpe-mi').fire('pointerdown', {});
  assert.ok(s.m.isOpen(), 'a press inside keeps it');
  s.$('stage').fire('pointerdown', {});
  assert.ok(!s.m.isOpen());
  s.m.open(10, 10, ctx());
  s.win.fire('blur', { bubbles: false });
  assert.ok(!s.m.isOpen());
  assert.deepStrictEqual(s.closes, ['outside', 'blur']);
  s.m.close();
  assert.deepStrictEqual(s.closes, ['outside', 'blur'], 'closing a closed menu reports nothing');
  s.m.open(10, 10, ctx());
  s.life.abort();
  assert.ok(!s.m.isOpen(), 'the end of the mount closes it');
  assert.strictEqual(s.menuEl.dataset.tile, undefined);
  assert.strictEqual(s.doc.listenerCount('pointerdown'), 0);
  assert.strictEqual(s.win.listenerCount('blur'), 0);
});

// ---- 3. the ⓘ details card ----

const factsA = { title: 'a.mp4', sub: '12 MB', rows: [['Picture', '1920×1080 · 25 fps'], ['Video', 'H.264'], ['Quality', '8-bit 4:2:0'], ['Length', '0:10']] };
const clipA = { w: 1920, h: 1080, fps: 25, frames: 250, codec: 'h264' };

test('card rows: Frames second, diffs against slot A', () => {
  const factsB = { title: 'b.mkv', rows: [['Picture', '1280×720 · 25 fps'], ['Video', 'H.264'], ['Quality', '10-bit 4:2:0'], ['Length', '0:10']] };
  const clipB = { w: 1280, h: 720, fps: 25, frames: 251, codec: 'h264' };
  const rows = T.tileStatsCardRows({ clip: clipB, facts: factsB, baseClip: clipA, baseFacts: factsA, grid: Grid });
  assert.deepStrictEqual(rows.map((r) => r.label), ['Picture', 'Frames', 'Video', 'Quality', 'Length']);
  assert.deepStrictEqual(rows.map((r) => r.diff), [true, true, false, true, false]);
  // Slot A itself never differs.
  const self = T.tileStatsCardRows({ clip: clipA, facts: factsA, baseFacts: null, grid: Grid });
  assert.ok(self.every((r) => !r.diff));
  assert.strictEqual(self[1].value, '250 f');
  // No frame count: no Frames row.
  assert.ok(!T.tileStatsCardRows({ clip: { ...clipA, frames: 0 }, facts: factsA, grid: Grid }).some((r) => r.label === 'Frames'));
  // A different codec marks Video.
  const v = T.tileStatsCardRows({ clip: { ...clipA, codec: 'hevc' }, facts: factsA, baseClip: clipA, baseFacts: factsA, grid: Grid });
  assert.deepStrictEqual(v.filter((r) => r.diff).map((r) => r.label), ['Video']);
});

test('card markup, escaping and close refocus', () => {
  const { doc, $ } = createDom('<div id="cell"><div class="ov"></div><div class="tile-stats"></div></div>');
  const el = $('cell').querySelector('.tile-stats');
  const closed = [];
  const card = T.renderTileStatsCard({
    doc, el, index: 2, letter: 'C', grid: Grid, clip: { ...clipA, frames: 99 },
    facts: { ...factsA, title: '<b>&.mp4' }, baseClip: clipA, baseFacts: factsA, focusRoot: $('cell'),
    onClose: (i) => {
      closed.push(i);
      // The caller rebuilds the overlay: the pill's ⓘ is a new element.
      $('cell').querySelector('.ov').innerHTML = '<button class="mute-mini" data-act="info" data-i="2">i</button>';
    },
  });
  assert.strictEqual(card.el, el);
  const close = el.querySelector('.tile-stats-close');
  assert.strictEqual(close.getAttribute('aria-label'), 'Close details for C');
  assert.strictEqual(close.textContent, '×');
  assert.strictEqual(el.querySelector('.iname').textContent, '<b>&.mp4', 'the name is text, not markup');
  assert.strictEqual(el.querySelector('.isub').textContent, '12 MB');
  const dts = [...el.querySelectorAll('dt')].map((d) => d.textContent);
  assert.deepStrictEqual(dts.slice(0, 2), ['Picture', 'Frames']);
  assert.deepStrictEqual([...el.querySelectorAll('dd.diff')].map((d) => d.textContent), ['99 f']);
  let bubbled = 0;
  $('cell').addEventListener('click', () => bubbled++);
  close.click();
  assert.deepStrictEqual(closed, [2]);
  assert.strictEqual(bubbled, 0, 'the × is not also the cell\'s info toggle');
  assert.strictEqual(doc.activeElement, $('cell').querySelector('.mute-mini'), 'focus goes back to the pill\'s ⓘ');
  // Without an element: a new card, no sub line.
  const fresh = T.renderTileStatsCard({ doc, letter: 'A', grid: Grid, clip: clipA, facts: { title: 'x', rows: [] } });
  assert.ok(fresh.el.classList.contains('tile-stats'));
  assert.strictEqual(fresh.el.querySelector('.isub'), null);
});

// ---- 4. move arrows ----

test('move arrows: target and refocus', () => {
  const M = T.moveArrowHandlers;
  assert.deepStrictEqual(M.target([3, 1, 2], 1, -1), { from: 1, to: 0 });
  assert.strictEqual(M.target([3, 1, 2], 3, -1), null);
  assert.strictEqual(M.target([3, 1, 2], 2, 1), null);
  assert.strictEqual(M.target([3, 1, 2], 9, 1), null);
  const { doc, $ } = createDom('<div id="r"><button data-act="move" data-i="1" data-d="-1" disabled>u</button>'
    + '<button data-act="move" data-i="1" data-d="1">d</button><button data-act="move" data-i="2" data-d="-1">u</button></div>');
  const later = $('r').querySelectorAll('button')[1];
  assert.strictEqual(M.refocus($('r'), 1, 1), later);
  assert.strictEqual(doc.activeElement, later);
  assert.ok(M.wasFocused(doc, later));
  assert.strictEqual(M.refocus($('r'), 1, -1), later, 'at the top: the other arrow');
  assert.strictEqual(M.refocus($('r'), 7, -1), null);
});

// ---- 5. boundary: no VS Code, no decoder, no Node built-ins ----

test('boundary', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'media', 'player-ui-tiles.js'), 'utf8');
  assert.ok(!/acquireVsCodeApi|require\(|\bimport\b|engine\.js|frame-player|compare-compositor|\bdocument\.|\bwindow\./.test(src),
    'DOM only through the injected doc / win; nothing required');
  assert.ok(/\/\/ @ts-check/.test(src));
});

finish(`player_ui_tiles_test: ${count} tests ok (${Date.now() - T0} ms)`);
