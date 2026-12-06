'use strict';
// The Folder Rail over the production composition root (media/player-unified.js, the VS Code page platform and wire):
// filter, cursor, carry across videos, incremental updates, and no rail on a URL page.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('folder_rail_sim');

const clip = (id) => ({ id, name: `${id.toLowerCase()}.mp4`, fps: 30, frames: 90, width: 1280, height: 720 });
const CLIPS = [clip('A'), clip('B'), clip('C')];
const ENTRIES = [{ id: 'dir:1', name: 'renders', kind: 'dir' }, ...CLIPS.map((c) => ({ id: c.id, name: c.name, kind: 'video' }))];
const railSent = (page, n, op) => page.posted.slice(n).filter((m) => m.type === 'rail' && m.op === op);
const strip = ({ page: _p, boot: _b, ...m }) => m;
const rowsOf = (page) => page.doc.getElementById('railList').querySelectorAll('.r-row');
const cursorOf = (page) => {
  const cur = rowsOf(page).filter((r) => r.classList.contains('cur'));
  return cur.length ? cur[0].getAttribute('data-id') : null;
};
const key = (el, k) => el.fire('keydown', { key: k });

function listedPage(page) {
  page.open().settle();
  const $ = (id) => page.doc.getElementById(id);
  page.send({ type: 'rail', op: 'pos', index: 0, count: 3 });
  $('capCount').click();
  page.send({ type: 'rail', op: 'list', gen: 2, crumb: 'shots', current: 'A', entries: ENTRIES });
  page.settle();
  return $;
}

test('filter and cursor: the list keys move one cursor over the filtered rows and Enter opens with the carry', () => {
  withPage('rail-cursor', { clips: CLIPS }, (page) => {
    const $ = listedPage(page);
    assert.deepStrictEqual(rowsOf(page).map((r) => r.getAttribute('data-id')), ['dir:1', 'A', 'B', 'C']);
    const list = $('railList');
    list.focus();
    list.fire('focus', { bubbles: false });
    assert.strictEqual(cursorOf(page), 'A', 'focus starts on the playing video');
    key(list, 'ArrowDown');
    assert.strictEqual(cursorOf(page), 'B');
    $('railFilter').value = 'c.';
    $('railFilter').fire('input');
    assert.deepStrictEqual(rowsOf(page).map((r) => r.getAttribute('data-id')), ['C']);
    assert.strictEqual(cursorOf(page), null, 'the filtered-out cursor is gone');
    const n = page.posted.length;
    key($('railFilter'), 'Enter');
    assert.strictEqual(cursorOf(page), 'C', 'Enter in the filter starts the cursor on the first row');
    assert.deepStrictEqual(railSent(page, n, 'activate').map(strip),
      [{ type: 'rail', op: 'activate', gen: 2, id: 'C', rail: { open: true, width: 200, filter: 'c.', onEnd: 'off' } }]);
  });
});

test('incremental updates: meta patches and members change rows in place', () => {
  withPage('rail-updates', { clips: CLIPS }, (page) => {
    const $ = listedPage(page);
    const rowB = rowsOf(page).find((r) => r.getAttribute('data-id') === 'B');
    page.send({ type: 'rail', op: 'meta', gen: 2, patches: [{ id: 'B', duration: 3725 }] });
    page.settle();
    assert.strictEqual(rowsOf(page).find((r) => r.getAttribute('data-id') === 'B'), rowB, 'the same row');
    assert.strictEqual(rowB.querySelector('.r-col').textContent, '1:02:05');
    page.send({ type: 'rail', op: 'meta', gen: 1, patches: [{ id: 'B', duration: 5 }] });
    page.settle();
    assert.strictEqual(rowB.querySelector('.r-col').textContent, '1:02:05', 'a stale generation changes nothing');
    page.send({ type: 'rail', op: 'pos', index: 2, count: 7 });
    page.settle();
    assert.strictEqual($('railPos').textContent, '3/7');
  });
});

test('the carry: the launch carry and a later handoff restore the rail; the capsule sends it with the neighbour', () => {
  const cfg = { railCarry: { open: true, width: 280, filter: 'b', onEnd: 'loop' } };
  withPage('rail-carry', { clips: CLIPS, cfg }, (page) => {
    page.open().settle();
    const $ = (id) => page.doc.getElementById(id);
    assert.strictEqual($('rail').hidden, false, 'open from the launch carry');
    assert.strictEqual($('railFilter').value, 'b');
    assert.strictEqual($('rail').style.getPropertyValue('--rail-w'), '280px');
    page.send({ type: 'rail', op: 'pos', index: 1, count: 3 });
    page.settle();
    const n = page.posted.length;
    $('capNext').click();
    const next = page.posted.slice(n).filter((m) => m.type === 'neighbour').map(strip);
    assert.deepStrictEqual(next, [{ type: 'neighbour', d: 1, rail: { open: true, width: 280, filter: 'b', onEnd: 'loop' } }]);
    page.send({ type: 'railHandoff', id: 4, rail: { open: false, width: 200, filter: '' }, onEnd: 'off', fromAutoNext: false });
    page.settle();
    assert.deepStrictEqual([$('rail').hidden, $('railFilter').value, $('rail').style.getPropertyValue('--rail-w')], [true, '', '200px']);
  });
});

test('a URL page has no rail: rail messages change nothing and Shift+N still asks the host', () => {
  withPage('rail-url', { clips: CLIPS, folder: false }, (page) => {
    page.open().settle();
    assert.strictEqual(page.doc.getElementById('rail'), null);
    page.send({ type: 'rail', op: 'list', gen: 2, crumb: 'shots', current: 'A', entries: ENTRIES });
    page.settle();
    const n = page.posted.length;
    page.doc.body.fire('keydown', { key: 'N', shiftKey: true });
    assert.deepStrictEqual(page.posted.slice(n).filter((m) => m.type === 'neighbour').map(strip), [{ type: 'neighbour', d: 1 }]);
  });
});

done();
