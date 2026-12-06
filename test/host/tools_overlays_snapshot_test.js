'use strict';
// The in-player notice banner (its arbitration: preempt, wait, replace, dismiss), the Add-mode callout, the centre
// overlay, the inspection keys, frame capture and export on the wire, and the captions after a seek, driven through
// the page's public controls on the production markup. `UPDATE_SNAPSHOT=1` rewrites the stored snapshot; a change to
// it is a visible change and needs the maintainer's approval (AGENTS.md, docs/DESIGN.md).
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('tools and overlays snapshot: all tests ran'));
const { transport } = require('../../media/dist/playback-core');
const Session = require('../../media/dist/session-core');
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const { stageMarkupHtml } = require('../../tools/mockup/render');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakeHost } = require('../../tools/mockup/fake-host');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');
const { widgets } = require('./unified-page-fixture');

const SNAPSHOT = path.join(__dirname, 'fixtures', 'tools-overlays.snapshot.json');

/**
 * `mockup`: the mock-up harness's own stage markup and fake platform (tools/mockup/render.js) instead of the production
 * page's. `clipboard`: the window's navigator.clipboard, present from the start as in a webview.
 */
function viewer(t, tiles, { mockup = false, clipboard = null } = {}) {
  const html = unifiedHtml({
    cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder: true,
  });
  const dom = createDom(mockup ? stageMarkupHtml() : /<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  const { doc, win, $, setRect } = dom;
  if (clipboard) {
    win.ClipboardItem = class { constructor(items) { this.types = Object.keys(items); } };
    win.navigator = { ...(win.navigator || {}), clipboard };
  }
  setRect(doc.documentElement, { width: 1024, height: 768 });
  setRect($('stage'), { width: 680, height: 370 });
  setRect($('bar'), { left: 0, top: 640, width: 1024, height: 48 });
  setRect($('startCompareBtn'), { left: 600, top: 650, width: 34, height: 34 });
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
  let platform;
  let session;
  t.after(() => {
    try { ui?.dispose(); session?.dispose(); platform?.dispose(); } finally {
      for (const name of Object.keys(globals)) {
        if (previous[name]) Object.defineProperty(globalThis, name, previous[name]);
        else delete globalThis[name];
      }
    }
  });
  Object.assign(globalThis, globals);
  const engine = {
    ...createFakeEngine(), draw() {},
    statsText: (id) => `stats ${id}`,
    packetIndex: () => [{ t: 0, key: true }, { t: 1, key: false }, { t: 2, key: true }, { t: 4, key: true }],
    chapters: () => [{ start: 0, title: 'Intro' }, { start: 5, title: 'Middle' }],
    pictureInfo: () => ({ nativeLossy: true, video: { width: 1280, height: 720, sourceWidth: 3840, sourceHeight: 2160, pixFmt: 'yuv420p10le', depth: 8 } }),
  };
  const host = createFakeHost({ clips: engine.clips });
  session = createPageSession({ host, engine, win });
  platform = mockup
    ? createFakePlatform({ send: (m) => host.post(m), clipboard: Session.BrowserImageClipboard.offeredBy(win) ? new Session.BrowserImageClipboard(win) : null })
    : new Session.VsCodePagePlatform({ port: { post: (m) => host.post(m) }, timers: win, win });
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets: widgets(), stateApi: require('../../media/player-state'), session, plan: session, platform,
    initial: { tiles, layout: 'grid' }, prefs: { muted: false }, tickMs: 0,
  });
  const route = (m) => routeHostMessage(m, { platform, session, view: ui });
  host.connect(route);
  ui.render();
  const toasts = [];
  let lastToast = null;
  session.chrome.subscribe((c) => { if (c.toast && c.toast.id !== lastToast) { lastToast = c.toast.id; toasts.push(c.toast.text); } });
  /** What reached the host since the last call (bytes as their length). */
  let seen = host.log.length;
  const wire = () => {
    const out = host.log.slice(seen).filter((m) => !['tiles', 'pos', 'rail', 'playbackPrefs', 'tileSize'].includes(m.type))
      .map((m) => JSON.parse(JSON.stringify(m, (k, v) => (v instanceof Uint8Array ? `<${v.length} bytes>` : v))));
    seen = host.log.length;
    return out;
  };
  const takeToasts = () => toasts.splice(0);
  return { ...dom, ui, host, route, platform, session, engine, wire, toasts: takeToasts };
}

/** Attribute order, text-node splits and whitespace between the flex items are not visible; everything else is. */
function shape(n) {
  if (n.nodeType === 3) return /^\s*$/.test(n.data) ? '' : n.data;
  if (n.nodeType !== 1) return n.childNodes.map(shape).join('');
  const attrs = [...n._attrs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => ` ${k}="${v}"`).join('');
  return `<${n.localName}${attrs}>${n.childNodes.map(shape).join('')}</${n.localName}>`;
}

function describe(el) {
  if (!el || el === el.ownerDocument.body) return 'body';
  if (el.id) return `#${el.id}`;
  return `${el.localName}.${el.getAttribute('class') || ''}[${el.getAttribute('aria-label') ?? el.textContent.trim()}]`;
}

function frame(v, id) {
  const el = v.$(id);
  return { hidden: el.hidden, class: el.getAttribute('class'), focus: describe(v.doc.activeElement), html: el.hidden ? '' : shape(el) };
}

const key = (doc, value, init = {}) => (doc.activeElement || doc.body).fire('keydown', { key: value, bubbles: true, cancelable: true, ...init });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function noticeSteps(t, out, mockup) {
  const prefix = mockup ? 'mockup/' : '';
  const v = viewer(t, ['clip-0'], { mockup });
  const { $, doc } = v;
  const saved = () => { v.platform.state.saveNow(); return v.platform.state.load().dismissals ?? null; };
  const notice = () => ({
    ...frame(v, 'notice'), kind: $('notice').dataset.kind ?? null, open: $('stage').classList.contains('notice-open'),
    toasts: v.toasts(), wire: v.wire(),
  });
  out[`${prefix}notice/start`] = notice();
  v.ui.slowPlayback({ variant: 'every' });
  out[`${prefix}notice/slow`] = notice();
  v.route({ type: 'fullscreenConfirm', pending: true });
  out[`${prefix}notice/fullscreen-waits`] = notice();
  v.ui.dispatch('seek', 60);
  v.ui.onDecoderEnded({ natural: false, stopped: true });
  out[`${prefix}notice/stopped-preempts`] = notice();
  v.route({ type: 'toast', text: 'the video could not be played past this point' });
  out[`${prefix}notice/toast-suppressed`] = notice();
  $('noticeClose').click();
  out[`${prefix}notice/close-shows-next`] = notice();
  $('noticeAction').focus();
  key(doc, 'Escape');
  out[`${prefix}notice/escape-dismisses`] = { ...notice(), dismissals: saved() };
  $('noticeSettings').click();
  out[`${prefix}notice/fullscreen-once`] = notice();
  v.ui.slowPlayback({ variant: 'skip' });
  out[`${prefix}notice/slow-dismissed`] = notice();
  key(doc, 'x');
  out[`${prefix}notice/reduced-res`] = notice();
  $('noticeHide').click();
  out[`${prefix}notice/reduced-res-hide`] = { ...notice(), dismissals: saved() };
  key(doc, 'x');
  key(doc, 'x');
  v.ui.parts.notices.showClipRefusal({ transcoded: false });
  out[`${prefix}notice/clip-refusal`] = notice();
  v.ui.parts.notices.showClipRefusal({ transcoded: true });
  out[`${prefix}notice/clip-refusal-replaced`] = notice();
  $('noticeAction').click();
  out[`${prefix}notice/clip-refusal-action`] = notice();
  v.ui.slowPlayback({ variant: 'setupFfmpeg', offerSetup: true, mb: 70 });
  out[`${prefix}notice/after-dismissal-setup`] = notice();
}

async function captionSteps(t, out, mockup) {
  const prefix = mockup ? 'mockup/' : '';
  const v = viewer(t, ['clip-0'], { mockup });
  const { $, doc } = v;
  const fps = require('../../media/player-state').getTab(v.ui.getState()).fps;
  v.route({ type: 'subs', files: [{ name: 'English.srt', lang: 'en', data:
    '1\n00:00:01,000 --> 00:00:03,000\nHello <i>there</i>\n\n2\n00:00:05,000 --> 00:00:06,000\nSecond line\n' }] });
  const subs = () => ({ ...frame(v, 'subs'), toasts: v.toasts() });
  out[`${prefix}captions/loaded`] = subs();
  v.ui.dispatch('seek', Math.round(2 * fps));
  out[`${prefix}captions/seek-into-cue`] = subs();
  v.ui.dispatch('seek', Math.round(4 * fps));
  out[`${prefix}captions/seek-between`] = subs();
  v.ui.dispatch('seek', Math.round(5.5 * fps));
  out[`${prefix}captions/seek-second-cue`] = subs();
  key(doc, 'c');
  out[`${prefix}captions/c-off`] = subs();
  key(doc, 'c');
  out[`${prefix}captions/c-on`] = subs();
  key(doc, 'h');
  key(doc, 'G');
  key(doc, 'g');
  out[`${prefix}captions/delay`] = subs();
  v.ui.dispatch('seek', Math.round(1.5 * fps));
  out[`${prefix}captions/seek-back`] = subs();
  key(doc, 'v');
  out[`${prefix}captions/next-track`] = subs();
}

async function record(t) {
  const out = {};
  noticeSteps(t, out, false);
  {
    const v = viewer(t, ['clip-0']);
    const { $ } = v;
    const callout = () => ({ ...frame(v, 'capCallout'), toasts: v.toasts(), wire: v.wire() });
    out['callout/start'] = callout();
    v.ui.dispatch('capture');
    out['callout/add-mode'] = callout();
    v.ui.dispatch('capture');
    out['callout/add-mode-off'] = callout();
    v.ui.dispatch('capture');
    out['callout/add-mode-again'] = callout();
    const stop = $('capCallout').querySelectorAll('button').find((b) => b.textContent === 'Stop adding');
    stop.click();
    out['callout/stop-adding'] = callout();
  }
  {
    const v = viewer(t, ['clip-0']);
    const { $ } = v;
    const overlay = () => ({ ...frame(v, 'overlay'), live: $('live').textContent, wire: v.wire() });
    out['overlay/start'] = overlay();
    v.route({ type: 'status', text: 'Opening a.mp4…' });
    out['overlay/status'] = overlay();
    v.route({ type: 'error', message: 'This video cannot be played.', hint: 'Optional ffmpeg can play it.', action: 'setupFfmpeg' });
    out['overlay/error'] = overlay();
    $('action').click();
    out['overlay/action'] = overlay();
    $('action').click();
    out['overlay/action-twice'] = overlay();
    v.route({ type: 'status', text: 'Downloading ffmpeg…' });
    out['overlay/status-over-error'] = overlay();
    v.route({ type: 'error', message: 'Still no luck.', action: { id: 'openSettings', label: 'Open Settings' } });
    out['overlay/error-custom-action'] = overlay();
    v.route({ type: 'error', message: 'Plain error' });
    out['overlay/error-no-action'] = overlay();
  }
  {
    const v = viewer(t, ['clip-0']);
    const { $, doc } = v;
    const tools = () => ({ toasts: v.toasts(), wire: v.wire(), frame: require('../../media/player-state').getTab(v.ui.getState()).frame,
      stats: frame(v, 'stats'), notice: $('notice').hidden ? null : $('noticeText').textContent });
    for (let i = 0; i < 5; i++) key(doc, 'w');
    out['inspect/scopes-cycle'] = tools();
    key(doc, 'x');
    key(doc, 'X');
    key(doc, 'x');
    out['inspect/inspector-cycle'] = tools();
    key(doc, 'I', { shiftKey: true });
    out['inspect/stats-on'] = tools();
    key(doc, 'I', { shiftKey: true });
    out['inspect/stats-off'] = tools();
    key(doc, 'X', { shiftKey: true });
    await flush();
    out['inspect/xray-on'] = tools();
    v.ui.dispatch('seek', 30);
    key(doc, '}');
    await flush();
    out['inspect/next-keyframe'] = tools();
    key(doc, '}');
    await flush();
    key(doc, '}');
    await flush();
    out['inspect/no-later-keyframe'] = tools();
    key(doc, '{');
    await flush();
    out['inspect/previous-keyframe'] = tools();
    key(doc, 'PageDown');
    out['inspect/next-chapter'] = tools();
    key(doc, 'PageDown');
    out['inspect/last-chapter'] = tools();
    key(doc, 'PageUp');
    key(doc, 'PageUp');
    out['inspect/chapter-back-to-start'] = tools();
    key(doc, 'w');
    key(doc, 'x');
    out['inspect/before-escape'] = tools();
    key(doc, 'Escape');
    key(doc, 'Escape');
    key(doc, 'Escape');
    key(doc, 'Escape');
    out['inspect/escape-order'] = tools();
    key(doc, 'x', { ctrlKey: true });
    key(doc, 'w', { altKey: true });
    out['inspect/modifiers-ignored'] = tools();
  }
  {
    const written = [];
    let allowed = false;
    const clipboard = {
      write: async (items) => {
        if (!allowed) throw new Error('NotAllowedError');
        written.push(items.map((i) => i.types));
      },
    };
    const v = viewer(t, ['clip-0'], { clipboard });
    const { doc } = v;
    const cap = () => ({ toasts: v.toasts(), wire: v.wire() });
    v.ui.dispatch('seek', 48);
    key(doc, 't');
    out['capture/timestamp'] = cap();
    key(doc, 'C', { shiftKey: true });
    out['capture/link'] = cap();
    key(doc, 's');
    await flush();
    out['capture/save'] = cap();
    key(doc, 'c', { ctrlKey: true });
    await flush();
    out['capture/copy-refused'] = cap();
    allowed = true;
    key(doc, 'c', { ctrlKey: true });
    await flush();
    out['capture/copy'] = { ...cap(), written };
    v.route({ type: 'abQuery' });
    out['capture/ab-query-no-range'] = cap();
    v.ui.dispatch('seek', 24);
    v.ui.dispatch('setA');
    v.ui.dispatch('seek', 48);
    v.ui.dispatch('setB');
    v.toasts();
    v.route({ type: 'abQuery', then: 'ffmpeg' });
    v.route({ type: 'abQuery', then: 'clip' });
    v.route({ type: 'abQuery' });
    out['capture/ab-query'] = cap();
    v.route({ type: 'exportGrab', id: 7, frame: 30 });
    await flush();
    await new Promise((r) => setTimeout(r, 5));
    await flush();
    out['capture/export-grab'] = cap();
    v.route({ type: 'exportEnd' });
    out['capture/export-end'] = cap();
  }
  await captionSteps(t, out, false);
  noticeSteps(t, out, true);
  await captionSteps(t, out, true);
  return out;
}

test('notices, callout, overlay, inspection, capture and captions look and behave as recorded', async (t) => {
  const got = await record(t);
  if (process.env.UPDATE_SNAPSHOT) {
    fs.mkdirSync(path.dirname(SNAPSHOT), { recursive: true });
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(got, null, 1)}\n`);
  }
  const want = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
  assert.deepEqual(Object.keys(got), Object.keys(want));
  for (const k of Object.keys(want)) assert.deepEqual(got[k], want[k], k);
});
