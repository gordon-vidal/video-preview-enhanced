'use strict';
// node test/run.js unit --grep bar_gestures: the bar's pointer gestures on the fake DOM (media/ui/input/PinDrag.ts,
// PressHold.ts): an A–B pin drag and the volume slider's hold, what they report, and what their signal ends.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('bar gestures: all tests ran'));
const { PinDrag, PressHold } = require('../../media/dist/webview-ui');
const { createDom, listenerCensus } = require('./fake-dom');

function pin(which = 'b') {
  const dom = createDom('<div id="seekRow"><span id="pin"></span></div>');
  const el = dom.$('pin');
  const log = [];
  const life = new AbortController();
  const at = (x) => ({ f: Math.round(x / 10), t: x / 100, percent: x / 10 });
  const before = listenerCensus(dom);
  const drag = new PinDrag(el, which, at, {
    move: (w, p, x) => log.push(['move', w, p.f, x]),
    commit: (w, p) => log.push(['commit', w, p.f]),
    end: () => log.push(['end']),
  }, life.signal);
  return { ...dom, el, log, life, drag, before };
}

test('a pin drag moves live, commits the frame under the release and never reaches the seek bar', () => {
  const { el, log, drag, $ } = pin('b');
  const reached = [];
  for (const type of ['pointerdown', 'pointermove', 'pointerup', 'click']) $('seekRow').addEventListener(type, () => reached.push(type));
  const down = el.fire('pointerdown', { button: 0, pointerId: 3, clientX: 450 });
  assert.ok(down.defaultPrevented, 'the press selects nothing');
  assert.ok(drag.dragging() && el.hasPointerCapture(3));
  el.fire('pointermove', { pointerId: 3, clientX: 720 });
  el.fire('pointerup', { pointerId: 3, clientX: 900 });
  el.fire('click');
  assert.ok(!drag.dragging() && !el.hasPointerCapture(3), 'released');
  assert.deepEqual(log, [['move', 'b', 45, 450], ['move', 'b', 72, 720], ['commit', 'b', 90], ['end']]);
  assert.deepEqual(reached, [], 'the seek bar and the stage hear none of it');
});

test('a cancel, a lost capture or Esc commits nothing; other buttons and moves without a press do nothing', () => {
  const { el, log } = pin('a');
  el.fire('pointermove', { pointerId: 1, clientX: 10 });
  el.fire('pointerdown', { button: 2, pointerId: 1, clientX: 10 });
  assert.deepEqual(log, []);
  el.fire('pointerdown', { button: 0, pointerId: 1, clientX: 10 });
  el.fire('pointercancel', { pointerId: 1 });
  el.fire('pointerdown', { button: 0, pointerId: 1, clientX: 20 });
  el.fire('lostpointercapture', { pointerId: 1 });
  el.fire('pointerdown', { button: 0, pointerId: 1, clientX: 30 });
  assert.ok(el.fire('keydown', { key: 'Escape' }).propagationStopped, 'Esc stays with the pin');
  el.fire('pointerup', { pointerId: 1, clientX: 40 });
  assert.deepEqual(log, [['move', 'a', 1, 10], ['end'], ['move', 'a', 2, 20], ['end'], ['move', 'a', 3, 30], ['end']]);
});

test('the signal ends a pin drag without a commit or an end, and gives every listener back', () => {
  const p = pin('a');
  p.el.fire('pointerdown', { button: 0, pointerId: 5, clientX: 100 });
  p.life.abort();
  assert.ok(!p.drag.dragging() && !p.el.hasPointerCapture(5), 'the capture is released');
  p.el.fire('pointermove', { pointerId: 5, clientX: 300 });
  p.el.fire('pointerup', { pointerId: 5, clientX: 300 });
  assert.deepEqual(p.log, [['move', 'a', 10, 100]]);
  assert.deepEqual(listenerCensus(p), p.before);
});

function hold() {
  const dom = createDom('<span class="vol-wrap"><input id="volume" type="range"></span>');
  const changes = [];
  const life = new AbortController();
  const before = listenerCensus(dom);
  const h = new PressHold(dom.$('volume'), dom.win, (held) => changes.push(held), life.signal);
  return { ...dom, changes, life, h, before };
}

test('a primary press holds until the pointer is released anywhere', () => {
  const { $, win, changes, h } = hold();
  $('volume').fire('pointerdown', { button: 2, pointerId: 1 });
  assert.deepEqual(changes, [], 'not the right button');
  $('volume').fire('pointerdown', { button: 0, pointerId: 1 });
  assert.ok(h.holding());
  win.fire('pointerup', { pointerId: 1 });
  $('volume').fire('pointerdown', { button: 0, pointerId: 2 });
  win.fire('pointercancel', { pointerId: 2 });
  assert.deepEqual(changes, [true, false, true, false]);
  assert.equal(win.listenerCount('pointerup') + win.listenerCount('pointercancel'), 0, 'no window listener between holds');
});

test('the signal ends a hold without calling back and leaves no listener', () => {
  const p = hold();
  p.$('volume').fire('pointerdown', { button: 0, pointerId: 1 });
  p.life.abort();
  assert.ok(!p.h.holding());
  p.win.fire('pointerup', { pointerId: 1 });
  assert.deepEqual(p.changes, [true]);
  assert.deepEqual(listenerCensus(p), p.before);
});
