'use strict';
// node test/run.js unit --grep block_cache: media/platform/block-cache.ts over a ByteSource: block geometry, shared
// requests, eviction near the readers, the no-reply retry, the error cooldown and dispose. The VS Code source makes
// the host's requests visible (readBlock messages); the last case reads a Blob as a web build would.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { BlockCache, VsCodeByteSource, BlobByteSource } = require('../../media/dist/platform-core');

const MiB = 1 << 20;
const flush = () => new Promise((r) => setImmediate(r));

function setup(options = {}) {
  const requests = [];
  const replies = [];
  const logs = [];
  const timers = new Map();
  let time = 0;
  let nextId = 0;
  const clock = {
    now: () => time,
    set(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: time + ms, fn });
      return id;
    },
    clear: (id) => timers.delete(id),
  };
  const source = new VsCodeByteSource({ postMessage: (m) => requests.push(m) }, 7, options.size ?? 20 * MiB);
  const cache = new BlockCache({
    source, budget: 64 * MiB, largeBlocks: false, clock,
    send: (rid, message, transfer) => replies.push(structuredClone(message, { transfer })),
    log: (message) => logs.push(message),
    ...options,
  });
  /** The host's answer to the block at `pos`, then the promise turns. */
  const receive = async (pos, data, error) => {
    source.deliver({ type: 'block', pos, data, ...(error ? { error } : {}) });
    await flush();
  };
  function advance(ms) {
    const end = time + ms;
    for (const [id, { at, fn }] of timers) {
      if (at > end) break;
      timers.delete(id);
      time = at;
      fn();
    }
    time = end;
  }
  return { cache, requests, replies, logs, timers, advance, receive };
}

(async () => {
  {
    const { cache, requests, replies, timers, receive } = setup();
    cache.read(1, 1, 0);
    cache.read(2, 1, 1);
    cache.read(MiB, 1, 'thumbs');
    assert.deepEqual(requests, [0, MiB].map((pos) => ({ type: 'readBlock', page: 7, pos, len: MiB })));
    await receive(MiB, Uint8Array.of(9));
    assert.deepEqual(replies.map((r) => r.rid), ['thumbs']);
    const hostView = Uint8Array.of(0, 1, 2, 3, 4).subarray(1, 4);
    await receive(0, hostView);
    assert.deepEqual(replies.map((r) => [r.rid, ...r.data]), [['thumbs', 9], [0, 2, 3], [1, 3]]);
    assert.equal(hostView.buffer.byteLength, 5, 'the host buffer must survive worker transfers');
    hostView[1] = 99; // A subsequent hit reads from the original host view.
    cache.read(1, 1, 2);
    assert.deepEqual([...replies.at(-1).data], [99, 3]);
    assert.equal(requests.length, 2);
    assert.equal(timers.size, 0);
  }

  for (const budget of [MiB, 4 * MiB]) {
    const { cache, requests, replies, receive } = setup({ budget });
    const block = new Uint8Array(MiB);
    const read = (index) => cache.read(index * MiB, 1, 'thumbs');
    for (let i = 0; i < 5; i++) {
      read(i);
      await receive(i * MiB, block);
    }
    read(2); // Kept by the three-block floor with one reader.
    assert.equal(replies.length, 6);
    assert.equal(requests.length, 5);
    read(budget === MiB ? 1 : 0); // Farthest from the reader when capacity was exceeded.
    assert.equal(requests.length, 6);
    assert.equal(replies.length, 6);
    cache.dispose();
  }

  { // No answer: asked once more after 15 s, then the readers get an empty reply.
    const { cache, requests, replies, logs, timers, advance } = setup({ largeBlocks: true });
    cache.read(1, 1, 'thumbs');
    cache.read(0, 1, 'side');
    assert.deepEqual(requests.map((r) => [r.pos, r.len]), [0, 4, 8, 12, 16].map((i) => [i * MiB, 4 * MiB]));
    advance(14999);
    assert.equal(requests.length, 5);
    advance(1);
    assert.deepEqual(requests.slice(5), [requests[0]]);
    advance(14999);
    assert.equal(replies.length, 0);
    advance(1);
    assert.deepEqual(replies.map((r) => [r.rid, r.pos, r.data.length]), [['thumbs', 1, 0], ['side', 0, 0]]);
    assert.deepEqual(logs, ['block 0 not read']);
    assert.equal(timers.size, 0);
    cache.dispose();
  }

  { // Errors: an empty reply, a one-second cooldown before the host is asked again, dispose.
    const { cache, requests, replies, logs, timers, advance, receive } = setup();
    cache.read(-1, 1, 0);
    assert.equal(requests.length, 0);
    for (const error of ['invalid range', 'EIO']) {
      cache.read(6, 10, 'thumbs');
      if (error === 'EIO') {
        advance(999);
        assert.equal(requests.length, 1, 'no host retry during cooldown');
        assert.equal(replies.length, 2, 'leave the decoder waiting');
        advance(1);
        assert.equal(requests.length, 2, 'retry after cooldown');
      }
      await receive(0, new Uint8Array(0), error);
      assert.equal(replies.at(-1).pos, 6);
      assert.equal(replies.at(-1).data.length, 0);
    }
    assert.deepEqual(logs, ['block 0: invalid range', 'block 0: EIO']);
    cache.read(2, 10, 'stopped');
    cache.dropReader('stopped');
    assert.equal(timers.size, 0);
    cache.read(3, 10, 'thumbs');
    cache.dispose();
    assert.deepEqual(replies.map((r) => [r.rid, r.pos, r.data.length]),
      [[0, -1, 0], ['thumbs', 6, 0], ['thumbs', 6, 0], ['thumbs', 3, 0]]);
    assert.equal(timers.size, 0);
    const before = requests.length;
    await receive(0, Uint8Array.of(1, 2, 3, 4));
    cache.read(3, 1, 'thumbs');
    advance(60000);
    assert.equal(requests.length, before);
    assert.equal(replies.length, 4);
  }

  {
    const { cache, requests, replies, advance, receive } = setup();
    cache.read(0, 1, 'thumbs');
    await receive(0, null, 'EIO');
    cache.read(0, 1, 'thumbs');
    advance(1000);
    await receive(0, Uint8Array.of(7));
    assert.equal(requests.length, 2);
    assert.deepEqual([...replies.at(-1).data], [7]);
  }

  { // A web build's file: the same cache over a Blob.
    const bytes = Uint8Array.from({ length: MiB + 10 }, (_, i) => i & 255);
    const replies = [];
    const cache = new BlockCache({
      source: new BlobByteSource(new Blob([bytes])), budget: 64 * MiB, largeBlocks: false, log() {},
      send: (rid, message) => replies.push(message),
    });
    cache.read(MiB + 2, 4, 0);
    cache.read(5, 4, 'thumbs');
    for (let i = 0; i < 20 && replies.length < 2; i++) await flush();
    assert.deepEqual(replies.map((r) => [r.rid, r.pos, r.data.length, r.data[0]]).sort(),
      [[0, MiB + 2, 8, (MiB + 2) & 255], ['thumbs', 5, MiB - 5, 5]].sort());
    cache.dispose();
  }

  { // A source that gives up by itself (an HTTP timeout) fails its readers at once, not at the 15 s retry.
    const { ReadAbortedError } = require('../../media/dist/platform-core');
    const replies = [];
    const logs = [];
    const source = { size: 4 * MiB, read: () => Promise.reject(new ReadAbortedError()), dispose() {} };
    const cache = new BlockCache({ source, budget: 64 * MiB, largeBlocks: false, log: (m) => logs.push(m),
      send: (rid, message) => replies.push(message) });
    cache.read(0, 4, 0);
    await flush();
    assert.deepEqual(replies.map((r) => [r.rid, r.pos, r.data.length]), [[0, 0, 0]]);
    assert.match(logs.join(' '), /block 0: read aborted/);
    cache.dispose();
  }

  finish('block cache checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
