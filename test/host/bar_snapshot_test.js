'use strict';
// The exact markup, visible geometry and focus of the player bar (#bar): the host's first paint for each page variant,
// then the bar after each public action (clicks, keys, drags, host messages, decoder frames), single and Compare.
// `UPDATE_SNAPSHOT=1` rewrites the stored snapshot; a change to it is a visible change and needs the maintainer's
// approval (AGENTS.md, docs/DESIGN.md).
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('bar snapshot: all tests ran'));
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

const SNAPSHOT = path.join(__dirname, 'fixtures', 'bar.snapshot.json');
const SEEK = { left: 8, top: 640, width: 1000, height: 18 };

const pageHtml = (o) => unifiedHtml({
  cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, ...o,
});
const bodyOf = (html) => /<body[^>]*>([^]*)<\/body>/.exec(html)[1];

function viewer(t, tiles, o = {}) {
  const dom = createDom(bodyOf(pageHtml({ folder: true })));
  const { doc, win, $, setRect } = dom;
  win.Event = dom.FakeEvent;
  setRect($('stage'), { width: 680, height: 370 });
  setRect($('bar'), { left: 0, top: 636, width: 1024, height: 60 });
  setRect($('seek'), SEEK);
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
  const engine = { ...createFakeEngine(o.clips), draw() {}, thumbnail() {}, ...(o.engine || {}) };
  const host = createFakeHost({ clips: engine.clips });
  const session = createPageSession({ host, engine, win });
  const platform = createFakePlatform();
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: { ...widgets(), VpeRangeDrag: require('../../media/range-drag') }, stateApi: require('../../media/player-state'), session, plan: session, platform,
    initial: { tiles, layout: 'grid' }, prefs: { muted: false }, tickMs: 0,
  });
  host.connect((m) => routeHostMessage(m, { platform, session, view: ui }));
  ui.render();
  if (o.rail !== false) routeHostMessage({ type: 'rail', op: 'pos', index: 0, count: 4 }, { platform, session, view: ui });
  const fromHost = (m) => routeHostMessage(m, { platform, session, view: ui });
  return { ...dom, ui, host, fromHost };
}

function describe(el) {
  if (!el || el === el.ownerDocument.body) return 'body';
  if (el.id) return `#${el.id}`;
  return `${el.localName}.${el.getAttribute('class') || ''}[${el.getAttribute('aria-label') ?? el.textContent.trim()}]`;
}

const frame = ({ doc, $ }) => ({ focus: describe(doc.activeElement), html: shape($('bar')) });

function firstPaint() {
  const out = {};
  for (const canCompare of [true, false]) {
    for (const folder of [true, false]) {
      const { $ } = createDom(bodyOf(pageHtml({ canCompare, folder })));
      out[`first-paint/${canCompare ? 'compare' : 'no-compare'}/${folder ? 'folder' : 'no-folder'}`] = { focus: 'body', html: shape($('bar')) };
    }
  }
  return out;
}

const SUBS = { type: 'subs', files: [{ name: 'English.srt', lang: 'en', data: '1\n00:00:01,000 --> 00:00:03,000\nHello\n' }] };
const xAt = (frac) => SEEK.left + frac * SEEK.width;

function single(t, out) {
  const v = viewer(t, ['clip-0']);
  const { $, doc, win, ui } = v;
  const shot = (k) => { out[k] = frame(v); };
  const key = (value, init = {}) => doc.activeElement.fire('keydown', { key: value, ...init });
  shot('single/initial');
  $('play').click();
  shot('single/playing');
  ui.onDecoderFrame(12);
  shot('single/frame-12');
  $('seek').focus();
  ui.onDecoderFrame(13);
  ui.onDecoderFrame(14);
  shot('single/seek-focused-while-playing');
  $('play').click();
  shot('single/paused');
  $('mute').click();
  shot('single/muted');
  $('mute').click();
  $('volume').value = '0.4';
  $('volume').fire('input');
  shot('single/volume-0.4');
  $('time').click();
  shot('single/timecode');
  $('time').click();
  shot('single/frame-number');
  $('time').click();
  $('nextSize').click();
  shot('single/step-popover');
  $('panel').querySelectorAll('button').find((b) => /^5 frames$/.test(b.getAttribute('aria-label') ?? b.textContent.trim())).click();
  shot('single/step-5');
  ui.dispatch('seek', 24);
  $('setABtn').click();
  shot('single/range-start');
  ui.dispatch('seek', 120);
  $('setBBtn').click();
  shot('single/range');
  $('abA').fire('pointerdown', { clientX: xAt(0.25), pointerId: 3, button: 0 });
  shot('single/pin-down');
  $('abA').fire('pointermove', { clientX: xAt(0.3), pointerId: 3 });
  shot('single/pin-drag');
  $('abA').fire('pointerup', { clientX: xAt(0.3), pointerId: 3 });
  shot('single/pin-dropped');
  $('abB').fire('pointerdown', { clientX: xAt(0.9), pointerId: 4, button: 0 });
  $('abB').fire('pointercancel', { clientX: xAt(0.9), pointerId: 4 });
  shot('single/pin-cancelled');
  key('Backspace');
  shot('single/range-cleared');
  $('seek').fire('pointermove', { clientX: xAt(0.5), pointerType: 'mouse' });
  shot('single/seek-hover');
  $('seek').fire('pointerleave', {});
  $('seek').fire('pointerdown', { clientX: xAt(0.75), pointerId: 5, button: 0 });
  shot('single/seek-drag-down');
  win.fire('pointermove', { clientX: xAt(0.6), pointerId: 5 });
  shot('single/seek-drag-move');
  win.fire('pointerup', { clientX: xAt(0.6), pointerId: 5 });
  shot('single/seek-drag-up');
  $('picBtn').click();
  shot('single/picture-fill');
  $('picBtn').click();
  $('picBtn').click();
  $('picBtn').click();
  ui.dispatch('rateSet', 2);
  shot('single/rate-2');
  $('rateReset').focus();
  $('rateReset').click();
  shot('single/rate-reset');
  $('rate').click();
  shot('single/rate-popover');
  $('panel').querySelectorAll('button').find((b) => /^Speed 1\.5×$/.test(b.getAttribute('aria-label') ?? '')).click();
  shot('single/rate-popover-1.5');
  key('Escape');
  v.fromHost(SUBS);
  shot('single/subs');
  key('c');
  shot('single/subs-on');
  $('tracks').click();
  shot('single/subs-popover');
  key('c');
  shot('single/subs-popover-off');
  key('Escape');
  $('startCompareBtn').click();
  shot('single/capture');
  $('startCompareBtn').click();
  shot('single/capture-off');
  ui.setLoading(['clip-0'], 0);
  ui.setLoading(['clip-0'], 5000);
  shot('single/loading');
  ui.setLoading([], 6000);
  $('play').click();
  ui.onAudioBlocked('clip-0', true);
  shot('single/audio-blocked');
  ui.onAudioBlocked('clip-0', false);
  $('play').click();
  shot('single/end');
}

function compare(t, out) {
  {
    const v = viewer(t, ['clip-0', 'clip-1', 'clip-2']);
    const shot = (k) => { out[k] = frame(v); };
    shot('compare3/initial');
    v.$('spotlightBtn').click();
    shot('compare3/spotlight');
    v.ui.dispatch('setSound', 'clip-1');
    v.ui.dispatch('setClock', 'clip-1');
    shot('compare3/clock-b');
    v.$('syncBtn').click();
    shot('compare3/sync');
    v.$('play').click();
    v.ui.onDecoderFrame(30);
    shot('compare3/playing');
  }
  {
    const v = viewer(t, ['clip-0', 'clip-1']);
    const shot = (k) => { out[k] = frame(v); };
    shot('compare2/initial');
    v.$('splitBtn').click();
    shot('compare2/split');
    v.$('cmpBtn').click();
    shot('compare2/panel');
  }
}

function special(t, out) {
  {
    const v = viewer(t, ['clip-2']);
    out['no-audio'] = frame(v);
  }
  {
    const clips = [{ id: 'live-0', name: 'live.ts', fps: 25, frames: 250, width: 1280, height: 720, duration: 10, live: true }];
    const v = viewer(t, ['live-0'], { clips, rail: false });
    out['live'] = frame(v);
  }
  {
    let info = { stream: { linkAdaptive: true }, transcode: { h: 720 } };
    const v = viewer(t, ['clip-0'], { engine: { transcodeInfo: () => info } });
    v.ui.render();
    out['remote-chip'] = frame(v);
    v.$('remoteLiveBtn').click();
    out['remote-chip/open'] = frame(v);
    info = { stream: { linkAdaptive: true }, transcode: { h: 480, adaptingDir: 'down' } };
    v.ui.render();
    out['remote-chip/open-adapting'] = frame(v);
  }
}

/** Markup already seen in an earlier frame is stored as a reference to it. */
function dedupe(frames) {
  const seen = new Map();
  return Object.fromEntries(Object.entries(frames).map(([k, f]) => {
    if (seen.has(f.html)) return [k, { ...f, html: `= ${seen.get(f.html)}` }];
    seen.set(f.html, k);
    return [k, f];
  }));
}

test('the bar looks and behaves as recorded: first paint, single video, Compare and special clips', (t) => {
  const out = firstPaint();
  single(t, out);
  compare(t, out);
  special(t, out);
  const got = dedupe(out);
  if (process.env.UPDATE_SNAPSHOT) {
    fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(got, null, 1)}\n`);
  }
  const want = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  assert.deepEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.deepEqual(got[k], want[k], k);
});
