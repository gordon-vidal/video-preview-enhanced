'use strict';
// Whatever the bar starts ends with the player: a dispose or unmount in the middle of a seek, volume or A–B pin drag,
// a hover or an open popover leaves no drag, pointer capture, peek, open state or listener behind, and a new mount on
// the same page works as the first one did.
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('bar lifetime: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const { createDom, Element, Node } = require('./fake-dom');
const { watchTeardown } = require('../lib/teardown');
const { unifiedHtml } = require('../../src/unified-html');
const S = require('../../media/player-state');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession, createPlainSession } = require('./fakes/page-session');
const { mountDesktopView } = require('./fakes/desktop-view');
const { widgets } = require('./unified-page-fixture');
const { shape } = require('./bar-shape');

const SEEK = { left: 8, top: 640, width: 1000, height: 18 };
const xAt = (frac) => SEEK.left + frac * SEEK.width;

/** @param {{ plain?: boolean }} [o] `plain`: the context's session is a plain SessionController, not a PageSession */
function page(t, o = {}) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  win.Event = dom.FakeEvent;
  setRect($('stage'), { width: 680, height: 370 });
  setRect($('bar'), { left: 0, top: 636, width: 1024, height: 60 });
  setRect($('seek'), SEEK);
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node,
    VpeRangeDrag: require('../../media/range-drag'),
    innerWidth: win.innerWidth, innerHeight: win.innerHeight,
    matchMedia: win.matchMedia.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  };
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const ends = [];
  t.after(() => {
    try { for (const end of ends.reverse()) end(); } finally {
      for (const name of Object.keys(globals)) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  });
  Object.assign(globalThis, globals);
  const watch = watchTeardown(dom);
  const engine = { ...createFakeEngine(), draw() {}, thumbnail() {} };
  const host = createFakeHost({ clips: engine.clips });
  const plain = o.plain ? createPlainSession({ host, engine, win }) : null;
  const session = plain ? plain.session : createPageSession({ host, engine, win });
  ends.push(() => (plain || session).dispose());
  const view = mountDesktopView(VpePlayerUi, {
    ...(plain ? { plan: plain.plan } : {}), transport, doc, win, stateApi: S, engine, host, widgets: { ...widgets(), VpeRangeDrag: require('../../media/range-drag') }, session, platform: createFakePlatform(),
    initial: S.createWorkspaceState({ tiles: ['clip-0'] }), prefs: { muted: false }, tickMs: 0,
  });
  ends.push(() => view.dispose());
  const ui = () => view.mounted.api;
  host.connect((m) => routeHostMessage(m, { platform: ui().parts.platform, session: plain ? plain.plan : session, view: ui() }));
  ui().render();
  const remount = () => {
    view.mount(doc.body);
    setRect($('seek'), SEEK);
    ui().render();
  };
  return { ...dom, view, ui, host, session, watch, remount };
}

const captured = (el) => el._captures.size > 0;

test('an unmount mid seek drag ends the drag: no capture, no window listener, no late seek', (t) => {
  const p = page(t);
  const seek = p.$('seek');
  const at = p.session.transport.peek().frame;
  seek.fire('pointerdown', { clientX: xAt(0.5), pointerId: 1, button: 0 });
  assert.ok(captured(seek) && p.ui().dragState().seek, `dragging ${seek.max} ${captured(seek)}`);
  p.view.unmount();
  assert.ok(!captured(seek), 'the capture is released');
  p.watch.assertClean('every listener is given back');
  const sent = p.host.log.length;
  p.win.fire('pointermove', { clientX: xAt(0.8), pointerId: 1 });
  p.win.fire('pointerup', { clientX: xAt(0.8), pointerId: 1 });
  assert.equal(p.host.log.length, sent, 'the old drag sends nothing');
  assert.equal(p.session.transport.peek().frame, at, 'and seeks nowhere');
});

test('an unmount mid volume drag folds the slider and releases the pointer', (t) => {
  const p = page(t);
  const volume = p.$('volume');
  const wrap = volume.parentNode.parentNode;
  setRectOf(p, volume);
  volume.fire('pointerdown', { clientX: 30, pointerId: 2, button: 0 });
  assert.ok(wrap.classList.contains('dragging') && captured(volume) && p.ui().dragState().volume, 'dragging');
  p.view.unmount();
  assert.ok(!wrap.classList.contains('dragging'), 'the slider folds');
  assert.ok(!captured(volume), 'the capture is released');
  p.watch.assertClean();
});

function setRectOf(p, el) { p.setRect(el, { left: 0, top: 650, width: 60, height: 12 }); }

test('an unmount mid A–B pin drag drops the pin and hides the tip without setting the range', (t) => {
  const p = page(t);
  p.ui().dispatch('seek', 24);
  p.$('setABtn').click();
  const pin = p.$('abA');
  const tip = p.$('tip');
  pin.fire('pointerdown', { clientX: xAt(0.5), pointerId: 3, button: 0 });
  assert.ok(pin.classList.contains('dragging') && captured(pin) && !tip.hidden, 'dragging');
  p.view.unmount();
  assert.ok(!pin.classList.contains('dragging'), 'the pin is dropped');
  assert.ok(!captured(pin), 'the capture is released');
  assert.ok(tip.hidden, 'the tip goes');
  assert.deepEqual(p.session.transport.peek().ab.a.frame, 24, 'A stays where it was');
  assert.deepEqual(p.watch.leftovers(), ['window: 1 pending timers, was 0'], 'only the session\'s "A set" toast runs on');
  p.session.dispose();
  p.watch.assertClean('the session ends its toast');
});

test('an unmount during a seek hover hides the tip and its picture', (t) => {
  const p = page(t);
  const tip = p.$('tip');
  p.$('seek').fire('pointermove', { clientX: xAt(0.25), pointerType: 'mouse' });
  const thumb = p.$('seekRow').querySelector('canvas.seek-thumb');
  assert.ok(!tip.hidden && thumb && !thumb.hidden, 'the tip shows');
  p.view.unmount();
  assert.ok(tip.hidden, 'the tip goes');
  assert.ok(thumb.hidden || !thumb.isConnected, 'and its picture');
  p.watch.assertClean();
});

test('an unmount with a bar popover open closes it', (t) => {
  const p = page(t);
  p.$('rate').click();
  assert.equal(p.$('panel').hidden, false);
  p.view.unmount();
  assert.equal(p.$('panel').hidden, true, 'the popover closes');
  p.watch.assertClean();
});

test('a new mount on the same page after an unmount mid-drag draws and drives the bar as the first did', (t) => {
  const first = page(t);
  const look = () => shape(first.$('bar'), { hiddenText: false, defaults: false });
  const initial = look();
  first.$('seek').fire('pointerdown', { clientX: xAt(0.5), pointerId: 1, button: 0 });
  first.view.unmount();
  first.remount();
  assert.equal(look(), initial, 'the bar looks as it did');
  first.$('play').click();
  assert.equal(first.session.transport.peek().playing, true, 'one click plays');
  assert.equal(first.$('play').getAttribute('aria-label'), 'Pause');
  first.$('play').click();
  first.$('seek').fire('pointerdown', { clientX: xAt(0.5), pointerId: 9, button: 0 });
  first.win.fire('pointerup', { clientX: xAt(0.5), pointerId: 9 });
  assert.equal(first.session.transport.peek().frame, 120, 'a seek drag lands');
  first.$('nextSize').click();
  assert.equal(first.$('nextSize').getAttribute('aria-expanded'), 'true', 'a badge opens its popover once');
  first.$('nextSize').click();
  assert.equal(first.$('panel').hidden, true);
  first.view.dispose();
  first.watch.assertClean('dispose leaves nothing');
});

test('a view mounts over any ISessionController: a plain SessionController plays, seeks and ends clean', (t) => {
  const p = page(t, { plain: true });
  p.$('play').click();
  assert.equal(p.session.transport.peek().playing, true, 'one click plays');
  p.$('play').click();
  p.$('seek').fire('pointerdown', { clientX: xAt(0.5), pointerId: 4, button: 0 });
  p.win.fire('pointerup', { clientX: xAt(0.5), pointerId: 4 });
  assert.equal(p.session.transport.peek().frame, 120, 'a seek drag lands');
  p.view.dispose();
  p.watch.assertClean('dispose leaves nothing');
});
