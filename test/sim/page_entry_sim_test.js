'use strict';
// The page's composition root as the host and the user see it: where each host message goes (the decoders, the root's
// own lifecycle, then the platform, the session and the view), one action per click and key after a boot and a
// reboot, and nothing left listening or running after dispose.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');
const Session = require('../../media/dist/session-core');
const { listenerCensus } = require('../host/fake-dom');

const { test, done } = createRunner('page_entry_sim');

const clip = (id, fps = 30, frames = 90) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const A = clip('A');

/** Boot env changes that note, in `got`, which part received each raw host message. */
const spyRoutes = (got) => (env) => ({
  ...env,
  widgets: {
    ...env.widgets,
    VpeSession: {
      ...Session,
      PageSession: class extends Session.PageSession {
        receive(m) { got.push(['session', m.type]); return super.receive(m); }
      },
      VsCodePagePlatform: class extends Session.VsCodePagePlatform {
        receive(m) { const mine = super.receive(m); got.push(['platform', m.type, mine]); return mine; }
      },
    },
  },
});

/** The view's side of the route, and the decoder's: both noted in `got`. */
function spyViewAndDecoder(page, got) {
  const ui = page.app.ui;
  const toView = ui.onHostMessage;
  ui.onHostMessage = (m) => { got.push(['view', m.type]); return toView.call(ui, m); };
  page.player('A').engineHost = { receive: (m) => got.push(['decoder', m.type]), dispose() {} };
}

test('routing: decoder replies to the decoder only; open stays in the root; the rest goes platform, session, view', () => {
  const got = [];
  withPage('routes', { clips: [A], bootEnv: spyRoutes(got) }, (page) => {
    page.open().settle();
    spyViewAndDecoder(page, got);
    got.length = 0;
    page.send({ type: 'block', clipId: 'A', pos: 0, data: new Uint8Array(0) });
    page.send({ type: 'open' });
    page.send({ type: 'goto', frame: 10 });
    page.send({ type: 'toast', text: 'hello' });
    page.send({ type: 'status', text: 'busy' });
    page.send({ type: 'setVisible', visible: true });
    page.settle();
    assert.deepStrictEqual(got, [
      ['decoder', 'block'],
      ['platform', 'goto', true],
      ['platform', 'toast', false], ['session', 'toast'],
      ['platform', 'status', false], ['view', 'status'],
      ['platform', 'setVisible', false], ['view', 'setVisible'],
    ]);
  });
});

test('routing: a message for another page, or without a type, reaches no part', () => {
  const got = [];
  withPage('routes-stale', { clips: [A], bootEnv: spyRoutes(got) }, (page) => {
    page.open().settle();
    spyViewAndDecoder(page, got);
    got.length = 0;
    page.dom.win.fire('message', { data: { type: 'toast', text: 'x', page: 8, boot: 1 } });
    page.dom.win.fire('message', { data: { page: 7, boot: 1 } });
    page.settle();
    assert.deepStrictEqual(got, []);
  });
});

test('routing: a type named like an Object key is no decoder reply', () => {
  const got = [];
  withPage('routes-proto', { clips: [A], bootEnv: spyRoutes(got) }, (page) => {
    page.open().settle();
    spyViewAndDecoder(page, got);
    got.length = 0;
    page.send({ type: 'constructor', clipId: 'A' });
    page.send({ type: 'toString', clipId: 'A' });
    page.settle();
    assert.deepStrictEqual(got.filter(([part]) => part === 'decoder' || part === 'platform'), [
      ['platform', 'constructor', false], ['platform', 'toString', false],
    ], 'they go the way of any message that is not a decoder reply');
  });
});

/** One click, one key: each user action happens once. */
function assertOneActionEach(page, label) {
  const sent = (type) => page.posted.filter((m) => m.type === type).length;
  page.dom.$('play').click();
  assert.strictEqual(page.tab().playing, true, `${label}: one Play click plays`);
  page.dom.$('play').click();
  assert.strictEqual(page.tab().playing, false, `${label}: the next one pauses`);
  page.doc.body.fire('keydown', { key: 'k' });
  assert.strictEqual(page.tab().playing, true, `${label}: one k plays`);
  page.doc.body.fire('keydown', { key: 'k' });
  assert.strictEqual(page.tab().playing, false, `${label}: the next one pauses`);
  page.settle();
  const f = page.tab().frame;
  page.doc.body.fire('keydown', { key: '.' });
  assert.strictEqual(page.tab().frame, f + 1, `${label}: one . steps one frame`);
  const n = sent('neighbour');
  page.dom.$('capPrev').click();
  assert.strictEqual(sent('neighbour'), n + 1, `${label}: one ‹ click asks for one neighbour`);
}

test('one action per click and key, after a boot and after a reboot on the same page', () => {
  withPage('one-action', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    const booted = listenerCensus(page.dom);
    assertOneActionEach(page, 'boot');
    page.reboot().open().settle();
    assert.deepStrictEqual(listenerCensus(page.dom), booted, 'a reboot binds each listener once');
    assertOneActionEach(page, 'reboot');
  });
});

test('dispose: twice is once; afterwards no message, click or frame does anything', () => {
  withPage('dispose-quiet', { clips: [A] }, (page) => {
    page.open().settle();
    page.app.dispose();
    assert.doesNotThrow(() => page.app.dispose());
    page.posted.length = 0;
    page.send({ type: 'toast', text: 'late' });
    page.send({ type: 'open' });
    page.dom.$('play').click();
    page.doc.body.fire('keydown', { key: 'k' });
    page.advance(2000);
    assert.deepStrictEqual(page.posted, []);
    assert.deepStrictEqual(page.listenerDiff(), []);
    assert.deepStrictEqual({ timers: page.clock.pending(), frames: page.clock.pendingFrames() }, { timers: 0, frames: 0 });
  });
});

done();
