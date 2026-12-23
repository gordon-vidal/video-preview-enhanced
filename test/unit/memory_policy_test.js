'use strict';
// media/engine/memory-policy.ts: one page's frame memory split between Compare tiles by role. The clock and Spotlight
// tiles get three times a secondary tile's share, hidden and off-screen tiles none, and every visible tile its floor.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { allocateTileMemory, DEFAULT_TILE_FLOOR_BYTES, TILE_WEIGHTS } = require('../../media/dist/engine-core');

const MB = 1e6;
const sum = (m) => [...m.values()].reduce((n, x) => n + x, 0);
const grid = (n, roles = {}) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, role: roles[i] ?? (i === 0 ? 'clock' : 'secondary') }));
const ROLES = ['clock', 'spotlight', 'secondary', 'offscreen', 'hidden'];

let n = 0;
async function test(name, fn) { await fn(); n++; console.log(`ok - ${name}`); }

(async () => {
  await test('weights: clock and Spotlight 3, secondary 1, off-screen and hidden 0', () => {
    assert.deepEqual({ ...TILE_WEIGHTS }, { clock: 3, spotlight: 3, secondary: 1, offscreen: 0, hidden: 0 });
  });

  await test('1, 8 and 16 tiles: never more than the total, the clock tile 3x a secondary one', () => {
    for (const count of [1, 8, 16]) {
      const total = 480 * MB;
      const a = allocateTileMemory(total, grid(count));
      assert.equal(a.size, count);
      assert.ok(sum(a) <= total, `${count} tiles: ${sum(a)} <= ${total}`);
      assert.ok(sum(a) >= total - count, `${count} tiles: nothing left unused but rounding`);
      if (count === 1) { assert.equal(a.get('t0'), total); continue; }
      const ratio = a.get('t0') / a.get('t1');
      assert.ok(Math.abs(ratio - 3) < 1e-6, `${count} tiles: clock/secondary ${ratio}`);
    }
  });

  await test('Spotlight and clock both get the top share; moving the Spotlight moves its share, the clock keeps its own', () => {
    const total = 400 * MB;
    const before = allocateTileMemory(total, grid(4, { 2: 'spotlight' }));
    assert.equal(before.get('t0'), before.get('t2'), 'clock and Spotlight alike');
    assert.ok(Math.abs(before.get('t2') / before.get('t1') - 3) < 1e-6);
    const after = allocateTileMemory(total, grid(4, { 3: 'spotlight' }));
    assert.ok(after.get('t0') > 0 && after.get('t0') === before.get('t0'), 'the clock keeps its share');
    assert.equal(after.get('t3'), before.get('t2'), 'the new Spotlight tile gets the hero share');
    assert.equal(after.get('t2'), before.get('t1'), 'the old one drops to a secondary share');
  });

  await test('hidden and off-screen tiles get 0; all hidden: nothing', () => {
    const a = allocateTileMemory(300 * MB, grid(4, { 2: 'hidden', 3: 'offscreen' }));
    assert.equal(a.get('t2'), 0);
    assert.equal(a.get('t3'), 0);
    assert.ok(Math.abs(a.get('t0') + a.get('t1') - 300 * MB) <= 2, 'the visible tiles share it all');
    const none = allocateTileMemory(300 * MB, grid(3, { 0: 'hidden', 1: 'hidden', 2: 'offscreen' }));
    assert.equal(sum(none), 0);
  });

  await test('tight budgets: every visible tile keeps its floor, floors shrink alike when they alone exceed the total', () => {
    const floor = DEFAULT_TILE_FLOOR_BYTES;
    // The weighted share of a secondary tile (total / 18 at 16 tiles) is below its floor: pinned there, the rest by weight.
    const total = 16 * floor + 3 * MB;
    const a = allocateTileMemory(total, grid(16));
    assert.ok(sum(a) <= total);
    for (const [id, bytes] of a) assert.ok(bytes >= floor - 1, `${id}: ${bytes} >= floor`);
    assert.ok(a.get('t0') > a.get('t1'), 'the clock gets the rest');
    const tiny = allocateTileMemory(8 * MB, grid(16));
    assert.ok(sum(tiny) <= 8 * MB);
    const shares = [...tiny.values()];
    assert.ok(shares.every((x) => x > 0 && Math.abs(x - shares[0]) <= 1), 'equal floors scale equally');
    const own = allocateTileMemory(10 * MB, [{ id: 'a', role: 'clock', minBytes: 6 * MB }, { id: 'b', role: 'secondary', minBytes: 6 * MB }]);
    assert.equal(own.get('a'), 5 * MB);
    assert.equal(own.get('b'), 5 * MB);
  });

  await test('property: random grids never exceed the total and never starve a visible tile', () => {
    let seed = 7;
    const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    for (let i = 0; i < 500; i++) {
      const count = 1 + Math.floor(rnd() * 16);
      const tiles = Array.from({ length: count }, (_, k) => ({
        id: `t${k}`, role: ROLES[Math.floor(rnd() * ROLES.length)], ...(rnd() < 0.3 ? { minBytes: rnd() * 20 * MB } : {}),
      }));
      const total = rnd() < 0.1 ? 0 : Math.floor(rnd() * 600 * MB);
      const a = allocateTileMemory(total, tiles);
      assert.ok(sum(a) <= total, `case ${i}: ${sum(a)} <= ${total}`);
      for (const t of tiles) {
        const bytes = a.get(t.id);
        assert.ok(Number.isInteger(bytes) && bytes >= 0, `case ${i}: ${t.id} ${bytes}`);
        if (TILE_WEIGHTS[t.role] === 0) assert.equal(bytes, 0);
      }
    }
    assert.equal(sum(allocateTileMemory(NaN, grid(3))), 0);
    assert.equal(sum(allocateTileMemory(-1, grid(3))), 0);
  });

  await test('page wiring: each decoder gets its share on tile, Spotlight, visibility and setting changes, once each', () => {
    const { TileBudgets } = require('../../media/dist/page-entry');
    const calls = [];
    const decoders = new Map();
    const decoder = (id) => ({ setBudget: (b) => calls.push([id, b]) });
    for (const id of ['a', 'b', 'c', 'd']) decoders.set(id, decoder(id));
    decoders.set('seq', {}); // an image sequence's player has no frame memory to share
    const tileMemory = (count) => (count <= 2 ? 250 : 120) * MB; // media/playback/compare-grid.ts tileMemory, at 32 GB
    const budgets = new TileBudgets(undefined, tileMemory);
    const of = (id) => decoders.get(id);
    const roles = (spec) => Object.entries(spec).map(([id, role]) => ({ id, role }));

    budgets.apply(roles({ a: 'clock' }), 1, of);
    assert.deepEqual(calls.splice(0), [['a', undefined]], 'auto, one video: the decoder keeps its own default');
    budgets.apply(roles({ a: 'clock' }), 1, of);
    assert.deepEqual(calls, [], 'unchanged: nothing sent again');
    budgets.apply(roles({ a: 'clock', b: 'offscreen' }), 1, of);
    assert.deepEqual(calls.splice(0), [['b', 0]], 'auto, one shown tile: the off-screen decoder keeps nothing, the shown one its default');
    budgets.apply(roles({ a: 'hidden' }), 1, of);
    assert.deepEqual(calls.splice(0), [['a', 0]], 'auto, one tile, page hidden: no decoded pictures kept');
    budgets.apply(roles({ a: 'clock' }), 1, of);
    assert.deepEqual(calls.splice(0), [['a', undefined]], 'shown again: back to its default');

    const four = budgets.apply(roles({ a: 'clock', b: 'secondary', c: 'secondary', d: 'secondary', seq: 'secondary' }), 4, of);
    assert.ok(sum(four) <= 4 * 120 * MB, 'auto in Compare: the grid tiles\' old total, shared');
    assert.ok(Math.abs(four.get('a') / four.get('b') - 3) < 1e-6);
    assert.deepEqual(calls.splice(0).map(([id]) => id), ['a', 'b', 'c', 'd'], 'a decoder without setBudget is skipped');

    budgets.apply(roles({ a: 'clock', b: 'secondary', c: 'spotlight', d: 'secondary' }), 4, of);
    assert.deepEqual(calls.splice(0).map(([id]) => id).sort(), ['a', 'b', 'c', 'd'], 'the Spotlight moved: every share changed');
    budgets.apply(roles({ a: 'hidden', b: 'hidden', c: 'hidden', d: 'hidden' }), 4, of);
    assert.deepEqual(calls.splice(0).map(([, b]) => b), [0, 0, 0, 0], 'the page hidden: no decoded pictures kept');

    assert.equal(budgets.setSetting(300), true);
    assert.equal(budgets.setSetting(300), false);
    budgets.apply(roles({ a: 'clock' }), 1, of);
    assert.deepEqual(calls.splice(0), [['a', 300 * MB]], 'an explicit size caps one video too');
    budgets.setSetting('auto');
    budgets.apply(roles({ a: 'clock' }), 1, of);
    assert.deepEqual(calls.splice(0), [['a', undefined]], 'back to auto: the default again');
    for (const bad of [0, -1, NaN, '512', null]) { budgets.setSetting(bad); assert.equal(budgets.current, 'auto'); }
  });

  finish(`${n} memory policy tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
