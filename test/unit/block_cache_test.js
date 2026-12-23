'use strict';
// node test/run.js unit --grep block_cache: media/platform/block-cache.ts over a ByteSource: block geometry per link
// (local disk, network URL, remote window), shared requests, eviction near the readers, the no-reply retry, the
// error cooldown, giving up and the probe that recovers, and dispose. The VS Code source makes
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
    source, budget: 64 * MiB, link: 'local', clock,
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
    const { cache, requests, replies, logs, timers, advance } = setup({ link: 'net' });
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

  { // A file that never reads: the cooldown doubles, then after five failures in a row the cache gives up. Reads then
    // wait for one probe block every 30 s (a reader answered empty at once re-asks at once: a spin), and a probe that
    // reads brings the file back, as after a network or SSH outage.
    const { cache, requests, replies, logs, timers, advance, receive } = setup({ link: 'net' });
    const answered = () => replies.length;
    for (let i = 0; i < 5; i++) {
      const before = answered();
      const asked = requests.length;
      cache.read(0, 1, 'thumbs');
      if (i > 0) {
        advance(1000 * 2 ** (i - 1) - 1);
        assert.equal(requests.length, asked, `no host retry during cooldown ${i}`);
        advance(1);
      }
      assert.equal(requests.length, asked + 1, `retry ${i}`);
      await receive(0, null, 'EIO');
      assert.equal(answered(), before + 1);
    }
    assert.match(logs.at(-1), /gave up after 5 failed reads in a row: EIO/);
    assert.equal(timers.size, 0);
    const asked = requests.length;
    // A decoder that re-asks the moment it is answered, as the worker's 'more' loop does.
    let rereads = 0;
    const reread = () => { rereads++; cache.read(5, 1, 0); };
    reread();
    assert.equal(answered(), 5, 'held, not answered empty at once');
    for (let s = 0; s < 3; s++) {
      advance(29999);
      assert.equal(requests.length, asked + s, `no host read before probe ${s}`);
      advance(1);
      assert.deepEqual(requests.slice(asked + s).map((r) => [r.pos, r.len]), [[0, 4 * MiB]], `one probe ${s}, no burst`);
      await receive(0, null, 'EIO');
      assert.deepEqual(replies.at(-1), { type: 'block', pos: 5, data: new Uint8Array(0), rid: 0 });
      reread();
    }
    assert.equal(rereads, 4, 'one decoder read per probe over 90 s');
    assert.equal(logs.filter((l) => /gave up/.test(l)).length, 1);
    cache.resetUnreadable(); // A user seek probes at once.
    assert.equal(requests.length, asked + 4);
    await receive(0, Uint8Array.of(1, 2, 3, 4, 5, 6, 7));
    assert.deepEqual([...replies.at(-1).data], [6, 7]);
    assert.match(logs.at(-1), /file readable again/);
    assert.deepEqual(requests.slice(asked + 4).map((r) => r.pos), [4, 8, 12, 16].map((i) => i * MiB), 'read-ahead resumes');
    cache.read(MiB, 1, 0);
    assert.deepEqual([replies.at(-1).pos, requests.length], [MiB, asked + 8], 'served from the probe block');
    cache.dispose();
  }

  { // Given up with no reader waiting: a seek's read waits for the probe; resetUnreadable on a healthy file is a no-op.
    const { cache, requests, replies, timers, advance, receive } = setup();
    cache.resetUnreadable();
    assert.equal(requests.length, 0);
    for (let i = 0; i < 5; i++) {
      cache.read(0, 1, 'thumbs');
      advance(1000 * 2 ** i);
      await receive(0, null, 'EIO');
    }
    const asked = requests.length;
    cache.resetUnreadable();
    assert.equal(requests.length, asked, 'nothing to probe for');
    advance(30000);
    cache.read(0, 1, 0);
    assert.equal(requests.length, asked + 1, 'the cooldown is over: the read is the probe');
    await receive(0, Uint8Array.of(4));
    assert.deepEqual([...replies.at(-1).data], [4]);
    cache.dispose();
    assert.equal(timers.size, 0);
  }

  { // A block read between failures starts the count over; a burst of read-ahead failures counts once.
    const { cache, requests, replies, advance, receive } = setup();
    cache.read(0, 1, 0);
    assert.equal(requests.length, 2);
    for (const r of requests.slice()) await receive(r.pos, null, 'EIO');
    for (let i = 0; i < 3; i++) {
      advance(1000 * 2 ** i);
      cache.read(0, 1, 'thumbs');
      await receive(0, null, 'EIO');
    }
    advance(8000);
    cache.read(0, 1, 'thumbs');
    await receive(0, Uint8Array.of(1, 2));
    assert.deepEqual([...replies.at(-1).data], [1, 2], 'the read-ahead burst counted once');
    for (let i = 0; i < 4; i++) {
      cache.read(MiB, 1, 'thumbs');
      await receive(MiB, null, 'EIO');
      advance(1000 * 2 ** i);
    }
    const asked = requests.length;
    cache.read(MiB, 1, 'thumbs');
    assert.equal(requests.length, asked + 1, 'four failures since the last good block: still asking');
    cache.dispose();
  }

  { // A web build's file: the same cache over a Blob.
    const bytes = Uint8Array.from({ length: MiB + 10 }, (_, i) => i & 255);
    const replies = [];
    const cache = new BlockCache({
      source: new BlobByteSource(new Blob([bytes])), budget: 64 * MiB, link: 'local', log() {},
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
    const cache = new BlockCache({ source, budget: 64 * MiB, link: 'local', log: (m) => logs.push(m),
      send: (rid, message) => replies.push(message) });
    cache.read(0, 4, 0);
    await flush();
    assert.deepEqual(replies.map((r) => [r.rid, r.pos, r.data.length]), [[0, 0, 0]]);
    assert.match(logs.join(' '), /block 0: read aborted/);
    cache.dispose();
  }

  { // A remote window: small blocks, a few ahead, so one tile never queues megabytes in front of every other message.
    const { cache, requests } = setup({ link: 'remote' });
    cache.read(5, 1, 0);
    assert.deepEqual(requests.map((r) => [r.pos, r.len]), [0, 1, 2, 3].map((i) => [i * 256 * 1024, 256 * 1024]));
    cache.dispose();
  }

  { // Eight Compare tiles on one slow SSH link: each reads one block ahead, 4 MiB in flight in all (it was 160 MiB:
    // 8 x 5 x 4 MiB, over eight minutes at 2.5 Mb/s before any other message could pass).
    let inFlight = 0;
    for (let tile = 0; tile < 8; tile++) {
      const { cache, requests } = setup({ link: 'remote', sharers: () => 8 });
      cache.read(0, 1, 0);
      inFlight += requests.reduce((n, r) => n + r.len, 0);
      cache.dispose();
    }
    assert.equal(inFlight, 4 * MiB);
  }

  { // The grid grows while a tile plays: the next read-ahead is cut, the blocks already asked for stay asked.
    let tiles = 1;
    const block = new Uint8Array(256 * 1024);
    const { cache, requests, replies, receive } = setup({ link: 'remote', sharers: () => tiles });
    cache.read(0, 1, 0);
    assert.equal(requests.length, 4);
    tiles = 8;
    for (const pos of [0, 1, 2, 3].map((i) => i * 256 * 1024)) await receive(pos, block);
    assert.equal(replies.length, 1);
    cache.read(3 * 256 * 1024, 1, 0);
    assert.deepEqual(requests.slice(4).map((r) => r.pos), [4 * 256 * 1024], 'one ahead with eight tiles');
    cache.dispose();
  }

  { // A local file keeps its 1 MiB blocks; a shared network URL grid caps read-ahead to 1 (avoiding 20 MiB/tile).
    for (const [link, len, count] of [['local', MiB, 2], ['net', 4 * MiB, 2]]) {
      const { cache, requests } = setup({ link, sharers: () => 8 });
      cache.read(0, 1, 0);
      assert.deepEqual([requests.length, requests[0].len], [count, len], link);
      cache.dispose();
    }
  }

  { // Disposed mid-read: in-flight reads are cancelled, the waiting reader gets its empty reply, no timer is left and
    // a late block changes nothing.
    const { cache, requests, replies, timers, advance, receive } = setup({ link: 'remote' });
    cache.read(10, 1, 0);
    assert.equal(timers.size, 1);
    cache.dispose();
    assert.deepEqual(replies.map((r) => [r.rid, r.pos, r.data.length]), [[0, 10, 0]]);
    assert.equal(timers.size, 0);
    await receive(0, new Uint8Array(256 * 1024));
    advance(60000);
    assert.equal(replies.length, 1);
    assert.equal(requests.length, 4);
  }

  { // Unreadable cache: cached read does not send read-ahead as a probe, dropping the only waiter aborts its probe,
    // and rapid seeks respect the 1 s cooldown floor.
    const { cache, requests, replies, advance, receive } = setup({ link: 'local' });
    cache.read(0, 1, 0);
    await receive(0, Uint8Array.of(9, 8));
    for (let i = 0; i < 5; i++) {
      if (i) advance(1000 * 2 ** (i - 1));
      cache.read(MiB, 1, 'thumbs');
      await receive(MiB, null, 'EIO');
    }
    const afterGiveUp = requests.length;
    advance(30000);
    cache.read(0, 1, 0);
    assert.equal(requests.length, afterGiveUp, 'cached read while unreadable must not send read-ahead as a probe');
    cache.read(MiB, 1, 'thumbs');
    assert.equal(requests.length, afterGiveUp + 1, 'waited block starts a probe');
    cache.dropReader('thumbs');
    cache.read(2 * MiB, 1, 0);
    assert.equal(requests.length, afterGiveUp + 2, 'dropping the probe waiter unblocks other readers');
    await receive(2 * MiB, null, 'EIO');
    const beforeScrub = requests.length;
    for (let i = 0; i < 10; i++) {
      advance(100);
      cache.resetUnreadable();
      cache.read(2 * MiB, 1, 0);
    }
    assert.equal(requests.length, beforeScrub + 1, 'rapid seeks probe at most once per cooldown');
    cache.dispose();
  }

  // A Matroska file's fonts are passed over as a Void element of the same length: every later position stays right.
  for (let sizeLength = 1; sizeLength <= 8; sizeLength++) {
    const { cache, replies, logs, receive } = setup();
    const size = sizeLength === 1 ? 90 : sizeLength === 2 ? 9000 : 300_000;
    const vint = Array.from({ length: sizeLength }, (_, i) => Math.floor(size / 256 ** (sizeLength - 1 - i)) % 256);
    vint[0] |= 0x80 >> (sizeLength - 1);
    const before = [0x1a, 0x45, 0xdf, 0xa3, 0x82, 7, 7, 0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
      0x15, 0x49, 0xa9, 0x66, 0x83, 1, 2, 3];
    const head = new Uint8Array(before.length + 4 + sizeLength + 40).fill(0x55);
    head.set([...before, 0x19, 0x41, 0xa4, 0x69, ...vint]);
    const sent = head.slice();
    cache.read(0, 1, 0);
    await receive(0, head);
    const got = replies[0].data;
    const end = before.length + 4 + sizeLength;
    let at = before.length;
    while (at < end) {
      assert.equal(got[at], 0xec, `${sizeLength}-byte size: a Void element at ${at}`);
      const n = Math.clz32(got[at + 1]) - 23;
      let length = got[at + 1] & (0xff >> n);
      for (let i = 1; i < n; i++) length = length * 256 + got[at + 1 + i];
      at += 1 + n + length;
    }
    assert.equal(at, end + size, `${sizeLength}-byte size: what follows starts where it did`);
    assert.deepEqual([...got.slice(0, before.length)], before);
    assert.deepEqual([...got.slice(end)], [...sent.slice(end)]);
    assert.match(logs.join(), /attachments .* skipped/);
    cache.dispose();
  }
  for (const [name, bytes] of [
    ['an MP4', [0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]],
    ['clusters first', [0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff, 0x1f, 0x43, 0xb6, 0x75, 0x84, 0x19, 0x41, 0xa4, 0x69]],
    ['a cut header', [0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x18, 0x53, 0x80, 0x67, 0xff, 0x19, 0x41, 0xa4]],
  ]) {
    const { cache, replies, receive } = setup();
    cache.read(0, 1, 0);
    await receive(0, Uint8Array.from(bytes));
    assert.deepEqual([...replies[0].data], bytes, `${name}: as it is`);
    cache.dispose();
  }

  finish('block cache checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
