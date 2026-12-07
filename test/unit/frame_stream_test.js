'use strict';
// media/engine/frame-stream.ts: the page end of src/frameserver.js's native frame link. Records written by the
// server's own frameHeader(), read over HTTP (BYOB reads in any chunking, pooled buffers) or a WebSocket, and
// nothing reported after close().

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { createDom } = require('../host/fake-dom');
const { runTeardownContract } = require('../lib/teardown');
const frameserver = require('../../src/frameserver');
const { FrameStream, parseFrameHead, FRAME_HEADER } = require('../../media/dist/engine-core');

/** One record as the server sends it: header then payload. */
function record(o = {}) {
  const payload = o.payload ?? Buffer.alloc(o.len ?? 0, o.fill ?? 7);
  const head = frameserver.frameHeader(o.kind ?? 1, o.gen ?? 1, o.t ?? 0, o.w ?? 4, o.h ?? 2, o.ys ?? 8, payload.length, o.src);
  return Buffer.concat([head, payload]);
}

const detach = (buf) => { structuredClone(buf, { transfer: [buf] }); };

/**
 * A response body read in BYOB mode: bytes pushed by the test, handed out at most `chunk()` at a time. Like a real
 * BYOB reader it detaches the buffer it was given and answers with a view on a new one.
 */
function byobBody(chunk = () => Infinity) {
  let bytes = Buffer.alloc(0);
  let ended = false;
  let failure = null;
  let waiting = null;
  /** Every buffer read into, with its size then (a read detaches it). */
  const used = [];
  const answer = () => {
    if (!waiting) return;
    const { view, resolve, reject } = waiting;
    if (failure) { waiting = null; reject(failure); return; }
    if (!bytes.length) {
      if (ended) { waiting = null; resolve({ done: true, value: undefined }); }
      return;
    }
    waiting = null;
    const n = Math.min(view.byteLength, bytes.length, chunk());
    const buffer = view.buffer;
    const copy = buffer.slice(0);
    new Uint8Array(copy, view.byteOffset, n).set(bytes.subarray(0, n));
    bytes = bytes.subarray(n);
    detach(buffer);
    resolve({ done: false, value: new Uint8Array(copy, view.byteOffset, n) });
  };
  const reader = {
    read(view) {
      assert.ok(!waiting, 'one read at a time');
      used.push({ buf: view.buffer, len: view.buffer.byteLength });
      return new Promise((resolve, reject) => { waiting = { view, resolve, reject }; answer(); });
    },
  };
  return {
    reader,
    used,
    push(b) { bytes = Buffer.concat([bytes, b]); answer(); },
    end() { ended = true; answer(); },
    fail(err) { failure = err; answer(); },
  };
}

const settle = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

/** An HTTP stream on a fake fetch; `events` is everything the stream reported, in order. */
function http(o = {}) {
  const body = byobBody(o.chunk);
  const events = [];
  const records = [];
  let signal = null;
  let fetched = null;
  const fetch = (url, init) => {
    fetched = { url, init };
    signal = init.signal;
    if (o.status) return Promise.resolve({ ok: false, status: o.status, body: null });
    return Promise.resolve({ ok: true, status: 200, body: { getReader: (opts) => { assert.deepEqual(opts, { mode: 'byob' }); return body.reader; } } });
  };
  const ctl = { signal: { aborted: false }, abort() { this.signal.aborted = true; } };
  const stream = FrameStream.open({
    mode: 'http', url: 'http://127.0.0.1:1/f', fetch, createAbortController: () => ctl,
    onOpen: () => events.push('open'),
    onRecord: (head, data, owned) => { events.push('record'); records.push({ head, data: Buffer.from(data), buf: data.buffer, owned }); },
    onClose: (err) => events.push(`close: ${err && err.message}`),
  });
  return { stream, body, events, records, ctl, get signal() { return signal; }, get fetched() { return fetched; } };
}

/** A WebSocket stream on a fake socket the test drives. */
function ws() {
  const events = [];
  const records = [];
  let sock = null;
  const stream = FrameStream.open({
    mode: 'ws', url: 'ws://127.0.0.1:1/f',
    createWebSocket: (url) => (sock = { url, binaryType: 'blob', closes: 0, onopen: null, onmessage: null, onerror: null, onclose: null, close() { this.closes++; } }),
    onOpen: () => events.push('open'),
    onRecord: (head, data, owned) => { events.push('record'); records.push({ head, data: Buffer.from(data), owned }); },
    onClose: (err) => events.push(`close: ${err && err.message}`),
  });
  const message = (b) => sock.onmessage({ data: b.buffer.slice(b.byteOffset, b.byteOffset + b.length) });
  return { stream, events, records, sock, message };
}

let n = 0;
async function test(name, fn) { await fn(); n++; console.log(`ok - ${name}`); }

(async () => {
  await test('the header matches src/frameserver.js, src in exact microseconds and -2^31 as unknown', () => {
    assert.equal(FRAME_HEADER, frameserver.HEADER);
    assert.equal(FrameStream.HEADER, frameserver.HEADER);
    for (const [t, src] of [[0, NaN], [1.5, 1.500123], [3600.04, 3600.04 - 0.002], [12.25, 12.25 + 2000], [7, 7]]) {
      const b = frameserver.frameHeader(1, 0xfffffffe, t, 3840, 2160, 3840 * 2160, 12441600, src);
      const mine = parseFrameHead(new DataView(b.buffer, b.byteOffset, b.length));
      assert.deepEqual(mine, frameserver.parseHeader(b), `t ${t} src ${src}`);
    }
    const unknown = frameserver.frameHeader(1, 0, 2, 4, 4, 16, 24);
    assert.equal(parseFrameHead(new DataView(unknown.buffer, unknown.byteOffset, 40)).src, null);
    const exact = frameserver.frameHeader(1, 0, 2, 4, 4, 16, 24, 2.000123);
    assert.equal(parseFrameHead(new DataView(exact.buffer, exact.byteOffset, 40)).src, 2 + 123 / 1e6);
    const bad = Buffer.from(exact);
    bad.writeUInt32LE(0x12345678, 0);
    assert.equal(parseFrameHead(new DataView(bad.buffer, bad.byteOffset, 40)), null, 'bad magic');
    assert.equal(parseFrameHead(new DataView(new ArrayBuffer(39))), null, 'short header');
  });

  for (const [name, chunk] of [['1-byte reads', () => 1], ['header split 7 + 33', ((s) => () => s.shift() ?? Infinity)([7, 13, 20, 3, 50])], ['payload split mid-way', ((s) => () => s.shift() ?? 11)([45])], ['whole reads', () => Infinity]]) {
    await test(`http: records in ${name}`, async () => {
      const h = http({ chunk });
      await settle();
      assert.deepEqual(h.fetched.init.cache, 'no-store');
      assert.equal(h.signal, h.ctl.signal);
      const a = Buffer.from(Array.from({ length: 24 }, (_, i) => i));
      h.body.push(Buffer.concat([
        record({ t: 1.5, src: 1.500123, payload: a, gen: 3 }),
        record({ t: 1.6, payload: Buffer.alloc(24, 9), gen: 3 }),
        record({ kind: 2, gen: 3 }),
      ]));
      await settle(200);
      assert.deepEqual(h.events, ['open', 'record', 'record', 'record']);
      const [r0, r1, end] = h.records;
      assert.deepEqual({ ...r0.head }, { kind: 1, gen: 3, w: 4, h: 2, ys: 8, t: 1.5, len: 24, src: 1.5 + 123 / 1e6 });
      assert.ok(r0.data.equals(a));
      assert.equal(r0.owned, true);
      assert.equal(r1.head.src, null, 'unknown source pts');
      assert.ok(r1.data.equals(Buffer.alloc(24, 9)));
      assert.equal(end.head.kind, 2);
      assert.equal(end.data.length, 0);
      h.stream.close();
    });
  }

  await test('http: recycled buffers are read into again, at most 4, the oldest dropped; a new size still pools', async () => {
    const h = http();
    await settle();
    const mine = Array.from({ length: 5 }, () => new ArrayBuffer(16));
    h.stream.recycle(null);
    h.stream.recycle(new ArrayBuffer(0));
    for (const b of mine) h.stream.recycle(b);
    for (let i = 0; i < 5; i++) h.body.push(record({ len: 16, fill: i }));
    await settle(50);
    assert.equal(h.records.length, 5);
    const payloadBufs = h.body.used.filter((u) => u.len === 16).map((u) => u.buf);
    assert.deepEqual(payloadBufs.slice(0, 4).map((b) => mine.indexOf(b)), [1, 2, 3, 4], 'the oldest of five was dropped');
    assert.equal(mine.indexOf(payloadBufs[4]), -1, 'a fifth record gets a new buffer');
    assert.ok(h.records[0].data.equals(Buffer.alloc(16, 0)));

    // A compare tile resized mid-stream: four 16-byte buffers pooled, then one of 32 replaces the oldest.
    const small = Array.from({ length: 4 }, () => new ArrayBuffer(16));
    for (const b of small) h.stream.recycle(b);
    const big = new ArrayBuffer(32);
    h.stream.recycle(big);
    h.body.used.length = 0;
    h.body.push(record({ len: 32, fill: 5 }));
    for (let i = 0; i < 3; i++) h.body.push(record({ len: 16 }));
    await settle(50);
    const payloads = h.body.used.filter((u) => u.len !== FRAME_HEADER).map((u) => u.buf);
    assert.equal(payloads[0], big, 'the new size reads into its pooled buffer');
    assert.deepEqual(payloads.slice(1).map((b) => small.indexOf(b)), [1, 2, 3], 'the oldest small buffer made room');
    h.stream.close();
    h.stream.recycle(new ArrayBuffer(16));
  });

  await test('http: bad magic, a cut stream, a read error and an HTTP error each close once with the reason', async () => {
    const bad = http();
    await settle();
    const r = record({ len: 4 });
    r.writeUInt32LE(0xdeadbeef, 0);
    bad.body.push(r);
    await settle();
    assert.deepEqual(bad.events, ['open', 'close: frame stream: bad record header']);
    assert.equal(bad.ctl.signal.aborted, true, 'the fetch is aborted');

    const cut = http({ chunk: () => 5 });
    await settle();
    cut.body.push(record({ len: 100 }).subarray(0, 70));
    cut.body.end();
    await settle(50);
    assert.deepEqual(cut.events, ['open', 'close: frame stream ended']);

    const failing = http();
    await settle();
    failing.body.fail(new Error('network reset'));
    await settle();
    assert.deepEqual(failing.events, ['open', 'close: network reset']);

    const missing = http({ status: 404 });
    await settle();
    assert.deepEqual(missing.events, ['close: HTTP 404'], 'no onOpen');
  });

  await test('http: close() mid-read aborts the fetch and silences every late record and error', async () => {
    const h = http();
    await settle();
    const r = record({ len: 64 });
    h.body.push(r.subarray(0, 50));
    await settle();
    h.stream.close();
    assert.equal(h.ctl.signal.aborted, true);
    h.body.push(r.subarray(50));
    h.body.push(record({ len: 4 }));
    await settle();
    h.body.fail(new Error('aborted'));
    await settle();
    assert.deepEqual(h.events, ['open']);
  });

  await test('ws: binary records, a truncated packet, short and non-binary messages', () => {
    const w = ws();
    assert.equal(w.sock.binaryType, 'arraybuffer');
    assert.equal(w.sock.url, 'ws://127.0.0.1:1/f');
    w.sock.onopen();
    w.message(record({ t: 2, src: 2.000005, payload: Buffer.from([1, 2, 3, 4]) }));
    assert.deepEqual(w.events, ['open', 'record']);
    assert.deepEqual({ ...w.records[0].head }, { kind: 1, gen: 1, w: 4, h: 2, ys: 8, t: 2, len: 4, src: 2 + 5 / 1e6 });
    assert.ok(w.records[0].data.equals(Buffer.from([1, 2, 3, 4])));
    assert.equal(w.records[0].owned, false, 'a WebSocket message is never pooled');
    w.message(record({ len: 100 }).subarray(0, 60));
    assert.deepEqual(w.events, ['open', 'record', 'close: frame stream: truncated record']);
    assert.equal(w.sock.closes, 1);
    w.sock.onclose({ code: 1006 });
    w.message(record({ len: 4 }));
    assert.equal(w.events.length, 3, 'nothing after the close');

    const short = ws();
    short.message(Buffer.alloc(12));
    assert.deepEqual(short.events, ['close: frame stream: bad record header']);
    const text = ws();
    text.sock.onmessage({ data: 'hello' });
    assert.deepEqual(text.events, ['close: frame stream: bad record header']);
  });

  await test('ws: an error closes the socket and reports once; a plain close reports its code', () => {
    const w = ws();
    w.sock.onopen();
    w.sock.onerror(new Error('x'));
    w.sock.onclose({ code: 1006 });
    assert.deepEqual(w.events, ['open', 'close: WebSocket error']);
    assert.equal(w.sock.closes, 1);
    const c = ws();
    c.sock.onclose({ code: 1001 });
    assert.deepEqual(c.events, ['close: WebSocket closed (1001)']);
  });

  await test('ws: close() silences late messages, errors and closes', () => {
    const w = ws();
    w.sock.onopen();
    w.stream.close();
    assert.equal(w.sock.closes, 1);
    w.sock.onopen();
    w.message(record({ len: 4 }));
    w.sock.onerror(new Error('late'));
    w.sock.onclose({ code: 1000 });
    assert.deepEqual(w.events, ['open']);
  });

  for (const mode of ['http', 'ws']) {
    await test(`${mode}: teardown contract`, async () => {
      let live = null;
      const ran = await runTeardownContract(() => {
        const dom = createDom('');
        return {
          dom,
          mount: () => (live = mode === 'http' ? http() : ws()),
          open: async (s) => { if (mode === 'ws') s.sock.onopen(); await settle(); },
          interact: (s) => {
            if (mode === 'http') {
              const r = record({ len: 32 });
              s.body.push(r.subarray(0, 20));
              return async () => { s.body.push(r.subarray(20)); s.body.end(); await settle(); };
            }
            return () => { s.message(record({ len: 4 })); s.sock.onerror(new Error('late')); s.sock.onclose({ code: 1006 }); };
          },
          effects: (s) => s.events,
          dispose: (s) => s.stream.close(),
          works: async (s) => {
            if (mode === 'http') { s.body.push(record({ len: 4 })); await settle(); } else s.message(record({ len: 4 }));
            assert.deepEqual(s.events, ['open', 'record'], 'a new stream works');
          },
          extra: () => (!live ? [] : mode === 'http' ? (live.ctl.signal.aborted ? [] : ['the fetch was not aborted'])
            : (live.sock.closes ? [] : ['the socket was left open'])),
        };
      });
      assert.equal(ran.length, 4);
    });
  }

  finish(`${n} frame stream tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
