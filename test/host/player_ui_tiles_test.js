'use strict';
// Millisecond tests for the Compare tiles' right-click menu (media/ui/TileMenu.ts) on the strict fake DOM
// (test/host/fake-dom.js). The tiles themselves are media/ui/Stage.tsx (stage_view_test.js); the tile drag and hover are
// media/ui/DesktopInputAdapter.ts (desktop_input_test.js).
const { finish } = require('../lib/finish');
const assert = require('assert');
const { TileMenu, tileMenuItems } = require('../../media/dist/webview-ui');
const { createDom } = require('./fake-dom');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

// ---- the tiles' right-click menu ----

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

finish(`player_ui_tiles_test: ${count} tests ok (${Date.now() - T0} ms)`);
