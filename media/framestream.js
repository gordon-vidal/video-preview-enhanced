// @ts-check
'use strict';
// Record layout must match src/frameserver.js (40-byte LE header; src: µs from t to source pts, -2^31 unknown).
// Reading in a worker was measured no faster, and its fetch once failed to connect within 3 s.
// eslint-disable-next-line no-unused-vars
const FrameStream = (() => {
  const HEADER = 40;
  const MAX_POOL = 4;

  function parseHead(/** @type {DataView} */ dv) {
    const t = dv.getFloat64(24, true);
    const word = dv.getInt32(36, true);
    return { kind: dv.getUint32(4, true), gen: dv.getUint32(8, true), w: dv.getUint32(12, true), h: dv.getUint32(16, true), ys: dv.getUint32(20, true), t, len: dv.getUint32(32, true), src: word === -0x80000000 ? null : t + word / 1e6 };
  }

  async function readHttp(url, take, onOpen, onRecord, signal) {
    const MAGIC = 0x46455056;
    const res = await fetch(url, { cache: 'no-store', signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    onOpen();
    /** @type {any} */
    const reader = res.body.getReader({ mode: 'byob' });
    // BYOB detaches buf on every read: continue with value.buffer.
    const fill = async (buf, n) => {
      let off = 0;
      while (off < n) {
        const { value, done } = await reader.read(new Uint8Array(buf, off, n - off));
        if (done) throw new Error('frame stream ended');
        buf = value.buffer;
        off += value.byteLength;
      }
      return buf;
    };
    let hb = new ArrayBuffer(HEADER);
    for (;;) {
      hb = await fill(hb, HEADER);
      const dv = new DataView(hb);
      if (dv.getUint32(0, true) !== MAGIC) throw new Error('frame stream: bad record header');
      const head = parseHead(dv);
      const buf = head.len ? await fill(take(head.len) || new ArrayBuffer(head.len), head.len) : new ArrayBuffer(0);
      onRecord(head, buf);
    }
  }

  /** onClose is not called after close(); recycle() takes only buffers of records delivered with owned = true. */
  function open(opts) {
    let closed = false;
    const done = (err) => { if (!closed) { closed = true; opts.onClose(err || null); } };
    if (opts.mode === 'ws') {
      const ws = new WebSocket(opts.url);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => { if (!closed) opts.onOpen(); };
      ws.onmessage = (e) => {
        if (closed) return;
        try {
          const ab = /** @type {ArrayBuffer} */ (e.data);
          const dv = new DataView(ab, 0, HEADER);
          if (dv.getUint32(0, true) !== 0x46455056) throw new Error('frame stream: bad record header');
          const head = parseHead(dv);
          opts.onRecord(head, new Uint8Array(ab, HEADER, head.len), false);
        } catch (err) { ws.close(); done(err); }
      };
      ws.onerror = () => { ws.close(); done(new Error('WebSocket error')); };
      ws.onclose = (e) => done(new Error(`WebSocket closed (${e.code})`));
      return { close() { closed = true; try { ws.close(); } catch {} }, recycle() {} };
    }
    const ctl = new AbortController();
    const pool = [];
    const take = (len) => { const i = pool.findIndex((b) => b.byteLength === len); return i < 0 ? null : pool.splice(i, 1)[0]; };
    readHttp(opts.url, take, () => { if (!closed) opts.onOpen(); }, (head, buf) => { if (!closed) opts.onRecord(head, new Uint8Array(buf), true); }, ctl.signal)
      .catch((err) => { if (!closed) { ctl.abort(); done(err); } });
    return {
      close() { closed = true; pool.length = 0; ctl.abort(); },
      recycle(buf) {
        if (closed || !buf || !buf.byteLength) return;
        // A compare tile can change size mid-stream: drop the oldest buffer rather than refuse the new size.
        if (pool.length === MAX_POOL) pool.shift();
        pool.push(buf);
      },
    };
  }

  return { open, HEADER };
})();
if (typeof globalThis !== 'undefined') /** @type {any} */ (globalThis).FrameStream = FrameStream;
