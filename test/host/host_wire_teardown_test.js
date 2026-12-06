'use strict';
// node test/run.js unit --grep host_wire_teardown: the view's typed host seams end with it. Disposed in the middle of a
// rail drag with the fullscreen prompt and the opening line up, the view leaves nothing running (test/lib/teardown.js),
// and a host reply that arrives late, through the same route as production, neither throws nor wakes anything.
const { finish } = require('../lib/finish');
const { transport } = require('../../media/dist/playback-core');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const Session = require('../../media/dist/session-core');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { watchTeardown } = require('../lib/teardown');

after(() => finish('host wire teardown: all tests ran'));

const widgets = {
  VpeUi: require('../../media/ui-primitives'),
  VpeAbLoop: require('../../media/abloop'),
  VpeAutoplay: require('../../media/autoplay'),
  VpeTime: require('../../media/timefmt'),
  VpePicture: require('../../media/picture'),
  VpePlayerUiInput: require('../../media/player-ui-input'),
  CompareGrid: require('../../media/compare-grid'),
  VpeWebviewUi: require('../../media/dist/webview-ui'),
  VpeSession: Session,
};

const LATE = (clipId) => [
  { type: 'rail', op: 'list', gen: 9, crumb: 'late', entries: [{ id: 'v', name: 'late.mp4', kind: 'video' }] },
  { type: 'rail', op: 'pos', index: 1, count: 3 },
  { type: 'subs', files: [{ name: 'Late.srt', data: '1\n00:00:01,000 --> 00:00:02,000\nLate\n' }] },
  { type: 'status', text: 'late status' },
  { type: 'error', message: 'late error', action: 'setupFfmpeg' },
  { type: 'fullscreenConfirm', pending: true },
  { type: 'setVisible', visible: false },
  { type: 'hideSlowPlaybackNotice' },
  { type: 'railHandoff', id: 'late', rail: { open: true } },
  { type: 'openVideo', clipId, compare: true },
  { type: 'replaceTile', oldId: 'clip-0', newId: clipId },
  { type: 'removeVideo', clipId: 'clip-0' },
  { type: 'toast', text: 'late toast' },
  { type: 'capture', on: true },
];

function page(t) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (f) => 'u/' + f, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  setRect($('stage'), { width: 680, height: 370 });
  setRect($('railList'), { width: 218, height: 100 });
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node,
    VpeRangeDrag: require('../../media/range-drag'), VpeWebviewUi: widgets.VpeWebviewUi,
    innerWidth: win.innerWidth, innerHeight: win.innerHeight, matchMedia: win.matchMedia.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  };
  const previous = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  Object.assign(globalThis, globals);
  const teardown = watchTeardown(dom);
  const engine = { ...createFakeEngine(), draw() {} };
  const posted = [];
  const host = { post: (m) => posted.push(m) };
  const session = createPageSession({ host, engine, win });
  const platform = createFakePlatform({ send: (m) => posted.push(m) });
  const ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets, stateApi: require('../../media/player-state'), session, plan: session,
    platform, initial: { tiles: ['clip-0'], layout: 'grid', frame: 0 }, prefs: { muted: false }, tickMs: 0,
  });
  t.after(() => {
    try { ui.dispose(); session.dispose(); platform.dispose(); } finally {
      for (const k of Object.keys(globals)) {
        if (previous[k]) Object.defineProperty(globalThis, k, previous[k]);
        else delete globalThis[k];
      }
    }
  });
  ui.render();
  const route = (m) => Session.routeHostMessage(m, { platform, session, view: ui });
  // Mid-interaction: the rail open with a listing, its edge held in a drag, the fullscreen prompt and opening line up.
  route({ type: 'rail', op: 'pos', index: 0, count: 3 });
  $('capCount').click();
  route({ type: 'rail', op: 'list', gen: 5, crumb: 'clips', current: engine.clips[0].id,
    entries: engine.clips.slice(0, 3).map(({ id, name }) => ({ id, name, kind: 'video' })) });
  route({ type: 'fullscreenConfirm', pending: true });
  route({ type: 'status', text: 'Opening…' });
  $('railResizer').fire('pointerdown', { button: 0, pointerId: 4, clientX: 100 });
  assert.ok($('railResizer').hasPointerCapture(4), 'the drag holds its pointer');
  assert.equal($('notice').hidden, false, 'the prompt is up');
  return { dom, $, ui, session, platform, route, posted, teardown, clips: engine.clips };
}

const shown = ($) => ({
  rows: $('railList').querySelectorAll('.r-row').length, notice: !$('notice').hidden, overlay: !$('overlay').hidden,
  toast: $('toast').textContent, tracks: !$('tracks').hidden,
});

test('the view disposed alone, mid-drag: nothing left running, and late replies through the live platform wake nothing', (t) => {
  const p = page(t);
  p.ui.dispose();
  p.teardown.assertClean('the view ended its rail drag, prompt, overlay and listeners');
  const before = shown(p.$);
  const sent = p.posted.length;
  // The session's own messages (toast, capture) start the live session's timers: not the view's to end.
  const toView = LATE(p.clips[1].id).filter((m) => !Session.SESSION_MESSAGE_TYPES.includes(m.type));
  for (const m of toView) assert.doesNotThrow(() => p.route(m), m.type);
  assert.doesNotThrow(() => p.ui.onTileMessage(Session.tileMessageOf({ type: 'openVideo', clipId: p.clips[2].id })));
  assert.doesNotThrow(() => p.ui.slowPlayback({ variant: 'every' }));
  assert.deepEqual(shown(p.$), before, 'no row, banner, overlay, toast or track button changed');
  assert.deepEqual(p.posted.slice(sent), [], 'the dead view asked the host nothing');
  p.teardown.assertClean('a late reply restarted nothing');
});

test('the page torn down (view, session, platform): late replies throw nothing and post nothing', (t) => {
  const p = page(t);
  p.ui.dispose();
  p.session.dispose();
  p.platform.dispose();
  p.teardown.assertClean();
  const sent = p.posted.length;
  for (const m of [...LATE(p.clips[1].id), null, { type: 'constructor' }, { type: 'rail', op: '__proto__' }]) {
    assert.doesNotThrow(() => p.route(m), JSON.stringify(m));
  }
  assert.equal(p.posted.length, sent);
  p.teardown.assertClean();
});
