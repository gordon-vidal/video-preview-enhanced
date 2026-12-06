'use strict';
// node test/run.js unit --grep player_panels: the ⚙ panel, its popovers and the shortcuts sheet
// (media/ui/PlayerPanels.tsx) over the booted page: what a dispose ends, and where focus stays on a refresh.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('player panels: all tests ran'));
const { withPage } = require('./unified-page-fixture');
const { FakeEvent } = require('./fake-dom');
const RangeDrag = require('../../media/range-drag');
const { watchTeardown } = require('../lib/teardown');

const page = (fn, beforeBoot) => withPage((s) => { s.win.Event = FakeEvent; return fn(s); }, { extraWidgets: { VpeRangeDrag: RangeDrag }, beforeBoot });
const rateCalls = (made) => made.flatMap((p) => p.calls).filter((c) => c[0] === 'rate').length;

test('dispose during a speed drag hides the panel and ends the drag', () => {
  let s, watch, slider;
  page((f) => {
    s = f;
    s.$('rate').click();
    slider = s.$('speedSlider');
    assert.ok(slider, 'the speed popover is open');
    s.setRect(slider, { left: 0, top: 400, width: 375, height: 4 });
    slider.fire('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 402 });
    assert.ok(slider.hasPointerCapture(7), 'the drag holds the pointer');
    assert.equal(s.$('rate').getAttribute('aria-expanded'), 'true');
  }, (dom) => { watch = watchTeardown(dom); });
  const { $, win, made } = s;
  assert.equal($('panel').childNodes.length, 0, 'its controls are unmounted');
  assert.equal($('rate').getAttribute('aria-expanded'), 'false');
  assert.equal(slider.hasPointerCapture(7), false, 'the pointer is released');
  watch.assertClean('the panel is hidden, the pointer released, no listener left');
  const calls = rateCalls(made);
  win.fire('pointermove', { pointerId: 7, clientX: 300, clientY: 402 });
  assert.equal(rateCalls(made), calls, 'a move after the dispose changes no rate');
});

test('dispose with the shortcuts sheet open closes it', () => {
  let s, watch;
  page((f) => {
    s = f;
    s.$('cog').click();
    [...s.$('panel').querySelectorAll('button')].find((b) => /^Keyboard shortcuts/.test(b.textContent)).click();
    assert.equal(s.$('sheet').hidden, false, 'the sheet is open');
  }, (dom) => { watch = watchTeardown(dom); });
  assert.equal(s.$('sheet').hidden, true, 'the sheet is closed');
  assert.equal(s.$('sheet').childNodes.length, 0, 'its content is unmounted');
  watch.assertClean();
});

test('dispose with a speed peek pending hides the panel', () => {
  let s, watch;
  page((f) => {
    s = f;
    s.$('rate').fire('wheel', { deltaY: -100 });
    assert.equal(s.$('panel').hidden, false, 'the wheel on Speed peeks the popover');
  }, (dom) => { watch = watchTeardown(dom); });
  assert.equal(s.$('rate').getAttribute('aria-expanded'), 'false');
  assert.equal(s.$('panel').getAttribute('class').includes('fading'), false);
  watch.assertClean('the peek is gone and its timer cleared');
});

test('a refresh keeps focus on the focused control when it is still there, else on its position', (t) => {
  const { createDom, Element, Node } = require('./fake-dom');
  const { PlayerPanels } = require('../../media/dist/webview-ui');
  const dom = createDom('<div id="bar"><button id="cog"></button><button id="info"></button></div><div id="panel" hidden></div><div id="sheet" hidden></div>');
  const globals = { document: dom.doc, window: dom.win, Element, HTMLElement: Element, Node };
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, globals);
  const life = new AbortController();
  t.after(() => {
    life.abort();
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  });
  const { $, doc } = dom;
  let tc = { mode: 'auto', maxBitrateMbps: 0, active: false, resolution: 0, defaultResolution: 0, sourceHeight: 1080 };
  const noop = () => {};
  const panels = PlayerPanels.create({
    panel: $('panel'), sheet: $('sheet'), bar: $('bar'), buttons: { cog: $('cog'), info: $('info') }, signal: life.signal,
    picture: require('../../media/picture'),
    get: () => ({ rate: 1, jump: { arrow: 5, shift: 1, ctrl: 'frame' }, tracks: { audio: [] }, facts: { title: '', sub: '', rows: [] }, transcode: tc }),
    act: { setTranscode: noop, setTranscodeMaxBitrate: noop, setTranscodeResolution: noop, saveTranscodeResolution: noop },
  });
  const button = (text) => $('panel').querySelectorAll('button').find((b) => b.textContent === text);
  panels.show('transcode', $('cog'));
  const kept = button('5 Mb/s');
  kept.focus();
  tc = { ...tc, active: true, resolution: 720 };
  panels.refresh();
  assert.ok($('panel').querySelector('[aria-label="Resolution for this video"]'), 'the resolution controls are inserted above');
  assert.ok(doc.activeElement === kept, `focus stays on 5 Mb/s, not ${doc.activeElement.textContent}`);

  const save = button('Save 720p as default');
  save.focus();
  const at = $('panel').querySelectorAll('[data-nav]').indexOf(save);
  tc = { ...tc, defaultResolution: 720 };
  panels.refresh();
  assert.ok(!button('Save 720p as default'), 'saved: the button is gone');
  assert.ok(doc.activeElement === $('panel').querySelectorAll('[data-nav]')[at], 'focus goes to the control at its place');
});
