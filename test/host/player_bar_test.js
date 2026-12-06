'use strict';
// node test/run.js unit --grep player_bar: media/ui/PlayerBar.tsx mounted alone over the host's markup, with a shared
// input adapter, as player-ui.js mounts it: what a dispose ends while the adapter lives on, the bar it leaves at rest,
// and the markup it refuses.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('player bar: all tests ran'));
const { PlayerBar, DesktopInputAdapter } = require('../../media/dist/webview-ui');
const { barHtml } = require('../../media/dist/bar-html');
const RangeDrag = require('../../media/range-drag');
const picture = require('../../media/picture');
const AB = require('../../media/abloop');
const { createDom, Element, Node } = require('./fake-dom');

const SEEK = { left: 0, top: 640, width: 1000, height: 18 };
const facts = (o = {}) => ({
  playing: false, tiles: 1, frame: 10, maxFrame: 99, fps: 25, timeMode: 2, live: false, rate: 1, picMode: 'fit', subs: null,
  hasAudio: true, muted: false, audioBlocked: false, volume: 1, stepSize: 'frame', range: { a: false, b: false },
  marks: AB.create().marks(4), remote: null, layout: 'grid', showSplit: false, showSync: false, syncMode: false,
  capture: false, captureTitle: 'Compare', captureLabel: 'Compare', ...o,
});

function page(t, html = barHtml()) {
  const dom = createDom(`<div id="stage"></div>${html}`);
  dom.win.Event = dom.FakeEvent;
  const globals = { document: dom.doc, window: dom.win, Element, HTMLElement: Element, Node };
  const saved = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, globals);
  const input = new DesktopInputAdapter();
  t.after(() => {
    input.dispose();
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
  });
  const calls = [];
  const record = (name) => (...args) => { calls.push([name, ...args]); return true; };
  const mount = (o = {}) => {
    const bar = PlayerBar.mount({
      root: dom.$('bar'), win: dom.win, input, picture, rangeDrag: RangeDrag,
      format: { clock: (s) => `${Math.round(s * 10) / 10}`, timecode: (f) => `tc${f}` },
      thumbnails: { show: () => {}, leave: () => {} },
      actions: new Proxy({}, { get: (_, name) => record(name) }),
      ...o,
    });
    if (dom.$('seek')) dom.setRect(dom.$('seek'), SEEK);
    return bar;
  };
  return { ...dom, input, calls, mount, of: (name) => calls.filter((c) => c[0] === name) };
}

test('a disposed bar hears no rate wheel and shows no seek tip while the input adapter lives on', (t) => {
  const p = page(t);
  const first = p.mount();
  first.update(facts());
  first.dispose();
  p.$('rate').fire('wheel', { deltaY: -100 });
  assert.deepEqual(p.of('rateWheel'), [], 'the old bar changes no rate');
  p.$('seek').fire('mousemove', { clientX: 500 });
  assert.equal(p.$('tip').hidden, true, 'nor shows a tip');
  const second = p.mount();
  second.update(facts());
  p.$('rate').fire('wheel', { deltaY: -100 });
  assert.deepEqual(p.of('rateWheel'), [['rateWheel', 1, false]], 'a new mount on the same adapter: one step per notch');
  second.dispose();
});

test('a dispose mid thumbnail seek leaves the slider, the readout and the spoken value on the same frame', (t) => {
  const p = page(t);
  const bar = p.mount();
  bar.update(facts());
  const seek = p.$('seek');
  seek.fire('pointerdown', { button: 0, pointerId: 1, clientX: 700 });
  seek.fire('pointermove', { pointerId: 1, clientX: 707 });
  bar.update(facts());
  assert.equal(p.$('now').textContent, 'frame 71', 'the readout follows the drag');
  bar.dispose();
  assert.equal(seek.value, '10');
  assert.equal(p.$('now').textContent, 'frame 11');
  assert.match(seek.getAttribute('aria-valuetext'), /frame 11$/);
});

test('a dispose while a decoder is busy stops the seek row saying so', (t) => {
  const p = page(t);
  const bar = p.mount();
  bar.update(facts());
  bar.setSeeking(true);
  assert.ok(p.$('seekRow').classList.contains('seeking'));
  bar.dispose();
  assert.equal(p.$('seekRow').classList.contains('seeking'), false);
});

test('a page whose bar markup lacks a node the bar draws is refused before anything changes', (t) => {
  const { shape } = require('./bar-shape');
  const cases = [
    ['id="mute"', 'id="wrong"'], ['id="abA"', 'id="abX"'], ['id="tip"', 'id="tap"'],
    ['<span id="dur">/ 0:00.000</span>', '<b id="dur">/ 0:00.000</b>'],
  ];
  for (const [from, to] of cases) {
    const html = barHtml().replace(from, to);
    assert.notEqual(html, barHtml(), from);
    const p = page(t, html);
    const before = shape(p.$('bar'));
    const missing = /id="(\w+)"/.exec(from)[1];
    assert.throws(() => p.mount(), new RegExp(`#${missing} is missing`), `${from} -> ${to}`);
    assert.equal(shape(p.$('bar')), before, 'the markup is left as it was');
  }
});

test('every variant of the host markup mounts and gives every listener back on dispose', (t) => {
  const { listenerCensus } = require('./fake-dom');
  for (const canCompare of [true, false]) {
    for (const folder of [true, false]) {
      const p = page(t, barHtml({ canCompare, folder }));
      const before = listenerCensus(p);
      const bar = p.mount();
      bar.update(facts());
      bar.dispose();
      assert.deepEqual(listenerCensus(p), before, `compare ${canCompare}, folder ${folder}`);
    }
  }
});
