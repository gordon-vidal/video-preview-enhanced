'use strict';
// The Folder Rail's rows and rules in the headless session (media/session/FolderRail.ts): no document, only the port
// it asks the host through and the view it projects; plus the wire codec of the rail's host messages.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { finish } = require('../lib/finish');
const Session = require('../../media/dist/session-core');

after(() => finish('folder rail session: all tests ran'));

const ENTRIES = [
  { id: 'up', name: '..', kind: 'up' }, { id: 'd', name: 'renders', kind: 'dir' },
  { id: 'a', name: 'a.mp4', kind: 'video' }, { id: 'b', name: 'b.mov', kind: 'video' }, { id: 'f', name: 'notes.txt', kind: 'file' },
];

function rail(o = {}) {
  const calls = [];
  const toasts = [];
  const port = new Proxy({}, { get: (_t, name) => (...args) => calls.push([name, ...args]) });
  let onEnd = 'off';
  let t = 0;
  const r = new Session.FolderRail({
    port, toast: (text) => toasts.push(text), onEnd: () => onEnd, time: () => t, config: o.config, compare: o.compare,
  });
  const list = (e = {}) => r.receive({ type: 'list', gen: 3, crumb: 'shots', entries: ENTRIES, current: 'a', error: null, from: null, members: [], count: 0, ...e });
  return {
    r, calls, toasts, list, view: () => r.view.value, last: () => calls[calls.length - 1],
    setOnEnd: (m) => { onEnd = m; }, setTime: (s) => { t = s; },
  };
}

test('the config: width clamped, a known column, playable unless false, dock unless overlay', () => {
  const v = rail({ config: { width: 999, column: 'size', playable: false, layout: 'overlay' } }).view();
  assert.deepEqual([v.width, v.column, v.columnLabel, v.playable, v.layout], [360, 'size', 'Size', false, 'overlay']);
  const d = rail({ config: { width: 'x', column: '<b>' } }).view();
  assert.deepEqual([d.width, d.column, d.playable, d.layout, d.empty], [218, 'duration', true, 'dock', 'Loading…']);
});

test('rows: the filter, the playable switch and the row facts the view draws', () => {
  const { r, list, view } = rail();
  list();
  assert.deepEqual(view().rows.map((x) => x.id), ['up', 'd', 'a', 'b']);
  const [up, d, a, b] = view().rows;
  assert.deepEqual([up.col, d.col, a.col, b.col], [null, '', '—', '—']);
  assert.deepEqual([a.active, a.canCompare, b.canCompare, d.canCompare], [true, false, true, true]);
  assert.deepEqual([b.compareLabel, d.compareLabel, d.compareTitle], ['Compare with b.mov', 'Compare all videos in folder renders', 'Compare all videos in folder']);
  r.togglePlayable();
  assert.deepEqual(view().rows.map((x) => x.id), ['up', 'd', 'a', 'b', 'f']);
  r.setFilter(' B.');
  assert.deepEqual(view().rows.map((x) => x.id), ['b'], 'case-insensitive, no parent while filtering');
  r.setFilter('zzz');
  assert.equal(view().empty, 'No matching files');
  r.setColumn('none');
  assert.equal(view().columnLabel, 'Column');
});

test('opening a row, by its kind: a file says why not, the playing one does nothing, folders browse, videos carry', () => {
  const { r, calls, toasts, list, last, setOnEnd } = rail();
  list();
  r.togglePlayable();
  calls.length = 0;
  r.activate('f');
  assert.deepEqual([calls, toasts], [[], ['Not a video file']]);
  r.activate('a');
  r.activate('nope');
  assert.deepEqual(calls, []);
  r.activate('d');
  assert.deepEqual(last(), ['browse', 3, 'd']);
  r.activate('up');
  assert.deepEqual(last(), ['browse', 3, 'up']);
  setOnEnd('next');
  r.setFilter('b');
  r.activate('b');
  assert.deepEqual(last(), ['activate', 3, 'b', { open: false, width: 218, filter: 'b', onEnd: 'next' }]);
  r.activate('d');
  assert.deepEqual(last()[0], 'activate', 'a filtered-out row is not opened');
});

test('Compare: the button and D, by kind; the time comes from the clock', () => {
  const { r, calls, list, last, setTime } = rail();
  list();
  setTime(12.5);
  r.compareRow('b');
  assert.deepEqual(last(), ['compare', 3, 'b', 12.5]);
  r.compareRow('d');
  assert.deepEqual(last(), ['compareFolder', 3, 'd']);
  const n = calls.length;
  r.setCursor('a');
  assert.equal(r.compareCursor(), false, 'D on the playing video means nothing');
  r.setCursor('up');
  assert.equal(r.compareCursor(), false);
  r.setCursor(null);
  assert.equal(r.compareCursor(), false);
  assert.equal(calls.length, n);
  r.setCursor('b');
  assert.equal(r.compareCursor(), true);
  assert.deepEqual(last(), ['compare', 3, 'b', 12.5]);
  r.setFilter('zz');
  r.browseUp();
  assert.deepEqual(last(), ['browse', 3, 'up'], 'Backspace finds the parent even when the filter hides it');
});

test('the cursor: focus picks the playing row, moves clamp, a filter or a new folder drops it, `from` sets it', () => {
  const { r, list, view } = rail();
  list();
  r.focusCursor();
  assert.equal(view().cursor, 'a');
  assert.deepEqual(view().rows.filter((x) => x.cursor).map((x) => x.id), ['a']);
  r.moveCursor(1);
  assert.equal(r.cursor, 'b');
  r.moveCursor(10);
  assert.equal(r.cursor, 'b');
  r.moveCursor(-1, true);
  assert.equal(r.cursor, 'b', 'End');
  r.moveCursor(0, true);
  assert.equal(r.cursor, 'up', 'Home');
  r.moveCursor(-10);
  assert.equal(r.cursor, 'up');
  r.setCursor(null);
  r.moveCursor(-1);
  assert.equal(r.cursor, 'b', 'up from nothing: the last row');
  r.setCursor('nope');
  assert.equal(r.cursor, null, 'only a shown row');
  r.setCursor('b');
  list({ gen: 4 });
  assert.equal(r.cursor, 'b', 'the same folder keeps it');
  list({ gen: 5, from: 'd' });
  assert.equal(r.cursor, 'd');
  list({ gen: 6, crumb: 'other' });
  assert.equal(r.cursor, null);
  r.setCursor('b');
  r.setFilter('a.');
  assert.equal(r.cursor, null, 'filtered out');
  r.setFilter('');
  assert.equal(r.cursor, null);
  r.focusCursor();
  assert.equal(r.cursor, 'a');
  r.setFilter('b');
  r.setCursor(null);
  r.focusCursor();
  assert.equal(r.cursor, 'b', 'the playing row hidden: the first row');
});

test('incremental updates: patches merge per row and per generation; members and the footer', () => {
  const { r, list, view } = rail();
  list();
  r.receive({ type: 'meta', gen: 3, patches: [{ id: 'b', duration: 75 }] });
  r.receive({ type: 'meta', gen: 3, patches: [{ id: 'b', size: 2048 }] });
  r.receive({ type: 'meta', gen: 2, patches: [{ id: 'b', duration: 1 }] });
  assert.equal(view().rows.find((x) => x.id === 'b').col, '1:15');
  r.setColumn('size');
  assert.equal(view().rows.find((x) => x.id === 'b').col, '2.0 KB');
  r.receive({ type: 'pos', index: 1, count: 4 });
  assert.deepEqual([view().footer, view().capsule], ['2/4', { shown: true, text: '2/4', label: 'Folder rail, video 2 of 4' }]);
  r.receive({ type: 'pos', index: NaN, count: 4 });
  assert.deepEqual([view().footer, view().capsule.shown, view().capsule.label], ['', false, 'Folder rail']);
  r.receive({ type: 'members', gen: 2, ids: ['b'], count: 2 });
  assert.equal(view().rows.find((x) => x.id === 'b').inCompare, false, 'stale');
  r.receive({ type: 'members', gen: 3, ids: ['b'], count: 2 });
  assert.equal(view().rows.find((x) => x.id === 'b').inCompare, true);
  list({ gen: 4 });
  assert.equal(view().rows.find((x) => x.id === 'b').col, '—', 'a new listing starts without patches');
});

test('Compare mode: the count in the footer, no capsule, no Compare buttons on videos; leaving restores the place', () => {
  const { r, calls, list, view } = rail();
  list();
  r.receive({ type: 'pos', index: 0, count: 3 });
  r.setCompare(true);
  assert.deepEqual([view().footer, view().capsule.shown], ['', false]);
  list({ gen: 4, members: ['a', 'b'], count: 2 });
  assert.equal(view().footer, '2 in Compare');
  assert.deepEqual(view().rows.filter((x) => x.canCompare).map((x) => x.id), ['d']);
  r.setFilter('b');
  assert.deepEqual(calls[calls.length - 1], ['filter', 'b'], 'Compare shares the filter with the host');
  r.receive({ type: 'pos', index: 2, count: 3 });
  assert.equal(view().footer, '3/3', 'the footer shows what changed last');
  r.setCompare(false);
  assert.deepEqual([view().footer, view().capsule.shown, view().rows.some((x) => x.inCompare)], ['3/3', true, false]);
  const n = calls.length;
  r.setFilter('');
  assert.equal(calls.length, n, 'one video does not share the filter');
});

test('open and close tell the host once; hover cards for files and videos only, gone on any re-listing', () => {
  const { r, calls, list, view, last } = rail();
  list();
  assert.equal(r.setOpen(true), true);
  assert.equal(r.setOpen(true), false);
  r.setOpen(false);
  assert.deepEqual(calls.map((c) => c[0]), ['opened', 'closed']);
  r.receive({ type: 'show', open: false });
  assert.equal(view().open, false);
  r.receive({ type: 'show', open: true });
  assert.equal(view().open, true);
  r.receive({ type: 'meta', gen: 3, patches: [{ id: 'b', duration: 61, width: 1920, height: 1080, codec: 'h264' }] });
  r.hoverEnter('b');
  assert.deepEqual(last(), ['hover', 3, 'b']);
  assert.deepEqual(view().hover, { id: 'b', name: 'b.mov', line1: '1:01 · — · —', line2: '1920×1080 · H264' });
  r.receive({ type: 'meta', gen: 3, patches: [{ id: 'b', size: 1024 * 1024 }] });
  assert.equal(view().hover.line1, '1:01 · 1.0 MB · —', 'a patch refreshes the card');
  r.hoverEnter('d');
  assert.equal(view().hover, null);
  r.hoverEnter('b');
  r.hoverLeave();
  assert.deepEqual([last(), view().hover], [['hover', 3, null], null]);
  r.hoverEnter('b');
  list({ gen: 4 });
  assert.equal(view().hover, null);
});

test('the carry: what goes to the next video, and the rail as the last one left it', () => {
  const { r, calls, last, setOnEnd } = rail();
  setOnEnd('loop');
  r.adopt({ open: true, width: 300, filter: 'x' });
  assert.deepEqual(r.carry(), { open: true, width: 300, filter: 'x', onEnd: 'loop' });
  r.go(1);
  assert.deepEqual(last(), ['neighbour', 1, false, { open: true, width: 300, filter: 'x', onEnd: 'loop' }]);
  r.go(-1, true);
  assert.deepEqual(last().slice(0, 3), ['neighbour', -1, true]);
  r.adopt({ open: false, width: 9999 });
  assert.deepEqual(r.carry(), { open: false, width: 360, filter: '', onEnd: 'loop' });
  r.adopt(null);
  r.adopt({ width: 0 });
  assert.equal(r.carry().width, 360, 'no width keeps the width');
  assert.deepEqual(calls.filter((c) => c[0] === 'opened' || c[0] === 'closed').map((c) => c[0]), ['opened', 'closed']);
});

test('the rows in view: a 25 px row pitch, two either side, only while open with a listing', () => {
  const { r, calls, list } = rail();
  r.setOpen(true);
  r.reportVisible(0, 100);
  assert.equal(calls.filter((c) => c[0] === 'visible').length, 0, 'nothing listed yet');
  list();
  r.reportVisible(50, 25);
  assert.deepEqual(calls.pop(), ['visible', 3, ['up', 'd', 'a', 'b']]);
  r.setOpen(false);
  r.reportVisible(0, 100);
  assert.notEqual(calls[calls.length - 1][0], 'visible');
});

test('the wire: host messages decode to events, intents encode as src/folder-rail.js reads them', () => {
  const of = Session.folderRailEventOf;
  assert.equal(of({ type: 'tiles' }), null);
  assert.equal(of({ type: 'rail', op: 'nope' }), null);
  assert.deepEqual(of({ type: 'rail', op: 'list', gen: 2, crumb: 'c', entries: [{ id: 'x', name: 'x', kind: 'video' }, { id: 1 }, { id: 'y', name: 'y', kind: 'odd' }], current: 'x', from: '' }),
    { type: 'list', gen: 2, crumb: 'c', entries: [{ id: 'x', name: 'x', kind: 'video' }], current: 'x', error: null, from: null, members: [], count: 0 });
  assert.deepEqual(of({ type: 'rail', op: 'meta', gen: 2, patches: [{ id: 'x', duration: 3, codec: 'h264', junk: 1 }, null] }),
    { type: 'meta', gen: 2, patches: [{ id: 'x', duration: 3, codec: 'h264' }] });
  assert.equal(of({ type: 'rail', op: 'meta', gen: 2 }), null);
  assert.deepEqual(of({ type: 'rail', op: 'members', gen: 2, ids: ['a', 3], count: '2' }), { type: 'members', gen: 2, ids: ['a'], count: 2 });
  assert.deepEqual(of({ type: 'rail', op: 'layout', layout: 'x' }), { type: 'layout', layout: 'dock' });
  assert.deepEqual(of({ type: 'rail', op: 'pos', index: '1', count: 4 }), { type: 'pos', index: 1, count: 4 });

  const trap = JSON.parse('{"toString":0}');
  assert.deepEqual(of({ type: 'rail', op: 'pos', index: trap, count: 5 }), { type: 'pos', index: -1, count: 5 });
  assert.deepEqual(of({ type: 'rail', op: 'pos', index: [trap], count: trap }), { type: 'pos', index: -1, count: 0 });
  assert.deepEqual(of({ type: 'rail', op: 'pos', index: true, count: '' }), { type: 'pos', index: -1, count: 0 });
  assert.deepEqual(of({ type: 'rail', op: 'pos', index: '1e400', count: ' 3 ' }), { type: 'pos', index: -1, count: 3 });
  assert.deepEqual(of({ type: 'rail', op: 'list', gen: 2, crumb: trap, entries: trap, current: trap, count: trap, members: trap }),
    { type: 'list', gen: 2, crumb: '', entries: [], current: null, error: null, from: null, members: [], count: 0 });
  assert.deepEqual(of({ type: 'rail', op: 'list', gen: trap, crumb: ['a'], count: [2] }),
    { type: 'list', gen: 0, crumb: '', entries: [], current: null, error: null, from: null, members: [], count: 0 });
  assert.deepEqual(of({ type: 'rail', op: 'members', gen: 2, ids: [], count: trap }), { type: 'members', gen: 2, ids: [], count: 0 });
  assert.deepEqual(of({ type: 'rail', op: 'meta', gen: 2, patches: [{ id: trap }, { id: 'x', duration: trap, codec: trap }] }),
    { type: 'meta', gen: 2, patches: [{ id: 'x' }] });
  assert.deepEqual(of({ type: 'rail', op: 'show', open: trap }), { type: 'show', open: false });

  const sent = [];
  const w = new Session.FolderRailWire((m) => sent.push(m));
  const carry = { open: true, width: 200, filter: '', onEnd: 'off' };
  w.opened(); w.closed(); w.prefs({ width: 200, column: 'size', playable: false }); w.browse(1, 'd'); w.activate(1, 'a', carry);
  w.compare(1, 'b', 2); w.compareFolder(1, 'd'); w.hover(1, null); w.visible(1, ['a']); w.filter('q');
  w.neighbour(1, false, carry); w.neighbour(-1, true, carry);
  assert.deepEqual(sent, [
    { type: 'rail', op: 'open' }, { type: 'rail', op: 'close' },
    { type: 'rail', op: 'prefs', width: 200, column: 'size', playable: false }, { type: 'rail', op: 'browse', gen: 1, id: 'd' },
    { type: 'rail', op: 'activate', gen: 1, id: 'a', rail: carry }, { type: 'rail', op: 'compare', gen: 1, id: 'b', t: 2 },
    { type: 'rail', op: 'compareFolder', gen: 1, id: 'd' }, { type: 'rail', op: 'hover', gen: 1, id: null },
    { type: 'rail', op: 'visible', gen: 1, ids: ['a'] }, { type: 'rail', op: 'filter', filter: 'q' },
    { type: 'neighbour', d: 1, rail: carry }, { type: 'neighbour', d: -1, auto: true, rail: carry },
  ]);
});

test('formatting: durations, sizes, dates and the hover lines', () => {
  assert.equal(Session.fmtDuration(75.2), '1:15');
  assert.equal(Session.fmtDuration(3725), '1:02:05');
  assert.equal(Session.fmtDuration(0), '—');
  assert.equal(Session.fmtSize(2150), '2.1 KB');
  assert.equal(Session.fmtSize(412 * 1024 * 1024), '412 MB');
  assert.equal(Session.fmtSize(undefined), '—');
  const now = new Date(2026, 10, 24, 18, 0).getTime();
  assert.equal(Session.fmtModified(new Date(2026, 10, 24, 14, 22).getTime(), now), '14:22');
  assert.equal(Session.fmtModified(new Date(2026, 10, 22, 9, 0).getTime(), now), 'Nov 22');
  assert.equal(Session.fmtModified(new Date(2024, 2, 5).getTime(), now), '2024-03-05');
  assert.deepEqual(Session.hoverLines('file', { size: 10 }), ['10 B · —', '']);
  assert.equal(Session.clampWidth(100), 176);
  assert.equal(Session.clampWidth('abc'), 218);
});
