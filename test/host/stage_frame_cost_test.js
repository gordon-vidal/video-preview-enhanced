'use strict';
// The stage's share of a steady playback frame: how many DOM writes land in #stage (tiles, splitter, divider) per
// decoder frame, and how many pictures it draws, single and in each Compare layout. The stage is drawn on every frame;
// a write it does not need costs style and layout work in the webview. `STAGE_COST=1` prints the counts and the time.
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('stage frame cost: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');

/** Writes per steady frame, at most: each tile's frame number, nothing else. */
const BUDGET = { single: 0, grid: 3, spotlight: 3, split: 2 };

function viewer(t, tiles, layout) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  win.Event = dom.FakeEvent;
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
  const draws = { n: 0 };
  const engine = { ...createFakeEngine(), draw() { draws.n++; }, thumbnail() {} };
  const host = createFakeHost({ clips: engine.clips });
  const session = createPageSession({ host, engine, win });
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: widgets(),
    stateApi: require('../../media/player-state'), session, plan: session, platform: createFakePlatform(),
    initial: { tiles, layout }, prefs: { muted: false }, tickMs: 0,
  });
  host.connect((m) => routeHostMessage(m, { platform: ui.parts.platform, session, view: ui }));
  ui.render();
  return { ...dom, ui, draws };
}

/** Counts every write under `root` that changes something while `fn` runs (a browser skips the others). */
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
  E.setAttribute = function (k, v) { if (inside(this) && this.getAttribute(k) !== String(v)) n++; return saved.setAttribute.call(this, k, v); };
  E.removeAttribute = function (k) { if (inside(this) && this.hasAttribute(k)) n++; return saved.removeAttribute.call(this, k); };
  Object.defineProperty(E, 'value', { configurable: true, get: saved.value.get, set(v) { if (inside(this)) n++; saved.value.set.call(this, v); } });
  Object.defineProperty(N, 'textContent', { configurable: true, get: saved.textContent.get, set(v) { if (inside(this)) n++; saved.textContent.set.call(this, v); } });
  for (const k of ['appendChild', 'insertBefore', 'removeChild']) N[k] = function (...a) { if (inside(this)) n++; return saved[k].apply(this, a); };
  const undo = [];
  const walk = (node) => {
    if (node.nodeType === 3) {
      let data = node.data;
      Object.defineProperty(node, 'data', { configurable: true, get: () => data, set: (v) => { if (v !== data) n++; data = v; } });
      undo.push(() => { delete node.data; node.data = data; });
      return;
    }
    if (node.nodeType !== 1) return;
    const style = node.style;
    node.style = new Proxy(style, {
      get: (o, k) => (k === 'setProperty' ? (p, v) => { if (o.getPropertyValue(p) !== String(v)) n++; o.setProperty(p, v); } : o[k]),
      set: (o, k, v) => { if (o[k] !== v) n++; o[k] = v; return true; },
    });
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

function measure(t, name, tiles, layout) {
  const v = viewer(t, tiles, layout);
  v.$('play').click();
  let f = 10;
  for (let i = 0; i < 5; i++) v.ui.onDecoderFrame(f++);
  const FRAMES = 50;
  const drawn = v.draws.n;
  const writes = countWrites(v.$('stage'), () => { for (let i = 0; i < FRAMES; i++) v.ui.onDecoderFrame(f++); }) / FRAMES;
  const draws = (v.draws.n - drawn) / FRAMES;
  const RUNS = 2000;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < RUNS; i++) v.ui.onDecoderFrame(10 + (i % 200));
  const us = Number(process.hrtime.bigint() - t0) / 1e3 / RUNS;
  if (process.env.STAGE_COST) console.log(`stage cost ${name}: ${writes} writes/frame, ${draws} draws/frame, ${us.toFixed(1)} µs/frame`);
  return { writes, draws };
}

const CASES = {
  single: [['clip-0'], 'grid'],
  grid: [['clip-0', 'clip-1', 'clip-2'], 'grid'],
  spotlight: [['clip-0', 'clip-1', 'clip-2'], 'spotlight'],
  split: [['clip-0', 'clip-1'], 'split'],
};
for (const [name, [tiles, layout]] of Object.entries(CASES)) {
  test(`a steady ${name} frame writes no more to the stage than its budget and draws each tile once`, (t) => {
    const { writes, draws } = measure(t, name, tiles, layout);
    assert.ok(writes <= BUDGET[name], `${writes} writes per frame, budget ${BUDGET[name]}`);
    assert.equal(draws, tiles.length, 'one picture per tile per frame');
  });
}
