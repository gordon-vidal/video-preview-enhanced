'use strict';
// The ByteSource contract (media/platform/byte-source.ts), written once and run against every source the engine can
// read from: the VS Code host's messages and a Blob (test/unit/byte_source_test.js).
//
//   await runByteSourceContract('blob', async (bytes) => ({ source, serve() }));
//
// serve() answers what the source asked its host so far (a no-op for sources without a host).
const assert = require('assert');

const settle = () => new Promise((r) => setImmediate(r));

/** @param {string} label @param {(bytes: Uint8Array) => Promise<{ source: any, serve: () => void }>} make */
async function runByteSourceContract(label, make) {
  const at = (what) => `${label}: ${what}`;
  const bytes = Uint8Array.from({ length: 64 }, (_, i) => (i * 7) & 255);
  const read = async (h, pos, len, signal) => {
    const p = h.source.read(pos, len, signal);
    p.catch(() => {});
    await settle();
    h.serve();
    return p;
  };
  const rejects = (p, name, what) => assert.rejects(p, (err) => err && err.name === name, at(what));

  {
    const h = await make(bytes);
    assert.strictEqual(h.source.size, 64, at('size'));
    assert.deepStrictEqual([...await read(h, 0, 4)], [...bytes.subarray(0, 4)], at('a range from the start'));
    assert.deepStrictEqual([...await read(h, 10, 5)], [...bytes.subarray(10, 15)], at('a range in the middle'));
    assert.deepStrictEqual([...await read(h, 60, 100)], [...bytes.subarray(60)], at('shorter only at the end'));
    const [a, b] = await Promise.all([read(h, 8, 4), read(h, 8, 4)]);
    assert.deepStrictEqual([[...a], [...b]], [[...bytes.subarray(8, 12)], [...bytes.subarray(8, 12)]], at('the same range twice'));
    for (const [pos, len] of [[64, 1], [-1, 1], [1.5, 1], [0, -1], [Number.NaN, 1]]) {
      await rejects(read(h, pos, len), 'ByteSourceError', `invalid range ${pos}+${len}`);
    }
    h.source.dispose();
  }

  { // Overlapping reads of one position: each gets all it asked for, or fails; never a short read mid-file.
    const h = await make(bytes);
    const short = h.source.read(0, 4);
    const long = h.source.read(0, 50);
    for (const p of [short, long]) p.catch(() => {});
    await settle();
    h.serve();
    for (const [p, len] of [[short, 4], [long, 50]]) {
      const got = await p.then((data) => [...data], (err) => err.name);
      if (got !== 'ByteSourceError') assert.deepStrictEqual(got, [...bytes.subarray(0, len)], at(`overlapping read of ${len}`));
    }
    assert.deepStrictEqual([...await read(h, 0, 50)], [...bytes.subarray(0, 50)], at('the long read after the short one'));
    h.source.dispose();
  }

  {
    const h = await make(bytes);
    const early = new AbortController();
    early.abort();
    await rejects(read(h, 0, 4, early.signal), 'AbortError', 'aborted before the read');
    const late = new AbortController();
    const p = h.source.read(16, 4, late.signal);
    p.catch(() => {});
    late.abort();
    await settle();
    h.serve();
    await rejects(p, 'AbortError', 'aborted while reading');
    assert.deepStrictEqual([...await read(h, 16, 4)], [...bytes.subarray(16, 20)], at('the range reads again after an abort'));
  }

  {
    const h = await make(bytes);
    const pending = h.source.read(0, 4);
    pending.catch(() => {});
    h.source.dispose();
    await settle();
    h.serve();
    await rejects(pending, 'ByteSourceError', 'a read open at dispose');
    await rejects(read(h, 0, 4), 'ByteSourceError', 'a read after dispose');
  }
}

module.exports = { runByteSourceContract };
