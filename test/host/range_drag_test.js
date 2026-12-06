'use strict';
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { bind, bindSeek } = require('../../media/range-drag');

function target() {
  const target = new EventTarget();
  // Node's EventTarget uses the options object when removing capture listeners.
  const remove = target.removeEventListener.bind(target);
  target.removeEventListener = (type, listener, capture) => remove(type, listener, { capture });
  return target;
}

const win = Object.assign(target(), { Event });
const input = Object.assign(target(), {
  ownerDocument: { defaultView: win },
  min: '0.25', max: '4', step: '0.05', value: '1',
  getBoundingClientRect: () => ({ left: 20, width: 150 }),
  focus() { this.focused = true; },
  setPointerCapture(id) { this.captured = id; },
  hasPointerCapture(id) { return id === this.captured; },
  releasePointerCapture() { this.captured = null; },
});

const send = (target, type, clientX, pointerId = 1, button = 0) => {
  const event = Object.assign(new Event(type, { cancelable: true }), { clientX, pointerId, button });
  target.dispatchEvent(event);
  return event.defaultPrevented;
};
let changes = 0;
let inputs = 0;
input.addEventListener('change', () => changes++);
input.addEventListener('input', () => inputs++);
const drag = bind(input);

assert.equal(send(input, 'pointerdown', 50, 1, 2), false);
assert.equal(drag.dragging(), false);
assert.equal(send(input, 'pointerdown', 50), true);
assert.equal(input.focused, true);
assert.equal(input.captured, 1);
assert.equal(input.value, '1');
assert.equal(inputs, 0);
send(win, 'pointermove', 300, 2);
send(win, 'pointerup', 300, 2);
assert.equal(input.value, '1');
assert.equal(drag.dragging(), true);
send(win, 'pointermove', 300);
assert.equal(input.value, '4');
send(win, 'pointermove', -20);
assert.equal(input.value, '0.25');
send(win, 'pointerup', 90);
assert.equal(input.value, '2');
assert.equal(inputs, 3);
assert.equal(changes, 1);
assert.equal(input.captured, null);
assert.equal(drag.dragging(), false);
send(win, 'pointermove', 300);
assert.equal(input.value, '2');

for (const [type, target] of [
  ['pointercancel', win], ['lostpointercapture', input], ['blur', win],
]) {
  const before = changes;
  send(input, 'pointerdown', 50);
  send(target, type, 300);
  assert.equal(input.value, '1', type);
  assert.equal(drag.dragging(), false, type);
  assert.equal(input.captured, null, type);
  assert.equal(changes, before + 1, type);
}

send(input, 'pointerdown', 50);
drag.stop(); // the speed panel closes or replaces its slider mid-drag
assert.equal(drag.dragging(), false);
assert.equal(input.captured, null);
send(win, 'pointermove', 300);
assert.equal(input.value, '1');
input.disabled = true;
assert.equal(send(input, 'pointerdown', 90), false);
assert.equal(input.value, '1');
// Abort with the mount signal: a drag in progress ends (pointer released, window listeners gone) and a later press
// on the same input starts nothing.
for (const make of [(i, signal) => bind(i, () => {}, () => {}, { signal }), (i, signal) => bindSeek(i, {
  preview: () => {}, finish: () => {}, commit: () => { i.commits = (i.commits || 0) + 1; }, signal,
})]) {
  const w = Object.assign(target(), { Event });
  const moves = { n: 0 };
  const wAdd = w.addEventListener.bind(w);
  const listening = new Set();
  w.addEventListener = (type, fn, o) => { listening.add(`${type}`); wAdd(type, fn, o); };
  const wRemove = w.removeEventListener.bind(w);
  w.removeEventListener = (type, fn, capture) => { listening.delete(type); wRemove(type, fn, capture); };
  const i = Object.assign(target(), {
    ownerDocument: { defaultView: w }, min: '0', max: '100', step: '1', value: '0',
    getBoundingClientRect: () => ({ left: 0, width: 100 }),
    focus() {}, setPointerCapture(id) { this.captured = id; }, hasPointerCapture(id) { return id === this.captured; },
    releasePointerCapture() { this.captured = null; },
  });
  i.addEventListener('input', () => moves.n++);
  const life = new AbortController();
  const d = make(i, life.signal);
  send(i, 'pointerdown', 40, 5);
  assert.equal(d.dragging(), true);
  life.abort();
  assert.equal(d.dragging(), false, 'abort ends the drag');
  assert.equal(i.captured, null, 'the pointer is released');
  assert.deepEqual([...listening].filter((t) => /^pointer|blur/.test(t)), [], 'no window listener is left');
  const before = [moves.n, i.value, i.commits || 0];
  send(i, 'pointerdown', 80, 6);
  send(w, 'pointermove', 90, 6);
  assert.deepEqual([moves.n, i.value, i.commits || 0], before, 'a press after the abort starts no drag');
  i.dispatchEvent(new Event('input'));
  assert.equal(i.commits || 0, before[2], 'and an input after the abort commits nothing');
}
finish('Range drag passed');
