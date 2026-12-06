'use strict';
// The exact markup, geometry and focus of the stage (the tiles, the Spotlight splitter, the Split Wipe divider, the drag
// skeleton), single and in each Compare layout, after each public action (clicks, keys, drags, decoder frames).
// `UPDATE_SNAPSHOT=1` rewrites the stored snapshot; a change to it is a visible change and needs the maintainer's
// approval (AGENTS.md, docs/DESIGN.md).
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('stage snapshot: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');
const { shape } = require('./bar-shape');

const SNAPSHOT = path.join(__dirname, 'fixtures', 'stage.snapshot.json');
const STAGE = { left: 0, top: 0, width: 680, height: 370 };

function viewer(t, tiles, o = {}) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true });
  const dom = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  win.Event = dom.FakeEvent;
  setRect($('stage'), STAGE);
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
  const platform = createFakePlatform();
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: widgets(), stateApi: require('../../media/player-state'), session, plan: session, platform,
    initial: { tiles, layout: o.layout || 'grid' }, prefs: { muted: false }, tickMs: 0,
  });
  host.connect((m) => routeHostMessage(m, { platform, session, view: ui }));
  ui.render();
  return { ...dom, ui };
}

const PIC = ['--pic-l', '--pic-t', '--pic-r', '--pic-b'];
const insets = (el) => PIC.map((k) => el.style.getPropertyValue(k) || '-').join(' ');

function describe(el) {
  if (!el || el === el.ownerDocument.body) return 'body';
  if (el.id) return `#${el.id}`;
  const cell = el.closest('.cell');
  const where = cell ? `${cell.getAttribute('data-clip') || 'add'}:` : '';
  return `${where}${el.localName}.${el.getAttribute('class') || ''}[${el.getAttribute('aria-label') ?? el.textContent.trim()}]`;
}

/** What the stage shows: each tile in page order (tab order), the handles, the skeleton and the stage's own classes. */
function frame({ doc, $ }) {
  const cells = $('cells').querySelectorAll('.cell');
  const skeleton = $('stage').querySelector('.skeleton');
  const cls = ($('stage').getAttribute('class') || '').split(/\s+/).filter((c) => ['sync-mode', 'pannable', 'tile-dragging'].includes(c)).sort();
  return {
    focus: describe(doc.activeElement),
    stage: cls.join(' '),
    dense: $('cells').classList.contains('dense'),
    cells: cells.map((c) => ({ insets: insets(c), html: shape(c, { hiddenText: false }) })),
    splitter: $('splitter').hidden ? null : shape($('splitter')),
    divider: $('divider').hidden ? null : shape($('divider')),
    skeleton: skeleton && !skeleton.hidden ? shape(skeleton) : null,
  };
}

const cellOf = ($, clip) => $('cells').querySelector(`.cell[data-clip="${clip}"]`);
const act = ($, clip, name, d) => cellOf($, clip).querySelector(`[data-act="${name}"]${d === undefined ? '' : `[data-d="${d}"]`}`);
const key = (doc, value, init = {}) => doc.activeElement.fire('keydown', { key: value, ...init });

function single(t, out) {
  const v = viewer(t, ['clip-0']);
  out['single/initial'] = frame(v);
  v.$('play').click();
  v.ui.onDecoderFrame(12);
  out['single/playing'] = frame(v);
  v.$('picBtn').click();
  out['single/fill'] = frame(v);
}

function two(t, out) {
  const v = viewer(t, ['clip-0', 'clip-1']);
  const { $, doc, ui } = v;
  const shot = (k) => { out[`compare2/${k}`] = frame(v); };
  shot('initial');
  act($, 'clip-1', 'info').click();
  shot('stats-b');
  act($, 'clip-1', 'info').click();
  $('splitBtn').click();
  shot('split');
  $('divider').focus();
  key(doc, 'ArrowRight', { shiftKey: true });
  shot('split-right');
  key(doc, 'x');
  shot('split-swap');
  ui.dispatch('seek', 100);
  ui.dispatch('nudge', 'clip-0', -150);
  shot('split-out-of-range');
  $('splitBtn').click();
  shot('back-to-grid');
}

function three(t, out) {
  const v = viewer(t, ['clip-0', 'clip-1', 'clip-2']);
  const { $, doc, ui } = v;
  const shot = (k) => { out[`compare3/${k}`] = frame(v); };
  shot('initial');
  act($, 'clip-2', 'remove').click();
  shot('remove-confirm');
  key(doc, 'Escape');
  act($, 'clip-1', 'move', 1).focus();
  act($, 'clip-1', 'move', 1).click();
  shot('move-b-later');
  $('syncBtn').click();
  act($, 'clip-1', 'nudge', 1).click();
  shot('sync-nudge');
  $('syncBtn').click();
  ui.dispatch('seek', 20);
  ui.dispatch('nudge', 'clip-2', -60);
  shot('c-ended');
  ui.setLoading(['clip-1'], 0);
  ui.setLoading(['clip-1'], 5000);
  shot('b-loading');
  ui.setLoading([], 6000);
  $('spotlightBtn').click();
  shot('spotlight');
  $('splitter').focus();
  key(doc, 'ArrowDown');
  shot('spotlight-splitter-down');
  act($, 'clip-1', 'enlarge').click();
  shot('spotlight-enlarge-b');
  $('gridBtn').click();
  shot('grid-again');
  const canvas = cellOf($, 'clip-0').querySelector('canvas');
  canvas.fire('pointerdown', { button: 0, pointerId: 4, clientX: 100, clientY: 100 });
  $('stage').fire('pointermove', { pointerId: 4, clientX: 500, clientY: 100 });
  shot('drag-over-b');
  $('stage').fire('pointerup', { pointerId: 4, clientX: 500, clientY: 100 });
  shot('dropped');
}

function many(t, out) {
  const v = viewer(t, ['clip-0', 'clip-1', 'clip-2', 'clip-3', 'clip-4']);
  out['compare5/initial'] = frame(v);
}

/** Markup already seen in an earlier frame is stored as a reference to it. */
function dedupe(frames) {
  const seen = new Map();
  return Object.fromEntries(Object.entries(frames).map(([k, f]) => {
    const s = JSON.stringify(f);
    if (seen.has(s)) return [k, `= ${seen.get(s)}`];
    seen.set(s, k);
    return [k, f];
  }));
}

test('the stage looks and behaves as recorded: single, two, three and five videos in every layout', (t) => {
  const out = {};
  single(t, out);
  two(t, out);
  three(t, out);
  many(t, out);
  const got = dedupe(out);
  if (process.env.UPDATE_SNAPSHOT) {
    fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(got, null, 1)}\n`);
  }
  const want = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  assert.deepEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.deepEqual(got[k], want[k], k);
});
