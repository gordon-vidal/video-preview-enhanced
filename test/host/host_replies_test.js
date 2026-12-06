'use strict';
// node test/run.js unit --grep host_replies: the host replies the engine reads (block, thumb, nd, ndv, nda, resize), as
// VsCodeEngineHost receives them raw from the page: a well-formed one reaches its reader, a malformed one (wrong
// types, missing fields, Object keys, non-finite numbers, a length where bytes belong, too many pictures) reaches
// nothing and throws nothing. Read through the byte source's reads, the thumbnail answers and the native listener.
const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { VsCodeEngineHost, MAX_THUMB_PICTURES, VSCODE_HOST_REPLY_TYPES, vscodeHostReplyOf } = require('../../media/dist/platform-core');

after(() => finish('host replies: all tests ran'));

const PAGE = 7;
const PROTO = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];

function setup() {
  const posted = [];
  const host = new VsCodeEngineHost({ channel: { postMessage: (m) => posted.push(m) }, page: PAGE });
  const native = [];
  host.native.onReply((r) => native.push(r));
  return { host, posted, native };
}

const settled = (promise) => promise.then((v) => ({ ok: v }), (e) => ({ err: String(e && e.message) }));
const tick = () => new Promise((r) => setImmediate(r));

test('the decoder knows exactly the engine\'s reply types', () => {
  assert.deepEqual([...VSCODE_HOST_REPLY_TYPES].sort(), ['block', 'nd', 'nda', 'ndv', 'resize', 'thumb']);
  for (const type of PROTO) assert.equal(vscodeHostReplyOf({ type }), null, type);
  for (const m of [null, undefined, 1, 'block', [], [{ type: 'block' }]]) assert.equal(vscodeHostReplyOf(m), null);
});

test('block: bytes resolve the read; an error, empty data or non-bytes reject it; a malformed pos reaches no read', async () => {
  const { host } = setup();
  const src = host.openBytes(100);
  const a = settled(src.read(0, 4));
  host.receive({ type: 'block', pos: 0, data: new Uint8Array([1, 2, 3, 4]) });
  assert.deepEqual(await a, { ok: new Uint8Array([1, 2, 3, 4]) });
  const b = settled(src.read(10, 4));
  host.receive({ type: 'block', pos: 10, data: { byteLength: 4, 0: 1 } });
  assert.deepEqual(await b, { err: 'no data' }, 'an object posing as bytes is no data');
  const c = settled(src.read(20, 4));
  for (const pos of ['20', NaN, Infinity, null, { valueOf: () => 20 }]) host.receive({ type: 'block', pos, data: new Uint8Array(4) });
  host.receive({ type: 'block', pos: 20, error: 7 });
  assert.deepEqual(await c, { err: 'no data' }, 'a non-string error is no error text; the empty reply still answers');
  host.dispose();
});

test('thumb: a length is no picture, pictures are capped, malformed fields are dropped', async () => {
  const { host } = setup();
  const ask = (n) => settled(host.native.thumbnail({ t: n, w: 8, h: 8, mode: 'key' }, new AbortController().signal));
  const one = ask(1);
  host.receive({ type: 'thumb', page: PAGE, id: 1, data: 1e9 });
  assert.deepEqual(await one, { ok: null }, 'data: a number answers "no picture", nothing is allocated');
  const two = ask(2);
  const more = Array.from({ length: MAX_THUMB_PICTURES + 50 }, (_, i) => ({ rel: i, data: [i & 255] }));
  host.receive({
    type: 'thumb', page: PAGE, id: 2, data: [1, 2], rel: NaN, w: '8', h: Infinity, fmt: 3, gpu: {}, cpu: -Infinity,
    next: { rel: 'x', data: [1] }, more: [...more.slice(0, 2), null, 5, { rel: 1, data: 9 }, ...more.slice(2)], end: 'yes', kn: 0,
  });
  const got = (await two).ok;
  assert.deepEqual([...got.data], [1, 2]);
  assert.deepEqual([got.rel, got.w, got.h, got.fmt, got.gpu, got.cpu, got.next, got.end, got.kn],
    [undefined, undefined, undefined, undefined, undefined, undefined, undefined, false, undefined]);
  assert.ok(got.more.length <= MAX_THUMB_PICTURES, `at most ${MAX_THUMB_PICTURES} pictures, got ${got.more.length}`);
  assert.deepEqual(got.more.slice(0, 3).map((p) => p.rel), [0, 1, 2], 'the malformed ones are left out');
  host.dispose();
});

test('native replies: well-formed ones reach the listener, malformed ones are dropped', async () => {
  const { host, native } = setup();
  const bytes = new Uint8Array(4);
  host.receive({ type: 'nd', m: { type: 'seeked', gen: 1 } });
  host.receive({ type: 'ndv', gen: 1, t: 0.5, w: 2, h: 2, ys: 2, data: bytes });
  host.receive({ type: 'nda', gen: 1, t: 0.5, n: 1, data: bytes });
  host.receive({ type: 'resize' });
  assert.deepEqual(native.map((r) => r.type), ['message', 'video', 'audio', 'resize']);
  native.length = 0;
  for (const m of [
    { type: 'nd' }, { type: 'nd', m: 'seeked' }, { type: 'nd', m: { type: 5 } },
    { type: 'ndv', gen: NaN, t: 0, w: 2, h: 2, ys: 2, data: bytes }, { type: 'ndv', gen: 1, t: Infinity, w: 2, h: 2, ys: 2, data: bytes },
    { type: 'ndv', gen: 1, t: 0, w: 2, h: 2, ys: 2, data: [1, 2] }, { type: 'nda', gen: 1, t: 0, n: '1', data: bytes },
  ]) assert.doesNotThrow(() => host.receive(m), JSON.stringify(m));
  await tick();
  assert.deepEqual(native, []);
  host.dispose();
  host.receive({ type: 'resize' });
  assert.deepEqual(native, [], 'nothing after dispose');
});
