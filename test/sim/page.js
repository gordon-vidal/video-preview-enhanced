'use strict';
// The page simulator (docs/adr/0007-player-owned-playback.md): media/page/ (its workspace, WorkspaceModel) on the
// strict fake DOM, over the virtual clock (animation frames, timers, Date.now and performance.now) and FakeDecoderPort,
// with a stand-in for the Svelte player's components. Tests read only the boundary that survives the playback-core
// move: intent (workspace commits, view actions), realised state (the tab and loading marks) and the decoder edge
// (fake.edge).
const fs = require('fs');
const assert = require('assert');
const path = require('path');
const EngineAdapter = require('../../media/player-engine-adapter');
const U = require('../../media/dist/page-entry');
const { fakeSvelteUi } = require('../host/unified-page-fixture');
const { unifiedHtml } = require('../../src/unified-html');
const { createDom, Element: FakeElement, Node: FakeNode, FakeEvent, listenerCensus } = require('../host/fake-dom');
const { createVirtualClock, mulberry32 } = require('../lib/virtual-clock');
const { createFakeDecoderFactory } = require('./fake-decoder');

const WIDGETS = {
  VpeAbLoop: require('../../media/abloop'),
  VpePicture: require('../../media/picture'),
  VpeModes: require('../../media/modes'),
  VpePlayerUiInput: require('../../media/player-ui-input'),
  CompareGrid: require('../../media/compare-grid'),
  VpeWebviewUi: require('../../media/dist/webview-ui'),
  VpeSession: require('../../media/dist/session-core'),
  ...require('../lib/page-modules'),
};
const S = U.WorkspaceModel;
/** The Svelte controls with no key of their own (sliders, menus, tile buttons): the session commands they send. */
const CONTROLS = {
  setClock: (_t, clipId) => ({ type: 'setClock', clipId }),
  setSound: (_t, clipId) => ({ type: 'setSound', clipId }),
  layout: (_t, layout) => ({ type: 'setLayout', layout }),
  enlarge: (_t, clipId) => ({ type: 'toggleEnlarge', clipId }),
  volume: (_t, volume) => [{ type: 'setVolume', volume }, ...(volume === 0 ? [{ type: 'setMuted', muted: true }] : [])],
  rateSet: (_t, rate) => ({ type: 'setRate', rate }),
  setMarkAt: (_t, end, frame) => ({ type: 'setAbMark', end, frame }),
  move: (t, clipId, d) => ({ type: 'moveTile', from: t.tiles.indexOf(clipId), to: t.tiles.indexOf(clipId) + d }),
  unlockAudio: () => ({ type: 'unlockAudio' }),
  toggleMute: () => ({ type: 'toggleMute' }),
  zoomAt: (t, zoom) => ({ type: 'zoomBy', factor: zoom / (t.zoom || 1) }),
  setOffset: (t, clipId, o) => ({ type: 'setOffset', clipId, offset: typeof o === 'number'
    ? { unit: S.getOffset(t, clipId).unit, value: o } : { unit: o.unit, value: o.v } }),
};
const EPOCH = Date.UTC(2026, 10, 28);
const TRACE_MAX = Number(process.env.VPE_SIM_TRACE) || 200; // events kept for a failure's dump
const OUT = path.join(__dirname, '..', 'out');

/**
 * Boots the page. `clips`: the config's clips (all of them tiles when `tiles` says so); `model(clip)`: the fake
 * decoder's model per clip; `seed`: the PRNG (latency jitter, vsync jitter, adversary).
 * @param {{ clips: any[], tiles?: string[], cfg?: any, model?: (clip: any) => any, seed?: number,
 *   vsync?: { vsyncMs?: number, jitterMs?: number, dropRate?: number }, prefs?: any, realFrames?: boolean,
 *   bootEnv?: (env: any) => any, hash?: string, state?: any, folder?: boolean }} o `bootEnv`: changes what each boot gets (a spy, a failure);
 *   `hash`: the page URL's fragment; `state`: the webview state it boots with.
 */
function createPage(o) {
  const seed = o.seed === undefined ? 1 : o.seed;
  const rng = mulberry32(seed);
  const clock = createVirtualClock(0, { ...(o.vsync || {}), rng: mulberry32(seed ^ 0x9e3779b9) });
  const trace = [];
  /** One order for intents and decoder events (seq), so checks can tell which came first within a frame. */
  let seq = 0;
  const push = (e) => {
    trace.push({ t: Math.round(clock.now() * 10) / 10, seq: e.seq || ++seq, ...e });
    if (trace.length > TRACE_MAX) trace.shift();
  };
  /** The tab when a decoder event happens (set once the controller exists). */
  let tabAt = () => null;
  const factory = createFakeDecoderFactory({ clock, rng, model: o.model, onEvent: (e) => {
    e.seq = ++seq;
    e.tab = tabAt();
    push({ k: 'edge', ...e });
  } });
  const cfg = { page: 7, boot: 1, clips: o.clips, ...(o.tiles ? { tiles: o.tiles } : {}), ...(o.cfg || {}) };
  const html = unifiedHtml({
    cspSource: 'vsc-src:', uri: (...p) => `vsc:/media/${p.join('/')}`, base: 'vsc:/build', loader: 'libav-vpe.js',
    nonce: 'N', cfg, entryScript: 'dist/page-entry.js',
  });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  dom.setRect(dom.doc.documentElement, { width: 1024, height: 768 });
  dom.setRect(dom.$('vpe-svelte'), { width: 680, height: 370 });
  const win = dom.win;
  win.location = { origin: 'vscode-webview://test', hash: o.hash || '' };
  const intervals = new Map();
  const perf = { now: () => clock.now() };
  Object.assign(win, {
    Event: FakeEvent,
    requestAnimationFrame: (fn) => clock.requestFrame(fn),
    cancelAnimationFrame: (id) => clock.cancelFrame(id),
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: (id) => clock.clearTimeout(id),
    setInterval: (fn, ms) => {
      const key = {};
      const again = () => { intervals.set(key, clock.setTimeout(() => { again(); fn(); }, Math.max(1, ms))); };
      again();
      return key;
    },
    clearInterval: (key) => { if (intervals.has(key)) { clock.clearTimeout(intervals.get(key)); intervals.delete(key); } },
    performance: perf,
  });
  const posted = [];
  let state = o.state;
  const vscode = { postMessage: (m) => posted.push(m), getState: () => state, setState: (s) => { state = s; } };
  /** Timers set through the bare global setTimeout (widgets such as the media/ui/toast.ts toasts). */
  const globalTimers = new Map();
  /** Every listener before the page boots: what its dispose must give back. */
  const baseline = listenerCensus(dom);
  const restore = installGlobals(dom, clock, win, perf, globalTimers);
  const boot = () => U.boot((o.bootEnv || ((env) => env))({
    doc: dom.doc, win, vscode, createPlayer: o.realFrames ? undefined : factory,
    widgets: { VpeSvelteUi: fakeSvelteUi(), ...WIDGETS },
    engineApi: EngineAdapter,
  }));
  /** Every toast the page raised, in order, across reboots. */
  const toasts = [];
  let offToasts = () => {};
  const watchToasts = (a) => {
    offToasts();
    let lastId = null;
    offToasts = a.playerSession.chrome.subscribe((c) => {
      if (c.toast && c.toast.id !== lastId) { lastId = c.toast.id; toasts.push(c.toast.text); }
    });
  };
  let app;
  try { app = boot(); watchToasts(app); } catch (e) { restore(); throw e; }
  let ui = app.ui;
  const tab = () => S.getTab(ui.getState());
  tabAt = () => { const t = tab(); return { frame: t.frame, playing: t.playing }; };
  const send = (m) => { push({ k: 'host', type: m.type }); win.fire('message', { data: { page: 7, boot: 1, ...m } }); };
  const page = {
    S, dom, doc: dom.doc, clock, rng, posted, trace, factory, seed, toasts,
    get app() { return app; },
    get ui() { return ui; },
    tab, send,
    /** Listeners now that were not there before the page booted (after dispose: a leak), and gone ones. */
    listenerDiff() {
      const now = listenerCensus(dom);
      return Object.keys({ ...baseline, ...now }).filter((k) => (baseline[k] || 0) !== (now[k] || 0))
        .map((k) => `${k}: ${baseline[k] || 0} -> ${now[k] || 0}`);
    },
    /** The page boots again on the same document, as after dispose: the start and end path production uses. */
    reboot() {
      offToasts();
      app.dispose();
      app = boot();
      watchToasts(app);
      ui = app.ui;
      return page;
    },
    /** The live decoder of a clip (the newest one after a restart). */
    player: (id) => app.players.get(id || tab().tiles[0]) || null,
    clockId: () => { const t = tab(); return t.clockId && t.tiles.includes(t.clockId) ? t.clockId : t.tiles[0]; },
    /** What the bar shows: the session's frame and the loading rings (ui/src/lib/stageKind.ts: a previewed tile has none). */
    bar() {
      const t = app.playerSession.transport.peek();
      return { frame: t.frame, seeking: t.loading.length > 0, loading: t.loading.filter((id) => !t.previewed.includes(id)).length };
    },
    /** A UI action by name (the keys', buttons' and menus' table), traced as intent. */
    act(name, ...args) {
      push({ k: 'intent', act: name, args });
      const control = CONTROLS[name];
      if (!control) return ui.dispatch(name, ...args);
      if (name === 'setMarkAt') return ui.bridge.setMarkAt(args[0], args[1]);
      ui.bridge.run([].concat(control(tab(), ...args) || []));
      return undefined;
    },
    /** A committed player-state transition (offset, clock tile ...), as the controller's own commits do. */
    commit(fn, label) {
      push({ k: 'intent', act: label || 'commit' });
      ui.setState(fn(ui.getState()));
    },
    wheel(delta) {
      push({ k: 'intent', act: 'wheel', delta });
      ui.bridge.run([{ type: 'step', frames: delta > 0 ? 1 : -1 }]);
    },
    advance(ms) { clock.advance(ms); },
    frames(n) { clock.advance(n * (1000 / 60)); },
    /** The loop asks for no animation frame: the page rests. */
    rested: () => clock.pendingFrames() === 0,
    /** Advances until the page rests (paused and settled), failing with the trace after maxMs. */
    settle(maxMs = 5000) {
      return clock.runUntil(() => page.rested() && !tab().playing, maxMs, { context: () => page.traceText() });
    },
    runUntil(pred, maxMs, label = '') {
      return clock.runUntil(pred, maxMs, { context: () => `${label}\n${page.traceText()}` });
    },
    open() {
      send({ type: 'open' });
      page.runUntil(() => o.clips.slice(0, (o.tiles || [o.clips[0].id]).length).every((c) => {
        const p = app.players.get(c.id);
        return p && p.firstShown;
      }), 2000, 'open');
      return page;
    },
    snapshot() {
      const t = tab();
      return {
        frame: t.frame, playing: t.playing, clock: page.clockId(),
        tiles: t.tiles.map((id) => {
          const p = app.players.get(id);
          if (!p) return [id];
          const facts = p.portFacts();
          return [id, p.currentFrame(), p.isPlaying(), facts.pendingSeek, !facts.busy];
        }),
      };
    },
    traceText(n = 40) { return trace.slice(-n).map((e) => JSON.stringify(e)).join('\n'); },
    /** Writes the last trace events to test/out/sim-<name>-<seed>.jsonl; returns the path. */
    dump(name) {
      fs.mkdirSync(OUT, { recursive: true });
      const file = path.join(OUT, `sim-${name.replace(/[^\w-]+/g, '_')}-${seed}.jsonl`);
      fs.writeFileSync(file, `${trace.map((e) => JSON.stringify(e)).join('\n')}\n`);
      return file;
    },
    /** What is still pending on the clock (after dispose: a leak), and how many came from the bare global setTimeout. */
    leaks: () => ({ timers: clock.pending(), frames: clock.pendingFrames(), global: [...globalTimers.values()] }),
    /** The newest seq: intents and decoder events after this one come later. */
    seq: () => seq,
    /** A fresh seq for something that happens now (a user intent the walk notes). */
    nextSeq: () => ++seq,
    disposed: false,
    dispose() {
      if (page.disposed) return;
      page.disposed = true;
      offToasts();
      try { app.dispose(); } finally { restore(); }
    },
  };
  // Realised-state diffs go into the trace on every animation frame (what a failure replays).
  let last = '';
  const watchers = [];
  /** fn() after every animation frame: invariants that hold on every frame. */
  page.onFrame = (fn) => { watchers.push(fn); };
  const watch = () => {
    if (page.disposed) return;
    const s = JSON.stringify(page.snapshot());
    if (s !== last) { last = s; push({ k: 'state', ...JSON.parse(s) }); }
    for (const fn of watchers) fn();
  };
  const origRaf = win.requestAnimationFrame;
  win.requestAnimationFrame = (fn) => origRaf((now) => { fn(now); watch(); });
  return page;
}

/** The repo file that set a timer: the first stack frame outside this harness and the clock. */
function ownerOf(stack) {
  for (const line of String(stack).split(/\r?\n/).slice(1)) {
    // "at fn (C:\a b\x.js:1:2)" or "at C:\a b\x.js:1:2": the whole location, spaces included.
    const where = line.trim().replace(/^at\s+/, '');
    const m = /\((.+):\d+:\d+\)$/.exec(where) || /^([^()]+):\d+:\d+$/.exec(where);
    if (!m) continue;
    const file = path.relative(path.join(__dirname, '..', '..'), m[1]).split(path.sep).join('/');
    if (file !== 'test/sim/page.js' && file !== 'test/lib/virtual-clock.js') return file;
  }
  return '?';
}

/** The browser globals the widgets read directly, on the virtual clock; returns the undo. */
function installGlobals(dom, clock, win, perf, globalTimers) {
  const G = {
    document: dom.doc, window: win, innerWidth: win.innerWidth, innerHeight: win.innerHeight,
    matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn) => win.requestAnimationFrame(fn), cancelAnimationFrame: (id) => win.cancelAnimationFrame(id),
    Element: FakeElement, HTMLElement: FakeElement, Node: FakeNode, performance: perf,
    setTimeout: (fn, ms) => {
      const id = clock.setTimeout(() => { globalTimers.delete(id); fn(); }, ms);
      globalTimers.set(id, ownerOf(new Error().stack));
      return id;
    },
    clearTimeout: (id) => { globalTimers.delete(id); clock.clearTimeout(id); },
  };
  const saved = Object.fromEntries(Object.keys(G).map((k) => [k, Object.getOwnPropertyDescriptor(global, k)]));
  for (const [k, v] of Object.entries(G)) Object.defineProperty(global, k, { value: v, configurable: true, writable: true });
  const realNow = Date.now;
  Date.now = () => EPOCH + Math.floor(clock.now());
  return () => {
    Date.now = realNow;
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(global, k, d); else delete global[k]; }
  };
}

/** Runs fn(page) and always disposes; on failure the trace goes to test/out and its path into the message. */
function withPage(name, o, fn) {
  const page = createPage(o);
  try {
    fn(page);
    // The page reaches a decoder's transport through its Want alone (media/playback/decoder-port.ts Decoder).
    const direct = page.factory.made.flatMap((p) => p.direct.map((op) => `${p.clip.id}.${op}`));
    assert.deepStrictEqual(direct, [], 'moves asked of a decoder outside its Want');
  } catch (e) {
    let file = '';
    try { file = page.dump(name); } catch { /* no test/out */ }
    e.message = `${name} (seed ${page.seed}): ${e.message}${file ? `\n  trace: ${path.relative(process.cwd(), file)}` : ''}`;
    throw e;
  } finally { page.dispose(); }
}

module.exports = { createPage, withPage, ownerOf, S };
