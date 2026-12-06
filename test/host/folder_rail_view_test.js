'use strict';
// The Folder Rail at the page boundary, on the real markup: rows, filter, cursor, keys, focus, hover, incremental
// updates, the carry across videos and what the host hears.
const { routeHostMessage } = require('../../media/dist/session-core');
const { finish } = require('../lib/finish');
const { transport } = require('../../media/dist/playback-core');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
after(() => finish('folder rail view: all tests ran'));
const { createDom, Element, Node } = require('./fake-dom');
const { unifiedHtml } = require('../../src/unified-html');
const VpePlayerUi = require('../../media/player-ui');
const { createFakeEngine } = require('../../tools/mockup/fake-engine');
const { createFakePlatform } = require('../../tools/mockup/fake-platform');
const { createPageSession } = require('./fakes/page-session');

const widgets = {
  VpeUi: require('../../media/ui-primitives'),
  VpeAbLoop: require('../../media/abloop'),
  VpeAutoplay: require('../../media/autoplay'),
  VpeTime: require('../../media/timefmt'),
  VpePicture: require('../../media/picture'),
  VpePlayerUiInput: require('../../media/player-ui-input'),
  CompareGrid: require('../../media/compare-grid'),
  VpeWebviewUi: require('../../media/dist/webview-ui'),
  VpeSession: require('../../media/dist/session-core'),
};

function viewer(t, { folder = true, count = 1, platform: given = null } = {}) {
  const html = unifiedHtml({ cspSource: 'csp:', uri: (file) => 'u/' + file, base: 'b', loader: 'l.js', nonce: 'N', cfg: {}, folder });
  const { doc, win, $, setRect } = createDom(/<body[^>]*>([^]*)<\/body>/.exec(html)[1]);
  setRect($('stage'), { width: 680, height: 370 });
  if ($('railList')) { setRect($('railList'), { width: 218, height: 100 }); $('railList').scrollTop = 0; }
  const globals = {
    document: doc, window: win, Element, HTMLElement: Element, Node,
    VpeRangeDrag: require('../../media/range-drag'), VpeWebviewUi: widgets.VpeWebviewUi,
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
  const messages = [];
  const host = { post: (msg) => messages.push(msg) };
  const platform = given || createFakePlatform({ send: (msg) => messages.push(msg) });
  const tiles = engine.clips.slice(0, count).map((clip) => clip.id);
  const session = createPageSession({ host, engine, win });
  ui = VpePlayerUi.create({
    transport, doc, win, engine, host, widgets, stateApi: require('../../media/player-state'),
    session, plan: session, platform,
    initial: { tiles, layout: 'grid', frame: 0 }, prefs: { muted: false }, tickMs: 0,
  });
  ui.render();
  const fromHost = (m) => routeHostMessage(m, { platform, session, view: ui });
  const sent = (op) => messages.filter((m) => m.type === 'rail' && (!op || m.op === op));
  return { $, doc, win, ui, fromHost, messages, sent, clips: engine.clips, platform };
}

const key = (el, k, o = {}) => el.fire('keydown', { key: k, ...o });
const rowOf = ($, id) => $('railList').querySelector(`.r-row[data-id="${id}"]`);
const names = ($) => $('railList').querySelectorAll('.r-name').map((el) => el.textContent);
const cursorId = ($) => {
  const rows = $('railList').querySelectorAll('.r-row').filter((r) => r.classList.contains('cur'));
  assert.ok(rows.length <= 1, 'one cursor at most');
  return rows.length ? rows[0].getAttribute('data-id') : null;
};

/** The rail opened from the capsule, with a listing of three videos, a folder, a text file and the parent. */
function listed(t, o) {
  const v = viewer(t, o);
  const { $, ui, fromHost, clips } = v;
  fromHost({ type: 'rail', op: 'pos', index: 0, count: 3 });
  $('capCount').click();
  const [a, b, c] = clips;
  const entries = [
    { id: 'up:0', name: '..', kind: 'up' }, { id: 'dir:1', name: 'renders', kind: 'dir' },
    ...[a, b, c].map(({ id, name }) => ({ id, name, kind: 'video' })), { id: 'file:2', name: 'notes.txt', kind: 'file' },
  ];
  const list = (o2 = {}) => fromHost({ type: 'rail', op: 'list', gen: 5, crumb: 'clips / dailies', current: a.id, entries, ...o2 });
  list();
  return { ...v, a, b, c, entries, list };
}

test('a listing shows its rows, crumb and place; the empty and loading states have their text', (t) => {
  const { $, ui, fromHost, a, b, c } = listed(t);
  assert.deepEqual(names($), ['..', 'renders', a.name, b.name, c.name]);
  assert.equal($('railCrumb').textContent, 'clips / dailies');
  assert.equal($('railCrumb').title, 'clips / dailies');
  assert.equal($('railPos').textContent, '1/3');
  assert.equal($('capCount').textContent, '1/3');
  assert.equal($('capCount').getAttribute('aria-label'), 'Folder rail, video 1 of 3');
  const rowA = rowOf($, a.id);
  assert.equal(rowA.id, `rail-${a.id.replace('.', '-')}`);
  assert.equal(rowA.getAttribute('role'), 'option');
  assert.ok(rowA.classList.contains('active'));
  assert.equal(rowOf($, 'up:0').title, 'Parent folder');
  assert.equal(rowOf($, b.id).querySelector('.r-name').title, b.name);
  assert.equal(rowOf($, b.id).querySelector('.r-cmp').getAttribute('aria-label'), `Compare with ${b.name}`);
  assert.equal(rowOf($, 'dir:1').querySelector('.r-cmp').getAttribute('aria-label'), 'Compare all videos in folder renders');
  assert.equal(rowOf($, a.id).querySelector('.r-cmp'), null, 'the playing video has no Compare button');
  fromHost({ type: 'rail', op: 'list', gen: 6, crumb: 'x', entries: [] });
  assert.equal($('railList').querySelector('.r-empty').textContent, 'Empty folder');
  fromHost({ type: 'rail', op: 'list', gen: 7, crumb: 'x', entries: [], error: 'Cannot read this folder' });
  assert.equal($('railList').querySelector('.r-empty').textContent, 'Cannot read this folder');
});

test('the list keyboard: focus lands on the playing row, arrows, Home, End and paging move one cursor', (t) => {
  const { $, a, b, c } = listed(t);
  const list = $('railList');
  list.focus();
  list.fire('focus', { bubbles: false });
  assert.equal(cursorId($), a.id, 'focus starts at the playing video');
  assert.equal(list.getAttribute('aria-activedescendant'), rowOf($, a.id).id);
  key(list, 'ArrowDown');
  assert.equal(cursorId($), b.id);
  key(list, 'End');
  assert.equal(cursorId($), c.id);
  key(list, 'ArrowDown');
  assert.equal(cursorId($), c.id, 'stops at the last row');
  key(list, 'Home');
  assert.equal(cursorId($), 'up:0');
  key(list, 'ArrowUp');
  assert.equal(cursorId($), 'up:0', 'stops at the first row');
  key(list, 'PageDown');
  assert.equal(cursorId($), c.id, 'ten rows down, clamped');
  key(list, 'PageUp');
  assert.equal(cursorId($), 'up:0');
  assert.equal(list.getAttribute('aria-activedescendant'), rowOf($, 'up:0').id);
});

test('Enter, D and Backspace in the list: open, browse, compare and the parent, each by its rule', (t) => {
  const { $, messages, sent, a, b } = listed(t);
  const list = $('railList');
  list.focus();
  list.fire('focus', { bubbles: false });
  const before = messages.length;
  key(list, 'Enter');
  assert.equal(messages.length, before, 'Enter on the playing video does nothing');
  key(list, 'ArrowDown');
  key(list, 'Enter');
  assert.deepEqual(sent('activate').pop(), { type: 'rail', op: 'activate', gen: 5, id: b.id, rail: { open: true, width: 200, filter: '', onEnd: 'off' } });
  key(list, 'd');
  assert.deepEqual(sent('compare').pop(), { type: 'rail', op: 'compare', gen: 5, id: b.id, t: 0 });
  const n = messages.length;
  key(list, 'd', { ctrlKey: true });
  key(list, 'ArrowUp');
  key(list, 'd');
  assert.equal(messages.length, n, 'Ctrl+D and D on the playing video send nothing');
  key(list, 'ArrowUp');
  assert.equal(cursorId($), 'dir:1');
  key(list, 'd');
  assert.deepEqual(sent('compareFolder').pop(), { type: 'rail', op: 'compareFolder', gen: 5, id: 'dir:1' });
  key(list, 'Enter');
  assert.deepEqual(sent('browse').pop(), { type: 'rail', op: 'browse', gen: 5, id: 'dir:1' });
  key(list, 'Backspace');
  assert.deepEqual(sent('browse').pop(), { type: 'rail', op: 'browse', gen: 5, id: 'up:0' });
  assert.equal(sent().filter((m) => m.op === 'activate' && m.id === a.id).length, 0);
});

test('a text file is shown only without the playable filter, and opening it says why it does not play', (t) => {
  const { $, sent } = listed(t);
  assert.equal(rowOf($, 'file:2'), null);
  $('railPlayable').click();
  assert.deepEqual(sent('prefs').pop(), { type: 'rail', op: 'prefs', width: 200, column: 'duration', playable: false });
  const row = rowOf($, 'file:2');
  assert.ok(row.classList.contains('dim'));
  row.click();
  assert.equal(cursorId($), 'file:2', 'a click moves the cursor');
  assert.equal(sent('activate').length, 0);
  assert.equal($('toast').textContent, 'Not a video file');
});

test('the filter box: typing filters, Down and Enter go to the list, Escape clears and then closes', (t) => {
  const { $, doc, sent, b } = listed(t);
  const filter = $('railFilter');
  filter.value = 'RAW';
  filter.fire('input');
  assert.deepEqual(names($), [b.name]);
  key(filter, 'ArrowDown');
  assert.equal(doc.activeElement, $('railList'));
  assert.equal(cursorId($), b.id, 'Down starts the cursor at the first row');
  filter.focus();
  key(filter, 'Enter');
  assert.deepEqual(sent('activate').pop().rail, { open: true, width: 200, filter: 'RAW', onEnd: 'off' });
  filter.value = 'zzz';
  filter.fire('input');
  assert.equal($('railList').querySelector('.r-empty').textContent, 'No matching files');
  assert.equal(cursorId($), null, 'a filtered-out cursor is dropped');
  key(filter, 'Escape');
  assert.equal(filter.value, '');
  assert.equal($('rail').hidden, false, 'the first Escape clears the filter');
  assert.equal(cursorId($), null, 'and the dropped cursor stays dropped');
  key(filter, 'Escape');
  assert.equal($('rail').hidden, true, 'the second closes the rail');
  assert.deepEqual(sent('close').length, 1);
});

test('Escape in the list closes the rail and gives focus back to the opener', (t) => {
  const { $, doc, sent } = listed(t);
  const list = $('railList');
  list.focus();
  key(list, 'Escape');
  assert.equal($('rail').hidden, true);
  assert.equal(doc.activeElement, $('capCount'));
  assert.equal($('capCount').getAttribute('aria-expanded'), 'false');
  assert.equal(sent('close').length, 1);
});

test('the cursor survives a new listing of the same folder, moves to `from`, and resets in another folder', (t) => {
  const { $, ui, fromHost, list, entries, c } = listed(t);
  const el = $('railList');
  el.focus();
  el.fire('focus', { bubbles: false });
  key(el, 'End');
  assert.equal(cursorId($), c.id);
  list({ gen: 6 });
  assert.equal(cursorId($), c.id, 'same crumb: the cursor stays');
  list({ gen: 7, from: 'dir:1' });
  assert.equal(cursorId($), 'dir:1', 'from: the folder just left');
  fromHost({ type: 'rail', op: 'list', gen: 8, crumb: 'clips / dailies / renders', entries });
  assert.equal(cursorId($), null, 'another folder starts without a cursor');
});

test('incremental updates: meta patches fill the column in place, stale ones are dropped; members mark rows', (t) => {
  const { $, ui, fromHost, sent, a, b, c } = listed(t);
  const row = rowOf($, b.id);
  assert.equal(row.querySelector('.r-col').textContent, '—');
  fromHost({ type: 'rail', op: 'meta', gen: 5, patches: [{ id: b.id, duration: 75, size: 3 * 1024 * 1024 }, { id: 'dir:1', mtime: 1 }] });
  assert.equal(rowOf($, b.id), row, 'the row is patched, not rebuilt');
  assert.equal(row.querySelector('.r-col').textContent, '1:15');
  fromHost({ type: 'rail', op: 'meta', gen: 4, patches: [{ id: b.id, duration: 3600 }] });
  assert.equal(row.querySelector('.r-col').textContent, '1:15', 'an older generation is ignored');
  $('railColBtn').click();
  assert.equal($('railColMenu').hidden, false);
  $('railColMenu').querySelector('[data-col="size"]').click();
  assert.equal($('railColMenu').hidden, true);
  assert.equal($('railColBtn').textContent, 'Size ▾');
  assert.equal(rowOf($, b.id).querySelector('.r-col').textContent, '3.0 MB', 'the merged patch keeps every field');
  assert.deepEqual(sent('prefs').pop(), { type: 'rail', op: 'prefs', width: 200, column: 'size', playable: true });
  fromHost({ type: 'rail', op: 'members', gen: 4, ids: [c.id], count: 2 });
  assert.equal(rowOf($, c.id).classList.contains('in-cmp'), false, 'stale members are ignored');
  fromHost({ type: 'rail', op: 'members', gen: 5, ids: [c.id], count: 2 });
  assert.ok(rowOf($, c.id).classList.contains('in-cmp'));
  assert.equal(rowOf($, c.id).getAttribute('aria-selected'), 'true');
  assert.equal(rowOf($, a.id).getAttribute('aria-selected'), 'true', 'the playing row stays selected');
});

test('hovering a video row shows its card and tells the host; a patch refreshes the card', (t) => {
  const { $, ui, fromHost, sent, b } = listed(t);
  rowOf($, b.id).fire('mouseenter', { bubbles: false });
  assert.deepEqual(sent('hover').pop(), { type: 'rail', op: 'hover', gen: 5, id: b.id });
  assert.equal($('railHover').hidden, false);
  assert.equal($('railHoverName').textContent, b.name);
  fromHost({ type: 'rail', op: 'meta', gen: 5, patches: [{ id: b.id, duration: 61, width: 1920, height: 1080, codec: 'h264' }] });
  assert.match($('railHoverLine1').textContent, /^1:01 · — · —$/);
  assert.equal($('railHoverLine2').textContent, '1920×1080 · H264');
  rowOf($, b.id).fire('mouseleave', { bubbles: false });
  assert.deepEqual(sent('hover').pop(), { type: 'rail', op: 'hover', gen: 5, id: null });
  assert.equal($('railHover').hidden, true);
  rowOf($, 'dir:1').fire('mouseenter', { bubbles: false });
  assert.equal($('railHover').hidden, true, 'a folder has no card');
});

test('the rows in view are reported after the list settles', async (t) => {
  const { win, sent, a, b, c } = listed(t);
  await new Promise((r) => setTimeout(r, 90));
  for (const x of win.timers.splice(0)) if (x && x.ms === 60) x.fn();
  const v = sent('visible').pop();
  assert.ok(v, 'one report');
  assert.equal(v.gen, 5);
  assert.deepEqual(v.ids, ['up:0', 'dir:1', a.id, b.id, c.id], 'the rows in the 100 px list, plus two either side');
});

test('the carry: a handoff restores open, width and filter; the capsule asks for a neighbour with it', (t) => {
  const { $, messages, platform } = listed(t);
  $('railClose').click();
  platform.fire({ type: 'folderHandoff', carry: { onEnd: 'loop', rail: { open: true, width: 300, filter: 'b' } }, fromAutoNext: false });
  assert.equal($('rail').hidden, false);
  assert.equal($('railFilter').value, 'b');
  assert.equal($('rail').style.getPropertyValue('--rail-w'), '300px');
  assert.equal($('railEndVal').textContent, 'Loop');
  $('capNext').click();
  assert.deepEqual(messages.filter((m) => m.type === 'neighbour').pop(),
    { type: 'neighbour', d: 1, rail: { open: true, width: 300, filter: 'b', onEnd: 'loop' } });
  $('capPrev').click();
  assert.equal(messages.filter((m) => m.type === 'neighbour').pop().d, -1);
  platform.fire({ type: 'folderHandoff', carry: { onEnd: null, rail: { open: false, width: 9999 } }, fromAutoNext: false });
  assert.equal($('rail').hidden, true);
  assert.equal($('railFilter').value, '');
  assert.equal($('rail').style.getPropertyValue('--rail-w'), '360px', 'a carried width is clamped');
});

test('the test hook reports the rail as the layer-3 cases read it', (t) => {
  const { ui, b } = listed(t);
  const s = ui.rail.snapshot();
  assert.deepEqual(Object.keys(s).sort(), ['autoplay', 'cap', 'capVisible', 'column', 'crumb', 'edgeHidden', 'edgeNear', 'filter',
    'gen', 'hover', 'layout', 'menus', 'open', 'openTabIndex', 'openTabRect', 'playable', 'pos', 'railRect', 'rows', 'stageRect', 'width']);
  assert.deepEqual([s.open, s.layout, s.width, s.column, s.playable, s.filter, s.crumb, s.gen, s.pos, s.autoplay, s.hover],
    [true, 'dock', 200, 'duration', true, '', 'clips / dailies', 5, '1/3', 'Off', null]);
  assert.deepEqual(s.cap, { hidden: false, text: '1/3' });
  assert.deepEqual(s.menus, { column: false, autoplay: false });
  assert.deepEqual(s.rows.find((r) => r.id === b.id),
    { id: b.id, name: b.name, kind: 'video', col: '—', active: false, inCompare: false, cmp: 'Compare with the playing video' });
});

test('only a cursor move or a new set of rows scrolls the list; hover and metadata leave it where the user put it', (t) => {
  const { $, ui, fromHost, list, b, c } = listed(t);
  const scrolled = [];
  const real = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.getAttribute('data-id')); };
  t.after(() => { Element.prototype.scrollIntoView = real; });
  const el = $('railList');
  key(el, 'ArrowDown');
  key(el, 'ArrowDown');
  assert.deepEqual(scrolled.splice(0), ['up:0', 'dir:1'], 'each cursor move reveals the cursor');
  rowOf($, c.id).fire('mouseenter', { bubbles: false });
  fromHost({ type: 'rail', op: 'meta', gen: 5, patches: [{ id: c.id, duration: 9 }, { id: b.id, duration: 4 }] });
  fromHost({ type: 'rail', op: 'members', gen: 5, ids: [b.id], count: 2 });
  fromHost({ type: 'rail', op: 'pos', index: 1, count: 3 });
  rowOf($, c.id).fire('mouseleave', { bubbles: false });
  assert.deepEqual(scrolled, [], 'no scroll without a cursor move');
  list({ gen: 6 });
  assert.deepEqual(scrolled.splice(0), ['dir:1'], 'a new listing of the folder reveals the kept cursor');
  $('railFilter').value = 'r';
  $('railFilter').fire('input');
  assert.deepEqual(scrolled.splice(0), ['dir:1'], 'so does a filter that keeps it');
});

/** A rail of its own on a page that has the markup but mounts none, with the lifetime the test controls. */
function bareRail(t, v = viewer(t, { platform: createFakePlatform({ capabilities: { folderRail: false } }) })) {
  const S = widgets.VpeSession;
  const posted = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const model = new S.FolderRail({ port: new S.FolderRailWire((m) => posted.push(m)), toast: assert.fail, onEnd: () => 'off', time: () => 0 });
  const view = widgets.VpeWebviewUi.FolderRailView.mount({
    doc: v.doc, rail: model, signal: lifetime.signal, onEnd: () => 'off', setOnEnd() {}, label: (m) => m,
  });
  view.show();
  const list = (gen) => view.receive(S.folderRailEventOf({
    type: 'rail', op: 'list', gen, crumb: 'c', current: 'a',
    entries: [{ id: 'a', name: 'a.mp4', kind: 'video' }, { id: 'b', name: 'b.mp4', kind: 'video' }],
  }));
  return { ...v, posted, lifetime, model, view, list };
}

test('an aborted mount leaves no live rows, no open menu and no captured pointer; a new mount takes over', (t) => {
  const v = bareRail(t);
  const { $, posted, lifetime, list } = v;
  list(5);
  const row = rowOf($, 'b');
  $('railResizer').fire('pointerdown', { button: 0, pointerId: 7, clientX: 100 });
  assert.ok($('railResizer').hasPointerCapture(7));
  $('railColBtn').click();
  assert.equal($('railColMenu').hidden, false);
  lifetime.abort();
  assert.equal($('railColMenu').hidden, true, 'the open menu closes');
  assert.equal($('railColBtn').getAttribute('aria-expanded'), 'false');
  assert.equal($('railResizer').hasPointerCapture(7), false, 'the drag lets go of its pointer');
  assert.equal($('rail').classList.contains('resizing'), false);
  assert.deepEqual($('railList').querySelectorAll('.r-row'), [], 'the rows are unmounted');
  const n = posted.length;
  row.click();
  row.querySelector('.r-cmp').click();
  row.fire('mouseenter', { bubbles: false });
  v.model.receive({ type: 'list', gen: 6, crumb: 'c', entries: [], current: null, error: null, from: null, members: [], count: 0 });
  assert.equal(posted.length, n, 'a row kept from before the abort asks the host nothing');
  assert.deepEqual($('railList').querySelectorAll('.r-row'), [], 'and the old model no longer draws');

  const next = bareRail(t, v);
  assert.deepEqual($('railList').querySelectorAll('.r-row'), [], 'the new mount starts blank before its listing');
  next.list(9);
  rowOf($, 'b').click();
  assert.deepEqual(next.posted.filter((m) => m.op === 'activate').map((m) => m.gen), [9]);
  assert.equal(posted.length, n);
});

test('the test hook reads columns and Compare buttons off the rendered rows', (t) => {
  const { $, ui, b, c } = listed(t);
  rowOf($, b.id).querySelector('.r-col').remove();
  rowOf($, c.id).querySelector('.r-cmp').remove();
  const rows = ui.rail.snapshot().rows;
  assert.equal(rows.find((r) => r.id === b.id).col, '', 'a missing cell reads empty');
  assert.equal(rows.find((r) => r.id === c.id).cmp, '', 'a missing button reads empty');
  rowOf($, b.id).remove();
  assert.equal(ui.rail.snapshot().rows.some((r) => r.id === b.id), false, 'a missing row is not reported');
});

test('a page without the rail markup (a URL) has no rail, and Shift+N still asks the host for the next file', (t) => {
  const { $, doc, ui, fromHost, messages } = viewer(t, { folder: false });
  assert.equal($('rail'), null);
  assert.equal(ui.rail, null);
  fromHost({ type: 'rail', op: 'list', gen: 1, crumb: 'x', entries: [{ id: 'v', name: 'v.mp4', kind: 'video' }] });
  doc.body.fire('keydown', { key: 'N', shiftKey: true });
  assert.deepEqual(messages.filter((m) => m.type === 'neighbour').pop(), { type: 'neighbour', d: 1 });
});

test('a host without folder support: the markup stays hidden, no rail, and no next-file requests', (t) => {
  const { $, doc, ui, fromHost, messages } = viewer(t, { platform: createFakePlatform({ capabilities: { folderRail: false } }) });
  assert.equal(ui.rail, null);
  assert.deepEqual([$('rail').hidden, $('railEdge').hidden, $('folderCap').hidden], [true, true, true]);
  fromHost({ type: 'rail', op: 'pos', index: 0, count: 3 });
  assert.equal($('folderCap').hidden, true);
  doc.body.fire('keydown', { key: 'N', shiftKey: true });
  assert.deepEqual(messages.filter((m) => m.type === 'neighbour' || m.type === 'rail'), []);
});
