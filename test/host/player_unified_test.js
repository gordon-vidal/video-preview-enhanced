'use strict';
// node test/run.js unit --grep player_unified: the unified page's entry script (media/page/) booted on the
// strict fake DOM (test/host/fake-dom.js) of the real page (src/unified-html.js), with the page's own view
// (media/page/SveltePageView.ts) under a stand-in Svelte player, the real widgets and adapters, a stub vscode and a stub
// decoder factory. Checks: the start at one video (ready sent, no body.compare), openVideo to two (a second decoder,
// body.compare), decoder messages to the right decoder and UI messages to the page, back to one (the removed decoder
// closed) and pagehide (decoders, view and host adapter disposed). What the Svelte components draw is tested in ui/.
const { finish } = require('../lib/finish');
const { watchTeardown } = require('../lib/teardown');
const assert = require('assert');
const EngineAdapter = require('../../media/player-engine-adapter');
const U = require('../../media/dist/page-entry');
const W = U.WorkspaceModel;
const onTab = (ws, fn) => ({ ...ws, tabs: ws.tabs.map((t) => (t.id === ws.activeTabId ? fn(t) : t)) });
const S = {
  ...W,
  setOffset: (ws, id, o) => onTab(ws, (t) => ({ ...t, offsets: { ...t.offsets, [id]: typeof o === 'number' ? { unit: 'frames', v: o } : o } })),
  nudgeOffset: (ws, id, d) => onTab(ws, (t) => ({ ...t, offsets: { ...t.offsets, [id]: { ...W.getOffset(t, id), v: W.getOffset(t, id).v + d } } })),
  selectTab: (ws, id) => ({ ...ws, activeTabId: id }),
};
const { unifiedHtml } = require('../../src/unified-html');
const { createDom } = require('./fake-dom');
const { withPage, withGlobals, widgets, stubPlayer, fakeSvelteUi, CLIPS } = require('./unified-page-fixture');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

/** Async tests run after the others, one at a time (each swaps the browser globals while it runs). */
const asyncTests = [];
const testAsync = (name, fn) => asyncTests.push([name, fn]);
const microtasks = () => new Promise((r) => setImmediate(r));

const isCompare = (doc) => doc.body.classList.contains('compare');
/** The Svelte controls with no key of their own (menus, tile buttons): the session commands they send. */
const CONTROLS = {
  setClock: (_t, clipId) => ({ type: 'setClock', clipId }),
  layout: (_t, layout) => ({ type: 'setLayout', layout }),
  rateSet: (_t, rate) => ({ type: 'setRate', rate }),
  setMarkAt: (_t, end, frame) => ({ type: 'setAbMark', end, frame }),
  removeTile: (_t, clipId) => ({ type: 'removeClip', clipId }),
  leaveCompare: () => ({ type: 'leaveCompare' }),
  nudge: (_t, clipId, d) => Array.from({ length: Math.abs(d) }, () => ({ type: 'nudgeOffset', clipId, direction: Math.sign(d) })),
  offsetUnit: (_t, clipId, unit) => ({ type: 'setOffsetUnit', clipId, unit }),
};
const toastText = (app) => (app.playerSession.chrome.peek().toast || { text: '' }).text;
/** The page's error card (the Svelte player draws it): null while none shows. */
const overlayError = (app) => app.ui.errorOverlay.error.value;
const overlayText = (app) => { const e = overlayError(app); return e ? `${e.message} ${e.detail || ''}` : ''; };
/** The page notice on screen (media/session/NoticeCenter.ts), drawn by the Svelte player. */
const noticeOf = (app) => app.ui.notices.current.value;
/** The Svelte player's tile for a clip: the picture media/player-tool-hosts.js lays the tools and captions over. */
function svelteTile({ doc, setRect }, id, rect = { left: 0, top: 0, width: 640, height: 360 }) {
  const tile = doc.createElement('div');
  tile.setAttribute('data-tile', id);
  const canvas = doc.createElement('canvas');
  tile.appendChild(canvas);
  doc.getElementById('vpe-svelte').appendChild(tile);
  setRect(tile, rect);
  setRect(canvas, rect);
  return canvas;
}
/** The Svelte player's sound and subtitle controls (media/session/HostPorts.ts TrackPort), as it reads them. */
const tracksOf = (app) => { const t = app.ui.svelteSources().tracks; t.refresh(); return t; };
const loadingOf = (app) => app.playerSession.transport.peek().loading;
const pageAct = (app, name, ...args) => {
  const control = CONTROLS[name];
  if (!control) return app.ui.dispatch(name, ...args);
  for (const c of [].concat(control(S.getTab(app.ui.getState()), ...args))) app.playerSession.execute(c);
  return undefined;
};

test('the config is read from #cfg; clipsOf falls back to one clip', () => {
  const dom = createDom('<script type="application/json" id="cfg">{"page":3,"clipId":"X","name":"x.mkv"}</script>');
  assert.deepStrictEqual(U.readCfg(dom.doc), { page: 3, clipId: 'X', name: 'x.mkv' });
  assert.deepStrictEqual(U.clipsOf(U.readCfg(dom.doc)), [{ id: 'X', name: 'x.mkv' }]);
  assert.deepStrictEqual(U.readCfg(createDom('<div></div>').doc), {});
  assert.deepStrictEqual(U.clipsOf({ clips: [{ id: 'A' }, null, { name: 'no id' }] }), [{ id: 'A' }]);
  assert.deepStrictEqual(U.DECODER_TYPES.sort(), ['block', 'exactFrame', 'nd', 'nda', 'ndv', 'resize', 'stream', 'thumb']);
});

test('boots at one video: no body.compare, ready sent with the envelope, no decoder before open', () => {
  withPage(({ doc, app, posted, made, send }) => {
    assert.strictEqual(isCompare(doc), false);
    const ready = posted.find((m) => m.type === 'ready');
    assert.ok(ready, 'ready posted');
    assert.strictEqual(ready.page, 7);
    assert.strictEqual(ready.boot, 1);
    assert.strictEqual(ready.origin, 'vscode-webview://test');
    assert.strictEqual(made.length, 0, 'decoders start on open');
    assert.strictEqual(S.getTab(app.ui.getState()).maxFrame, 249, 'the clip length from the config');
    send({ type: 'open' });
    assert.deepStrictEqual(made.map((p) => p.clip.id), ['A']);
    assert.strictEqual(app.players.get('A'), made[0]);
    assert.strictEqual(overlayError(app), null, 'no error card');
    // A reply for another page or an earlier boot is not this page's.
    send({ type: 'block', pos: 1, data: 'x', page: 8 });
    send({ type: 'block', pos: 1, data: 'x', boot: 2 });
    assert.deepStrictEqual(made[0].calls.filter((c) => c[0] === 'block'), []);
  });
});

test('openVideo makes a second decoder and turns body.compare on', () => {
  withPage(({ doc, app, send, made, posted }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', compare: true, clip: CLIPS[1] });
    const t = S.getTab(app.ui.getState());
    assert.deepStrictEqual(t.tiles, ['A', 'B']);
    assert.strictEqual(isCompare(doc), true);
    assert.deepStrictEqual(made.map((p) => p.clip.id), ['A', 'B']);
    assert.strictEqual(made[1].clip.name, 'b.mp4');
    assert.strictEqual(app.engine.getClip('B').name, 'b.mp4', 'the engine adapter knows the new clip');
    const tiles = posted.filter((m) => m.type === 'tiles').pop();
    assert.deepStrictEqual(tiles.tiles, ['A', 'B']);
    // The same video again: declined, no third decoder.
    send({ type: 'openVideo', clipId: 'B', label: 'b.mp4' });
    assert.strictEqual(made.length, 2);
  });
});

test('decoder messages reach the right decoder; UI messages reach the controller', () => {
  withPage(({ doc, app, send, made }) => {
    send({ type: 'open' });
    // One video: untagged decoder messages go to it.
    send({ type: 'block', pos: 4096, data: 'bytes', error: null });
    send({ type: 'nd', m: { type: 'frameInfo' } });
    assert.deepStrictEqual(made[0].calls.filter((c) => c[0] === 'block' || c[0] === 'nd'),
      [['block', 4096, 'bytes', null], ['nd', { type: 'frameInfo' }]]);
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const [a, b] = made;
    const n = (p, type) => p.calls.filter((c) => c[0] === type).length;
    send({ type: 'block', clipId: 'B', pos: 0, data: 'b0' });
    send({ type: 'nd', key: 'A', m: { type: 'x' } });
    send({ type: 'ndv', clipId: 'B', w: 1 });
    send({ type: 'nda', clipId: 'A' });
    send({ type: 'thumb', clipId: 'B' });
    send({ type: 'exactFrame', clipId: 'A', reqId: 1 });
    send({ type: 'stream', clipId: 'B', quality: {} });
    send({ type: 'block', pos: 9, data: 'nobody' }); // untagged with two videos: nobody's
    send({ type: 'block', clipId: 'Z', pos: 9, data: 'unknown' });
    assert.strictEqual(n(a, 'block'), 1);
    assert.deepStrictEqual(b.calls.filter((c) => c[0] === 'block'), [['block', 0, 'b0', undefined]]);
    assert.strictEqual(n(a, 'nd'), 2);
    assert.strictEqual(n(b, 'nd'), 0);
    assert.deepStrictEqual([n(a, 'ndv'), n(b, 'ndv'), n(a, 'nda'), n(b, 'nda')], [0, 1, 1, 0]);
    assert.deepStrictEqual([n(a, 'thumb'), n(b, 'thumb'), n(a, 'exactFrame'), n(b, 'stream')], [0, 1, 1, 1]);
    // resize by tile index in the active tab.
    send({ type: 'resize', tiles: [1] });
    assert.deepStrictEqual([n(a, 'resize'), n(b, 'resize')], [0, 1]);

    // UI messages: the controller handles them.
    send({ type: 'toast', text: 'Hello there' });
    assert.strictEqual(toastText(app), 'Hello there');
    send({ type: 'goto', frame: 51 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 50, 'goto frame is 1-based');
    assert.ok(b.calls.some((c) => c[0] === 'seek' && c[1] === 50), 'the controller seek reached the decoders');
    send({ type: 'playbackPrefs', prefs: { rate: 2 } });
    assert.strictEqual(app.ui.getPrefs().rate, 2);
    let railEvent = null;
    const rail = app.ui.rail;
    const orig = rail.receive;
    rail.receive = (e) => { railEvent = e; return orig.call(rail, e); };
    send({ type: 'rail', op: 'members', gen: 1, ids: [], count: 0 });
    assert.deepStrictEqual(railEvent, { type: 'members', gen: 1, ids: [], count: 0 });
    assert.ok(a.calls.every((c) => c[0] !== 'toast'), 'UI messages never reach a decoder');
  });
});

test('the decoder clock drives the controller without echoing a seek back', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    pageAct(app, 'playPause');
    assert.strictEqual(S.getTab(app.ui.getState()).playing, true);
    assert.strictEqual(p.playing, true, 'play reached the decoder');
    const seeksBefore = p.calls.filter((c) => c[0] === 'seek').length;
    p.frame = 12;
    app.pump();
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 12);
    p.hooks.onFrame(13);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 13);
    assert.strictEqual(p.calls.filter((c) => c[0] === 'seek').length, seeksBefore, 'no seek back to the clock');
    pageAct(app, 'playPause');
    assert.strictEqual(p.playing, false);
  });
});

test('back to one video: body.compare off and the removed decoder closed', () => {
  withPage(({ doc, app, send, made }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    assert.strictEqual(isCompare(doc), true);
    send({ type: 'removeVideo', clipId: 'B' });
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['A']);
    assert.strictEqual(isCompare(doc), false);
    assert.strictEqual(made[1].disposed, true);
    assert.strictEqual(app.players.has('B'), false);
    assert.strictEqual(made[0].disposed, false);
    // Leave compare via the controller also closes the other decoder.
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    assert.strictEqual(made.length, 3);
    app.playerSession.execute({ type: 'leaveCompare', keepId: 'B' });
    assert.strictEqual(isCompare(doc), false);
    assert.strictEqual(made[0].disposed, true, 'A left');
    assert.strictEqual(made[2].disposed, false);
  });
});

test('replaceTile makes the new decoder before the controller swaps', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    send({ type: 'replaceTile', oldId: 'B', newId: 'C', label: 'c.mp4' });
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['A', 'C']);
    assert.strictEqual(app.engine.getClip('C').name, 'c.mp4');
    assert.deepStrictEqual(made.map((p) => [p.clip.id, p.disposed]), [['A', false], ['B', true], ['C', false]]);
  });
});

test('pagehide disposes the decoders, the controller and the host adapter', () => {
  withPage(({ win, doc, app, send, made, posted }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const atHide = posted.length;
    win.fire('pagehide');
    // The last position goes out while the page hides (nothing lost to the 2 s report interval), then nothing.
    assert.deepStrictEqual(posted.slice(atHide).map((m) => m.type), ['pos'], 'the position is flushed once on pagehide');
    const before = posted.length;
    assert.strictEqual(app.isDisposed(), true);
    assert.ok(made.every((p) => p.disposed), 'every decoder closed');
    assert.strictEqual(app.players.size, 0);
    assert.strictEqual(win.listenerCount('message'), 0, 'the host adapter stopped listening');
    send({ type: 'toast', text: 'late' });
    app.host.post({ type: 'pickVideo' });
    assert.strictEqual(posted.length, before, 'nothing goes out after pagehide');
    assert.strictEqual(win.listenerCount('pagehide'), 0);
  });
});

test('without a decoder factory the page still boots (no engine.js in Node)', () => {
  withPage(({ doc, app, send }) => {
    send({ type: 'open' });
    assert.strictEqual(app.players.size, 0);
    assert.strictEqual(overlayError(app), null);
  }, { createPlayer: null });
});

// ---- the host's 'sessionState' (src/unified-session.js) and the controller's decoder / transport hooks ----

const seeksOf = (p) => p.calls.filter((c) => c[0] === 'seek').map((c) => c[1]);
/** The values a setting call took, each change once (the opening settings and the first want both send them). */
const changesOf = (p, type) => p.calls.filter((c) => c[0] === type).map((c) => c[1]).filter((v, i, all) => i === 0 || v !== all[i - 1]);

test('sessionState ids and applySessionState: the tab shows the session\'s clips in its order, no-op when it does already', () => {
  const idsOf = (m) => require('../../media/dist/session-core').pageRootMessageOf({ type: 'sessionState', ...m }).ids;
  assert.deepStrictEqual(idsOf({ clips: [{ clipId: 'A' }, { clipId: 'B' }, { clipId: 'C' }], order: ['B', 'Z', 'A', 'B'] }), ['B', 'A', 'C']);
  assert.deepStrictEqual(idsOf({}), []);
  const ws = S.createWorkspaceState({ tiles: ['A'], capture: false, frame: 0 });
  assert.strictEqual(U.applySessionState(ws, ['A'], { capture: false }), ws, 'same clips: same state object');
  assert.strictEqual(U.applySessionState(ws, [], {}), ws);
  const two = U.applySessionState(ws, ['B', 'A'], { capture: true, maxVideos: 4 });
  assert.deepStrictEqual(S.getTab(two).tiles, ['B', 'A']);
  assert.strictEqual(S.getTab(two).capture, true);
  assert.strictEqual(S.getTab(two).maxVideos, 4);
  const back = U.applySessionState(two, ['A'], { capture: false });
  assert.deepStrictEqual(S.getTab(back).tiles, ['A']);
  assert.strictEqual(S.getTab(back).capture, false);
  // A tab never shows no video: a different single clip is added before the old one goes.
  assert.deepStrictEqual(S.getTab(U.applySessionState(ws, ['C'], {})).tiles, ['C']);
  // One clip for another is this tab opening another file: frame 0, paused, and never a Compare join.
  const live = S.togglePlay(S.createWorkspaceState({ tiles: ['A'], capture: true, frame: 10 }));
  assert.deepStrictEqual([S.getTab(live).frame, S.getTab(live).playing], [10, true]);
  const swapped = S.getTab(U.applySessionState(live, ['C'], { capture: false }));
  assert.deepStrictEqual([swapped.tiles, swapped.frame, swapped.playing, swapped.capture], [['C'], 0, false, false]);
});

test('sessionState on ready: the session\'s clips and order, their decoders once, the overlay gone', () => {
  withPage(({ doc, app, send, made }) => {
    assert.strictEqual(made.length, 0);
    const msg = { type: 'sessionState', clips: [{ clipId: 'A', label: 'a.mp4' }, { clipId: 'B', label: 'b.mp4' }], order: ['B', 'A'], capture: true, maxVideos: 4 };
    send(msg);
    const t = S.getTab(app.ui.getState());
    assert.deepStrictEqual(t.tiles, ['B', 'A']);
    assert.strictEqual(t.capture, true);
    assert.strictEqual(t.maxVideos, 4);
    assert.strictEqual(isCompare(doc), true);
    assert.deepStrictEqual(made.map((p) => p.clip.id).sort(), ['A', 'B'], 'one decoder per clip');
    assert.strictEqual(app.engine.getClip('B').name, 'b.mp4');
    assert.strictEqual(overlayError(app), null);
    assert.deepStrictEqual(app.session(), { ids: ['B', 'A'], capture: true, maxVideos: 4 });
    // The same state again (a reload of the host's view): nothing changes, no new decoder.
    const ws = app.ui.getState();
    send(msg);
    assert.strictEqual(app.ui.getState(), ws);
    assert.strictEqual(made.length, 2);
  });
});

/** An engine adapter module with registerClip / unregisterClip over the production one (records the calls). */
function liveEngineApi() {
  const calls = [];
  let creates = 0;
  return {
    calls, creates: () => creates,
    create(opts) {
      creates++;
      let specs = opts.clips.slice();
      let inner = EngineAdapter.create({ ...opts, clips: specs });
      const rebuild = () => { inner = EngineAdapter.create({ ...opts, clips: specs }); };
      const extra = {
        registerClip: (spec) => { calls.push(['register', spec.id]); specs = [...specs.filter((s) => s.id !== spec.id), spec]; rebuild(); },
        unregisterClip: (id) => { calls.push(['unregister', id]); specs = specs.filter((s) => s.id !== id); rebuild(); },
      };
      return new Proxy({}, {
        get: (_t, k) => { if (k in extra) return extra[k]; const v = inner[k]; return typeof v === 'function' ? v.bind(inner) : v; },
        has: (_t, k) => k in extra || k in inner,
      });
    },
  };
}

/** Spies on the page view's decoder hooks: onDecoderFrame passes through, onDecoderEnded is only recorded. */
function hookView(app) {
  const calls = [];
  const ui = app.ui;
  const frame = ui.onDecoderFrame.bind(ui);
  ui.onDecoderFrame = (f) => { calls.push(['frame', f]); frame(f); };
  ui.onDecoderEnded = (o) => calls.push(['ended', o]);
  return calls;
}

test('registerClip / unregisterClip: the adapter learns and forgets clips in place, never rebuilt', () => {
  const eng = liveEngineApi();
  withPage(({ app, send }) => {
    send({ type: 'open' });
    assert.strictEqual(eng.creates(), 1);
    send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', compare: true, clip: CLIPS[1] });
    assert.deepStrictEqual(eng.calls, [['register', 'B']]);
    assert.strictEqual(app.engine.getClip('B').name, 'b.mp4');
    send({ type: 'replaceTile', oldId: 'B', newId: 'C', label: 'c.mp4' });
    assert.deepStrictEqual(eng.calls.slice(1), [['register', 'C'], ['unregister', 'B']]);
    assert.strictEqual(app.engine.getClip('B'), null, 'B is gone from the adapter');
    // B back again: registered anew.
    send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', compare: true });
    assert.deepStrictEqual(eng.calls.slice(3), [['register', 'B']]);
    assert.strictEqual(eng.creates(), 1, 'never rebuilt');
  }, { engineApi: eng });
});

test('the clock tile and the enlarged Spotlight tile ask for priority GPU encoder sessions, other tiles do not', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const roles = () => made.map((p) => [p.hooks.isClock(), p.hooks.isPriority()]);
    assert.deepStrictEqual(roles(), [[true, true], [false, false]], 'Compare: the clock tile only');
    assert.deepStrictEqual(made.map((p) => p.hooks.tileCount()), [2, 2], 'both tiles share the link');
    pageAct(app, 'layout', 'spotlight');
    pageAct(app, 'setClock', 'B');
    assert.strictEqual(S.getTab(app.ui.getState()).spotlightId, 'A', 'A stays enlarged, B is the clock');
    assert.deepStrictEqual(roles(), [[false, true], [true, true]], 'Spotlight: the enlarged tile too');
    pageAct(app, 'layout', 'grid');
    assert.deepStrictEqual(roles(), [[false, false], [true, true]], 'back in the grid: the clock tile only');
  });
});

test('clock frames and ends reach the controller, and user commands reach the decoders once', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const [a, b] = made;
    const h = { rec: { calls: hookView(app) } };
    // The clock decoder's frame goes through onDecoderFrame, and is not seeked back.
    const before = [seeksOf(a).length, seeksOf(b).length];
    a.hooks.onFrame(17);
    assert.deepStrictEqual(h.rec.calls, [['frame', 17]]);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 17);
    assert.deepStrictEqual([seeksOf(a).length, seeksOf(b).length], before, 'no seek echoed to the decoders');
    b.hooks.onFrame(99);
    assert.strictEqual(h.rec.calls.length, 1, 'only the clock tile drives the controller');
    // A user seek reaches the decoders once.
    pageAct(app, 'seek', 30);
    assert.deepStrictEqual(seeksOf(b).slice(-1), [30]);
    assert.strictEqual(seeksOf(b).filter((f) => f === 30).length, 1);
    pageAct(app, 'seek', 40);
    assert.strictEqual(seeksOf(a).filter((f) => f === 40).length, 1, JSON.stringify(a.calls.filter((c) => c[0] !== 'block')));
    // A presentation after a user seek does not echo back.
    const n = seeksOf(a).length;
    a.hooks.onFrame(41);
    assert.strictEqual(seeksOf(a).length, n);
    // Play / pause, rate and loop.
    pageAct(app, 'playPause');
    assert.strictEqual(a.playing && b.playing, true);
    assert.strictEqual(a.calls.filter((c) => c[0] === 'play').length, 1, 'play once');
    pageAct(app, 'rateSet', 2);
    pageAct(app, 'loop');
    // In Compare (2+ tiles), rate applies to all decoders while per-decoder loop stays false so unequal-length
    // tiles never wrap independently (the clock's onEnded triggers one shared wrap).
    assert.deepStrictEqual(changesOf(b, 'rate'), [1, 2]);
    assert.ok(b.calls.filter((c) => c[0] === 'loop').every((c) => c[1] === false), 'Compare keeps per-decoder loop off');
    // The clock decoder's end goes to onDecoderEnded; another tile's does not.
    b.hooks.onEnded({ natural: true });
    a.hooks.onEnded({ natural: true, ran: 3 });
    assert.deepStrictEqual(h.rec.calls.filter((c) => c[0] === 'ended'), [['ended', { natural: true }]]);
  });
});

test('without onDecoderEnded the decoder\'s end stops the bar', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    pageAct(app, 'playPause');
    assert.strictEqual(S.getTab(app.ui.getState()).playing, true);
    made[0].hooks.onEnded({ natural: true });
    assert.strictEqual(S.getTab(app.ui.getState()).playing, false);
  });
});

test('end to end: src/unified-session.js and the page, from one video to two and back', () => {
  const { createUnifiedSession } = require('../../src/unified-session');
  const titles = [];
  let session = null;
  const hostSink = (send) => {
    session = createUnifiedSession({
      initialClip: { id: 'A', label: 'clip-a', fsPath: '/videos/clip-a' },
      onPost: (m) => send(m),
      onTitleChange: (t) => titles.push(t),
    });
    return (m) => { session.onMessage(m); };
  };
  withPage(({ doc, app, posted, made }) => {
    // Open clip A: the page says ready, the session answers with its state, the decoder starts.
    assert.ok(posted.some((m) => m.type === 'ready'));
    assert.strictEqual(session.ready, true);
    assert.deepStrictEqual(app.session(), { ids: ['A'], capture: false, maxVideos: 8 });
    assert.deepStrictEqual(made.map((p) => p.clip.id), ['A']);
    assert.strictEqual(overlayError(app), null);
    assert.strictEqual(session.title, 'clip-a');
    assert.strictEqual(isCompare(doc), false);

    // Add clip B after boot: N = 2.
    assert.strictEqual(session.addClip({ id: 'B', label: 'clip-b', fsPath: '/videos/clip-b' }), true);
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['A', 'B']);
    assert.strictEqual(isCompare(doc), true);
    assert.strictEqual(session.title, 'clip-a ↔ clip-b');
    assert.deepStrictEqual(made.map((p) => p.clip.id), ['A', 'B']);
    assert.deepStrictEqual(session.order, ['A', 'B'], 'the page\'s tiles report kept both');

    // Swap: the page tells the order, the session follows.
    pageAct(app, 'swap');
    assert.deepStrictEqual(posted.filter((m) => m.type === 'tileOrder').pop().order, ['B', 'A']);
    assert.deepStrictEqual(session.order, ['B', 'A']);
    assert.strictEqual(session.title, 'clip-b ↔ clip-a');

    // Leave compare keeping B (the clock tile): N = 1, A's decoder closed.
    pageAct(app, 'setClock', 'B');
    pageAct(app, 'leaveCompare');
    assert.deepStrictEqual(posted.filter((m) => m.type === 'leaveCompare').pop().keepId, 'B');
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['B']);
    assert.strictEqual(isCompare(doc), false);
    assert.strictEqual(session.title, 'clip-b');
    assert.deepStrictEqual(session.clips.map((c) => c.id), ['B']);
    assert.strictEqual(made[0].disposed, true, 'A\'s decoder closed');
    assert.strictEqual(app.players.has('A'), false);
    assert.strictEqual(made[1].disposed, false);
    assert.deepStrictEqual(titles, ['clip-a', 'clip-a ↔ clip-b', 'clip-b ↔ clip-a', 'clip-b']);

    // Seek: the decoder hears it; its own frame then moves the bar without a seek back.
    const b = made[1];
    pageAct(app, 'seek', 60);
    assert.deepStrictEqual(seeksOf(b).slice(-1), [60]);
    const n = seeksOf(b).length;
    b.hooks.onFrame(61);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 61);
    assert.strictEqual(seeksOf(b).length, n, 'no feedback seek');
  }, { hostSink });
  assert.strictEqual(session.disposed, false, 'the page going away does not end the host session');
});

test('Capture: the host\'s changes reach the page (no echo back), Esc in the page ends it and tells the host', () => {
  const { createUnifiedSession } = require('../../src/unified-session');
  let session = null;
  const hostSink = (send) => {
    session = createUnifiedSession({ initialClip: { id: 'A', label: 'clip-a', fsPath: '/videos/clip-a' }, onPost: (m) => send(m) });
    return (m) => { session.onMessage(m); };
  };
  withPage(({ doc, app, posted }) => {
    const chromeCapture = () => app.playerSession.chrome.peek().capture;
    const tab = () => S.getTab(app.ui.getState());
    const captures = () => posted.filter((m) => m.type === 'capture').length;
    // The Command Palette's "Add Videos from the Explorer" (or Shift+D's host side): the page shows it at once.
    session.setCapture(true);
    assert.strictEqual(tab().capture, true, 'the page follows the host');
    assert.strictEqual(chromeCapture(), true, 'the player shows Add mode');
    assert.strictEqual(captures(), 0, 'not posted back');
    // Esc in VS Code (stopAddFromExplorer), an editor switch, Compare full: off in the page too.
    session.setCapture(false);
    assert.strictEqual(tab().capture, false);
    assert.strictEqual(chromeCapture(), false);
    assert.strictEqual(captures(), 0, 'not posted back');
    // Shift+D in the page: the host learns it once and does not answer.
    doc.fire('keydown', { key: 'D', shiftKey: true, bubbles: true, cancelable: true });
    assert.strictEqual(session.capture, true);
    assert.strictEqual(captures(), 1);
    // Esc in the page ends Capture there and in the host.
    const esc = doc.fire('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    assert.strictEqual(esc.defaultPrevented, true, 'the page used the Esc');
    assert.strictEqual(tab().capture, false, 'Esc ends Capture in the page');
    assert.strictEqual(session.capture, false, 'and in the host');
    assert.deepStrictEqual(posted.filter((m) => m.type === 'capture').pop().on, false);
    // Plain D (and Caps Lock D) is no longer a key: nothing is asked of the host.
    const picks = posted.filter((m) => m.type === 'pickVideo').length;
    doc.fire('keydown', { key: 'd', bubbles: true, cancelable: true });
    doc.fire('keydown', { key: 'D', bubbles: true, cancelable: true });
    assert.strictEqual(posted.filter((m) => m.type === 'pickVideo').length, picks, 'plain D picks nothing');
    assert.strictEqual(tab().capture, false, 'plain D does not toggle Capture either');
  }, { hostSink });
});

// ---- the shared tick loop, mixed-fps targets, replay after the end, the clip descriptor, decoder messages ----

/**
 * A decoder shaped like media/engine.js LibavPlayer for the frame loop: nothing shows until tick(now) runs; a seek
 * settles after `settleTicks` ticks (seekTarget / shownStale until then); playing advances one frame per tick and
 * stops at the end with onEnded({ natural: true }). It counts each picture it shows; the first one calls onReady.
 */
function enginePlayer(clip, host, hooks) {
  const p = stubPlayer(clip, host, hooks);
  const end = (clip.frames || 250) - 1;
  Object.assign(p, { ready: false, firstShown: false, seekTarget: null, shownStale: true, ticks: [], settleTicks: 1, wait: 0 });
  p.seekFrame = (f) => { p.calls.push(['seek', f]); p.seekTarget = f; p.shownStale = true; p.wait = p.settleTicks; hooks.wake(); };
  p.tick = (now) => {
    p.ticks.push(now);
    if (p.seekTarget !== null) {
      if (--p.wait > 0) return;
      p.frame = p.seekTarget;
      p.seekTarget = null;
    } else if (p.playing) {
      if (p.frame >= end) { p.playing = false; hooks.onEnded({ natural: true }); return; }
      p.frame++;
    }
    if (p.shownStale || p.playing || !p.firstShown) p.shownCount = (p.shownCount || 0) + 1;
    p.shownStale = false;
    if (!p.firstShown) { p.firstShown = true; hooks.onReady(); }
  };
  return p;
}

test('loading spinner: on while a paused seek owes its frame, off once it shows even while the read-ahead goes on', () => {
  // media/engine.js: settled() stays false while the paused read-ahead is still requesting (a slow remote link), but
  // the frame asked for is on screen: no spinner and no seek-bar pulse for that.
  const reading = (clip, host, hooks) => {
    const p = enginePlayer(clip, host, hooks);
    p.requesting = false;
    p.settled = () => p.seekTarget === null && !p.shownStale && !p.requesting && !p.playing;
    p.playbackPhase = () => (p.playing ? 'playing' : 'paused');
    return p;
  };
  withPage(({ doc, app, send, made, frames }) => {
    send({ type: 'open' });
    const p = made[0];
    frames(5);
    p.settleTicks = 12; // the seek takes 12 animation frames (480 ms) to show its frame
    p.requesting = true; // and the read-ahead behind it goes on after that
    pageAct(app, 'seek', 40);
    frames(8);
    assert.deepStrictEqual(loadingOf(app), ['A'], 'the frame is still owed: the tile is loading');
    frames(10);
    assert.strictEqual(p.seekTarget, null, 'the seek landed');
    assert.deepStrictEqual(loadingOf(app), [], 'not loading once the frame shows, though the read-ahead goes on');
  }, { createPlayer: reading, raf: true });
});

test('clock: an injected Clock drives the loop on a window without animation frames', () => {
  const queued = [];
  let now = 0;
  const clock = {
    now: () => now, setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: (id) => clearTimeout(id),
    requestFrame: (fn) => { queued.push(fn); return queued.length; }, cancelFrame: () => {},
  };
  withPage(({ win, app, send }) => {
    assert.strictEqual(typeof win.requestAnimationFrame, 'undefined');
    send({ type: 'open' });
    pageAct(app, 'seek', 40);
    assert.ok(queued.length > 0, 'the loop asks the injected clock for a frame');
    for (let i = 0; i < 20 && queued.length; i++) { now += 16; queued.shift()(now); }
  }, { clock, noRaf: true });
  withPage(({ win, app, send }) => {
    send({ type: 'open' });
    pageAct(app, 'seek', 40);
    assert.strictEqual(typeof win.requestAnimationFrame, 'undefined', 'no clock, no animation frames: no loop');
  }, { noRaf: true });
});

test('pause: the bar takes the picture the decoder shows, though the read-ahead goes on', () => {
  // media/engine.js pause() stops the clock at now(), which can be in the next frame's slot: that frame is still
  // presented on the next tick, while the paused read-ahead keeps settled() false for seconds.
  const reading = (clip, host, hooks) => {
    const p = enginePlayer(clip, host, hooks);
    p.requesting = false;
    p.settled = () => p.seekTarget === null && !p.shownStale && !p.requesting && !p.playing && !p.due;
    const tick = p.tick;
    p.tick = (now) => { if (p.due) { p.due = false; p.frame++; } tick(now); };
    p.pause = () => { p.playing = false; p.due = true; p.requesting = true; };
    return p;
  };
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const p = made[0];
    frames(5);
    pageAct(app, 'playPause');
    frames(5);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 5);
    pageAct(app, 'playPause');
    frames(5);
    assert.strictEqual(p.frame, 6, 'the frame due at the pause is shown');
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 6, 'the bar says the frame on screen');
  }, { createPlayer: reading, raf: true });
});

test('tick loop: decoders tick on animation frames until they settle; wake starts it again', () => {
  withPage(({ doc, app, send, made, frames, rafQueue }) => {
    send({ type: 'open' });
    const p = made[0];
    // Positioned once open (ADR 0007): its first picture is the tab's frame, so no seek is sent at all.
    assert.deepStrictEqual(seeksOf(p), [], 'nothing is sent before the decoder is open');
    assert.strictEqual(rafQueue.length, 1, 'the new decoder woke the loop');
    // First frame: the tick presents it, the decoder is ready, nothing is left to do: the loop rests.
    assert.strictEqual(frames(10), 1);
    assert.strictEqual(p.ticks.length, 1);
    assert.strictEqual(p.firstShown, true);
    assert.strictEqual(rafQueue.length, 0, 'paused and settled: no animation frame asked for');
    // Playing: every frame ticks the decoder first, then its frame drives the bar.
    pageAct(app, 'playPause');
    assert.strictEqual(p.playing, true);
    assert.strictEqual(frames(5), 5);
    assert.strictEqual(p.frame, 5);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 5, 'the bar follows the ticked decoder');
    assert.strictEqual(rafQueue.length, 1, 'still playing: the next frame is asked for');
    assert.deepStrictEqual(seeksOf(p), [], 'no seek back to the clock');
    // Pause: one more frame, then the loop rests.
    pageAct(app, 'playPause');
    assert.strictEqual(p.playing, false);
    assert.strictEqual(frames(10), 1);
    assert.strictEqual(rafQueue.length, 0);
    // A paused seek keeps the loop running until the decoder has shown it (seekTarget back to null).
    p.settleTicks = 3;
    pageAct(app, 'seek', 100);
    assert.deepStrictEqual(seeksOf(p).slice(-1), [100]);
    assert.strictEqual(p.seekTarget, 100);
    assert.strictEqual(frames(10), 3, 'three ticks to settle, then rest');
    assert.strictEqual(p.seekTarget, null);
    assert.strictEqual(p.frame, 100);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 100);
    assert.strictEqual(rafQueue.length, 0);
    // The decoder's own wake (a worker message) asks for one frame, once.
    p.hooks.wake();
    p.hooks.wake();
    assert.strictEqual(rafQueue.length, 1);
    assert.strictEqual(frames(10), 1);
  }, { createPlayer: enginePlayer, raf: true });
});

test('frame steps while a paused seek decodes: one seek on its way, then the newest target (no restart per key repeat)', () => {
  // Each restart throws away the GOP decoded so far (media/engine.js seekAbs: dropBack) and, with native ffmpeg,
  // starts another process: a held `,` or a fast wheel landed nothing until it stopped.
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const p = made[0];
    frames(5);
    pageAct(app, 'seek', 100);
    frames(5);
    p.settleTicks = 6; // a cache-missing step back decodes its GOP again
    p.calls.length = 0;
    for (let i = 0; i < 5; i++) pageAct(app, 'prevFrame');
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 95, 'the bar counts every step at once');
    assert.deepStrictEqual(seeksOf(p), [99], 'only the first step seeks while it decodes');
    frames(20);
    assert.deepStrictEqual(seeksOf(p), [99, 95], 'once it lands, the newest target is sought, once');
    assert.strictEqual(p.frame, 95);
    // Play while a step's seek still decodes: the held step waits for the picture it steps from (a nominal seek
    // could land on a neighbour on a variable-rate clip), goes out once that lands, and only then does play start.
    p.calls.length = 0;
    pageAct(app, 'prevFrame');
    pageAct(app, 'prevFrame');
    pageAct(app, 'playPause');
    const moves = () => p.calls.filter((c) => c[0] === 'seek' || c[0] === 'play').map((c) => c.join(' '));
    assert.deepStrictEqual(moves(), ['seek 94'], 'play neither seeks nominally nor starts before the held step');
    assert.strictEqual(p.playing, false);
    frames(20);
    assert.deepStrictEqual(moves(), ['seek 94', 'seek 93', 'play'], 'play sends the waiting target first');
    assert.strictEqual(p.playing, true);
  }, { createPlayer: enginePlayer, raf: true });
});

/** An engine decoder that says how each move reached it: a step as a step, settling like a seek. */
function steppingPlayer(clip, host, hooks) {
  const p = enginePlayer(clip, host, hooks);
  p.stepFrame = (d) => {
    p.calls.push(['step', d]);
    Object.assign(p, { seekTarget: p.frame + d, shownStale: true, wait: p.settleTicks });
    hooks.wake();
    return true;
  };
  return p;
}

test('frame steps: one video steps its decoder by pictures; Compare seeks each tile to the shared frame', () => {
  const moves = (p) => p.calls.filter((c) => c[0] === 'seek' || c[0] === 'step');
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    pageAct(app, 'seek', 40);
    frames(5);
    made[0].calls.length = 0;
    pageAct(app, 'nextFrame');
    frames(5);
    pageAct(app, 'prevFrame');
    pageAct(app, 'prevFrame');
    frames(5);
    assert.deepStrictEqual(moves(made[0]), [['step', 1], ['step', -1], ['step', -1]], 'no frame number reaches it');
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 39);
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    frames(5);
    for (const p of made) p.calls.length = 0;
    pageAct(app, 'nextFrame');
    frames(5);
    assert.deepStrictEqual(made.map(moves), [[['seek', 40]], [['seek', 40]]], 'Compare: one timeline, a seek per tile');
  }, { createPlayer: steppingPlayer, raf: true });
});

test('steps behind a seek held behind another: Play and speed keep them; it lands paused, then two pictures on', () => {
  const moves = (p) => p.calls.filter((c) => ['seek', 'step', 'play', 'rate'].includes(c[0])).map((c) => c.join(' '));
  for (const change of ['play', 'rate']) {
    withPage(({ app, send, made, frames }) => {
      send({ type: 'open' });
      frames(5);
      const p = made[0];
      p.settleTicks = 6;
      p.calls.length = 0;
      pageAct(app, 'seek', 140);
      pageAct(app, 'seek', 206);
      pageAct(app, 'nextFrame');
      pageAct(app, 'nextFrame');
      if (change === 'play') pageAct(app, 'playPause');
      else pageAct(app, 'rateSet', 1.5);
      frames(40);
      const tail = change === 'play' ? ['play'] : [];
      const rate = change === 'rate' ? ['rate 1.5'] : [];
      const want = ['seek 140', ...rate, 'seek 206', 'step 2', ...tail];
      assert.deepStrictEqual(moves(p), want, `${change}: no nominal seek to 208`);
      assert.strictEqual(S.getTab(app.ui.getState()).frame >= 208, true);
    }, { createPlayer: steppingPlayer, raf: true });
  }
});

test('steps that cancel out behind a step under way: Play neither seeks nor starts before that step lands', () => {
  const moves = (p) => p.calls.filter((c) => ['seek', 'step', 'play'].includes(c[0])).map((c) => c.join(' '));
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    pageAct(app, 'seek', 206);
    frames(5);
    const p = made[0];
    p.settleTicks = 6;
    p.calls.length = 0;
    pageAct(app, 'nextFrame');
    pageAct(app, 'nextFrame');
    pageAct(app, 'prevFrame');
    pageAct(app, 'playPause');
    assert.deepStrictEqual(moves(p), ['step 1'], 'the second +1 and the -1 cancel: nothing held, no seek to 207');
    assert.strictEqual(p.playing, false, 'play waits for the step');
    frames(20);
    assert.deepStrictEqual(moves(p), ['step 1', 'play'], 'the step lands, then play');
  }, { createPlayer: steppingPlayer, raf: true });
});

test('a decoder restarted before its first picture: steps taken meanwhile go after the position it reopens at', () => {
  const moves = (p) => p.calls.filter((c) => c[0] === 'seek' || c[0] === 'step').map((c) => c.join(' '));
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    pageAct(app, 'seek', 206);
    frames(5);
    send({ type: 'libav', clipId: 'A', meta: { size: 123, duration: 10, label: 'a.mp4' } });
    const replacement = made[1];
    assert.strictEqual(replacement.firstShown, false, 'still opening');
    pageAct(app, 'nextFrame');
    pageAct(app, 'nextFrame');
    frames(20);
    assert.deepStrictEqual(moves(replacement), ['seek 206', 'step 2'], 'where it was, two pictures on: no seek 208');
    const seekAt = (to) => { pageAct(app, 'seek', to); frames(1); };
    send({ type: 'libav', clipId: 'A', meta: { size: 123, duration: 10, label: 'a.mp4' } });
    pageAct(app, 'nextFrame');
    seekAt(100);
    frames(20);
    assert.deepStrictEqual(moves(made[2]), ['seek 100'], 'a seek while it opens supersedes the steps');
  }, { createPlayer: steppingPlayer, raf: true });
});

test('a decoder restarted around steps still under way: the new one reopens where they were going, from the picture they step from', () => {
  const moves = (p) => p.calls.filter((c) => c[0] === 'seek' || c[0] === 'step').map((c) => c.join(' '));
  const cases = [
    { name: 'Restart, +1, +1', seeks: [], acts: ['restart', 1, 1], want: ['seek 206', 'step 2'] },
    { name: '+1, Restart, +1', seeks: [], acts: [1, 'restart', 1], want: ['seek 206', 'step 2'] },
    { name: '+1, +1, Restart', seeks: [], acts: [1, 1, 'restart'], want: ['seek 206', 'step 2'] },
    { name: 'Restart, +1, +1, Restart', seeks: [], acts: ['restart', 1, 1, 'restart'], want: ['seek 206', 'step 2'] },
    { name: 'Seek 60, +1, +1, Restart', seeks: [60], acts: [1, 1, 'restart'], want: ['seek 60', 'step 2'] },
    { name: 'Seek 140, Seek 206, +1, +1, Restart', seeks: [140, 206], acts: [1, 1, 'restart'], want: ['seek 206', 'step 2'] },
  ];
  for (const { name, seeks, acts, want } of cases) {
    withPage(({ app, send, made, frames }) => {
      send({ type: 'open' });
      frames(5);
      pageAct(app, 'seek', 206);
      frames(5);
      made[0].settleTicks = 6;
      for (const f of seeks) pageAct(app, 'seek', f);
      for (const act of acts) {
        if (act === 'restart') send({ type: 'libav', clipId: 'A', meta: { size: 123, duration: 10, label: 'a.mp4' } });
        else pageAct(app, 'nextFrame');
      }
      frames(30);
      assert.deepStrictEqual(moves(made.at(-1)), want, `${name}: the replacement`);
    }, { createPlayer: steppingPlayer, raf: true });
  }
});

test('a decoder restarted around a step after Play or on a fresh open: it reopens at the picture the step left', () => {
  const moves = (p) => p.calls.filter((c) => c[0] === 'seek' || c[0] === 'step').map((c) => c.join(' '));
  const restart = (send) => send({ type: 'libav', clipId: 'A', meta: { size: 123, duration: 10, label: 'a.mp4' } });
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    pageAct(app, 'seek', 206);
    frames(5);
    pageAct(app, 'playPause');
    frames(20);
    pageAct(app, 'playPause');
    frames(5);
    const at = S.getTab(app.ui.getState()).frame;
    assert.ok(at > 215, `Play moved on from 206 (${at})`);
    made[0].settleTicks = 6;
    pageAct(app, 'nextFrame');
    restart(send);
    frames(30);
    assert.deepStrictEqual(moves(made.at(-1)), [`seek ${at}`, 'step 1'], 'Seek 206, Play, Pause, +1, Restart');
  }, { createPlayer: steppingPlayer, raf: true });
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    made[0].settleTicks = 6;
    pageAct(app, 'nextFrame');
    pageAct(app, 'nextFrame');
    restart(send);
    frames(30);
    assert.deepStrictEqual(moves(made.at(-1)), ['seek 0', 'step 2'], 'fresh open, +1, +1, Restart');
  }, { createPlayer: steppingPlayer, raf: true });
});

test('a restart carries the tile\'s position to its own new decoder; a clip put in its place carries nothing', () => {
  const moves = (p) => p.calls.filter((c) => ['seek', 'step', 'seekTime'].includes(c[0])).map((c) => c.join(' '));
  /** Says when a move names its picture by time (a carried position), not by frame. */
  const timed = (clip, host, hooks) => {
    const p = steppingPlayer(clip, host, hooks);
    p.seekTime = (t) => { p.calls.push(['seekTime', Math.round(t * 30)]); p.seekFrame(Math.round(t * 30)); };
    return p;
  };
  const restart = (send) => send({ type: 'libav', clipId: 'A', meta: { size: 123, duration: 10, label: 'a.mp4' } });
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    pageAct(app, 'seek', 206);
    frames(5);
    restart(send);
    frames(30);
    assert.deepStrictEqual(moves(made.at(-1)), ['seekTime 206', 'seek 206'], 'at rest: its own picture, by time');
    made.at(-1).settleTicks = 6;
    pageAct(app, 'nextFrame');
    pageAct(app, 'nextFrame');
    send({ type: 'replaceTile', oldId: 'A', newId: 'C', label: 'c.mp4', clip: CLIPS[2] });
    frames(30);
    const c = made.find((p) => p.clip.id === 'C');
    assert.ok(c, 'C has its own decoder');
    assert.deepStrictEqual(moves(c).filter((m) => !m.startsWith('seek ')), [], `nothing of A's carried: ${moves(c)}`);
  }, { createPlayer: timed, raf: true });
});

test('steps before an opening decoder shows its first picture: it opens where the tile is, then steps by pictures', () => {
  const moves = (p) => p.calls.filter((c) => c[0] === 'seek' || c[0] === 'step').map((c) => c.join(' '));
  const cases = [
    { name: '+1, +1', seeks: [], restart: false, want: ['seek 0', 'step 2'] },
    { name: '+1, +1, Restart', seeks: [], restart: true, want: ['seek 0', 'step 2'] },
    { name: 'Seek 60, +1, +1', seeks: [60], restart: false, want: ['seek 60', 'step 2'] },
    { name: 'Seek 60, +1, +1, Restart', seeks: [60], restart: true, want: ['seek 60', 'step 2'] },
  ];
  for (const { name, seeks, restart, want } of cases) {
    withPage(({ app, send, made, frames }) => {
      send({ type: 'open' });
      assert.strictEqual(made[0].firstShown, false, `${name}: still opening`);
      for (const f of seeks) pageAct(app, 'seek', f);
      pageAct(app, 'nextFrame');
      pageAct(app, 'nextFrame');
      if (restart) send({ type: 'libav', clipId: 'A', meta: { size: 123, duration: 10, label: 'a.mp4' } });
      frames(30);
      assert.deepStrictEqual(moves(made.at(-1)), want, `${name}: no nominal seek to ${(seeks[0] ?? 0) + 2}`);
    }, { createPlayer: steppingPlayer, raf: true });
  }
});

test('a step its decoder refuses as it is sent goes nowhere: never sent again, the tile never fails, Play works', () => {
  for (const persistent of [false, true]) {
    withPage(({ app, send, made, frames }) => {
      send({ type: 'open' });
      frames(5);
      pageAct(app, 'seek', 223);
      frames(5);
      const p = made[0];
      let refusals = 0;
      p.stepFrame = (d) => {
        p.calls.push(['step', d]);
        if (persistent || refusals++ === 0) throw new Error('injected: the decoder refused the step');
        return true;
      };
      p.calls.length = 0;
      pageAct(app, 'nextFrame');
      frames(20);
      const what = persistent ? 'refused every time' : 'refused once';
      assert.deepStrictEqual(p.calls.filter((c) => c[0] === 'step' || c[0] === 'seek'), [['step', 1]], `${what}: sent once`);
      assert.strictEqual(p.frame, 223, `${what}: still on 223`);
      assert.strictEqual(overlayError(app), null, `${what}: the tile never fails`);
      pageAct(app, 'playPause');
      frames(5);
      assert.strictEqual(p.playing, true, `${what}: Play still works`);
    }, { createPlayer: steppingPlayer, raf: true });
  }
});

test('a held step its decoder refuses as it is released: the tick goes on, logged, and Play still works', () => {
  withPage(({ app, send, made, frames, posted, rafQueue }) => {
    send({ type: 'open' });
    frames(5);
    const p = made[0];
    p.settleTicks = 6;
    const setWant = p.setWant.bind(p);
    p.setWant = (want, clock) => {
      if (want.pos?.kind === 'step') throw new Error('injected: the decoder refused the step');
      setWant(want, clock);
    };
    pageAct(app, 'seek', 60);
    pageAct(app, 'nextFrame');
    assert.doesNotThrow(() => frames(20), 'the refusal stays inside the tick');
    const logs = posted.filter((m) => m.type === 'log').map((m) => m.msg);
    assert.ok(logs.some((l) => /injected: the decoder refused the step/.test(l)), 'logged');
    p.calls.length = 0;
    pageAct(app, 'playPause');
    assert.ok(rafQueue.length > 0, 'the loop runs on');
    frames(5);
    assert.strictEqual(p.playing, true, 'Play still works');
  }, { createPlayer: steppingPlayer, raf: true });
});

test('a live source (unseekable): a step only pauses, paused or playing; nothing owed, no retry, no failure', () => {
  const livePlayer = (clip, host, hooks) => {
    const p = enginePlayer(clip, host, hooks);
    p.portInfo = () => (p.firstShown ? { kind: 'wasm', startT: 0, duration: null, fps: 25, frames: 0, width: 1280,
      height: 720, hasAudio: true, lossy: false, seekable: false, stepAdjacency: 'unavailable' } : null);
    const refuse = (move) => (x) => { p.calls.push([move, x]); throw new Error('Live streams cannot seek'); };
    p.seekFrame = refuse('seek');
    p.stepFrame = refuse('step');
    return p;
  };
  for (const playing of [false, true]) {
    let now = 1000;
    const queued = [];
    const clock = {
      now: () => now, setTimer: () => 0, clearTimer() {},
      requestFrame: (fn) => { queued.push(fn); return queued.length; }, cancelFrame() {},
    };
    const run = (ms) => { for (const end = now + ms; now < end && queued.length;) { now += 40; queued.shift()(now); } };
    withPage(({ app, send, made }) => {
      send({ type: 'open' });
      run(400);
      const p = made[0];
      if (playing) {
        pageAct(app, 'playPause');
        run(400);
        assert.strictEqual(p.playing, true);
      }
      p.calls.length = 0;
      pageAct(app, 'nextFrame');
      run(25_000);
      const what = playing ? 'playing' : 'paused';
      const positions = p.calls.filter((c) => c[0] === 'seek' || c[0] === 'step');
      assert.deepStrictEqual(positions, [], `${what}: no position sent`);
      assert.strictEqual(p.playing, false, `${what}: paused`);
      assert.deepStrictEqual(loadingOf(app), [], `${what}: nothing owed`);
      assert.strictEqual(overlayError(app), null, `${what}: the tile never fails`);
    }, { createPlayer: livePlayer, clock });
  }
});

test('a page closed while a step decodes leaves nothing running', () => {
  let watch = null;
  withPage(({ win, app, send, made, frames }) => {
    send({ type: 'open' });
    frames(5);
    made[0].settleTicks = 6;
    pageAct(app, 'nextFrame');
    frames(1);
    win.fire('pagehide');
    assert.ok(made[0].disposed);
  }, { createPlayer: enginePlayer, raf: true, beforeBoot: (dom) => { watch = watchTeardown(dom); } });
  watch.assertClean('a step in flight ends with the page');
});

test('single video, gapped timestamps: frame steps move to the next / previous actual picture, never stick', () => {
  // A file with frames 20-21 missing. media/engine.js: a paused seek into the gap keeps the picture before it (the one
  // on screen at that time); a step goes to the next actual picture either way.
  const pics = [...Array(20).keys(), ...Array.from({ length: 30 }, (_, i) => 22 + i)];
  const gapped = (clip, host, hooks) => {
    const p = enginePlayer(clip, host, hooks);
    p.seekFrame = (f) => {
      p.calls.push(['seek', f]);
      p.seekTarget = pics.filter((x) => x <= f).pop();
      p.shownStale = true;
      p.wait = p.settleTicks;
      hooks.wake();
    };
    p.stepFrame = (d) => {
      p.seekFrame(pics[Math.max(0, Math.min(pics.length - 1, pics.indexOf(p.frame) + d))]);
      return true;
    };
    return p;
  };
  withPage(({ app, send, frames }) => {
    send({ type: 'open' });
    frames(5);
    pageAct(app, 'seek', 19);
    frames(5);
    const bar = () => S.getTab(app.ui.getState()).frame;
    const seen = [];
    for (const key of ['nextFrame', 'nextFrame', 'prevFrame', 'prevFrame', 'prevFrame']) {
      pageAct(app, key);
      frames(5);
      seen.push(bar());
    }
    assert.deepStrictEqual(seen, [22, 23, 22, 19, 18]);
  }, { createPlayer: gapped, raf: true });
});

test('a seek held back while the opening seek lands: the landing does not move the bar back', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const p = made[0];
    p.settleTicks = 4;
    p.seekTarget = 0; // the opening seek is still on its way
    p.wait = 4;
    pageAct(app, 'seek', 40);
    const bar = [];
    for (let i = 0; i < 20; i++) { frames(1); bar.push(S.getTab(app.ui.getState()).frame); }
    assert.ok(bar.every((f) => f === 40), `the bar stays on the seek on every frame: ${bar.join(' ')}`);
    assert.strictEqual(p.frame, 40, 'and the decoder gets there');
  }, { createPlayer: enginePlayer, raf: true });
});

test('tick loop: the visible decoders all tick, and a disposed page asks for no frame', () => {
  withPage(({ app, send, made, frames, rafQueue }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    frames(5);
    const [a, b] = made;
    assert.ok(a.ticks.length > 0 && b.ticks.length > 0, 'both visible tiles tick');
    pageAct(app, 'playPause');
    frames(2);
    app.dispose();
    const n = rafQueue.length;
    a.hooks.wake();
    assert.strictEqual(rafQueue.length, n, 'no frame after dispose');
  }, { createPlayer: enginePlayer, raf: true });
});

const MIXED = [
  { id: 'A', name: 'a24.mp4', fps: 24, frames: 240, width: 1280, height: 720 },
  { id: 'B', name: 'b30.mp4', fps: 30, frames: 300, width: 1280, height: 720 },
];

test('mixed fps: a 24 fps clock seeks a 30 fps follower by time; a paused offset edit seeks the follower at once', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: MIXED[1] });
    const [a, b] = made;
    const t0 = S.getTab(app.ui.getState());
    assert.strictEqual(t0.fps, 24, 'A (24 fps) is the clock');
    pageAct(app, 'seek', 24);
    assert.deepStrictEqual(seeksOf(a).slice(-1), [24]);
    assert.deepStrictEqual(seeksOf(b).slice(-1), [30], 'one second in: frame 30 of the 30 fps follower');
    const na = seeksOf(a).length;
    // The follower's offset while paused: only the follower moves, at once.
    app.ui.setState(S.setOffset(app.ui.getState(), 'B', 5));
    assert.deepStrictEqual(seeksOf(b).slice(-1), [35]);
    assert.strictEqual(seeksOf(a).length, na, 'the clock tile is not sought again');
    const nb = seeksOf(b).length;
    // The same state again (a render): nothing is sent.
    app.ui.render();
    app.ui.setState(app.ui.getState());
    assert.strictEqual(seeksOf(b).length, nb);
    // An offset that takes the follower out of its clip: no seek; back in: sought again.
    app.ui.setState(S.setOffset(app.ui.getState(), 'B', -100));
    assert.strictEqual(seeksOf(b).length, nb);
    app.ui.setState(S.setOffset(app.ui.getState(), 'B', 0));
    assert.deepStrictEqual(seeksOf(b).slice(-1), [30]);
  }, { cfg: { clips: [MIXED[0]] } });
});

test('decoder metadata: the clip learns fps and length, and the clock follows without a clock change', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    assert.strictEqual(S.getTab(app.ui.getState()).maxFrame, 239, 'no numbers yet: the adapter\'s fallback');
    Object.assign(p, { fps: 30, n: 300, meta: { duration: 10, size: 5000 } });
    p.hooks.onMeta();
    const t = S.getTab(app.ui.getState());
    assert.strictEqual(t.fps, 30);
    assert.strictEqual(t.maxFrame, 299);
    assert.strictEqual(app.engine.getClip('A').frames, 300);
  }, { cfg: { clips: [{ id: 'A', name: 'a.mp4' }] }, engineApi: liveEngineApi() });
});

test('decoder metadata: the measured rate and length win over a lying container header (AVI 600 fps, 1800 frames)', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    let t = S.getTab(app.ui.getState());
    assert.strictEqual(t.fps, 600, 'the host\'s probe said 600 fps');
    assert.strictEqual(t.maxFrame, 1799);
    // media/engine.js measures 30 fps and 90 frames from the packets' timestamps.
    Object.assign(p, { fps: 30, n: 90, meta: { duration: 3 } });
    p.hooks.onMeta();
    t = S.getTab(app.ui.getState());
    assert.strictEqual(t.fps, 30, 'the clock runs at the measured rate');
    assert.strictEqual(t.maxFrame, 89, 'the seek bar counts the decoder\'s frames');
    assert.strictEqual(app.engine.getClip('A').fps, 30);
    assert.strictEqual(app.engine.getClip('A').frames, 90);
  }, { cfg: { clips: [{ id: 'A', name: 'h264_aac.avi', fps: 600, frames: 1800 }] }, engineApi: liveEngineApi() });
});

test('decoder log lines beside others carry the tile\'s letter, as media/compare.js wrote them', () => {
  withPage(({ send, made, posted }) => {
    send({ type: 'open' });
    made[0].hooks.log('one video: no prefix');
    send({ type: 'openVideo', clipId: 'clip9', label: 'b.mp4', compare: true, clip: { ...CLIPS[1], id: 'clip9' } });
    made[0].hooks.log('loop: replaying 12 cached frames');
    made[1].hooks.log('loop: replaying 3 cached frames');
    const lines = posted.filter((m) => m.type === 'log').map((m) => m.msg);
    assert.ok(lines.includes('one video: no prefix'), lines.join('\n'));
    assert.ok(lines.includes('[A] loop: replaying 12 cached frames'), lines.join('\n'));
    assert.ok(lines.includes('[B] loop: replaying 3 cached frames'), lines.join('\n'));
  });
});

test('natural end: Loop and an A-B range restart the decoder (seek and play), the cached play state does not hide it', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    pageAct(app, 'loop');
    assert.strictEqual(app.ui.getPrefs().onEnd, 'loop');
    pageAct(app, 'playPause');
    assert.strictEqual(p.playing, true);
    p.hooks.onFrame(249);
    // The decoder stops itself at its end, then says so.
    p.playing = false;
    const plays = () => p.calls.filter((c) => c[0] === 'play').length;
    const before = plays();
    p.hooks.onEnded({ natural: true });
    assert.deepStrictEqual(seeksOf(p).slice(-1), [0], 'Loop: back to the start');
    assert.strictEqual(plays(), before + 1, 'and playing again');
    assert.strictEqual(p.playing, true);
    assert.strictEqual(S.getTab(app.ui.getState()).playing, true);
    // A-B: the end wraps to A.
    pageAct(app, 'loop');
    assert.notStrictEqual(app.ui.getPrefs().onEnd, 'loop');
    pageAct(app, 'setMarkAt', 'a', 50);
    pageAct(app, 'setMarkAt', 'b', 100);
    p.hooks.onFrame(100);
    p.playing = false;
    p.hooks.onEnded({ natural: true });
    assert.deepStrictEqual(seeksOf(p).slice(-1), [50], 'A-B: back to A');
    assert.strictEqual(plays(), before + 2);
    assert.strictEqual(p.playing, true);
  });
});

test('decoding stopped before the end: no Loop, Autoplay or jump to the end; a notice offers Retry from there', () => {
  withPage(({ doc, app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    pageAct(app, 'loop');
    pageAct(app, 'playPause');
    p.hooks.onFrame(120);
    // The decoder stopped itself (its data ran out early, or it kept failing there) and says so.
    p.playing = false;
    const seeks = seeksOf(p).length;
    const plays = () => p.calls.filter((c) => c[0] === 'play').length;
    const before = plays();
    p.hooks.onEnded({ natural: false, stopped: true, t: 4.8 });
    assert.strictEqual(seeksOf(p).length, seeks, 'Loop does not start over, the bar does not jump to the end');
    assert.strictEqual(plays(), before, 'nothing plays');
    const t = S.getTab(app.ui.getState());
    assert.strictEqual(t.playing, false, 'the bar is paused');
    assert.strictEqual(t.frame, 120, 'and stays on the last picture');
    const notice = noticeOf(app);
    assert.ok(notice, 'a notice says so');
    assert.match(notice.text, /stopped at 0:04/);
    assert.strictEqual(notice.action && notice.action.label, 'Retry');
    app.ui.notices.press(notice.action);
    assert.deepStrictEqual(seeksOf(p).slice(-1), [120], 'Retry: back to where it stopped');
    assert.strictEqual(plays(), before + 1, 'and playing from there');
    assert.strictEqual(noticeOf(app), null, 'the notice closes');
  });
});

test('Compare keeps a failed follower parked before its seek target lands', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true });
    pageAct(app, 'playPause');
    const [clock, follower] = made;
    assert.ok(clock.playing && follower.playing);
    follower.seekTarget = 3;
    follower.playing = false;
    const before = follower.calls.filter(([op]) => op === 'play').length;
    follower.hooks.onEnded({ natural: false, stopped: true, reason: 'error' });
    clock.hooks.onFrame(10);
    frames(3);
    assert.ok(clock.playing);
    assert.equal(follower.calls.filter(([op]) => op === 'play').length, before);
    assert.equal(follower.playing, false);
  });
});

test('the full clip descriptor (size, native ...) reaches the decoder and the adapter from every host message', () => {
  withPage(({ app, send, made }) => {
    send({
      type: 'sessionState', order: ['A', 'B'], capture: true,
      clips: [
        { clipId: 'A', label: 'a.mkv', clip: { id: 'A', size: 1234, native: true, fps: 50, frames: 500, codec: 'hevc', kind: 'file' } },
        { clipId: 'B', label: 'b.mp4', size: 777, native: false, duration: 3, hasAudio: true },
      ],
    });
    const byId = (id) => made.find((p) => p.clip.id === id);
    assert.strictEqual(byId('A').clip.size, 1234);
    assert.strictEqual(byId('A').clip.native, true);
    assert.strictEqual(byId('A').clip.codec, 'hevc');
    assert.strictEqual(byId('A').clip.kind, 'file');
    assert.strictEqual(byId('B').clip.size, 777, 'descriptor fields on the session entry itself');
    assert.strictEqual(byId('B').clip.hasAudio, true);
    assert.strictEqual(app.engine.getClip('A').fps, 50);
    assert.strictEqual(app.engine.getClip('A').size, 1234);
    send({ type: 'openVideo', clipId: 'C', label: 'c.mov', compare: true, clip: { id: 'C', size: 4242, native: true, fps: 30, frames: 90 } });
    assert.strictEqual(byId('C').clip.size, 4242);
    assert.strictEqual(byId('C').clip.native, true);
    assert.strictEqual(app.engine.getClip('C').frames, 90);
    send({ type: 'replaceTile', oldId: 'C', newId: 'D', label: 'd.avi', clip: { id: 'D', size: 99, native: true, kind: 'file' } });
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['A', 'B', 'D']);
    assert.strictEqual(byId('D').clip.size, 99);
    assert.strictEqual(byId('D').clip.native, true);
    assert.strictEqual(byId('D').clip.name, 'd.avi');
    assert.strictEqual(app.engine.getClip('D').size, 99);
  }, { engineApi: liveEngineApi() });
});

test('decoder showMessage / toast: on the overlay and the toast; a startup error shows on the overlay', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    assert.strictEqual(overlayError(app), null);
    p.hooks.toast('No sound: eac3 is not in the built-in decoder', 1500);
    assert.strictEqual(toastText(app), 'No sound: eac3 is not in the built-in decoder');
    p.hooks.showMessage('This file could not be opened.', 'It may be damaged.');
    assert.ok(overlayText(app).includes('This file could not be opened.'));
    assert.ok(overlayText(app).includes('It may be damaged.'));
    // With two videos the message names its clip; another clip's '' does not clear it, its own does.
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    p.hooks.showMessage('Picture codec missing.');
    assert.ok(overlayText(app).includes('a.mp4: Picture codec missing.'));
    made[1].hooks.showMessage('');
    assert.notStrictEqual(overlayError(app), null);
    p.hooks.showMessage('');
    assert.strictEqual(overlayError(app), null);
  });
  withPage(({ app, send }) => {
    send({ type: 'open' });
    assert.ok(overlayText(app).includes('The decoder failed to start.'));
    assert.ok(overlayText(app).includes('no wasm here'));
  }, { createPlayer: () => { throw new Error('no wasm here'); } });
});

test('production decoder wrapper stamps page on outbound nd messages & new/replaced tiles inherit rate and loop', () => {
  // 1. defaultCreatePlayer stamps cfg.page and clipId on engine outbound messages (e.g. native nd open).
  const rawPosts = [];
  const win = { document: { createElement: () => ({}) } };
  let capturedEngOpts = null;
  win.createEngine = (opts) => {
    capturedEngOpts = opts;
    return {
      LibavPlayer: function MockLibav() {
        this.dispose = () => {};
        opts.host.native.post({ type: 'open' });
      },
    };
  };
  const { html } = (() => ({
    html: unifiedHtml({
      cspSource: 'https://x', uri: (f) => `u/${f}`, base: 'u/b', loader: 'l.js', nonce: 'n',
      cfg: { page: 7, boot: 'b1', clips: [CLIPS[0]], tiles: ['A'] }, sequence: true,
    }),
  }))();
  const dom = createDom(html);
  withGlobals(dom, () => {
    const res = U.boot({
      doc: dom.doc, win: Object.assign(dom.win, { createEngine: win.createEngine, VpePlatform: require('../../media/dist/platform-core') }),
      vscode: { postMessage: (m) => rawPosts.push(m), getState: () => null, setState() {} },
      widgets: { VpeSvelteUi: fakeSvelteUi(), ...widgets() }, engineApi: EngineAdapter,
    });
    dom.win.fire('message', { data: { type: 'open', page: 7, boot: 'b1' } });
    const ndMsg = rawPosts.find((m) => m.type === 'nd');
    assert.ok(ndMsg && ndMsg.page === 7 && ndMsg.clipId === 'A' && ndMsg.key === 'A' && capturedEngOpts.page === 7,
      `outbound nd message must include page & clipId: ${JSON.stringify(ndMsg)}`);
    res.dispose();
  });

  // 2. Added and replaced decoders inherit active rate and loop policy before playback.
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    // Set rate to 2x and loop on via controller transport.
    pageAct(app, 'rateSet', 2);
    pageAct(app, 'loop');
    // Add B while rate is 2x and loop is on: rate applies, per-decoder loop turns off in Compare (shared wrap).
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const a = made.find((p) => p.clip.id === 'A');
    const b = made.find((p) => p.clip.id === 'B');
    assert.ok(b && b.calls.some((c) => c[0] === 'rate' && c[1] === 2), 'newly added tile inherits active rate');
    assert.strictEqual(b.calls.filter((c) => c[0] === 'loop').pop()[1], false, 'Compare tile keeps per-decoder loop off');
    // Replace B with C.
    send({ type: 'replaceTile', oldId: 'B', newId: 'C', label: 'c.mp4', clip: CLIPS[2] });
    const c = made.find((p) => p.clip.id === 'C');
    assert.ok(c && c.calls.some((c2) => c2[0] === 'rate' && c2[1] === 2), 'replaced tile inherits active rate');
    assert.strictEqual(c.calls.filter((c2) => c2[0] === 'loop').pop()[1], false, 'replaced Compare tile keeps per-decoder loop off');
    // Leaving Compare (removing C) restores single-video loop=true on A.
    pageAct(app, 'removeTile', 'C');
    assert.strictEqual(a.calls.filter((c2) => c2[0] === 'loop').pop()[1], true, 'leaving Compare restores loop on single video');
  });
});

const logsOf = (posted) => posted.filter((m) => m.type === 'log').map((m) => m.msg);

test('a sequence clip gets a FramePlayer: its picture requests go out tagged, its pictures come back to it', () => {
  const SEQ = { id: 'S', name: 'shot_%04d.png', kind: 'sequence', fps: 10, frames: 30, width: 64, height: 36 };
  withPage(({ app, send, posted }) => {
    assert.strictEqual(app.players.size, 0, 'no decoder before open');
    send({ type: 'open' });
    const p = app.players.get('S');
    assert.ok(p && p.bitmaps instanceof Map && p.n === 30 && p.fps === 10, 'a frame player with the clip\'s numbers');
    const req = posted.find((m) => m.type === 'frames');
    assert.ok(req && req.clipId === 'S' && req.page === 7 && req.indices[0] === 0, `tagged picture request ${JSON.stringify(req)}`);
    const got = [];
    p.onFrame = (i, data) => got.push([i, data]);
    const jpeg = new Uint8Array([0xff, 0xd8]);
    send({ type: 'frame', clipId: 'S', index: 3, data: jpeg });
    send({ type: 'frame', index: 4, data: jpeg }); // untagged, one clip: still this one
    for (const bad of [{ index: -1, data: jpeg }, { index: 1.5, data: jpeg }, { index: NaN, data: jpeg }, { index: 5, data: 'jpeg' },
      { index: 5, data: { length: 1e9 } }, { index: 5 }]) send({ type: 'frame', clipId: 'S', ...bad });
    assert.deepStrictEqual(got, [[3, jpeg], [4, jpeg]], 'a malformed picture reaches no frame player');
    assert.strictEqual(app.engine.getClip('S').frames, 30);
  }, { cfg: { clips: [SEQ] }, defaultFactory: true });
});

test('libav: the host\'s meta restarts the clip\'s built-in decoder with it', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const meta = { size: 123, duration: 10, native: true, label: 'a.mp4' };
    send({ type: 'libav', clipId: 'A', meta });
    assert.ok(made[0].disposed, 'the old decoder is closed');
    assert.deepStrictEqual(made[1].clip.meta, meta, 'the new decoder opens with the host\'s meta');
    assert.strictEqual(made[1].clip.native, true, 'the clip follows the native flag of the meta');
    assert.strictEqual(app.players.get('A'), made[1]);
  });
});

test('stream and exactFrame: the Quality variants reach pictureInfo; an exact-frame reply reaches the clip\'s request', () => {
  const posts = [];
  const replies = [];
  const VpeExact = {
    available: (p) => !!(p && p.nativeLossy),
    shownTime: () => 1.5,
    failureText: () => 'failed',
    create: (o) => ({
      grab: (key, t) => { o.post({ type: 'grabExactFrame', page: o.page, reqId: 1, t }); posts.push(key); return Promise.resolve(null); },
      onReply: (m) => { replies.push(m); return Promise.resolve(); },
      invalidate() {},
    }),
  };
  const noExact = (clip, host, hooks) => { const p = stubPlayer(clip, host, hooks); delete p.onExactFrame; return p; };
  withPage(({ app, send, posted }) => {
    send({ type: 'open' });
    const v = (id, height, bandwidth) => ({ id, width: height * 16 / 9, height, bandwidth, codecs: 'avc1.64001f' });
    const quality = { pick: 'auto', current: 1, variants: [v(0, 360, 8e5), v(1, 720, 2e6)] };
    send({ type: 'stream', clipId: 'A', quality: { ...quality, variants: [...quality.variants, { id: -1 }, null, 'x'] } });
    assert.ok(app.engine.pictureInfo('A').streaming, 'HLS');
    assert.deepStrictEqual(app.engine.pictureInfo('A').quality, quality, 'HLS variants, the malformed ones dropped');
    // The host posts every variant of the playlist (src/unified-sources.js postStream): the 65th, playing now, stays.
    const many = Array.from({ length: 65 }, (_, id) => v(id, id === 64 ? 1080 : 144 + id, 1e5 * (id + 1)));
    send({ type: 'stream', clipId: 'A', quality: { pick: 'auto', current: 64, variants: many } });
    const rows = require('../../media/dist/webview-ui').qualityRows(app.engine.pictureInfo('A').quality);
    assert.deepStrictEqual([rows[0].label, rows[0].sub], ['Auto', '1080p'], 'Auto names the variant playing');
    assert.ok(rows.some((r) => r.id === 64), 'the last variant is a row to pick');
    send({ type: 'stream', clipId: 'A', quality });
    const p = app.players.get('A');
    p.nativeLossy = true;
    p.gen = 2;
    app.engine.exactFrame('A');
    const req = posted.find((m) => m.type === 'grabExactFrame');
    assert.ok(req && req.clipId === 'A' && req.page === 7 && req.t === 1.5, `exact request ${JSON.stringify(req)}`);
    assert.deepStrictEqual(posts, ['1|2|0|0']);
    send({ type: 'exactFrame', clipId: 'A', reqId: 1, png: 'x' });
    assert.ok(replies.length === 1 && replies[0].page === 7 && replies[0].png === 'x', 'the reply, with the page id');
  }, { createPlayer: noExact, extraWidgets: { VpeExact } });
});

test('first frame shown: logged once to the host; not again when the decoder said it itself', () => {
  withPage(({ send, made, posted }) => {
    send({ type: 'open' });
    made[0].hooks.onFrame(0);
    made[0].hooks.onFrame(1);
    const lines = logsOf(posted).filter((l) => /first frame shown/.test(l));
    assert.deepStrictEqual(lines, ['first frame shown at 0.000 s'], 'once, unprefixed with one video');
    const log = posted.find((m) => m.type === 'log');
    assert.strictEqual(log.page, 7, 'with the page envelope (src/ts/viewer reads it)');
    // 2 videos: "first pictures shown" once both have a picture.
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    made[0].shownCount = 0;
    made[1].shownCount = 0;
    made[1].hooks.onFrame(0);
    assert.deepStrictEqual(logsOf(posted).filter((l) => l === 'first pictures shown'), [], 'A has no counted picture yet');
    made[0].shownCount = 1;
    made[1].shownCount = 1;
    made[1].hooks.onFrame(1);
    assert.deepStrictEqual(logsOf(posted).filter((l) => l === 'first pictures shown'), ['first pictures shown']);
    made[1].hooks.log('hello');
    assert.ok(logsOf(posted).includes('[B] hello'), 'with 2 decoders a decoder line names its clip');
  });
  withPage(({ send, made, posted }) => {
    send({ type: 'open' });
    made[0].hooks.log('first frame shown at 0.040 s'); // media/engine.js says it
    made[0].hooks.onFrame(1);
    assert.deepStrictEqual(logsOf(posted).filter((l) => /first frame shown/.test(l)), ['first frame shown at 0.040 s']);
  });
});

test('debug: VpeDebugProbe answers with one video, VpeCompareDebug with two; window.vpe / vpeCompare', () => {
  const VpeDebugProbe = require('../../media/debug-probe');
  const VpeCompareDebug = require('../../media/compare-debug');
  // What the probes read of a real decoder besides the stub's: its clock time.
  const timedPlayer = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), { currentTime() { return this.frame / 25; } });
  withPage(({ win, app, send, made, posted }) => {
    send({ type: 'open' });
    assert.ok(logsOf(posted).some((l) => l.startsWith('webview env:')), 'the probe is installed');
    assert.ok(win.vpe && win.vpe.clock === made[0] && win.vpeCompare && win.vpeCompare.A === made[0], 'window hooks');
    send({ type: 'debug', action: 'state', id: 11 });
    const state = logsOf(posted).find((l) => l.startsWith('state '));
    assert.ok(state, 'state answered');
    const s = JSON.parse(state.slice(6));
    assert.strictEqual(s.id, 11);
    assert.ok(!s.error, `state without an error: ${s.error}`);
    assert.strictEqual(s.frame, 0, 'the clock decoder\'s frame');
    assert.ok(/^#1\/(\d+|\?)$/.test(s.frameText), `the bar's 1-based counter, as the editor tests read it: ${s.frameText}`);
    const frame0 = S.getTab(app.ui.getState()).frame;
    send({ type: 'debug', action: 'step', d: 1 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, frame0 + 1, 'one step from the single probe');
    // Two videos: the Compare probe answers (one step, not two), the single probe is quiet.
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    const f1 = S.getTab(app.ui.getState()).frame;
    send({ type: 'debug', action: 'step', d: 1 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, f1 + 1, 'exactly one step with two videos');
    send({ type: 'debug', action: 'a11y', id: 12 });
    const a11y = logsOf(posted).filter((l) => /^(compare )?a11y /.test(l));
    assert.ok(a11y.length === 1 && a11y[0].startsWith('compare a11y '), `the Compare probe answered: ${a11y}`);
    assert.strictEqual(win.vpeCompare.B, made[1]);
    send({ type: 'debug', action: 'offset', tile: 1, v: 3, unit: 'f' });
    assert.deepStrictEqual(S.getOffset(S.getTab(app.ui.getState()), 'B'), { v: 3, unit: 'frames' }, 'offset via the Compare probe');
  }, { cfg: { debug: true }, createPlayer: timedPlayer, extraWidgets: { VpeDebugProbe, VpeCompareDebug } });
});

test("debug seek in Compare: the time is the clock video's own, its sync offset taken off", () => {
  const VpeDebugProbe = require('../../media/debug-probe');
  const VpeCompareDebug = require('../../media/compare-debug');
  const timedPlayer = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), { currentTime() { return this.frame / 25; } });
  withPage(({ app, send }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    send({ type: 'debug', action: 'clock', tile: 1 });
    send({ type: 'debug', action: 'offset', tile: 1, v: -500, unit: 'ms' });
    send({ type: 'debug', action: 'seek', t: 0.5 });
    const t = S.getTab(app.ui.getState());
    assert.strictEqual(t.clockId, 'B');
    // B (the clock, -500 ms) at its own 0.5 s: the shared timeline, and A (no offset), at about 1.0 s (frame 25 at
    // 25 fps), not at 0.5 s with B before its start.
    assert.ok(Math.abs(t.frame - 25) <= 1, `shared frame ${t.frame}, expected about 25`);
    const EA = require('../../media/player-engine-adapter');
    assert.strictEqual(EA.tileFrameAt(t.frame, 25, t.fps, S.getOffset(t, 'B')), 12, 'B shows its frame at 0.5 s');
    // No offset on the clock: plain seconds, as before.
    send({ type: 'debug', action: 'offset', tile: 1, v: 0, unit: 'ms' });
    send({ type: 'debug', action: 'seek', t: 1.0 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 25);
  }, { cfg: { debug: true }, createPlayer: timedPlayer, extraWidgets: { VpeDebugProbe, VpeCompareDebug } });
});

test('entering Compare in place keeps the player\'s moment: the second video joins at the paused frame', () => {
  const VpeDebugProbe = require('../../media/debug-probe');
  const timedPlayer = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), { currentTime() { return this.frame / 25; } });
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    send({ type: 'debug', action: 'seek', t: 1.0 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 25, 'the player is paused at 1.0 s');
    send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', compare: true, clip: CLIPS[1] });
    const t = S.getTab(app.ui.getState());
    assert.deepStrictEqual(t.tiles, ['A', 'B']);
    assert.strictEqual(t.frame, 25, 'the comparison starts at the player\'s frame, not at the start');
    assert.ok(seeksOf(made[1]).length === 0 || seeksOf(made[1]).slice(-1)[0] === 25, `B sought to ${seeksOf(made[1])}`);
  }, { cfg: { debug: true }, createPlayer: timedPlayer, extraWidgets: { VpeDebugProbe } });
});

test('debug probe: thumb draws the real decoder canvas, seek moves controller and decoder, state has loop; A-B marks', () => {
  const VpeDebugProbe = require('../../media/debug-probe');
  const { isProxy } = require('util').types;
  /** The decoder's own canvas: a plain object (as an HTMLCanvasElement would be), never the probe's Proxy. */
  const realPlayer = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), {
    cv: { width: 1280, height: 720, hidden: false, style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 640, height: 360 }) },
    currentTime() { return this.frame / 25; },
    seekTime(t) { this.calls.push(['seekTime', t]); },
  });
  /** @type {any[]} */
  const scopeEnvs = [];
  let scopeMode = null;
  const VpeScopes = {
    create: (env) => {
      scopeEnvs.push(env);
      return { setMode: (m) => { scopeMode = m; }, mode: () => scopeMode, analysis: () => null, perf: () => ({ updates: 0 }), tick() {} };
    },
    columnLevels: () => [], targets75: () => [],
  };
  withPage(({ doc, app, send, made, posted }) => {
    send({ type: 'open' });
    const p = made[0];
    const answer = (kind) => {
      const l = logsOf(posted).filter((x) => x.startsWith(`${kind} `)).pop();
      assert.ok(l, `${kind} answered`);
      return JSON.parse(l.slice(kind.length + 1));
    };
    // thumb: drawImage gets the decoder's canvas (Chromium's drawImage throws on a Proxy).
    const drawn = [];
    const make = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const e = make(tag);
      if (tag === 'canvas') {
        e.getContext = () => ({
          drawImage: (src) => drawn.push(src),
          getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        });
      }
      return e;
    };
    try {
      send({ type: 'debug', action: 'thumb', id: 21, w: 4, h: 2 });
    } finally { doc.createElement = make; }
    const th = answer('thumb');
    assert.ok(!th.error, `thumb without an error: ${th.error}`);
    assert.strictEqual(drawn[0], p.cv, 'the first drawImage source is the clock decoder\'s canvas');
    assert.ok(!isProxy(drawn[0]), 'never a Proxy');
    // seek: the controller's frame and the decoder both move (the frame holding t), not the decoder alone.
    send({ type: 'debug', action: 'seek', t: 2.5 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 62, 'the controller is at 2.5 s (frame 62 at 25 fps)');
    assert.deepStrictEqual(seeksOf(p).slice(-1), [62], 'the decoder is sent there');
    assert.ok(!p.calls.some((c) => c[0] === 'seekTime'), 'not seeked behind the controller\'s back');
    send({ type: 'debug', action: 'state', id: 22 });
    const st = answer('state');
    assert.ok(!st.error, `state without an error: ${st.error}`);
    assert.strictEqual(st.frame, 62, 'state reports the new frame');
    // Loop and the A-B range: what the controller holds.
    const loop0 = app.ui.getPrefs().onEnd === 'loop'; // the controller's Loop is its end policy
    pageAct(app, 'loop');
    assert.strictEqual(app.ui.getPrefs().onEnd === 'loop', !loop0);
    send({ type: 'debug', action: 'a11y', id: 23 });
    assert.strictEqual(answer('a11y').loop, !loop0, 'the probe\'s loop follows the controller');
    pageAct(app, 'seek', 25);
    pageAct(app, 'setA');
    pageAct(app, 'seek', 75);
    pageAct(app, 'setB');
    const { ab } = app.playerSession.transport.peek();
    assert.deepStrictEqual([ab.a && ab.a.frame, ab.b && ab.b.frame], [25, 75], 'the session has the A-B range');
  }, { cfg: { debug: true }, createPlayer: realPlayer, extraWidgets: { VpeDebugProbe, VpeScopes } });
});

// ---- sound and subtitle tracks, picture subtitles, the X-ray, the pixel inspector, frame links ----

/** media/engine.js's track API on the stub (tracks_multi.mkv's streams plus a PGS track); onTracks as engine.js. */
function trackPlayer(clip, host, hooks) {
  const p = stubPlayer(clip, host, hooks);
  Object.assign(p, {
    info: { tracks: true }, audioId: 1, subId: null, gen: 1, startT: 0,
    audioTracks: [
      { id: 1, codec: 'aac', lang: 'eng', title: 'English stereo', channels: 2, default: true },
      { id: 2, codec: 'ac3', lang: 'ger', title: 'Deutsch 5.1', channels: 6 },
    ],
    subTracks: [
      { id: 4, codec: 'subrip', lang: 'eng', default: true, kind: 'text' },
      { id: 5, codec: 'ass', lang: 'ger', title: 'Signs', forced: true, kind: 'text' },
      { id: 6, codec: 'hdmv_pgs_subtitle', kind: 'bitmap' },
    ],
    cv: { width: 320, height: 180, hidden: false, style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 180 }) },
    tracks() { return { audio: p.audioTracks, sub: p.subTracks, audioId: p.audioId, subId: p.subId }; },
    selectSub(id) { p.calls.push(['selectSub', id]); p.subId = id; hooks.onTracks(p); return Promise.resolve(p.tracks()); },
    selectAudio(id) { p.calls.push(['selectAudio', id]); p.audioId = id; hooks.onTracks(p); return Promise.resolve(p.tracks()); },
    currentTime() { return p.frame / 25; },
    onWorkerRead() {},
  });
  return p;
}
const subSelects = (p) => p.calls.filter((c) => c[0] === 'selectSub').map((c) => c[1]);
test('embedded subtitles: listed once with names, the default stream on, text cues on the overlay, CC and a pick switch streams', () => {
  withPage(({ doc, setRect, app, send, made }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'A');
    const p = made[0];
    const subs = app.ui.parts.subs;
    assert.deepStrictEqual(subs.state.peek().tracks, [], 'nothing before the decoder knows its streams');
    p.hooks.onTracks(p);
    p.hooks.onTracks(p);
    assert.deepStrictEqual(subs.state.peek().tracks.map((t) => [t.main, t.detail]),
      [['English', 'SRT · embedded'], ['Signs', 'German · ASS · embedded'], ['Track 3', 'PGS · embedded']],
      'each stream once, the codec in the name');
    assert.strictEqual(subs.state.peek().selectedKey, subs.state.peek().tracks[0].key, 'the default stream is chosen');
    assert.strictEqual(p.subId, 4, 'and demuxed by the decoder');
    assert.deepStrictEqual(subSelects(p), [4]);
    // A text cue (engine.js player time) shows on #subs at its time, also when it arrives after the frame.
    p.onSubCue({ start: 4, end: 5.5, text: 'EN cue 4', track: 4 });
    pageAct(app, 'seek', 115); // 4.6 s
    assert.strictEqual(doc.getElementById('subs').hidden, false);
    assert.strictEqual(doc.getElementById('subs').textContent, 'EN cue 4');
    pageAct(app, 'seek', 150); // 6 s: after its end
    assert.strictEqual(doc.getElementById('subs').hidden, true);
    // CC: off and on again; the decoder demuxes nothing while off.
    subs.toggle();
    assert.strictEqual(p.subId, null);
    subs.toggle();
    assert.strictEqual(p.subId, 4);
    // The Subtitles page picks Signs.
    subs.select(subs.state.peek().tracks[1].key);
    assert.strictEqual(p.subId, 5);
    assert.deepStrictEqual(subSelects(p), [4, null, 4, 5]);
    // A restarted decoder (another decoder kind, the host's new meta) demuxes the chosen stream again, not listed twice.
    send({ type: 'libav', clipId: 'A', meta: { size: 1, duration: 10 } });
    const p2 = made[1];
    assert.notStrictEqual(p2, p);
    p2.hooks.onTracks(p2);
    assert.strictEqual(p2.subId, 5);
    assert.strictEqual(subs.state.peek().tracks.length, 3);
  }, { createPlayer: trackPlayer });
});

test('Compare suspends subtitle demuxing and restores the chosen track', () => {
  withPage(({ doc, app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    p.hooks.onTracks(p);
    app.ui.parts.subs.select(app.ui.parts.subs.state.peek().tracks[1].key);
    assert.strictEqual(p.subId, 5);
    app.ui.setState(S.createWorkspaceState({ tiles: ['A', 'B'] }));
    assert.strictEqual(p.subId, null);
    app.ui.setState(S.createWorkspaceState({ tiles: ['A'] }));
    assert.strictEqual(p.subId, 5);
  }, { createPlayer: trackPlayer, cfg: { clips: CLIPS.slice(0, 2), tiles: ['A'] } });
});

test('subtitle rendering reads layout only with a cue and the decoder clock only for bitmap tracks', () => {
  withPage(({ doc, setRect, app, send, made }) => {
    send({ type: 'open' });
    const canvas = svelteTile({ doc, setRect }, 'A');
    app.ui.render();
    const p = made[0];
    const subs = app.ui.parts.subs;
    const stage = doc.getElementById('vpe-svelte');
    let layoutReads = 0;
    let clockReads = 0;
    for (const element of [stage, canvas]) {
      const rect = element.getBoundingClientRect.bind(element);
      element.getBoundingClientRect = () => { layoutReads++; return rect(); };
    }
    p.currentTime = () => { clockReads++; return 0; };
    const reads = () => {
      layoutReads = 0;
      clockReads = 0;
      app.ui.parts.subsView.render();
      return [layoutReads, clockReads];
    };
    assert.deepStrictEqual(reads(), [0, 0]);
    p.hooks.onTracks(p);
    assert.deepStrictEqual(reads(), [0, 0], 'text track in a gap');
    p.onSubCue({ track: 4, start: 0, end: 1, text: 'At the current frame' });
    const [layout, clock] = reads();
    assert.ok(layout > 0);
    assert.strictEqual(clock, 0);
    subs.select(subs.state.peek().tracks.find((t) => t.kind === 'bitmap').key);
    assert.deepStrictEqual(reads(), [0, 1], 'bitmap track in a gap');
  }, { createPlayer: trackPlayer });
});

testAsync('entering Compare cancels an embedded selection queued by the decoder', () =>
  withPage(async ({ app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    const select = p.selectSub;
    let pending = Promise.resolve();
    p.selectSub = (id) => { pending = pending.then(() => select(id)); return pending; };
    p.hooks.onTracks(p);
    app.ui.setState(S.createWorkspaceState({ tiles: ['A', 'B'] }));
    await microtasks();
    assert.strictEqual(p.subId, null);
    app.ui.setState(S.createWorkspaceState({ tiles: ['A'] }));
    await microtasks();
    assert.strictEqual(p.subId, 4);
  }, { createPlayer: trackPlayer, cfg: { clips: CLIPS.slice(0, 2), tiles: ['A'] } }));

test('Load subtitle file routes to the displayed video when the host lists another first', () => {
  const { createUnifiedSession } = require('../../src/unified-session');
  const files = [{ name: 'loaded.srt', data: '1\n00:00:01,000 --> 00:00:03,000\nLoaded for B\n' }];
  const loaded = [];
  const hostSink = (send) => {
    const session = createUnifiedSession({
      initialClip: CLIPS[0],
      onLoadSubs(clip) {
        loaded.push(clip.id);
        send({ type: 'subs', clipId: clip.id, files, select: true });
      },
    });
    session.addClip(CLIPS[1]);
    assert.deepStrictEqual(session.order, ['A', 'B']);
    return (m) => { if (m.type === 'loadSubs') session.onMessage(m); };
  };
  withPage(({ doc, setRect, app, send }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'B');
    tracksOf(app).loadSubtitleFile();
    assert.deepStrictEqual(loaded, ['B']);
    pageAct(app, 'seek', 50);
    assert.strictEqual(doc.getElementById('subs').textContent, 'Loaded for B');
  }, { hostSink, cfg: { clips: CLIPS.slice(0, 2), tiles: ['B'] } });
});

testAsync('a newer bitmap span marker clears the paused overlay without a tick', () =>
  withPage(async ({ doc, setRect, app, send, made }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'A', { left: 0, top: 0, width: 680, height: 370 });
    const p = made[0];
    p.hooks.onTracks(p);
    const subs = app.ui.parts.subs;
    subs.select(subs.state.peek().tracks[2].key);
    pageAct(app, 'seek', 150);
    p.onSubCue({ track: 6, span: 1, gen: 1, start: 5, end: 7, frame: [320, 180], rects: [{ x: 10, y: 20, w: 30, h: 40 }] });
    await microtasks();
    const box = doc.querySelector('.subs-pic');
    assert.ok(box.querySelector('.subs-bitmap'));
    const frame = p.frame;
    p.onSubCue({ track: 6, span: 2, gen: 1, rects: null });
    await microtasks();
    assert.strictEqual(p.frame, frame);
    assert.strictEqual(box.hidden, true);
    assert.strictEqual(box.querySelector('.subs-bitmap'), null);
  }, { createPlayer: trackPlayer }));

test('embedded subtitles: no default stream leaves them off; a sidecar file the host sends shows on the overlay', () => {
  const noDefault = (clip, host, hooks) => {
    const p = trackPlayer(clip, host, hooks);
    p.subTracks = p.subTracks.map((s) => ({ ...s, default: false }));
    return p;
  };
  withPage(({ doc, setRect, app, send, made }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'A');
    const p = made[0];
    const subs = app.ui.parts.subs;
    p.hooks.onTracks(p);
    assert.strictEqual(subs.state.peek().tracks.length, 3);
    assert.strictEqual(subs.state.peek().selectedKey, null, 'no default: off');
    assert.strictEqual(p.subId, null);
    const srt = '1\n00:00:01,000 --> 00:00:03,000\nHello from the sidecar\n';
    send({ type: 'subs', clipId: 'A', tracks: [{ name: 'a.srt', data: new TextEncoder().encode(srt) }], select: true });
    assert.strictEqual(subs.state.peek().selectedKey, subs.state.peek().tracks.find((t) => t.main === 'a.srt').key, 'the loaded file is chosen');
    assert.strictEqual(p.subId, null, 'a file: the decoder demuxes no stream');
    pageAct(app, 'seek', 50); // 2 s
    assert.strictEqual(doc.getElementById('subs').textContent, 'Hello from the sidecar');
  }, { createPlayer: noDefault });
});

test('picture subtitles: drawn over the picture at their time, cleared after their end and after a seek', () => {
  withPage(({ doc, app, send, made, setRect }) => {
    send({ type: 'open' });
    const p = made[0];
    p.hooks.onTracks(p);
    const subs = app.ui.parts.subs;
    subs.select(subs.state.peek().tracks[2].key);
    assert.strictEqual(p.subId, 6);
    svelteTile({ doc, setRect }, 'A', { left: 0, top: 0, width: 680, height: 370 });
    app.ui.render();
    p.onSubCue({ track: 6, span: 1, gen: 1, rects: null });
    p.onSubCue({ track: 6, span: 1, gen: 1, start: 5, end: 7, frame: [320, 180], rects: [{ x: 10, y: 20, w: 30, h: 40 }] });
    pageAct(app, 'seek', 150); // 6 s
    app.tick(0);
    const box = doc.querySelector('.subs-pic');
    assert.ok(box, '.subs-pic is made');
    assert.strictEqual(box.hidden, false);
    assert.strictEqual(box.querySelector('canvas.subs-bitmap').width, 30);
    // The frame covers the whole picture (fit: 320×180 in 680×370 → 657.8×370 centred), the box clips it.
    const f = box.querySelector('.subs-frame').style;
    assert.ok(Math.abs(parseFloat(f.height) - 370) < 0.01 && Math.abs(parseFloat(f.width) - 657.8) < 0.1, `${f.width} × ${f.height}`);
    assert.strictEqual(doc.getElementById('subs').hidden, true, 'no text for a picture track');
    pageAct(app, 'seek', 200); // 8 s
    app.tick(0);
    assert.strictEqual(box.hidden, true, 'after its end');
    // A seek starts a new read (the decoder's gen): nothing until the worker answers for it.
    pageAct(app, 'seek', 150);
    p.gen = 2;
    app.tick(0);
    assert.strictEqual(box.hidden, true, 'an older read is not shown after a seek');
    subs.select(null);
    assert.strictEqual(p.subId, null);
  }, { createPlayer: trackPlayer });
});

test('Audio track page: the decoder\'s streams with their labels; a pick switches the decoder\'s sound', () => {
  withPage(({ doc, app, send, made }) => {
    send({ type: 'open' });
    const p = made[0];
    p.hooks.onTracks(p);
    const tracks = tracksOf(app);
    const st = tracks.state.peek();
    const labels = st.audio.map((a) => `${a.id === st.activeAudioId ? '*' : ''}${a.label}`);
    assert.ok(/^\*English stereo/.test(labels[0]) && /^Deutsch 5\.1/.test(labels[1]) && labels.length === 2, labels.join(' | '));
    tracks.selectAudio(st.audio[1].id);
    assert.deepStrictEqual(p.calls.filter((c) => c[0] === 'selectAudio'), [['selectAudio', 2]]);
    assert.strictEqual(p.audioId, 2);
    // A restarted decoder plays the chosen stream again.
    send({ type: 'libav', clipId: 'A', meta: { size: 1, duration: 10 } });
    const p2 = made[1];
    p2.hooks.onTracks(p2);
    assert.strictEqual(p2.audioId, 2);
  }, { createPlayer: trackPlayer });
  // One sound stream (or a decoder without streams): nothing to choose, the mockup's demo list never shows.
  withPage(({ app, send }) => {
    send({ type: 'open' });
    assert.ok(tracksOf(app).state.peek().audio.length <= 1, 'nothing to choose');
  });
});

test('frame link: the controller lands on the link\'s frame once the decoder knows its length, paused', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const p = made[0];
    assert.ok(S.getTab(app.ui.getState()).frame < 299, 'the link\'s frame is past the length the page knew');
    p.fps = 25;
    p.n = 500;
    p.meta = { duration: 20 };
    p.hooks.onMeta();
    frames(20);
    assert.strictEqual(p.firstShown, true);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 299, 'frame 300 of the link (1-based)');
    assert.strictEqual(seeksOf(p).pop(), 299, 'the decoder is sent there');
    assert.strictEqual(S.getTab(app.ui.getState()).playing, false);
    frames(20);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 299, 'once');
  }, { cfg: { goto: { frame: 300, t: 11.98 }, clips: [{ id: 'A', name: 'a.mp4' }] }, createPlayer: enginePlayer, raf: true });
});

test('pixel inspector (X): X turns the loupe on over the clock decoder\'s picture, Esc turns it off', () => {
  withPage(({ doc, setRect, app, send }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'A');
    app.ui.render();
    doc.body.fire('keydown', { key: 'x' });
    assert.strictEqual(app.ui.insp.getState().inspector, 'loupe');
    doc.body.fire('keydown', { key: 'Escape' });
    assert.ok(!app.ui.insp.getState().inspector, 'Esc turns it off');
  }, { createPlayer: trackPlayer, raf: true });
});

/**
 * Live transcode with a VpeExact stub whose grabs answer with `exact` (docs/PRODUCT.md "Exact frame": the pixel tools,
 * the scopes and the stills use the exact full-resolution frame). `hdr`: the stream is tone-mapped HDR, which the host
 * cannot give exact frames of (src/exact_frame.js unsupported()).
 */
function exactFixture({ hdr = false } = {}) {
  const grabs = [];
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
  const DECODED = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 2]);
  const exact = { img: { exact: true }, w: 1280, h: 720, png: PNG, matrix: 709 };
  const VpeExact = {
    available: (p) => !!(p && p.remoteStream),
    shownTime: (p) => p.frame / 25,
    failureText: () => 'failed',
    create: () => ({
      grab: (key, t, o) => { grabs.push([key, t, o && o.notify]); return Promise.resolve(exact); },
      onReply: () => Promise.resolve(),
      invalidate() {},
    }),
  };
  const scopeEnvs = [];
  const VpeScopes = {
    create: (env) => { scopeEnvs.push(env); let m = null; return { setMode: (x) => { m = x; }, mode: () => m, analysis: () => null, perf: () => null, tick() {} }; },
    columnLevels: () => [], targets75: () => [],
  };
  const livePlayer = (clip, host, hooks) => Object.assign(trackPlayer(clip, host, hooks), {
    remoteStream: true,
    info: { tracks: true, transcode: { lossy: true, hdrTonemap: hdr }, video: hdr ? { colorTrc: 16 } : {} },
    // The decoded (transcoded) picture as the adapter's still: what Copy / Save took before.
    snapshot: () => ({ data: DECODED, width: 320, height: 180 }),
  });
  return { grabs, PNG, DECODED, exact, scopeEnvs, livePlayer, widgets: { VpeExact, VpeScopes } };
}

testAsync('Live transcode: Save Frame as PNG and Copy Frame take the exact full-resolution frame from the host', async () => {
  const fx = exactFixture();
  const written = [];
  const clipboard = { write: (items) => { written.push(items[0].o['image/png']); return Promise.resolve(); } };
  await withPage(async ({ setRect, doc, app, send, made, posted }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'A');
    const p = made[0];
    pageAct(app, 'seek', 12);
    assert.strictEqual(p.frame, 12);
    app.ui.render();
    for (const tool of ['inspector', 'scopes', 'save', 'copy']) {
      assert.strictEqual(app.engine.exactFrames('A', tool), true, `${tool}: exact frames from the host`);
    }
    assert.strictEqual(app.engine.exactFrames('A', 'export'), false, 'an A-B export is a clip, not a frame');
    doc.body.fire('keydown', { key: 's' });
    for (let i = 0; i < 5; i++) await microtasks();
    const save = posted.filter((m) => m.type === 'saveFrame').pop();
    assert.ok(save, 'S saves a frame');
    assert.strictEqual(save.frame, 12);
    assert.deepStrictEqual([...save.data], [...fx.PNG], 'the exact PNG, not the transcoded picture');
    assert.deepStrictEqual(fx.grabs.map((g) => g[0]), ['1|1|12|0'], 'asked for the shown frame');
    assert.strictEqual(!noticeOf(app) || !/reduced|full resolution/i.test(noticeOf(app).text), true,
      'no "Use full resolution" offer: the still is exact already');
    pageAct(app, 'copyFrame');
    for (let i = 0; i < 5; i++) await microtasks();
    assert.strictEqual(written.length, 1, 'Copy Frame writes the clipboard');
    const blob = written[0];
    assert.deepStrictEqual([...new Uint8Array(await blob.arrayBuffer())], [...fx.PNG], 'with the exact PNG');
  }, { createPlayer: fx.livePlayer, extraWidgets: fx.widgets, clipboard });
});

testAsync('Live transcode of HDR: no exact frames (tone-mapped), the stills read the shown picture', async () => {
  const fx = exactFixture({ hdr: true });
  await withPage(async ({ setRect, doc, app, send, made, frames, posted }) => {
    send({ type: 'open' });
    svelteTile({ doc, setRect }, 'A');
    const p = made[0];
    p.frame = 12;
    app.ui.render();
    for (const tool of ['inspector', 'scopes', 'save', 'copy']) {
      assert.strictEqual(app.engine.exactFrames('A', tool), false, `${tool}: HDR keeps the "Use full resolution" offer`);
    }
    frames(10);
    doc.body.fire('keydown', { key: 's' });
    for (let i = 0; i < 5; i++) await microtasks();
    const save = posted.filter((m) => m.type === 'saveFrame').pop();
    assert.ok(save && [...save.data].join() === [...fx.DECODED].join(), 'Save takes the shown picture');
    assert.deepStrictEqual(fx.grabs, [], 'the host is never asked');
  }, { createPlayer: fx.livePlayer, raf: true, extraWidgets: fx.widgets });
});

test('engine adapter: a seek-bar thumbnail (thumbs.js { bmp, w, h, rot }) fills the hover canvas; zoomed tiles draw nearest-neighbour', () => {
  /** A canvas whose 2D context records what is drawn and the smoothing it was drawn with. */
  const canvas = (w = 300, h = 150) => {
    const ops = [];
    const ctx = {
      imageSmoothingEnabled: true,
      save() {}, restore() {}, clearRect() {}, fillRect() {}, beginPath() {}, rect() {}, clip() {},
      setTransform: (...a) => ops.push(['setTransform', ...a]), translate: (...a) => ops.push(['translate', ...a]),
      rotate: (a) => ops.push(['rotate', a]),
      drawImage: (src, ...a) => ops.push(['drawImage', src, ctx.imageSmoothingEnabled, ...a]),
    };
    return { width: w, height: h, style: {}, clientWidth: 0, clientHeight: 0, ops, getContext: () => ctx };
  };
  const bmp = { id: 'bitmap' };
  // The seek preview's 456 x 256 canvas keeps its size; the picture is fitted inside it, centred and turned.
  for (const [w, h, rot, drawn, why] of [
    [320, 180, 0, [455, 256], '16:9'], [240, 134, 90, [256, 143], 'turned portrait'], [320, 212, 0, [386, 256], '3:2'],
  ]) {
    const cv = canvas(456, 256);
    assert.strictEqual(EngineAdapter.drawThumbPicture(cv, { bmp, w, h, rot }), true);
    assert.deepStrictEqual([cv.width, cv.height], [456, 256], `${why}: the backing canvas is kept`);
    const d = cv.ops.find((o) => o[0] === 'drawImage');
    assert.strictEqual(d[1], bmp);
    assert.deepStrictEqual(d.slice(5).map(Math.round), drawn, `${why}: fitted`);
    assert.deepStrictEqual([d[3], d[4]].map((v, i) => Math.round(v * -2)), drawn, `${why}: centred`);
    assert.deepStrictEqual(cv.ops.find((o) => o[0] === 'translate'), ['translate', 228, 128]);
    assert.deepStrictEqual(cv.ops.find((o) => o[0] === 'rotate'), ['rotate', (rot * Math.PI) / 180]);
  }
  assert.strictEqual(EngineAdapter.drawThumbPicture(canvas(), null), false);
  assert.strictEqual(EngineAdapter.drawThumbPicture(canvas(), { bmp }), false, 'no size: nothing drawn');
  // Through the adapter: the player's thumbnail service answers with such a picture.
  const player = {
    thumbnail: (_t, cb) => { cb({ bmp, w: 64, h: 36, rot: 0 }); return true; },
    snapshotSource: () => ({ width: 320, height: 180 }),
  };
  const A = EngineAdapter.create({ clips: [{ id: 'A', fps: 25, frames: 250, width: 320, height: 180 }], getPlayer: () => player });
  const hover = canvas();
  A.thumbnail('A', 2, hover, false);
  assert.deepStrictEqual([hover.width, hover.height], [300, 150], 'the hover canvas keeps its size');
  assert.strictEqual(hover.ops.find((o) => o[0] === 'drawImage')[1], bmp, 'the hover canvas shows the thumbnail, not the shown frame');
  // A tile at 100 % of a 320 px picture is smoothed; zoomed past 200 % it is drawn nearest-neighbour.
  const tile = canvas(640, 360);
  A.draw(tile, 'A', 0, { width: 640, height: 360, picMode: 'fit', zoom: 1 });
  let d = tile.ops.filter((o) => o[0] === 'drawImage').pop();
  assert.strictEqual(d[2], false, 'fit at 2 CSS px per pixel: nearest');
  assert.strictEqual(tile.style.imageRendering, 'pixelated');
  const big = canvas(320, 180);
  A.draw(big, 'A', 0, { width: 320, height: 180, picMode: 'fit', zoom: 1 });
  d = big.ops.filter((o) => o[0] === 'drawImage').pop();
  assert.strictEqual(d[2], true, '100 %: smoothed');
  assert.strictEqual(big.style.imageRendering, '');
});

test('pause then play on a fully-decoded clip (p.eof true mid-clip) resumes in place instead of seeking to 0', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const p = made[0];
    p.n = 90;
    p.eof = true; // demuxer finished decoding all frames into RAM, playhead is still mid-clip
    pageAct(app, 'seek', 30);
    frames(2);
    assert.strictEqual(p.currentFrame(), 30);
    const seeksBefore = seeksOf(p).length;
    pageAct(app, 'playPause'); // play from frame 30 with p.eof === true
    assert.strictEqual(seeksOf(p).length, seeksBefore, 'must not seek back to 0 mid-clip');
    assert.strictEqual(p.currentFrame(), 30);
    pageAct(app, 'playPause'); // pause
    // At the actual last frame with p.eof === true, play DOES restart from 0.
    pageAct(app, 'seek', 89);
    frames(2);
    const seeksAtEnd = seeksOf(p).length;
    pageAct(app, 'playPause');
    assert.strictEqual(seeksOf(p).length, seeksAtEnd + 1, 'restarts from 0 when on the last frame');
    assert.strictEqual(seeksOf(p).pop(), 0);
  }, { cfg: { clips: [{ id: 'A', name: 'a.mp4', fps: 30, frames: 90 }] }, createPlayer: enginePlayer, raf: true });
});

test('compare: when a shorter clock ends, longer followers pause too and stay paused on seek', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const [pA, pB] = made;
    pageAct(app, 'playPause'); // start both playing
    // The clock plays once its first picture positioned it; the follower prerolls ahead and joins the group's clock.
    for (let i = 0; i < 40 && !pB.isPlaying(); i++) frames(1);
    assert.deepStrictEqual([pA.isPlaying(), pB.isPlaying()], [true, true], 'both playing');
    // Clock A (shorter) reaches its end naturally while B (longer) is still mid-clip.
    pA.playing = false;
    pA.frame = 59;
    pA.hooks.onEnded({ natural: true });
    assert.strictEqual(S.getTab(app.ui.getState()).playing, false, 'tab paused at clock end');
    assert.deepStrictEqual([pA.isPlaying(), pB.isPlaying()], [false, false], 'longer follower B paused with clock A');
    // Seeking backwards while paused must keep both paused (even if a follower drifted into playing).
    pB.playing = true;
    pageAct(app, 'seek', 20);
    frames(2);
    assert.deepStrictEqual([pA.isPlaying(), pB.isPlaying()], [false, false], 'both remain paused after seek');
  }, {
    cfg: {
      clips: [
        { id: 'A', name: 'short.mp4', fps: 30, frames: 60 },
        { id: 'B', name: 'long.mp4', fps: 30, frames: 300 },
      ],
      tiles: ['A', 'B'],
    },
    createPlayer: enginePlayer,
    raf: true,
  });
});

/**
 * A decoder shaped like media/engine.js for Compare's transport: playing advances a frame per tick and stops itself on
 * its last frame (onEnded, as ended() does); play() on the last frame starts over from 0 (engine.js play(), no follower
 * mode); a seek pauses it until it is told to play again. `restartsByPlay` counts the starts-over play() caused.
 */
function selfStoppingPlayer(clip, host, hooks) {
  const p = stubPlayer(clip, host, hooks);
  const n = clip.frames;
  const clamp = (f) => Math.max(0, Math.min(n - 1, Math.round(f)));
  Object.assign(p, {
    n, fps: clip.fps, firstShown: true, shownCount: 1, seekTarget: null, eof: false, restartsByPlay: 0, seekPending: false,
    frameSeekTime: (f) => (f + 0.5) / clip.fps,
    seekFrame(f) { p.calls.push(['seek', f]); p.frame = clamp(f); p.playing = false; p.seekPending = true; },
    seekTime(s, stepping) {
      p.calls.push(['seekTime', s, !!stepping]);
      p.frame = clamp(s * clip.fps - 0.5);
      p.playing = false;
      p.seekPending = true;
    },
    play() {
      p.calls.push(['play']);
      // engine.js play(): starts over only at the end with no seek pending (seekTarget === null).
      if (p.frame >= n - 1 && !p.seekPending) { p.frame = 0; p.restartsByPlay++; }
      p.playing = true;
    },
    tick() {
      p.seekPending = false;
      if (!p.playing) return;
      if (p.frame >= n - 1) { p.playing = false; hooks.onEnded({ natural: true }); return; }
      p.frame++;
    },
  });
  return p;
}
const SHORT_LONG = {
  clips: [
    { id: 'A', name: 'long.mp4', fps: 30, frames: 300 },
    { id: 'B', name: 'short.mp4', fps: 30, frames: 60 },
  ],
  tiles: ['A', 'B'],
};
const playsOf = (p) => p.calls.filter((c) => c[0] === 'play').length;

test('compare transport invariant fuzzer: no tile out of its clip plays, every other one plays with the tab, none starts over from 0, a paused one settles on its target', () => {
  // Deterministic LCG so failures are 100% reproducible.
  let seed = 0x51a7c0de;
  const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  const pick = (n) => Math.floor(rnd() * n);
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(2);
    const playerOf = (id) => made.filter((p) => p.clip.id === id).pop();
    const assertInvariants = (step, what) => {
      const tab = S.getTab(app.ui.getState());
      for (const id of tab.tiles) {
        const p = playerOf(id);
        const s = app.engine.shownFrame(id, tab.frame, S.getOffset(tab, id), tab.fps);
        const at = `step ${step} (${what}), tile ${id} at ${p.frame}/${p.n - 1}, target ${s.frame}, tab ${tab.playing ? 'playing' : 'paused'}`;
        // (a) outside its clip: never playing (nor heard from 0 behind "No frame").
        if (s.frame === null) assert.strictEqual(p.isPlaying(), false, `${at}: out of range but playing`);
        // (b) and (c) in its clip: plays exactly when the tab plays (a paused seek leaves none playing), except a tile
        // resting on its own last frame that the timeline has not left.
        else if (!(tab.playing && p.frame === p.n - 1 && s.frame >= p.n - 1)) {
          assert.strictEqual(p.isPlaying(), tab.playing, `${at}: isPlaying() does not match the tab`);
        }
        // (d) play() never landed on a decoder's end (it would start over from 0, mid-timeline).
        assert.strictEqual(p.restartsByPlay, 0, `${at}: play() at its end restarted it from 0`);
      }
    };
    const ops = ['playPause', 'seek', 'step', 'selfEnd', 'setClock', 'nudge', 'loop', 'play on'];
    for (let step = 0; step < 400; step++) {
      const tab = S.getTab(app.ui.getState());
      // Demuxer end of file mid-clip on any tile (short, fully decoded videos): not the playhead's end.
      if (rnd() < 0.3) made[pick(made.length)].eof = true;
      const op = ops[pick(ops.length)];
      if (op === 'playPause') pageAct(app, 'playPause');
      else if (op === 'seek') pageAct(app, 'seek', pick(Math.max(1, tab.maxFrame + 1)));
      else if (op === 'step') pageAct(app, rnd() < 0.5 ? 'nextFrame' : 'prevFrame');
      else if (op === 'selfEnd') {
        // A tile runs into its end by itself (often the shorter one while the others are mid-clip).
        const p = playerOf(tab.tiles[pick(tab.tiles.length)]);
        if (p.playing) { p.frame = p.n - 1; p.tick(); }
      } else if (op === 'setClock') pageAct(app, 'setClock', tab.tiles[pick(tab.tiles.length)]);
      else if (op === 'nudge') app.ui.setState(S.nudgeOffset(app.ui.getState(), tab.tiles[pick(tab.tiles.length)], pick(41) - 20));
      else if (op === 'loop') pageAct(app, 'loop');
      frames(1 + pick(6));
      assertInvariants(step, op);
      // (e) paused and settled: every tile in its clip shows its target (seek / step and playback map alike).
      if (rnd() < 0.15) {
        if (S.getTab(app.ui.getState()).playing) pageAct(app, 'playPause');
        frames(3);
        const paused = S.getTab(app.ui.getState());
        for (const id of paused.tiles) {
          const s = app.engine.shownFrame(id, paused.frame, S.getOffset(paused, id), paused.fps);
          if (s.frame === null) continue;
          assert.strictEqual(playerOf(id).currentFrame(), s.frame,
            `step ${step} (${op}, then paused) clock ${paused.clockId} frame ${paused.frame} max ${paused.maxFrame}: tile ${id} settled on ${playerOf(id).currentFrame()}, target ${s.frame}`);
        }
      }
    }
  }, {
    cfg: {
      clips: [
        { id: 'A', name: 'short.mp4', fps: 30, frames: 60 },
        { id: 'B', name: 'med.mp4', fps: 30, frames: 120 },
        { id: 'C', name: 'long.mp4', fps: 24, frames: 240 },
      ],
      tiles: ['A', 'B', 'C'],
    },
    createPlayer: selfStoppingPlayer,
    raf: true,
  });
});

/**
 * A decoder whose sound outlasts its picture (media/engine.js): its length `n` comes from the duration (150 frames)
 * but its last picture is frame 100, so currentFrame() stays there while the sound plays on to its end. `t` is its
 * position in frames; play() at its end with no seek pending starts over from 0, as engine.js does.
 */
function soundLongerPlayer(clip, host, hooks) {
  const p = selfStoppingPlayer(clip, host, hooks);
  const lastPicture = 100;
  Object.assign(p, {
    n: 150, t: 0,
    seekFrame(f) { p.calls.push(['seek', f]); p.t = Math.max(0, Math.min(149, f)); p.frame = Math.min(p.t, lastPicture); p.playing = false; p.seekPending = true; },
    seekTime(sec) { p.calls.push(['seekTime', sec]); p.seekFrame(Math.round(sec * clip.fps)); p.calls.pop(); },
    play() {
      p.calls.push(['play']);
      if (p.t >= 149 && !p.seekPending) { p.t = 0; p.frame = 0; p.restartsByPlay++; }
      p.playing = true;
    },
    tick() {
      p.seekPending = false;
      if (!p.playing) return;
      if (p.t >= 149) { p.playing = false; hooks.onEnded({ natural: true }); return; }
      p.t++;
      p.frame = Math.min(p.t, lastPicture);
    },
  });
  return p;
}

test('sound longer than the picture: play after its end starts over from 0, not from the end of the sound', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(2);
    const p = made[0];
    pageAct(app, 'playPause');
    frames(160);
    assert.strictEqual(p.isPlaying(), false, 'stopped at the end of the sound');
    assert.strictEqual(S.getTab(app.ui.getState()).playing, false, 'and the bar with it');
    assert.strictEqual(p.t, 149, 'the bar going to its end did not seek the decoder (it stays at its own end)');
    pageAct(app, 'playPause');
    frames(5);
    assert.strictEqual(p.isPlaying(), true, 'play after the end plays');
    assert.ok(p.t < 10, `and starts over (at ${p.t})`);
  }, { cfg: { clips: [{ id: 'A', name: 'audio_longer.mp4', fps: 30, frames: 150 }] }, createPlayer: soundLongerPlayer, raf: true });
});

test('a sound-only file whose length was counted at another rate plays and loops to the end of its sound', () => {
  // The clip's numbers (24 fps fallback, 121 frames by the duration) and the decoder's frames (counted at 30 fps, 151)
  // disagree: a single video is never "outside its clip", so it is never paused for it, and the bar follows it.
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(2);
    const p = made[0];
    // As seen in VS Code: the timeline kept the fallback length (240 frames), the clip learnt 121.
    app.ui.setState(S.syncClockMeta(app.ui.getState(), { fps: 24, frames: 240 }));
    assert.strictEqual(app.engine.getClip('A').frames, 121);
    pageAct(app, 'loop');
    pageAct(app, 'playPause');
    frames(135);
    assert.ok(p.frame > 125, `plays past the clip's counted length (at ${p.frame})`);
    assert.strictEqual(p.isPlaying(), true, 'never paused for being outside its clip');
    assert.ok(S.getTab(app.ui.getState()).frame > 121, `the bar follows it (at ${S.getTab(app.ui.getState()).frame}, max ${S.getTab(app.ui.getState()).maxFrame})`);
    frames(20); // the end of its sound: Loop starts it over
    assert.strictEqual(p.isPlaying(), true, 'loops');
    assert.ok(p.frame < 25, `from the start (at ${p.frame})`);
  }, {
    cfg: { clips: [{ id: 'A', name: 'sine_only.mkv', fps: 24, frames: 121 }] }, raf: true,
    // The decoder counts 151 frames (5.02 s at its default 30 fps).
    createPlayer: (clip, host, hooks) => Object.assign(selfStoppingPlayer({ ...clip, fps: 30, frames: 151 }, host, hooks), { clip }),
  });
});

/**
 * selfStoppingPlayer with media/engine.js's lockstep surface (syncState, rel, now, holdAt, setFollowerMode). `frozen`:
 * its picture stops (a slow decoder): shownT and shownCount stay where they are while it "plays".
 */
function syncedPlayer(clip, host, hooks) {
  const p = selfStoppingPlayer(clip, host, hooks);
  const fps = clip.fps;
  const tick = p.tick;
  Object.assign(p, {
    frozen: false, holds: [], gen: 0, follow: null,
    tick() { if (p.frozen) { p.seekPending = false; return; } tick(); if (p.playing) p.shownCount++; },
    syncState: () => Object.freeze({
      startT: 0, shownT: p.frame / fps, pauseT: p.frame / fps, seekTarget: null, nextQueuedT: null, eof: false,
      gen: p.gen, fps, shownCount: p.shownCount, current: true,
    }),
    rel: (x) => x,
    now: () => p.frame / fps,
    holdAt: (x) => p.holds.push(x),
    setFollowerMode: (fn) => { p.follow = fn; },
  });
  return p;
}

test('compare lockstep: a follower lagging within LATE_S holds the clock (and the heard tile) until it catches up or stalls', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    frames(2);
    const [pA, pB, pC] = made;
    assert.strictEqual(typeof pB.follow, 'function', 'a follower follows the clock decoder');
    assert.strictEqual(pA.follow, null, 'the clock runs on its own');
    app.playerSession.execute({ type: 'setSound', clipId: 'C' });
    pageAct(app, 'playPause');
    frames(10, 40);
    assert.deepStrictEqual([pA.holds.length, pC.holds.length], [0, 0], 'in step: nothing is held');
    pB.frozen = true; // B's picture stops (a slow 4K tile in the built-in decoder)
    frames(3, 40); // lag below max(0.12 s, 2 frames): not yet
    const before = pA.holds.length;
    frames(5, 40);
    assert.ok(pA.holds.length > before, 'B more than 0.12 s behind holds the clock');
    assert.strictEqual(pA.holds[pA.holds.length - 1], pA.frame / 30, 'on its shown picture');
    assert.ok(pC.holds.length > 0, 'and the heard tile with it');
    // B makes no progress at all (the stub's clock runs on, so it also falls out of LATE_S): it stops holding the group.
    frames(80, 40);
    const stalled = pA.holds.length;
    frames(10, 40);
    assert.strictEqual(pA.holds.length, stalled, 'a follower stalled holds no more');
    // B moves again 2 s behind: it is sought (correctDrift), the group never waits for it.
    pB.frozen = false;
    pB.frame = pA.frame - 60;
    pB.shownCount++;
    frames(1, 40);
    assert.strictEqual(pA.holds.length, stalled, 'beyond LATE_S: no hold');
    // B moves again within LATE_S: it holds again; caught up (in step with the clock): it lets go.
    pB.frame = pA.frame - 6;
    pB.shownCount++;
    frames(1, 40);
    assert.ok(pA.holds.length > stalled, 'progress holds again while it lags');
    pB.frame = pA.frame;
    pB.shownCount++;
    const caught = pA.holds.length;
    frames(5, 40);
    assert.strictEqual(pA.holds.length, caught, 'caught up: nothing is held');
    // Paused: no lockstep.
    pageAct(app, 'playPause');
    pB.frozen = true;
    frames(5, 40);
    assert.strictEqual(pA.holds.length, caught);
  }, {
    cfg: {
      clips: [
        { id: 'A', name: 'a.mp4', fps: 30, frames: 600 },
        { id: 'B', name: 'b.mp4', fps: 30, frames: 600 },
        { id: 'C', name: 'c.mp4', fps: 30, frames: 600 },
      ],
      tiles: ['A', 'B', 'C'],
    },
    createPlayer: syncedPlayer,
    raf: true,
  });
});

test('compare: a follower outside its clip is paused and never played, so it is not heard from 0', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const [pA, pB] = made;
    pageAct(app, 'playPause');
    frames(2);
    assert.deepStrictEqual([pA.isPlaying(), pB.isPlaying()], [true, true]);
    const plays = playsOf(pB);
    pageAct(app, 'seek', 100); // B has 60 frames: "No frame (clip ended)"
    frames(5);
    assert.strictEqual(pA.isPlaying(), true, 'the clock plays on');
    assert.strictEqual(pB.isPlaying(), false, 'B is paused outside its clip');
    assert.strictEqual(playsOf(pB), plays, 'B was never told to play');
    assert.strictEqual(pB.restartsByPlay, 0);
    // Pause and play again outside B's clip: still not B.
    pageAct(app, 'playPause');
    pageAct(app, 'playPause');
    frames(3);
    assert.strictEqual(pB.isPlaying(), false);
    assert.strictEqual(playsOf(pB), plays);
  }, { cfg: SHORT_LONG, createPlayer: selfStoppingPlayer, raf: true });
});

test('compare: a shorter follower that stopped at its end plays again from the frame a seek back takes it to', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const [pA, pB] = made;
    pageAct(app, 'seek', 55);
    frames(2);
    pageAct(app, 'playPause');
    frames(10); // B runs into its end (frame 59) and stops itself; A plays on
    assert.strictEqual(pB.frame, 59);
    assert.strictEqual(pB.isPlaying(), false, 'B stopped itself at its end');
    assert.strictEqual(pA.isPlaying(), true);
    assert.strictEqual(S.getTab(app.ui.getState()).playing, true);
    pageAct(app, 'seek', 20); // back into B's clip while playing
    frames(1);
    assert.deepStrictEqual(seeksOf(pB).slice(-1), [20], 'B is sought to the timeline\'s frame');
    assert.strictEqual(pB.isPlaying(), true, 'and plays again');
    assert.strictEqual(pB.restartsByPlay, 0, 'not from 0');
    assert.ok(pB.frame >= 20 && pB.frame < 25, `B plays on from 20 (at ${pB.frame})`);
  }, { cfg: SHORT_LONG, createPlayer: selfStoppingPlayer, raf: true });
});

test('compare: a follower with a positive offset is sought to its first frame when the timeline reaches it while playing', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const pB = made[1];
    app.ui.setState(S.setOffset(app.ui.getState(), 'B', -10)); // B starts 10 frames into the timeline
    pageAct(app, 'seek', 2);
    frames(2);
    const stale = pB.frame;
    pageAct(app, 'playPause');
    frames(3);
    assert.strictEqual(pB.isPlaying(), false, 'outside its clip before its start');
    frames(10);
    assert.strictEqual(pB.isPlaying(), true, 'playing once inside its clip');
    assert.ok(seeksOf(pB).includes(0), `B was sought to its first frame (seeks ${seeksOf(pB)}, stale ${stale})`);
  }, { cfg: SHORT_LONG, createPlayer: selfStoppingPlayer, raf: true });
});

test('compare: playing seeks never pass stepping = true (that flag keeps a step goal, not playback)', () => {
  const stepFlags = (clip, host, hooks) => {
    const p = selfStoppingPlayer(clip, host, hooks);
    const seekFrame = p.seekFrame;
    p.seekFrame = (f, stepping) => { p.calls.push(['stepping', !!stepping]); seekFrame(f); };
    return p;
  };
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    pageAct(app, 'playPause');
    frames(2);
    pageAct(app, 'seek', 30);
    app.ui.setState(S.nudgeOffset(app.ui.getState(), 'B', 3));
    frames(2);
    const flags = made.flatMap((p) => p.calls.filter((c) => c[0] === 'stepping').map((c) => c[1]));
    assert.ok(flags.length >= 2, 'the seeks reached the decoders');
    assert.ok(flags.every((f) => f === false), `no seekFrame(f, true): ${JSON.stringify(flags)}`);
    assert.deepStrictEqual(made.map((p) => p.isPlaying()), [true, true], 'and both play on');
  }, { cfg: SHORT_LONG, createPlayer: stepFlags, raf: true });
});

test('play on the clock\'s last frame starts the whole timeline over; a paused tile on its own last frame is not played', () => {
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    const [pA, pB] = made;
    pageAct(app, 'setClock', 'B');
    pageAct(app, 'seek', 59); // B (the clock) on its last frame, A mid-clip
    frames(2);
    pageAct(app, 'playPause');
    assert.strictEqual(pB.restartsByPlay, 0, 'not by play() at the end');
    assert.deepStrictEqual(seeksOf(pB).slice(-1), [0], 'the clock went back to its start');
    assert.deepStrictEqual(seeksOf(pA).slice(-1), [0], 'and A to the timeline\'s start');
    frames(3);
    assert.deepStrictEqual([pA.isPlaying(), pB.isPlaying()], [true, true]);
    assert.ok(S.getTab(app.ui.getState()).frame < 10, 'the bar follows the clock from the start');
  }, { cfg: SHORT_LONG, createPlayer: selfStoppingPlayer, raf: true });
});

/** Two 30 fps tiles on enginePlayer decoders that loop and seek by time, for the Compare cases below. */
function withTwoTiles(fn) {
  withPage((page) => {
    page.send({ type: 'open' });
    const [pA, pB] = page.made;
    pA.n = 120; pB.n = 240;
    for (const p of [pA, pB]) {
      p.frameSeekTime = (f) => f / 30;
      p.seekTime = (s) => { p.calls.push(['seekTime', s]); p.frame = Math.round(s * 30); };
      p.setLoop = (v) => { p.loop = !!v; };
    }
    page.frames(1); // both open and show their first picture
    page.app.ui.render();
    fn({ ...page, pA, pB });
  }, {
    cfg: {
      clips: [
        { id: 'A', name: 'a.mp4', fps: 30, frames: 120 },
        { id: 'B', name: 'b.mp4', fps: 30, frames: 240 },
      ],
      tiles: ['A', 'B'],
    },
    createPlayer: enginePlayer,
    raf: true,
  });
}

test('compare metrics wait for a replacement at frame zero to present and land', () => {
  let settled;
  let opening = false;
  withPage(({ app, send, made, frames }) => {
    send({ type: 'open' });
    assert.strictEqual(settled(), true);
    opening = true;
    send({ type: 'libav', clipId: 'A', meta: { size: 1, duration: 4 } });
    const replacement = made.at(-1);
    assert.strictEqual(replacement.currentFrame(), 0);
    assert.strictEqual(app.playback.state().settled, false);
    assert.strictEqual(settled(), false, 'a matching frame number does not settle an opening decoder');
    replacement.firstShown = true;
    frames(1);
    assert.strictEqual(settled(), false, 'the replacement still owes its seek landing');
    replacement.seekTarget = null;
    frames(1);
    assert.ok(app.playback.state().landedGen.A > 0);
    assert.strictEqual(app.playback.state().settled, true);
    assert.strictEqual(settled(), true);
  }, {
    cfg: { debug: true, clips: CLIPS, tiles: ['A', 'B'] },
    raf: true,
    createPlayer(clip, host, hooks) {
      const port = stubPlayer(clip, host, hooks);
      if (opening) {
        port.firstShown = false;
        port.seekTarget = null;
        port.settled = () => port.seekTarget === null;
        const seek = port.seekFrame;
        port.seekFrame = (frame) => { seek(frame); port.seekTarget = frame; };
      }
      return port;
    },
    extraWidgets: {
      VpeCompareMetrics: {
        createDebugMetrics(options) {
          settled = options.settled;
          return { check() {}, dispose() {} };
        },
      },
    },
  });
});

test('compare: Loop keeps every decoder\'s own loop off (one shared wrap through the clock\'s end)', () => {
  withTwoTiles(({ app, pA, pB, frames }) => {
    const sets = [];
    for (const p of [pA, pB]) {
      const setLoop = p.setLoop;
      p.setLoop = (v) => { sets.push(v); setLoop(v); };
    }
    pageAct(app, 'loop');
    pageAct(app, 'seek', 30);
    frames(2);
    assert.deepStrictEqual([pA.currentFrame(), pB.currentFrame()], [30, 30], 'a want after Loop reached both');
    assert.deepStrictEqual([!!pA.loop, !!pB.loop], [false, false]);
    assert.ok(sets.every((v) => v === false), `no decoder loop on: ${JSON.stringify(sets)}`);
  });
});

test('compare: a follower\'s offset edit while playing keeps it playing', () => {
  withTwoTiles(({ app, pA, pB }) => {
    pageAct(app, 'playPause');
    assert.deepStrictEqual([pA.isPlaying(), pB.isPlaying()], [true, true]);
    app.ui.setState(S.nudgeOffset(app.ui.getState(), 'B', 10));
    assert.strictEqual(pB.isPlaying(), true);
  });
});

test('compare: a clock with an offset does not shift the shared frame twice', () => {
  withTwoTiles(({ app, pB, frames }) => {
    app.ui.setState(S.nudgeOffset(app.ui.getState(), 'B', 10));
    pageAct(app, 'seek', 40);
    frames(2);
    assert.strictEqual(pB.currentFrame(), 50, 'B is at 40 + 10');
    pageAct(app, 'setClock', 'B');
    frames(2);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 40, 'the shared frame stays 40 with B (+10 f) the clock');
  });
});

test('compare: a reopened follower catches up with the timeline instead of rewinding it', () => {
  withTwoTiles(({ app, send, made, frames }) => {
    pageAct(app, 'setClock', 'B');
    pageAct(app, 'seek', 50);
    send({ type: 'libav', clipId: 'A', meta: { size: 1, duration: 4 } }); // restarts follower A at frame 50
    const pA2 = made[made.length - 1];
    pageAct(app, 'seek', 70); // the user seeks while A is still reopening
    pA2.firstShown = true;
    frames(2);
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 70, 'the timeline stays at 70');
  });
});

test('clock frames with a fractional ms offset map back to the shared frame they were sent from (no 1-frame drift)', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const pA = made[0];
    app.ui.setState(S.setOffset(app.ui.getState(), 'A', { unit: 'ms', v: 62.5 })); // 1.5 frames at 24 fps
    for (const f of [0, 1, 24, 100, 200]) {
      pageAct(app, 'seek', f);
      const sent = seeksOf(pA).pop();
      pA.hooks.onFrame(sent);
      assert.strictEqual(S.getTab(app.ui.getState()).frame, f, `shared ${f} -> decoder ${sent} -> back`);
    }
  }, { cfg: { clips: [MIXED[0], MIXED[1]], tiles: ['A', 'B'] } });
});

test('a FramePlayer (shown counter, no firstShown) starts autoplay', () => {
  const framePlayerStub = (clip, host, hooks) => {
    const p = enginePlayer(clip, host, hooks);
    p.firstShown = undefined;
    p.shown = 0;
    p.shownCount = 1;
    return p;
  };
  withPage(({ app, send, frames }) => {
    send({ type: 'open' });
    frames(2);
    assert.strictEqual(S.getTab(app.ui.getState()).playing, true);
  }, {
    cfg: { clips: [{ id: 'A', name: 'seq', fps: 30, frames: 90, duration: 3 }], prefs: { autoplay: true } },
    createPlayer: framePlayerStub,
    raf: true,
  });
});

test('a natural end reports the final position (the bookmark is cleared)', () => {
  withPage(({ send, made, posted }) => {
    send({ type: 'open' });
    const p = made[0];
    p.frame = p.n - 1;
    p.hooks.onEnded({ natural: true });
    const pos = posted.filter((m) => m.type === 'pos').pop();
    assert.ok(pos && pos.t >= 2.9, `final pos ${pos && pos.t}`);
  }, { cfg: { clips: [{ id: 'A', name: 'a.mp4', fps: 30, frames: 90, duration: 3 }] }, createPlayer: enginePlayer, raf: true });
});

test('playing on, the position is flushed when the page hides (not lost to the 2 s report interval)', () => {
  withPage(({ doc, app, send, made, posted }) => {
    send({ type: 'open' });
    pageAct(app, 'playPause');
    made[0].hooks.onFrame(40);
    made[0].hooks.onFrame(41); // within 2 s: not reported
    const n = posted.filter((m) => m.type === 'pos').length;
    doc.visibilityState = 'hidden';
    doc.fire('visibilitychange');
    const pos = posted.filter((m) => m.type === 'pos');
    assert.strictEqual(pos.length, n + 1);
    assert.ok(Math.abs(pos[pos.length - 1].t - 41 / 25) < 1e-9, `t ${pos[pos.length - 1].t}`);
  });
});

test('Audio track page in Compare: the sound tile\'s streams, and a pick switches that decoder', () => {
  const twoTrackPlayer = (clip, host, hooks) => {
    const p = trackPlayer(clip, host, hooks);
    if (clip.id === 'B') p.audioTracks = [{ id: 7, codec: 'opus', lang: 'fra', title: 'Français' }, { id: 8, codec: 'aac', lang: 'spa', title: 'Español' }];
    return p;
  };
  withPage(({ doc, app, send, made }) => {
    send({ type: 'open' });
    const [pA, pB] = made;
    pA.hooks.onTracks(pA);
    pB.hooks.onTracks(pB);
    app.playerSession.execute({ type: 'setSound', clipId: 'B' });
    const tracks = tracksOf(app);
    const audio = tracks.state.peek().audio;
    const text = audio.map((a) => a.label).join(' | ');
    assert.ok(/Français/.test(text) && /Español/.test(text) && !/English/.test(text), text);
    tracks.selectAudio(audio[1].id);
    assert.deepStrictEqual(pB.calls.filter((c) => c[0] === 'selectAudio'), [['selectAudio', 8]]);
    assert.deepStrictEqual(pA.calls.filter((c) => c[0] === 'selectAudio'), []);
  }, { cfg: { clips: [CLIPS[0], CLIPS[1]], tiles: ['A', 'B'] }, createPlayer: twoTrackPlayer });
});

test('native thumbnails: the host\'s reply reaches the decoder\'s host object with this page\'s id', () => {
  withPage(({ send, made }) => {
    send({ type: 'open' });
    // The host adapter takes the envelope off; HostThumbnailClient ignores a reply for another page.
    send({ type: 'thumb', clipId: 'A', key: 'A', id: 3, w: 4, h: 2, data: [1] });
    const got = made[0].calls.filter((c) => c[0] === 'thumb').map((c) => c[1]);
    assert.strictEqual(got.length, 1);
    assert.strictEqual(got[0].page, 7, 'the page id is back on the reply');
    assert.strictEqual(got[0].id, 3);
  });
});

testAsync('Compare metrics (debug): the paused pair is logged once per pair, the scan finds the first difference; report stage', async () => {
  const VpeCompareDebug = require('../../media/compare-debug');
  const realMetrics = require('../../media/compare-metrics');
  const measured = [];
  // No WebGL in Node: the read-back is a stub; B differs from frame 41 (0-based) on.
  const VpeCompareMetrics = {
    ...realMetrics,
    install: () => ({
      pairMetrics: async (pa, pb, o) => {
        measured.push([pa.frame, pb.frame, o]);
        const v = pa.frame >= 41 ? 21.5 : Infinity;
        return { psnrY: v, psnrRGB: v, ssimY: 1, exactY: true, w: 4, h: 4 };
      },
      resetReadback() {},
    }),
  };
  const timed = (clip, host, hooks) => Object.assign(stubPlayer(clip, host, hooks), {
    // What the Compare report reads of a decoder (media/engine.js fields).
    shownCount: 1, shownT: 0, startT: 0, pauseT: 0, fps: 25, cv: { width: 1280, height: 720 }, cfg: { native: false }, info: {},
    rel(t) { return t; }, shownMarkTime() { return this.frame / 25; }, currentTime() { return this.frame / 25; },
    seekFrame(f) { this.frame = f; this.shownCount++; this.calls.push(['seek', f]); },
  });
  await withPage(async ({ $, doc, setRect, win, app, send, made, posted, frames }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    // seek t: the frame holding t (40.5 / 25 s is frame 40), as media/compare.js seekClock.
    send({ type: 'debug', action: 'seek', t: 40.5 / 25 });
    assert.strictEqual(S.getTab(app.ui.getState()).frame, 40);
    frames(3);
    await microtasks();
    await microtasks();
    const lines = () => logsOf(posted).filter((l) => l.startsWith('metrics '));
    assert.strictEqual(lines().length, 1, `one metrics line: ${logsOf(posted).slice(-5)}`);
    assert.match(lines()[0], /^metrics frameA=41 frameB=41 psnrY=Infinity psnrRGB=Infinity /);
    frames(3);
    await microtasks();
    assert.strictEqual(lines().length, 1, 'the same pictures are not measured again');
    // The scan from #41 on stops at #42 (B's PSNR drops there).
    send({ type: 'debug', action: 'scan', thresh: 35 });
    // The page's timers are the fake window's: run what is due, tick, repeat.
    const runTimers = () => {
      const ts = win.timers;
      for (let i = 0; i < ts.length; i++) { const x = ts[i]; if (x) { ts[i] = null; x.fn(); } }
    };
    for (let i = 0; i < 40 && !logsOf(posted).some((l) => l.startsWith('scan: ')); i++) {
      runTimers();
      frames(1);
      await microtasks();
    }
    const scan = logsOf(posted).find((l) => l.startsWith('scan: '));
    assert.match(scan || '', /^scan: #42: PSNR Y 21\.50 dB \(< 35 dB\)/);
    assert.ok(measured.some((m) => m[2].ssim === false), 'the scan measured luma PSNR only');
    // The report's stage is the whole picture area in device pixels (the scenarios fit tiles into it).
    const main = doc.createElement('main');
    main.setAttribute('aria-label', 'Video');
    $('vpe-svelte').appendChild(main);
    setRect(main, { left: 0, top: 0, width: 680, height: 370 });
    send({ type: 'debug', action: 'report', delay: 1 });
    await new Promise((r) => setTimeout(r, 10));
    const report = logsOf(posted).find((l) => l.startsWith('compare report '));
    const r = main.getBoundingClientRect();
    assert.ok(report && report.includes(` stage=${Math.floor(r.width)}x${Math.floor(r.height)} `), `stage in the report: ${report}`);
    assert.ok(report.includes(' scan=found:42'), 'the report shows the scan result');
    assert.strictEqual(made.length, 2);
  }, {
    cfg: { debug: true }, createPlayer: timed, raf: true,
    extraWidgets: { VpeCompareDebug, VpeCompareMetrics, VpeCompareCompositor: { glProgram() {}, glTexture() {} } },
  });
});

test('debug cellGroups: cells in layout order (a lifted tile where it is dragged), Split Wipe\'s halves as one cell', () => {
  const { cellGroups } = require('../../media/compare-debug');
  const dom = createDom('<div id="cells"></div>');
  const cell = (clip, left, top, more = {}) => {
    const d = dom.doc.createElement('div');
    d.setAttribute('class', more.cls || 'cell');
    d.dataset.clip = clip;
    if (more.role) d.dataset.role = more.role;
    Object.assign(d.style, { left: `${left}px`, top: `${top}px`, ...(more.style || {}) });
    dom.$('cells').appendChild(d);
    return d;
  };
  // Made A, B, C, D; shown (after a reorder) C A / B D, the add cell last.
  cell('A', 340, 0); cell('B', 0, 185); cell('C', 0, 0); cell('D', 340, 185.4); cell('+', 680, 185, { cls: 'cell add' });
  // The stage's handles share #cells: they are not tiles.
  for (const id of ['splitter', 'divider']) dom.$('cells').appendChild(Object.assign(dom.doc.createElement('div'), { id }));
  const ids = (gs) => gs.map((g) => g.map((d) => d.dataset.clip).join('+'));
  assert.deepStrictEqual(ids(cellGroups(dom.$('cells').children)), ['C', 'A', 'B', 'D', '+']);
  // Dragging A (340, 0) over C's place: it counts there, before C (equal place: the one made first).
  dom.$('cells').children[0].style.zIndex = '5';
  dom.$('cells').children[0].style.transform = 'translate(-340px, 0px)';
  assert.deepStrictEqual(ids(cellGroups(dom.$('cells').children)), ['A', 'C', 'B', 'D', '+']);
  // A glide's transform (no lift) does not count: the layout's place does.
  dom.$('cells').children[0].style.zIndex = '';
  assert.deepStrictEqual(ids(cellGroups(dom.$('cells').children)), ['C', 'A', 'B', 'D', '+']);
  const split = createDom('<div id="cells"></div>');
  for (const [clip, role] of [['B', 'split-b'], ['A', 'split-a']]) {
    const d = split.doc.createElement('div');
    d.setAttribute('class', 'cell split');
    d.dataset.clip = clip;
    d.dataset.role = role;
    split.$('cells').appendChild(d);
  }
  assert.deepStrictEqual(ids(cellGroups(split.$('cells').children)), ['A+B'], 'one cell, the left half first');
  assert.deepStrictEqual(cellGroups([]), []);
});

test('session: a video opened in a new tab of the page is that tab alone; the Compare tab before keeps its videos', () => {
  withPage(({ app }) => {
    const ui = app.ui;
    const first = S.getTab(ui.getState()).id;
    assert.deepStrictEqual(S.getTab(ui.getState()).tiles, ['A', 'B']);
    // Two videos, Capture off: a plain open makes a new tab of the page (the mock-up's tab strip).
    if (S.getTab(ui.getState()).capture) ui.dispatch('capture');
    assert.strictEqual(S.getTab(ui.getState()).capture, false);
    app.onHostMessage({ type: 'openVideo', clipId: 'C', label: 'c.mp4' });
    const ws = ui.getState();
    assert.notStrictEqual(S.getTab(ws).id, first, 'a new tab is active');
    assert.deepStrictEqual(S.getTab(ws).tiles, ['C'], 'the new tab shows C alone');
    assert.deepStrictEqual(app.playerSession.layout.value.tiles.map((t) => t.clipId), ['C']);
    assert.deepStrictEqual(S.getTab(ws, first).tiles, ['A', 'B'], 'the Compare tab keeps A and B');
    ui.setState(S.selectTab(ui.getState(), first));
    assert.deepStrictEqual(S.getTab(ui.getState()).tiles, ['A', 'B']);
    assert.deepStrictEqual(app.playerSession.layout.value.tiles.map((t) => t.clipId), ['A', 'B']);
  }, { cfg: { clips: [CLIPS[0], CLIPS[1], { id: 'C', name: 'c.mp4', fps: 25, frames: 250 }], tiles: ['A', 'B'] } });
});

test('session: removeVideo of the only video changes nothing (the page never shows no video)', () => {
  withPage(({ app, posted }) => {
    const tiles = posted.filter((m) => m.type === 'tiles').length;
    app.onHostMessage({ type: 'removeVideo', clipId: 'A' });
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['A']);
    assert.deepStrictEqual(app.playerSession.layout.value.tiles.map((t) => t.clipId), ['A']);
    assert.strictEqual(posted.filter((m) => m.type === 'tiles').length, tiles, 'no tiles report');
  });
});

test('session: a frame rate learnt late for a tile that is not the clock reaches the session (offset units)', () => {
  withPage(({ app, send, made }) => {
    send({ type: 'open' });
    const b = made.find((p) => p.clip.id === 'B');
    Object.assign(b, { fps: 50, n: 500, meta: { duration: 10 } });
    b.hooks.onMeta();
    assert.strictEqual(S.getTab(app.ui.getState()).clockId, 'A');
    pageAct(app, 'nudge', 'B', 2);
    pageAct(app, 'offsetUnit', 'B', 'ms');
    assert.deepStrictEqual(S.getOffset(S.getTab(app.ui.getState()), 'B'), { unit: 'ms', v: 40 }, '2 frames at 50 fps');
  }, { cfg: { clips: [MIXED[0], { id: 'B', name: 'b.mp4' }], tiles: ['A', 'B'] }, engineApi: liveEngineApi() });
});

test('the headless session owns Compare and the position (ADR 0005): each change reaches the host once', () => {
  const { createUnifiedSession } = require('../../src/unified-session');
  let session = null;
  const hostSink = (send) => {
    session = createUnifiedSession({ initialClip: { id: 'A', label: 'clip-a', fsPath: '/videos/clip-a' }, onPost: (m) => send(m) });
    return (m) => { session.onMessage(m); };
  };
  withPage(({ app, posted, doc }) => {
    assert.ok(app.playerSession, 'the page runs the session');
    const count = (type) => posted.filter((m) => m.type === type).length;
    assert.strictEqual(count('ready'), 1, "one ready: the page's");
    const tilesSeen = posted.filter((m) => m.type === 'tiles').map((m) => JSON.stringify([m.tiles, m.current]));
    assert.ok(tilesSeen.every((k, i) => i === 0 || k !== tilesSeen[i - 1]), 'no tiles report repeats the one before');

    session.addClip({ id: 'B', label: 'clip-b', fsPath: '/videos/clip-b' });
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['A', 'B']);
    assert.strictEqual(app.playerSession.layout.value.mode, 'compare');
    assert.strictEqual(toastText(app), 'Added clip-b (2 videos)');

    const before = { tileOrder: count('tileOrder'), capture: count('capture'), tiles: count('tiles') };
    pageAct(app, 'swap');
    assert.strictEqual(count('tileOrder'), before.tileOrder + 1, 'one tileOrder');
    assert.strictEqual(count('tiles'), before.tiles + 1, 'one tiles report');
    assert.deepStrictEqual(session.order, ['B', 'A']);
    pageAct(app, 'capture');
    pageAct(app, 'capture');
    assert.strictEqual(count('capture'), before.capture + 2, 'one capture message per change');

    pageAct(app, 'layout', 'spotlight'); // the clock tile (A) is enlarged
    pageAct(app, 'nudge', 'B', 1);
    const t = S.getTab(app.ui.getState());
    assert.deepStrictEqual([t.layout, t.spotlightId, S.getOffset(t, 'B').v], ['spotlight', 'A', 1], "the session's view is the tab's");

    pageAct(app, 'setClock', 'B');
    pageAct(app, 'seek', 12);
    pageAct(app, 'leaveCompare');
    const leave = posted.filter((m) => m.type === 'leaveCompare');
    assert.strictEqual(leave.length, 1);
    assert.strictEqual(leave[0].keepId, 'B');
    assert.ok(Math.abs(leave[0].t - 12 / S.getTab(app.ui.getState()).fps) < 1e-9, 'the position when leaving');
    assert.deepStrictEqual(S.getTab(app.ui.getState()).tiles, ['B']);
    assert.deepStrictEqual(session.clips.map((c) => c.id), ['B']);
  }, { hostSink });
});

(async () => {
  for (const [name, fn] of asyncTests) {
    try { await fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; console.error(e); process.exit(1); }
  }
  finish(`player_unified_test: ${count} ok (${Date.now() - T0} ms)`);
})();

test('debug: the Compare probe counts the shared WebGL contexts of the production decoder factory', () => {
  const VpeCompareDebug = require('../../media/compare-debug');
  const createEngine = () => ({
    LibavPlayer: function FakeLibav() {
      Object.assign(this, { shownT: null, playing: false, cfg: { native: false }, currentFrame: () => 0, dispose() {} });
    },
  });
  withPage(({ send, posted }) => {
    send({ type: 'open' });
    send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
    send({ type: 'debug', action: 'playbackState', id: 3 });
    const line = logsOf(posted).find((l) => l.startsWith('compare playback '));
    assert.ok(line, 'the Compare probe answered');
    assert.strictEqual(JSON.parse(line.slice('compare playback '.length)).contexts, 3, 'the shared contexts are counted');
  }, {
    cfg: { debug: true }, defaultFactory: true, createEngine, extraWidgets: { VpeCompareDebug },
    beforeBoot: (dom) => Object.assign(dom.win, {
      CompareGrid: require('../../media/compare-grid'),
      VpeCompareCompositor: { createTileRenderers: () => ({ create: () => ({}), sharedContexts: 3 }) },
    }),
  });
});

test('the root API, like the old page object, works with its functions detached', () => {
  withPage(({ app, send }) => {
    send({ type: 'open' });
    const { onHostMessage, pump, tick, isDisposed, session, dispose } = app;
    onHostMessage({ type: 'setVisible', visible: true });
    pump();
    assert.strictEqual(typeof tick(0).busy, 'boolean');
    assert.strictEqual(session(), app.session());
    assert.strictEqual(isDisposed(), false);
    dispose();
    assert.strictEqual(isDisposed(), true);
  });
});

/** The head's early decoder fetch (src/unified-html.js), four responses under one controller. */
function earlyFetch(win) {
  const controller = new AbortController();
  const responses = Object.fromEntries(['w.js', 'l.js', 'l.wasm.js', 'l.wasm.wasm'].map((u) => [u, Promise.resolve(null)]));
  win.vpeEarly = { controller, responses };
  return controller;
}

for (const [name, handle] of [['zero', 0], ['opaque', { timer: true }]]) {
  test(`dispose cancels a waiting animation frame whose handle is ${name}`, () => {
    const cancelled = [];
    let asked = 0;
    const ownFrames = (dom) => Object.assign(dom.win, {
      requestAnimationFrame: () => { asked++; return handle; },
      cancelAnimationFrame: (id) => { cancelled.push(id); },
    });
    withPage(({ app, send }) => {
      send({ type: 'open' });
      assert.ok(asked > 0, 'the page waits for a frame');
      app.dispose();
    }, { beforeBoot: ownFrames });
    assert.deepEqual(cancelled, [handle], 'that frame is cancelled with its own handle');
  });
}

test('dispose before open: the unclaimed early fetches are aborted and let go', () => {
  let controller = null;
  let win = null;
  withPage(({ app, win: w }) => {
    win = w;
    app.dispose();
  }, { beforeBoot: (dom) => { controller = earlyFetch(dom.win); } });
  assert.strictEqual(controller.signal.aborted, true, 'all four fetches are aborted');
  assert.strictEqual(win.vpeEarly, undefined, 'and the window holds no response');
});

test('dispose after a decoder claimed the early fetches leaves them to that decoder', () => {
  let controller = null;
  let claimed = null;
  const claiming = (clip, host, hooks) => {
    const w = globalThis.window;
    claimed = w.vpeEarly;
    delete w.vpeEarly;
    return stubPlayer(clip, host, hooks);
  };
  withPage(({ app, send }) => {
    send({ type: 'open' });
    assert.ok(claimed, 'the decoder took them');
    app.dispose();
  }, { createPlayer: claiming, beforeBoot: (dom) => { controller = earlyFetch(dom.win); } });
  assert.strictEqual(claimed.controller, controller);
  assert.strictEqual(controller.signal.aborted, false, 'the page does not abort what a decoder owns');
});

testAsync('the page does not keep claimed early responses reachable until it is disposed', async () => {
  require('v8').setFlagsFromString('--expose-gc');
  const gc = require('vm').runInNewContext('gc');
  let weak = null;
  const claiming = (clip, host, hooks) => {
    const w = globalThis.window;
    if (w.vpeEarly) weak = new WeakRef(w.vpeEarly.responses);
    delete w.vpeEarly;
    return stubPlayer(clip, host, hooks);
  };
  await withPage(async ({ app, send }) => {
    send({ type: 'open' });
    assert.ok(weak, 'the decoder took them');
    for (let i = 0; i < 3; i++) { await new Promise((r) => setImmediate(r)); gc(); }
    assert.strictEqual(weak.deref(), undefined, 'the decoder dropped them, so nothing holds them');
    assert.strictEqual(app.isDisposed(), false);
  }, { createPlayer: claiming, beforeBoot: (dom) => { earlyFetch(dom.win); } });
});

testAsync('exact frames: a late reply to a removed clip never answers the same clip reopened (request ids live as long as the page)', async () => {
  const VpeExact = require('../../media/exactframe');
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  globalThis.createImageBitmap = async (blob) => ({ width: 1, height: 1, from: blob });
  const OLD = new Uint8Array([1]);
  const NEW = new Uint8Array([2]);
  const lossy = (at) => (clip, host, hooks) => {
    const p = Object.assign(stubPlayer(clip, host, hooks), { nativeLossy: true, gen: 1, currentTime: () => at(clip.id) });
    delete p.onExactFrame;
    return p;
  };
  const times = { A: 0, B: 1 };
  try {
    await withPage(async ({ app, send, posted }) => {
      send({ type: 'open' });
      const asked = () => posted.filter((m) => m.type === 'grabExactFrame' && m.clipId === 'B');
      const first = app.engine.exactFrame('B');
      const old = asked().at(-1);
      assert.strictEqual(old.t, 1);
      pageAct(app, 'removeTile', 'B');
      assert.strictEqual(await first, null, 'the removed clip\'s request ends');
      send({ type: 'openVideo', clipId: 'B', compare: true, clip: CLIPS[1] });
      times.B = 2;
      const second = app.engine.exactFrame('B');
      const fresh = asked().at(-1);
      assert.ok(fresh !== old && fresh.t === 2, 'the reopened clip asks for its own frame');
      let answered = null;
      second.then((r) => { answered = r; });
      send({ type: 'exactFrame', clipId: 'B', reqId: old.reqId, t: 1, png: OLD, w: 1, h: 1 });
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
      assert.strictEqual(answered, null, 'the old reply answers nothing');
      send({ type: 'exactFrame', clipId: 'B', reqId: fresh.reqId, t: 2, png: NEW, w: 1, h: 1 });
      const r = await second;
      assert.ok(r && r.png === NEW, 'the new reply answers the new request');
      assert.notStrictEqual(fresh.reqId, old.reqId, 'each request has an id of its own on the page');
    }, { createPlayer: lossy((id) => times[id]), extraWidgets: { VpeExact }, cfg: { clips: CLIPS.slice(0, 2), tiles: ['A', 'B'] } });
  } finally {
    if (saved) Object.defineProperty(globalThis, 'createImageBitmap', saved); else delete globalThis.createImageBitmap;
  }
});
