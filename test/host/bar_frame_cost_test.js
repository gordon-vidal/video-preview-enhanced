'use strict';
// The bar's share of a steady playback frame: how many DOM writes land in #bar per decoder frame, single and in
// Compare. The bar is drawn on every frame; a write it does not need costs style and layout work in the webview.
// `BAR_COST=1` prints the counts and the time per frame.
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('bar frame cost: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');

/** Writes per steady frame, at most (74 and 77 before the bar was a component). */
const BUDGET = { single: 4, compare: 5 };

function viewer(t, tiles) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  win.Event = dom.FakeEvent;
  // A browser finds an id at once; the fake walks the page, and slows as Preact adds its fields to the nodes it draws.
  const walk = doc.getElementById.bind(doc);
  const ids = new Map();
  doc.getElementById = (id) => {
    const hit = ids.get(id);
    if (hit && hit.isConnected && hit.getAttribute('id') === id) return hit;
    const el = walk(id);
    if (el) ids.set(id, el);
    return el;
  };
  setRect($('stage'), { width: 680, height: 370 });
  setRect($('seek'), { left: 8, top: 640, width: 1000, height: 18 });
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node,
    innerWidth: win.innerWidth, innerHeight: win.innerHeight,
    matchMedia: win.matchMedia.bind(win),
    requestAnimationFrame: win.requestAnimationFrame.bind(win),
    cancelAnimationFrame: win.cancelAnimationFrame.bind(win),
  };
  const previous = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  let ui;
  t.after(() => {
    try { ui?.dispose(); } finally {
      for (const name of Object.keys(globals)) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  });
  Object.assign(globalThis, globals);
  const engine = { ...createFakeEngine(), draw() {}, thumbnail() {} };
  const host = createFakeHost({ clips: engine.clips });
  const session = createPageSession({ host, engine, win });
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: widgets(),
    stateApi: require('../../media/player-state'), session, plan: session, platform: createFakePlatform(),
    initial: { tiles, layout: 'grid' }, prefs: { muted: false }, tickMs: 0,
  });
  host.connect((m) => routeHostMessage(m, { platform: ui.parts.platform, session, view: ui }));
  ui.render();
  return { ...dom, ui };
}

/** Counts every write to a node under `root` while `fn` runs. */
function countWrites(root, fn) {
  let n = 0;
  const inside = (node) => root.contains(node);
  const E = Element.prototype;
  const N = Node.prototype;
  const saved = {
    setAttribute: E.setAttribute, removeAttribute: E.removeAttribute, value: Object.getOwnPropertyDescriptor(E, 'value'),
    textContent: Object.getOwnPropertyDescriptor(N, 'textContent'), appendChild: N.appendChild, insertBefore: N.insertBefore,
    removeChild: N.removeChild,
  };
  E.setAttribute = function (k, v) { if (inside(this)) n++; return saved.setAttribute.call(this, k, v); };
  E.removeAttribute = function (k) { if (inside(this)) n++; return saved.removeAttribute.call(this, k); };
  Object.defineProperty(E, 'value', { configurable: true, get: saved.value.get, set(v) { if (inside(this)) n++; saved.value.set.call(this, v); } });
  Object.defineProperty(N, 'textContent', { configurable: true, get: saved.textContent.get, set(v) { if (inside(this)) n++; saved.textContent.set.call(this, v); } });
  for (const k of ['appendChild', 'insertBefore', 'removeChild']) N[k] = function (...a) { if (inside(this)) n++; return saved[k].apply(this, a); };
  const undo = [];
  const walk = (node) => {
    if (node.nodeType === 3) {
      let data = node.data;
      Object.defineProperty(node, 'data', { configurable: true, get: () => data, set: (v) => { n++; data = v; } });
      undo.push(() => { delete node.data; node.data = data; });
      return;
    }
    if (node.nodeType !== 1) return;
    const style = node.style;
    node.style = new Proxy(style, { set: (o, k, v) => { n++; o[k] = v; return true; } });
    undo.push(() => { node.style = style; });
    for (const c of node.childNodes) walk(c);
  };
  walk(root);
  try { fn(); } finally {
    for (const u of undo.reverse()) u();
    Object.assign(E, { setAttribute: saved.setAttribute, removeAttribute: saved.removeAttribute });
    Object.defineProperty(E, 'value', saved.value);
    Object.defineProperty(N, 'textContent', saved.textContent);
    Object.assign(N, { appendChild: saved.appendChild, insertBefore: saved.insertBefore, removeChild: saved.removeChild });
  }
  return n;
}

function measure(t, tiles) {
  const v = viewer(t, tiles);
  v.$('play').click();
  let f = 10;
  for (let i = 0; i < 5; i++) v.ui.onDecoderFrame(f++);
  const FRAMES = 50;
  const writes = countWrites(v.$('bar'), () => { for (let i = 0; i < FRAMES; i++) v.ui.onDecoderFrame(f++); }) / FRAMES;
  const RUNS = 2000;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < RUNS; i++) v.ui.onDecoderFrame(10 + (i % 200));
  const us = Number(process.hrtime.bigint() - t0) / 1e3 / RUNS;
  if (process.env.BAR_COST) console.log(`bar cost ${tiles.length > 1 ? 'compare' : 'single'}: ${writes} writes/frame, ${us.toFixed(1)} µs/frame`);
  return writes;
}

test('a steady single-video frame writes no more to the bar than its budget', (t) => {
  const writes = measure(t, ['clip-0']);
  assert.ok(writes <= BUDGET.single, `${writes} writes per frame, budget ${BUDGET.single}`);
});

test('a steady Compare frame writes no more to the bar than its budget', (t) => {
  const writes = measure(t, ['clip-0', 'clip-1', 'clip-2']);
  assert.ok(writes <= BUDGET.compare, `${writes} writes per frame, budget ${BUDGET.compare}`);
});
