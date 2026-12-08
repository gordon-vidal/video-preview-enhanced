'use strict';

const EngineAdapter = require('../../media/player-engine-adapter');
const U = require('../../media/dist/page-entry');
const { unifiedHtml } = require('../../src/unified-html');
const { createDom, Element: FakeElement, Node: FakeNode } = require('./fake-dom');

const widgets = () => ({
  VpeAbLoop: require('../../media/abloop'),
  VpeRangeDrag: require('../../media/range-drag'),
  VpeAutoplay: require('../../media/autoplay'),
  VpeTime: require('../../media/timefmt'),
  VpePicture: require('../../media/picture'),
  VpeModes: require('../../media/modes'),
  VpePlayerUiInput: require('../../media/player-ui-input'),
  CompareGrid: require('../../media/compare-grid'),
  VpeWebviewUi: require('../../media/dist/webview-ui'),
  VpeSession: require('../../media/dist/session-core'),
  ...require('../lib/page-modules'),
});

/**
 * A VpeSvelteUi that mounts nothing: the page's own view (media/page/SveltePageView.ts) runs as in production, without
 * the Svelte component tree (ui/ has its own tests and the twin runs it for real). `mounts` keeps each mount's options and context.
 */
function fakeSvelteUi() {
  const mounts = [];
  return {
    mounts,
    createSvelteMount: (options) => (ctx) => { mounts.push({ options, ctx }); return { dispose() {} }; },
    ownsPlayerKey: () => false,
  };
}

/** Run fn with the browser globals the widgets read directly. */
const withGlobals = (dom, fn) => {
  const GLOBALS = {
    document: dom.doc, window: dom.win, innerWidth: dom.win.innerWidth, innerHeight: dom.win.innerHeight,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {}, Element: FakeElement, HTMLElement: FakeElement, Node: FakeNode,
  };
  const saved = Object.fromEntries(Object.keys(GLOBALS).map((k) => [k, Object.getOwnPropertyDescriptor(global, k)]));
  Object.assign(global, GLOBALS);
  const restore = () => {
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(global, k, d); else delete global[k]; }
  };
  return settle(fn, restore);
};
/** fn(), then `after` once it is done: at once, or when the promise it returned settles (testAsync). */
function settle(fn, after) {
  let r;
  try { r = fn(); } catch (e) { after(); throw e; }
  if (r && typeof r.then === 'function') return r.finally(after);
  after();
  return r;
}
/** A stub decoder: records what reaches it. `ready`: its file is open already (the overlay need not wait). */
function stubPlayer(clip, host, hooks) {
  const p = {
    clip, hooks, calls: [], disposed: false, playing: false, frame: 0, ready: true,
    // What the page routes to the decoder's host object (media/platform VsCodeEngineHost.receive).
    engineHost: {
      receive: (m) => p.calls.push(m.type === 'block' ? ['block', m.pos, m.data, m.error] : m.type === 'nd' ? ['nd', m.m] : [m.type, m]),
      dispose() {},
    },
    onExactFrame: (m) => p.calls.push(['exactFrame', m]),
    onStream: (m) => p.calls.push(['stream', m]),
    seekFrame: (f) => { p.frame = f; p.calls.push(['seek', f]); },
    setRate: (r) => p.calls.push(['rate', r]),
    setLoop: (l) => p.calls.push(['loop', l]),
    play: () => { p.playing = true; p.calls.push(['play']); },
    pause: () => { p.playing = false; p.calls.push(['pause']); },
    isPlaying: () => p.playing,
    currentFrame: () => p.frame,
    dispose: () => { p.disposed = true; },
  };
  return p;
}

const CLIPS = [
  { id: 'A', name: 'a.mp4', fps: 25, frames: 250, width: 1280, height: 720 },
  { id: 'B', name: 'b.mp4', fps: 25, frames: 250, width: 1280, height: 720 },
];

/**
 * Boot the page; `fn` gets the fixture and runs inside the browser globals. `hostSink(send)` returns a function that
 * gets every page -> host message (a real host: src/unified-session.js); it exists before boot, so it sees 'ready'.
 * `engineApi` replaces the production adapter module; `extraWidgets.VpeSvelteUi` replaces the stand-in Svelte player. `clock` is the page's injected Clock;
 * `noRaf` boots on a window without animation frames. `clipboard`: the window's navigator.clipboard (with ClipboardItem
 * and Blob), there from the start as in a webview. `beforeBoot(dom)` runs on the page before the boot.
 * `env`: more boot inputs (a `pixelReader` ...).
 */
function withPage(fn, {
  cfg = {}, createPlayer = stubPlayer, hostSink = null, engineApi = EngineAdapter, raf = false,
  defaultFactory = false, extraWidgets = {}, createEngine, platform = null, clock: pageClock = null, noRaf = false,
  clipboard = null, beforeBoot = null, env = {},
} = {}) {
  const page = 7;
  const fullCfg = { page, boot: 1, clips: [CLIPS[0]], ...cfg };
  const html = unifiedHtml({
    cspSource: 'vsc-src:', uri: (...p) => `vsc:/media/${p.join('/')}`, base: 'vsc:/build', loader: 'libav-vpe.js',
    nonce: 'N', cfg: fullCfg, entryScript: 'dist/page-entry.js',
  });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  dom.setRect(dom.doc.documentElement, { width: 1024, height: 768 });
  dom.setRect(dom.$('vpe-svelte'), { width: 680, height: 370 });
  if (createEngine) Object.assign(dom.win, { createEngine, VpePlatform: platform || require('../../media/dist/platform-core') });
  dom.win.location = { origin: 'vscode-webview://test', hash: '' };
  if (clipboard) {
    Object.assign(dom.win, { ClipboardItem: function ClipboardItem(o) { this.o = o; }, Blob: global.Blob });
    dom.win.navigator = { ...(dom.win.navigator || {}), clipboard };
  }
  // raf: animation frames run only when the test says (`frames(n, now)`); `rafQueue` shows what is waiting.
  const rafQueue = [];
  let clock = 1000;
  if (raf) dom.win.requestAnimationFrame = (cb) => { rafQueue.push(cb); return rafQueue.length; };
  if (noRaf) Object.assign(dom.win, { requestAnimationFrame: undefined, cancelAnimationFrame: undefined });
  const frames = (n = 1, step = 40) => {
    let ran = 0;
    for (; ran < n && rafQueue.length; ran++) { clock += step; rafQueue.shift()(clock); }
    return ran;
  };
  const posted = [];
  let state;
  /** The host sends one message to the page (window 'message', with this page's envelope). */
  const send = (m) => dom.win.fire('message', { data: { page, boot: 1, ...m } });
  const sink = hostSink ? hostSink(send) : null;
  const vscode = {
    postMessage: (m) => { posted.push(m); if (sink) sink(m); },
    getState: () => state, setState: (s) => { state = s; },
  };
  const made = [];
  if (beforeBoot) beforeBoot(dom);
  const factory = createPlayer && ((clip, host, hooks) => { const p = createPlayer(clip, host, hooks); made.push(p); return p; });
  return withGlobals(dom, () => {
    const app = U.boot({
      doc: dom.doc, win: dom.win, vscode, ...(defaultFactory ? {} : { createPlayer: factory }),
      widgets: { VpeSvelteUi: fakeSvelteUi(), ...widgets(), ...extraWidgets },
      engineApi, ...(pageClock ? { clock: pageClock } : {}), ...env,
    });
    return settle(() => fn({ ...dom, app, posted, send, made, vscode, frames, rafQueue }), () => app.dispose());
  });
}

module.exports = { withPage, withGlobals, widgets, stubPlayer, fakeSvelteUi, CLIPS };
