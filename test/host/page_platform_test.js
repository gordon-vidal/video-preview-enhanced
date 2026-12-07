'use strict';
// node test/run.js unit --grep page_platform: the page's VS Code platform (media/session/VsCodePagePlatform.ts and
// its parts, bundled in media/dist/session-core.js) through its public interface: what it posts to src/, what it saves
// in the webview state and which typed events it raises. Timers are the fake window's list: nothing runs until fired.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { VsCodePagePlatform, sharedPrefsOf, VSCODE_DESKTOP } = require('../../media/dist/session-core');
const { createDom } = require('./fake-dom');

const T0 = Date.now();
let count = 0;
const test = (name, fn) => {
  try { fn(); count++; } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
};

function env(options = {}) {
  const dom = createDom('');
  const posted = [];
  let state;
  const writes = [];
  const storage = options.noStorage ? undefined
    : options.storage || { getState: () => state, setState: (s) => { state = s; writes.push(s); } };
  const port = { post: (m) => posted.push(m), storage };
  const events = [];
  const platform = new VsCodePagePlatform({
    port, timers: dom.win, win: dom.win, doc: dom.doc, origin: 'vscode-webview://abc', ...options.platform,
  });
  platform.subscribe((e) => events.push(e));
  const flush = (ms) => {
    let n = 0;
    dom.timers.forEach((t, i) => {
      if (!t || (ms !== undefined && t.ms !== ms)) return;
      dom.timers[i] = null;
      t.fn();
      n++;
    });
    return n;
  };
  const live = () => dom.timers.filter(Boolean);
  return { ...dom, platform, posted, events, writes, getState: () => state, setState: (s) => { state = s; }, flush, live };
}

// ---- capabilities and launch ----

test('a VS Code page has every capability, and a host may turn one off (no folder rail: no folder port)', () => {
  const e = env();
  assert.deepStrictEqual({ ...e.platform.capabilities }, { ...VSCODE_DESKTOP });
  assert.ok(Object.isFrozen(e.platform.capabilities));
  assert.ok(e.platform.folder);
  const bare = env({ platform: { capabilities: { folderRail: false } } });
  assert.strictEqual(bare.platform.folder, null);
  bare.platform.receive({ type: 'railHandoff', id: 1, rail: {} });
  assert.deepStrictEqual(bare.posted, [], 'a handoff to a page without a rail is dropped');
});

test('launch: the config goto (1-based) beats the fragment; the folder carry keeps its rail and a valid end action', () => {
  const e = env({ platform: { goto: { frame: 7, mode: 'grid' }, fragment: '#t=3', folderCarry: { open: true, onEnd: 'next' } } });
  assert.deepStrictEqual(e.platform.launch, {
    link: { kind: 'frame', frame: 6, mode: 'grid' },
    folder: { onEnd: 'next', rail: { open: true, onEnd: 'next' } },
  });
  assert.deepStrictEqual(env({ platform: { fragment: '#t=1:05' } }).platform.launch, { link: { kind: 'time', seconds: 65 }, folder: null });
  assert.strictEqual(env({ platform: { folderCarry: { onEnd: 'sideways' } } }).platform.launch.folder.onEnd, null);
});

// ---- ready, prefs and saved state ----

test('ready posts the page origin; without one, only the type', () => {
  const e = env();
  e.platform.ready();
  assert.deepStrictEqual(e.posted, [{ type: 'ready', origin: 'vscode-webview://abc' }]);
  const n = env({ platform: { origin: undefined } });
  n.platform.ready();
  assert.deepStrictEqual(n.posted, [{ type: 'ready' }]);
});

test('publishPrefs posts the prefs in wire order, keeps them in the saved state, and posts nothing unchanged', () => {
  const e = env();
  e.setState({ t: 12 });
  assert.strictEqual(e.platform.publishPrefs({ volume: 0.5, rate: 1.5, timeMode: 1, stepSize: 'frame' }), true);
  assert.deepStrictEqual(JSON.stringify(e.posted),
    JSON.stringify([{ type: 'playbackPrefs', volume: 0.5, rate: 1.5, timeMode: 1, stepSize: 'frame' }]));
  assert.deepStrictEqual(e.getState(), { t: 12, volume: 0.5, rate: 1.5, timeMode: 1, stepSize: 'frame' });
  assert.strictEqual(e.platform.publishPrefs({ volume: 0.5 }), false);
  assert.strictEqual(e.platform.publishPrefs({ muted: true, subSize: 123, subBg: 'box' }), true);
  assert.strictEqual(JSON.stringify(e.posted[1]), JSON.stringify({
    type: 'playbackPrefs', volume: 0.5, rate: 1.5, timeMode: 1, muted: true, subSize: 120, subBg: 'box', stepSize: 'frame',
  }), 'muted only when it changed; subtitle size in 10 % steps');
});

test('publishPrefs drops invalid values; seedPrefs sets what is known without posting', () => {
  const e = env();
  e.platform.publishPrefs({ volume: 2, rate: -1, timeMode: 7, stepSize: null });
  assert.deepStrictEqual(e.posted, [{ type: 'playbackPrefs', volume: undefined, rate: undefined, timeMode: undefined, stepSize: null }]);
  assert.strictEqual(e.platform.publishPrefs({ stepSize: null }), false);
  const s = env();
  s.platform.seedPrefs({ volume: 0.4, rate: 1 });
  assert.strictEqual(s.platform.publishPrefs({ volume: 0.4 }), false);
  assert.deepStrictEqual(s.posted, []);
});

test('incoming shared prefs are saved and raised quietly: publishing the same values does not echo', () => {
  const e = env();
  assert.strictEqual(e.platform.receive({ type: 'playbackPrefs', prefs: { volume: 0.3, rate: 2, timeMode: 2, junk: 1 } }), true);
  assert.deepStrictEqual(e.events, [{ type: 'sharedPrefs', prefs: { volume: 0.3, rate: 2, timeMode: 2 } }]);
  assert.deepStrictEqual(e.getState(), { volume: 0.3, rate: 2, timeMode: 2 });
  assert.strictEqual(e.platform.publishPrefs({ volume: 0.3, rate: 2 }), false);
  assert.strictEqual(e.platform.publishPrefs({ rate: 1 }), true);
  assert.deepStrictEqual(e.posted, [{ type: 'playbackPrefs', volume: 0.3, rate: 1, timeMode: 2, stepSize: null }]);
  assert.strictEqual(e.platform.receive({ type: 'playbackPrefs', prefs: { volume: 9 } }), true, 'nothing valid: handled');
  assert.strictEqual(e.events.length, 1);
});

test('live prefs are normalised and raised; an empty message raises nothing; other messages are not lifecycle', () => {
  const e = env();
  e.platform.receive({ type: 'prefs', prefs: { jump: { arrow: 10 }, stepButtons: 'odd', transcode: 'always', transcodeMaxBitrate: 'x', transcodeResolution: '720' } });
  e.platform.receive({ type: 'prefs', prefs: { stepButtons: 'jump' } });
  e.platform.receive({ type: 'prefs', prefs: {} });
  assert.deepStrictEqual(e.events, [
    { type: 'livePrefs', prefs: { jump: { arrow: 10 }, stepButtons: 'frame', transcode: 'always', transcodeMaxBitrate: 0, transcodeResolution: 720 } },
    { type: 'livePrefs', prefs: { stepButtons: 'jump' } },
  ]);
  for (const type of ['toast', 'capture', 'openVideo', 'other', 'constructor', '__proto__', 'toString']) {
    assert.strictEqual(e.platform.receive({ type }), false, type);
  }
  assert.deepStrictEqual(e.posted, []);
});

test('the state store debounces 300 ms, keeps the newest snapshot and writes an unchanged one once', () => {
  const e = env();
  const st = e.platform.state;
  st.saveSoon({ t: 1 });
  st.saveSoon({ t: 2 });
  assert.deepStrictEqual([e.writes.length, e.live().length, e.live()[0].ms, st.pending], [0, 1, 300, true]);
  e.flush();
  assert.deepStrictEqual(e.writes, [{ t: 2 }]);
  st.saveSoon({ t: 2 });
  e.flush();
  assert.strictEqual(e.writes.length, 1);
  assert.strictEqual(st.saveNow({ t: 2 }), false);
  assert.strictEqual(st.saveNow({ t: 3 }), true);
  st.saveSoon({ t: 5 });
  assert.strictEqual(st.saveNow(), true, 'saveNow flushes the waiting snapshot');
  assert.deepStrictEqual([e.live().length, st.saveNow()], [0, false]);
  assert.deepStrictEqual(st.load(), { t: 5 });
});

test('a waiting save keeps the session field written meanwhile (WebviewStateStorage)', () => {
  const e = env();
  e.platform.state.saveSoon({ t: 1 });
  e.setState({ ...(e.getState() || {}), session: { 'vpe.session.prefs': { rate: 2 } } });
  e.flush();
  assert.deepStrictEqual(e.getState(), { t: 1, session: { 'vpe.session.prefs': { rate: 2 } } });
});

test('without webview storage the state lives in memory; a throwing state saves nothing and throws nothing', () => {
  const e = env({ noStorage: true });
  e.platform.publishPrefs({ volume: 0.2 });
  assert.strictEqual(e.platform.state.load().volume, 0.2);
  const broken = env({ storage: { getState() { throw new Error('x'); }, setState() { throw new Error('x'); } } }).platform;
  assert.deepStrictEqual(broken.state.load(), {});
  assert.doesNotThrow(() => { broken.state.saveNow({ t: 1 }); broken.publishPrefs({ rate: 2 }); });
});

// ---- frame links ----

test('frame links: #t= (s, m:ss, h:mm:ss) and #frame= (1-based) fragments, and the host goto', () => {
  const linkOf = (goto, fragment) => env({ platform: { goto, fragment } }).platform.launch.link;
  assert.deepStrictEqual(linkOf(null, '#t=12.5'), { kind: 'time', seconds: 12.5 });
  assert.deepStrictEqual(linkOf(null, 't=1:30'), { kind: 'time', seconds: 90 });
  assert.deepStrictEqual(linkOf(null, '#t=1:02:03.5'), { kind: 'time', seconds: 3723.5 });
  assert.deepStrictEqual(linkOf(null, '#t=42s'), { kind: 'time', seconds: 42 });
  assert.deepStrictEqual(linkOf(null, '#frame=10'), { kind: 'frame', frame: 9 });
  assert.deepStrictEqual(linkOf(null, '#x=1&frame=3'), { kind: 'frame', frame: 2 });
  assert.deepStrictEqual(linkOf(null, '#t=1%3A05'), { kind: 'time', seconds: 65 });
  for (const bad of ['', null, undefined, '#', '#t=', '#t=abc', '#t=-1', '#frame=0', '#frame=1.5', '#frame=-2', '#t=1:99']) {
    assert.strictEqual(linkOf(null, bad), null, String(bad));
  }
  assert.deepStrictEqual(linkOf({ t: 2.5 }, '#frame=2'), { kind: 'time', seconds: 2.5 });
  assert.strictEqual(linkOf({ frame: 0 }, '#nonsense'), null, 'an unusable goto falls back to the fragment');
  assert.deepStrictEqual(linkOf({ frame: 0 }, '#frame=2'), { kind: 'frame', frame: 1 });
  assert.deepStrictEqual(linkOf({ mode: 'grid' }, '#frame=2'), { kind: 'layout', mode: 'grid' },
    'a layout-only goto opens on its layout, not on the fragment');
});

test('a live goto raises the link (0-based) or the layout; an unusable one raises nothing', () => {
  const e = env();
  for (const m of [{ mode: 'spotlight', frame: 3 }, { t: 2.5 }, { mode: 'grid' }, { frame: 'x' }]) {
    assert.strictEqual(e.platform.receive({ type: 'goto', ...m }), true);
  }
  assert.deepStrictEqual(e.events.map((x) => x.link), [
    { kind: 'frame', frame: 2, mode: 'spotlight' }, { kind: 'time', seconds: 2.5 }, { kind: 'layout', mode: 'grid' },
  ]);
});

// ---- folder rail handoff ----

test('a handoff before the clip is ready waits; the newest one is delivered once, then answered', () => {
  const e = env();
  e.platform.receive({ type: 'railHandoff', id: 1, onEnd: 'loop', rail: { a: 1 } });
  e.platform.receive({ type: 'railHandoff', id: 2, onEnd: 'next', rail: { b: 2 }, fromAutoNext: true });
  assert.deepStrictEqual([e.events, e.posted], [[], []]);
  const order = [];
  e.platform.subscribe((x) => order.push(['event', x.type, e.posted.length]));
  e.platform.folder.clipReady({ duration: 10.5, width: 1920, height: 1080, codec: 'h264' });
  assert.deepStrictEqual(e.events, [{ type: 'folderHandoff', carry: { onEnd: 'next', rail: { b: 2 } }, fromAutoNext: true }]);
  assert.deepStrictEqual(e.posted, [
    { type: 'rail', op: 'self', duration: 10.5, width: 1920, height: 1080, codec: 'h264' },
    { type: 'railAdopted', id: 2, ok: true },
  ]);
  assert.deepStrictEqual(order, [['event', 'folderHandoff', 1]], 'listeners run before the host may close the source tab');
  e.platform.receive({ type: 'railHandoff', id: 'h3', rail: { c: 3 } });
  assert.deepStrictEqual(e.events[1], { type: 'folderHandoff', carry: { onEnd: null, rail: { c: 3 } }, fromAutoNext: false });
  assert.deepStrictEqual(e.posted[2], { type: 'railAdopted', id: 'h3', ok: true }, 'a ready clip answers at once; the token is kept');
  e.platform.folder.clipReady();
  assert.strictEqual(e.posted.length, 3, 'no facts, no rail seed');
});

test('railHandoffCancel drops only the matching waiting handoff; a handoff without a token is dropped', () => {
  const e = env();
  e.platform.receive({ type: 'railHandoff', id: 5 });
  e.platform.receive({ type: 'railHandoffCancel', id: 4 });
  e.platform.receive({ type: 'railHandoff' });
  e.platform.receive({ type: 'railHandoff', id: { token: 1 } });
  e.platform.receive({ type: 'railHandoffCancel', id: 5 });
  e.platform.folder.clipReady();
  assert.deepStrictEqual([e.events, e.posted], [[], []]);
});

// ---- the view's host messages: visibility, fullscreen confirm, notice dismissals, open status and errors, subtitles ----

test("the view's host messages become typed events; a malformed one is the platform's and raises nothing", () => {
  const e = env();
  const take = (m) => { const mine = e.platform.receive(m); const got = e.events.splice(0); return [mine, got]; };
  assert.deepStrictEqual(take({ type: 'setVisible', visible: false, active: false }), [true, [{ type: 'visibility', visible: false, active: false }]]);
  assert.deepStrictEqual(take({ type: 'setVisible', visible: true }), [true, [{ type: 'visibility', visible: true, active: true }]]);
  assert.deepStrictEqual(take({ type: 'fullscreenConfirm', pending: true }), [true, [{ type: 'fullscreenConfirm', pending: true }]]);
  assert.deepStrictEqual(take({ type: 'hideReducedResNotice' }), [true, [{ type: 'noticeDismissed', kind: 'reducedRes' }]]);
  assert.deepStrictEqual(take({ type: 'hideSlowPlaybackNotice' }), [true, [{ type: 'noticeDismissed', kind: 'slowPlayback' }]]);
  assert.deepStrictEqual(take({ type: 'status', text: 'Opening' }), [true, [{ type: 'openStatus', text: 'Opening' }]]);
  assert.deepStrictEqual(take({ type: 'error', message: 'No', hint: 'h', action: 'setupFfmpeg' }),
    [true, [{ type: 'openError', message: 'No', hint: 'h', action: { id: 'setupFfmpeg', label: null } }]]);
  assert.deepStrictEqual(take({ type: 'error', message: 'No', action: { id: 'go', label: 'Go' } }),
    [true, [{ type: 'openError', message: 'No', hint: '', action: { id: 'go', label: 'Go' } }]]);
  const srt = new Uint8Array([49]);
  assert.deepStrictEqual(take({ type: 'subs', clipId: 'a', tracks: [{ name: 'a.srt', data: srt, lang: 'en' }, { name: 1 }], select: true }), [true, [{
    type: 'subtitleFiles', clipId: 'a', origin: 'loaded',
    files: [{ id: undefined, name: 'a.srt', data: srt, lang: 'en', flags: [], exact: false, auto: true, title: undefined, stream: false }],
  }]]);
  for (const m of [
    { type: 'setVisible' }, { type: 'setVisible', visible: 'no' }, { type: 'fullscreenConfirm' }, { type: 'fullscreenConfirm', pending: 1 },
    { type: 'status' }, { type: 'status', text: 5 }, { type: 'error' }, { type: 'error', message: { text: 'x' } },
    { type: 'subs' }, { type: 'subs', files: 'x' }, { type: 'subs', files: { length: 1, 0: { name: 'a', data: '' } } },
    { type: 'exportGrab', id: NaN, frame: 1 }, { type: 'exportGrab', id: 1, frame: Infinity }, { type: 'goto', frame: 'x' },
    { type: 'railHandoff', id: NaN }, { type: 'railHandoff', id: '' }, { type: 'rail' }, { type: 'rail', op: 'constructor' },
  ]) assert.deepStrictEqual(take(m), [true, []], JSON.stringify(m));
  const inherited = Object.create({ visible: false, pending: true, text: 'proto' });
  for (const type of ['setVisible', 'fullscreenConfirm', 'status']) {
    assert.deepStrictEqual(take(Object.assign(Object.create(inherited), { type })), [true, []], `${type}: inherited fields are not the message's`);
  }
  assert.deepStrictEqual(take({ type: 'abQuery', then: 'constructor' }), [true, [{ type: 'abQuery', then: 'exportRange' }]]);
  assert.deepStrictEqual(e.posted, []);
});

test('rail: the folder port hears the listing, asks through its requests, and goes quiet on dispose', () => {
  const e = env();
  const heard = [];
  const stop = e.platform.folder.subscribe((x) => heard.push(x));
  assert.strictEqual(e.platform.receive({ type: 'rail', op: 'pos', index: 2, count: 5 }), true);
  e.platform.receive({ type: 'rail', op: 'layout', layout: 'overlay' });
  assert.deepStrictEqual(heard, [{ type: 'pos', index: 2, count: 5 }, { type: 'layout', layout: 'overlay' }]);
  assert.deepStrictEqual(e.events, [], 'rail events go to the folder port only');
  e.platform.folder.requests.browse(3, 'dir:1');
  e.platform.folder.requests.neighbour(1, true, { open: true, width: 200, filter: '', onEnd: 'next' });
  assert.deepStrictEqual(e.posted, [
    { type: 'rail', op: 'browse', gen: 3, id: 'dir:1' },
    { type: 'neighbour', d: 1, auto: true, rail: { open: true, width: 200, filter: '', onEnd: 'next' } },
  ]);
  stop();
  e.platform.receive({ type: 'rail', op: 'show', open: true });
  assert.strictEqual(heard.length, 2, 'unsubscribed');
  const again = [];
  e.platform.folder.subscribe((x) => again.push(x));
  e.platform.dispose();
  e.platform.receive({ type: 'rail', op: 'show', open: true });
  e.platform.folder.requests.browse(1, 'x');
  assert.deepStrictEqual([again, e.posted.length], [[], 2], 'after dispose: nothing heard, nothing posted');
  assert.strictEqual(typeof e.platform.folder.subscribe(() => {}), 'function', 'a late subscribe is a no-op');
});

// ---- tile size, pauseForTest, hiding and pagehide ----

test('tileSize waits 150 ms fast / 300 ms normal, reads the size when it fires and skips the same or an empty one', () => {
  const e = env();
  let size = { w: 100, h: 50 };
  e.platform.reportTileSize(() => size, false);
  e.platform.reportTileSize(() => size, false);
  assert.deepStrictEqual(e.live().map((t) => t.ms), [300], 'a newer request replaces the waiting one');
  size = { w: 800, h: 450 };
  e.flush();
  assert.deepStrictEqual(e.posted, [{ type: 'tileSize', tile: { w: 800, h: 450 } }]);
  e.platform.reportTileSize(() => ({ w: 800, h: 450 }), true);
  assert.strictEqual(e.live()[0].ms, 150);
  e.flush();
  e.platform.reportTileSize(() => ({ w: 0, h: 450 }), true);
  e.platform.reportTileSize(() => null, true);
  e.flush();
  assert.strictEqual(e.posted.length, 1);
});

test('pauseForTest and hiding are raised; showing again is not', () => {
  const e = env();
  assert.strictEqual(e.platform.receive({ type: 'pauseForTest' }), true);
  e.doc.visibilityState = 'hidden';
  e.doc.fire('visibilitychange');
  e.doc.visibilityState = 'visible';
  e.doc.fire('visibilitychange');
  assert.deepStrictEqual(e.events, [{ type: 'pauseForTest' }, { type: 'hidden' }]);
});

test('pagehide is raised once; dispose gives back its listeners, cancels the waiting work and silences it', () => {
  const e = env();
  e.platform.reportTileSize(() => ({ w: 1, h: 1 }), false);
  e.platform.state.saveSoon({ t: 1 });
  assert.deepStrictEqual([e.win.listenerCount('pagehide'), e.doc.listenerCount('visibilitychange')], [1, 1]);
  e.win.fire('pagehide');
  e.win.fire('pagehide');
  assert.deepStrictEqual(e.events, [{ type: 'pageHide' }]);
  e.platform.state.saveNow();
  e.platform.dispose();
  assert.deepStrictEqual(e.writes, [{ t: 1 }], 'the owner flushed before disposing');
  assert.deepStrictEqual([e.live().length, e.win.listenerCount('pagehide'), e.doc.listenerCount('visibilitychange')], [0, 0, 0]);
  e.platform.ready();
  e.platform.reportTileSize(() => ({ w: 2, h: 2 }), true);
  e.platform.state.saveSoon({ t: 2 });
  assert.deepStrictEqual([e.platform.publishPrefs({ rate: 2 }), e.platform.receive({ type: 'goto', frame: 3 })], [false, false]);
  e.platform.folder.clipReady({ duration: 1, width: 1, height: 1, codec: '' });
  assert.deepStrictEqual([e.posted, e.live().length, e.events.length, e.writes.length], [[], 0, 1, 1]);
  assert.doesNotThrow(() => e.platform.dispose());
});

test('prefs validators keep the wire ranges', () => {
  assert.deepStrictEqual(sharedPrefsOf({ volume: 0.333, rate: 0, subSize: 49, subBg: 'glow', timeMode: '1', muted: 'no' }), { volume: 0.33 });
  assert.deepStrictEqual(sharedPrefsOf(null), {});
  const e = env();
  e.platform.receive({ type: 'prefs', prefs: { autoplay: 'yes', jump: 'far' } });
  assert.deepStrictEqual(e.events, [], 'nothing valid, nothing raised');
});

test('a waiting save keeps the Svelte player\'s own field (ui) written meanwhile', () => {
  const e = env();
  e.platform.state.saveSoon({ t: 1 });
  e.platform.state.merge({ ui: { barMode: 'float' } });
  e.flush();
  assert.deepStrictEqual(e.getState(), { t: 1, ui: { barMode: 'float' } });
  e.platform.state.saveNow({ t: 2 });
  assert.deepStrictEqual(e.getState(), { t: 2, ui: { barMode: 'float' } });
});

finish(`page_platform_test: ${count} tests passed in ${Date.now() - T0} ms`);
