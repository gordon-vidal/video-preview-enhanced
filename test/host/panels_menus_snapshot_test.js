'use strict';
// The exact markup, focus, placement and opener state of every ⚙ panel page, popover, the shortcuts sheet and both
// right-click menus, driven through the page's public controls. `UPDATE_SNAPSHOT=1` rewrites the stored snapshot; a
// change to it is a visible change and needs the maintainer's approval (AGENTS.md, docs/DESIGN.md).
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('panels and menus snapshot: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');

const SNAPSHOT = path.join(__dirname, 'fixtures', 'panels-menus.snapshot.json');
const OPENERS = ['cog', 'infoBtn', 'rate', 'tracks', 'cmpBtn', 'prevSize', 'nextSize', 'remoteLiveBtn'];

function viewer(t, tiles) {
  const html = unifiedHtml({
    cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true,
  });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  setRect($('stage'), { width: 680, height: 370 });
  setRect($('bar'), { left: 0, top: 640, width: 1024, height: 48 });
  for (const id of OPENERS) if ($(id)) setRect($(id), { left: 100 + OPENERS.indexOf(id) * 40, top: 650, width: 34, height: 34 });
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node,
    VpeRangeDrag: require('../../media/range-drag'),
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
  const engine = { ...createFakeEngine(), draw() {} };
  const host = createFakeHost({ clips: engine.clips });
  const session = createPageSession({ host, engine, win });
  const platform = createFakePlatform();
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: widgets(), stateApi: require('../../media/player-state'), session, plan: session, platform,
    initial: { tiles, layout: 'grid' }, prefs: { muted: false }, tickMs: 0,
  });
  host.connect((m) => routeHostMessage(m, { platform, session, view: ui }));
  ui.render();
  routeHostMessage({ type: 'rail', op: 'pos', index: 0, count: 4 }, { platform, session, view: ui });
  routeHostMessage({ type: 'subs', files: [{ name: 'English.srt', lang: 'en', data: '1\n00:00:01,000 --> 00:00:03,000\nHello\n' }] }, { platform, session, view: ui });
  return { ...dom, ui };
}

/** Attribute order and text-node splits are not visible; everything else is. */
function shape(n) {
  if (n.nodeType === 3) return n.data;
  if (n.nodeType !== 1) return n.childNodes.map(shape).join('');
  const attrs = [...n._attrs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => ` ${k}="${v}"`).join('');
  const value = n.localName === 'input' ? ` .value="${n.value}"` : '';
  return `<${n.localName}${attrs}${value}>${n.childNodes.map(shape).join('')}</${n.localName}>`;
}

function describe(el, root) {
  if (!el || el === el.ownerDocument.body) return 'body';
  if (el.id) return `#${el.id}`;
  const nav = root.querySelectorAll('button, input, [tabindex]');
  const name = el.getAttribute('aria-label') ?? el.textContent.trim();
  return `${el.localName}.${el.getAttribute('class') || ''}[${name}]@${nav.indexOf(el)}`;
}

function frame({ doc, $ }, id) {
  const el = $(id);
  const style = {};
  for (const k of ['left', 'top', 'right', 'bottom', 'maxHeight']) if (el.style[k] !== undefined && el.style[k] !== '') style[k] = el.style[k];
  const expanded = {};
  for (const o of OPENERS) {
    const b = $(o);
    if (b && b.getAttribute('aria-expanded') !== null) expanded[o] = `${b.getAttribute('aria-expanded')}${b.classList.contains('open') ? ' open' : ''}`;
  }
  return {
    hidden: el.hidden, label: el.getAttribute('aria-label'), class: el.getAttribute('class'), style,
    focus: describe(doc.activeElement, el), expanded, html: el.hidden ? '' : shape(el),
  };
}

const key = (doc, value, init = {}) => doc.activeElement.fire('keydown', { key: value, ...init });
const byLabel = (root, re) => {
  const hit = root.querySelectorAll('button').find((b) => re.test(b.getAttribute('aria-label') ?? b.textContent.trim()));
  assert.ok(hit, `no button ${re}`);
  return hit;
};

function record(t) {
  const out = {};
  {
    const v = viewer(t, ['clip-0']);
    const { $, doc } = v;
    const panel = () => frame(v, 'panel');
    $('cog').click();
    out['main'] = panel();
    for (const [page, re] of [['autoplay', /^Autoplay/], ['speed', /^Speed1×$/], ['subs', /^Subtitles/], ['audio', /^Audio track/],
      ['picture', /^Picture size/], ['transcode', /^Live transcode/], ['ab', /^A–B Range/], ['inspect', /^Inspection/]]) {
      byLabel($('panel'), re).click();
      out[`main/${page}`] = panel();
      key(doc, 'ArrowDown');
      out[`main/${page}/down`] = panel();
      key(doc, 'Escape');
      out[`main/${page}/escape`] = panel();
    }
    key(doc, 'End');
    out['main/end'] = panel();
    key(doc, 'Escape');
    out['main/escape'] = panel();
    $('rate').click();
    out['speed-popover'] = panel();
    byLabel($('panel'), /^Speed 2×$/).click();
    out['speed-popover/2x'] = panel();
    $('rate').click();
    out['speed-popover/toggle'] = panel();
    $('tracks').click();
    out['subs-popover'] = panel();
    key(doc, 'Escape');
    out['subs-popover/escape'] = panel();
    $('nextSize').click();
    out['step'] = panel();
    byLabel($('panel'), /^5 frames$/).click();
    out['step/pick'] = panel();
    $('infoBtn').click();
    out['info'] = panel();
    $('infoBtn').click();
    out['info/toggle'] = panel();
    $('cog').click();
    byLabel($('panel'), /^Keyboard shortcuts/).click();
    out['sheet'] = frame(v, 'sheet');
    out['sheet/panel'] = panel();
    key(doc, 'Tab');
    out['sheet/tab'] = frame(v, 'sheet');
    key(doc, 'Escape');
    out['sheet/escape'] = frame(v, 'sheet');
    const menu = () => frame(v, 'ctxmenu');
    $('play').focus();
    $('stage').fire('contextmenu', { clientX: 40, clientY: 50, pointerType: 'mouse', button: 2 });
    out['ctx/pointer'] = menu();
    key(doc, 'ArrowDown');
    out['ctx/pointer/down'] = menu();
    key(doc, 'Escape');
    out['ctx/pointer/escape'] = menu();
    $('play').focus();
    $('stage').fire('contextmenu', { clientX: 0, clientY: 0, pointerType: '' });
    out['ctx/keyboard'] = menu();
    key(doc, 'ArrowUp');
    out['ctx/keyboard/up'] = menu();
    key(doc, 'Tab');
    out['ctx/keyboard/tab'] = menu();
    v.ui.dispatch('setA');
    $('stage').fire('contextmenu', { clientX: 0, clientY: 0, pointerType: '' });
    out['ctx/range'] = menu();
    $('ctxmenu').querySelector('[data-id="loop"]').click();
    out['ctx/range/loop'] = menu();
    $('stage').fire('contextmenu', { clientX: 0, clientY: 0, pointerType: '' });
    out['ctx/looping'] = menu();
    key(doc, 'k');
    out['ctx/letter'] = menu();
    $('cog').click();
    $('stage').fire('contextmenu', { clientX: 40, clientY: 50, pointerType: 'mouse', button: 2 });
    out['ctx/over-panel'] = { menu: menu(), panel: panel() };
    $('cog').click();
    out['panel/over-ctx'] = { menu: menu(), panel: panel() };
  }
  {
    const v = viewer(t, ['clip-0', 'clip-1', 'clip-2']);
    const { $, doc } = v;
    const panel = () => frame(v, 'panel');
    $('cmpBtn').click();
    out['cmp'] = panel();
    byLabel($('panel'), /^B: /).click();
    out['cmp/video'] = panel();
    byLabel($('panel'), /^B later$/).click();
    out['cmp/video/later'] = panel();
    key(doc, 'Escape');
    out['cmp/video/escape'] = panel();
    key(doc, 'Escape');
    out['cmp/escape'] = panel();
    $('infoBtn').click();
    out['info/compare'] = panel();
    byLabel($('panel'), /^About B$/).click();
    out['info/compare/B'] = panel();
    $('cog').click();
    out['main/compare'] = panel();
    byLabel($('panel'), /^Soundfrom/).click();
    out['main/compare/sound'] = panel();
    key(doc, 'Escape');
    key(doc, 'Escape');
    const menu = () => frame(v, 'menu');
    const canvas = $('cells').querySelectorAll('canvas')[1];
    canvas.fire('contextmenu', { clientX: 40, clientY: 40, button: 2 });
    out['tile'] = menu();
    key(doc, 'ArrowDown');
    key(doc, 'ArrowDown');
    out['tile/down'] = menu();
    key(doc, 'Escape');
    out['tile/escape'] = menu();
    canvas.fire('contextmenu', { clientX: 40, clientY: 40, button: 2 });
    $('menu').querySelector('[data-action="offset"]').click();
    out['tile/offset'] = { menu: menu(), panel: panel() };
  }
  return out;
}

/** Markup already seen in an earlier frame is stored as a reference to it. */
function dedupe(frames) {
  const seen = new Map();
  const ref = (key, f) => {
    if (!f.html) return f;
    if (seen.has(f.html)) return { ...f, html: `= ${seen.get(f.html)}` };
    seen.set(f.html, key);
    return f;
  };
  return Object.fromEntries(Object.entries(frames).map(([k, f]) => [k, f.menu
    ? { menu: ref(`${k} menu`, f.menu), panel: ref(`${k} panel`, f.panel) } : ref(k, f)]));
}

test('panels, popovers, the shortcuts sheet and both menus look and behave as recorded', (t) => {
  const got = dedupe(record(t));
  if (process.env.UPDATE_SNAPSHOT) {
    fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(got, null, 1)}\n`);
  }
  const want = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  assert.deepEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.deepEqual(got[k], want[k], k);
});
