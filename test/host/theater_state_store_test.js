'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { TheaterStateStore } = require('../../src/theater-state-store');

(async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vpe-theater-state-'));
  const state = () => {
    const cache = new Map();
    return { get: (key) => cache.get(key), update: async (key, value) => { cache.set(key, value); } };
  };
  const mementoA = state();
  const mementoB = state();
  const a = new TheaterStateStore(directory, mementoA, assert.fail);
  const b = new TheaterStateStore(directory, mementoB, assert.fail);
  const original = { snapshot: { 'workbench.editor.showTabs': 'multiple' }, owners: { a: 1000 } };
  let signal;
  const entered = new Promise((resolve) => { signal = resolve; });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  try {
    const first = a.transact(async (store) => {
      await store.write(original);
      signal();
      await held;
    });
    await Promise.race([first, entered]);
    const second = b.transact(async (store) => {
      assert.equal(mementoB.get('theater.snapshot'), undefined, 'the second Memento cache is stale');
      assert.deepEqual(store.read(), original, 'reads committed state from the first host');
      await store.write({ ...store.read(), owners: { ...store.read().owners, b: 2000 } });
    });
    try {
      await Promise.race([
        second.then(() => assert.fail('the second transaction entered while the first held the lock')),
        delay(100),
      ]);
    } finally {
      release();
    }
    await Promise.all([first, second]);
    await a.transact(async (store) => {
      assert.deepEqual(store.read().owners, { a: 1000, b: 2000 });
      await store.write(undefined);
    });
    await b.transact(async (store) => {
      assert.ok(mementoB.get('theater.snapshot'), 'the second Memento still contains the former owners');
      assert.equal(store.read(), undefined, 'the committed clear overrides stale cached owners');
    });
  } finally {
    await fs.unlink(path.join(directory, 'theater-state.json')).catch(() => {});
    await fs.rmdir(directory);
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
