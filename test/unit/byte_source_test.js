'use strict';
// node test/run.js unit --grep byte_source: media/platform's ByteSource implementations against the shared contract
// (test/lib/byte_source_contract.js), plus what only the VS Code one does: its messages, shared requests, errors; and the
// web page's engine host over a Blob, which the page's decoder routes as it does the VS Code one.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { BlobByteSource, BlobEngineHost, VsCodeByteSource } = require('../../media/dist/platform-core');
const { runByteSourceContract } = require('../lib/byte_source_contract');

const settle = () => new Promise((r) => setImmediate(r));

/** A fake extension host: answers each readBlock from `bytes` (src/read-block.js clamps at the end). */
function vscodeSource(bytes, page = 3) {
  const posted = [];
  let answered = 0;
  const source = new VsCodeByteSource({ postMessage: (m) => posted.push(m) }, page, bytes.length);
  const serve = () => {
    for (const m of posted.slice(answered)) {
      source.deliver({ type: 'block', pos: m.pos, data: bytes.slice(m.pos, Math.min(bytes.length, m.pos + m.len)) });
    }
    answered = posted.length;
  };
  return { source, serve, posted };
}

(async () => {
  await runByteSourceContract('blob', async (bytes) => ({ source: new BlobByteSource(new Blob([bytes])), serve() {} }));
  await runByteSourceContract('vscode', async (bytes) => vscodeSource(bytes));

  { // The wire message, and one request for reads of the same block.
    const h = vscodeSource(new Uint8Array(32), 9);
    const a = h.source.read(4, 8);
    const b = h.source.read(4, 8);
    assert.deepStrictEqual(h.posted, [{ type: 'readBlock', page: 9, pos: 4, len: 8 }]);
    h.serve();
    assert.deepStrictEqual([(await a).length, (await b).length], [8, 8]);
    assert.strictEqual(h.source.deliver({ type: 'block', pos: 4, data: new Uint8Array(1) }), false, 'a late reply is dropped');
  }

  { // An abort leaves the shared request to the other reader; when every reader left, the next read asks again.
    const h = vscodeSource(new Uint8Array(32));
    const ac = new AbortController();
    const gone = h.source.read(0, 4, ac.signal);
    const kept = h.source.read(0, 4);
    ac.abort();
    await assert.rejects(gone, { name: 'AbortError' });
    h.serve();
    assert.strictEqual((await kept).length, 4);
    const ac2 = new AbortController();
    h.source.read(0, 4, ac2.signal).catch(() => {});
    ac2.abort();
    await settle();
    h.source.read(0, 4).catch(() => {});
    assert.strictEqual(h.posted.length, 3, 'asked again after every reader aborted');
  }

  { // The host's errors: its message, or 'no data' for an empty reply.
    const h = vscodeSource(new Uint8Array(32));
    const failed = h.source.read(0, 4);
    h.source.deliver({ type: 'block', pos: 0, data: new Uint8Array(0), error: 'EIO' });
    await assert.rejects(failed, { name: 'ByteSourceError', message: 'EIO' });
    const empty = h.source.read(8, 4);
    h.source.deliver({ type: 'block', pos: 8, data: null });
    await assert.rejects(empty, { name: 'ByteSourceError', message: 'no data' });
  }

  { // BlobEngineHost: a link the page routes host replies to (media/page/decoderRoutes.ts), which ignores them.
    const reports = [];
    const host = new BlobEngineHost(new Blob([new Uint8Array([1, 2, 3, 4])]), (r) => reports.push(r));
    assert.strictEqual(typeof host.receive, 'function', 'satisfies the page EngineHostLink');
    assert.strictEqual(host.receive({ type: 'block', pos: 0, data: new Uint8Array(1) }), undefined);
    assert.strictEqual(host.native, null, 'no native decoder in a web page');
    const source = host.openBytes(4);
    assert.deepStrictEqual([...await source.read(1, 2)], [2, 3], 'the replies it ignored changed nothing');
    host.report({ type: 'playing' });
    assert.deepStrictEqual(reports, [{ type: 'playing' }]);
    source.dispose();
    host.dispose();
    host.receive({ type: 'nd' });
  }

  finish('byte source checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
