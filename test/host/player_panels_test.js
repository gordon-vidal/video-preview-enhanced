'use strict';
// node test/run.js unit --grep player_panels: the ⚙ panel, its popovers and the shortcuts sheet
// (media/ui/PlayerPanels.tsx) over the booted page: what a dispose ends.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('player panels: all tests ran'));
const { withPage } = require('./unified-page-fixture');
const { FakeEvent } = require('./fake-dom');
const RangeDrag = require('../../media/range-drag');

const page = (fn) => withPage((s) => { s.win.Event = FakeEvent; return fn(s); }, { extraWidgets: { VpeRangeDrag: RangeDrag } });
const rateCalls = (made) => made.flatMap((p) => p.calls).filter((c) => c[0] === 'rate').length;

test('dispose during a speed drag hides the panel and ends the drag', () => {
  let s;
  const listeners = {};
  page((f) => {
    s = f;
    listeners.before = s.win.listenerCount('pointermove');
    s.$('rate').click();
    const slider = s.$('speedSlider');
    assert.ok(slider, 'the speed popover is open');
    s.setRect(slider, { left: 0, top: 400, width: 375, height: 4 });
    slider.fire('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 402 });
    assert.ok(slider.hasPointerCapture(7), 'the drag holds the pointer');
    listeners.slider = slider;
  });
  const { $, win, made } = s;
  assert.equal($('panel').hidden, true, 'the panel is hidden');
  assert.equal($('panel').childNodes.length, 0, 'its controls are unmounted');
  assert.equal($('rate').getAttribute('aria-expanded'), 'false');
  assert.equal(listeners.slider.hasPointerCapture(7), false, 'the pointer is released');
  assert.equal(win.listenerCount('pointermove'), listeners.before, 'no pointermove listener is left on the window');
  const calls = rateCalls(made);
  win.fire('pointermove', { pointerId: 7, clientX: 300, clientY: 402 });
  assert.equal(rateCalls(made), calls, 'a move after the dispose changes no rate');
});

test('dispose with the shortcuts sheet open closes it', () => {
  let s;
  page((f) => {
    s = f;
    s.$('cog').click();
    [...s.$('panel').querySelectorAll('button')].find((b) => /^Keyboard shortcuts/.test(b.textContent)).click();
    assert.equal(s.$('sheet').hidden, false, 'the sheet is open');
  });
  assert.equal(s.$('sheet').hidden, true, 'the sheet is closed');
  assert.equal(s.$('sheet').childNodes.length, 0, 'its content is unmounted');
});

test('dispose with a speed peek pending hides the panel', () => {
  let s;
  page((f) => {
    s = f;
    s.$('rate').fire('wheel', { deltaY: -100 });
    assert.equal(s.$('panel').hidden, false, 'the wheel on Speed peeks the popover');
  });
  assert.equal(s.$('panel').hidden, true, 'the peek is gone');
  assert.equal(s.$('rate').getAttribute('aria-expanded'), 'false');
  assert.equal(s.$('panel').getAttribute('class').includes('fading'), false);
});
