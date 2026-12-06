'use strict';
// node test/run.js unit --grep volume_hold: a volume drag keeps the slider unfolded (media/ui/input/PressHold.ts)
// until the release, and a dispose of the player ends it like a release.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('volume hold: all tests ran'));
const { withPage } = require('./unified-page-fixture');
const { FakeEvent } = require('./fake-dom');
const RangeDrag = require('../../media/range-drag');
const { watchTeardown } = require('../lib/teardown');

const page = (fn, beforeBoot) => withPage((s) => { s.win.Event = FakeEvent; return fn(s); }, { extraWidgets: { VpeRangeDrag: RangeDrag }, beforeBoot });

test('a volume drag holds the slider open until the release', () => {
  page(({ $, win, setRect }) => {
    const vol = $('volume');
    const wrap = vol.closest('.vol-wrap');
    setRect(vol, { left: 0, top: 650, width: 80, height: 4 });
    vol.fire('pointerdown', { button: 0, pointerId: 4, clientX: 40, clientY: 652 });
    assert.ok(wrap.classList.contains('dragging'), 'held open while dragging');
    win.fire('pointerup', { pointerId: 4, clientX: 40, clientY: 652 });
    assert.equal(wrap.classList.contains('dragging'), false, 'folds after the release');
  });
});

test('dispose during a volume drag folds the slider and leaves no window listener', () => {
  let s, watch;
  page((f) => {
    s = f;
    const vol = s.$('volume');
    s.setRect(vol, { left: 0, top: 650, width: 80, height: 4 });
    vol.fire('pointerdown', { button: 0, pointerId: 4, clientX: 40, clientY: 652 });
    assert.ok(vol.closest('.vol-wrap').classList.contains('dragging'));
  }, (dom) => { watch = watchTeardown(dom); });
  assert.equal(s.$('volume').closest('.vol-wrap').classList.contains('dragging'), false, 'folded');
  watch.assertClean('no listener, capture or drag is left on the page');
});
