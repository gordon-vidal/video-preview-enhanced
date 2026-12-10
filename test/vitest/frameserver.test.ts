import { createHash } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import type { Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as server from '../../src/ts/frameserver';
import {
  Channel,
  HEADER,
  KIND_END,
  KIND_FRAME,
  MAGIC,
  SRC_UNKNOWN,
  frameHeader,
  parseHeader,
  start,
  stop,
  wsHeader,
} from '../../src/ts/frameserver';
import type { FrameHeader } from '../../src/ts/frameserver';

const origin = 'vscode-webview://abc';
const owner = { Origin: origin };
const WS_KEY = Buffer.alloc(16, 3).toString('base64');

interface Reply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  /** The response stream, or for a 101 upgrade the raw socket. */
  readonly stream: NodeJS.ReadableStream & { destroy(): void };
  readonly socket: Socket;
}

function request(url: string, headers: http.OutgoingHttpHeaders = {}, method = 'GET'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      resolve({ status: res.statusCode ?? 0, headers: res.headers, stream: res, socket: res.socket });
    });
    req.on('error', reject);
    req.on('upgrade', (res: http.IncomingMessage, sock: Socket, head: Buffer) => {
      if (head.length) sock.unshift(head);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, stream: sock, socket: sock });
    });
    req.end();
  });
}

const upgrade = (url: string, headers: http.OutgoingHttpHeaders = {}): Promise<Reply> =>
  request(url.replace(/^ws:/, 'http:'), {
    ...headers,
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': WS_KEY,
    'Sec-WebSocket-Version': '13',
  });

type Record = FrameHeader & { data: Buffer };

/** Reads n header + payload records from a byte stream. */
function readRecords(stream: NodeJS.ReadableStream, n: number): Promise<Record[]> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const out: Record[] = [];
    stream.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const h = parseHeader(buf);
        if (!h || buf.length < HEADER + h.len) break;
        out.push({ ...h, data: buf.subarray(HEADER, HEADER + h.len) });
        buf = buf.subarray(HEADER + h.len);
        if (out.length === n) {
          resolve(out);
          return;
        }
      }
    });
    stream.on('error', reject);
    stream.on('end', () => reject(new Error(`stream ended after ${out.length} records`)));
  });
}

/** Reads exactly n bytes from a stream. */
function readBytes(stream: NodeJS.ReadableStream, n: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (d: Buffer): void => {
      chunks.push(d);
      total += d.length;
      if (total >= n) {
        stream.removeListener('data', onData);
        resolve(Buffer.concat(chunks));
      }
    };
    stream.on('data', onData);
    stream.on('error', reject);
    stream.on('end', () => reject(new Error(`stream ended after ${total} of ${n} bytes`)));
  });
}

describe('frame records', () => {
  it('has the 40-byte wire contract with the page', () => {
    expect(HEADER).toBe(40);
    expect(MAGIC).toBe(0x46455056);
    expect(KIND_FRAME).toBe(1);
    expect(KIND_END).toBe(2);
    expect(SRC_UNKNOWN).toBe(-0x80000000);
    const b = frameHeader(1, 7, 1.25, 1920, 1080, 1920 * 1088, 3133440, 1.5);
    expect(b.length).toBe(HEADER);
    expect(b.toString('ascii', 0, 4)).toBe('VPEF');
    expect([b.readUInt32LE(4), b.readUInt32LE(8), b.readUInt32LE(12), b.readUInt32LE(16), b.readUInt32LE(20)]).toEqual([
      1,
      7,
      1920,
      1080,
      1920 * 1088,
    ]);
    expect(b.readDoubleLE(24)).toBe(1.25);
    expect(b.readUInt32LE(32)).toBe(3133440);
    expect(b.readInt32LE(36)).toBe(250000);
  });

  it('round-trips through parseHeader, with the source time as a microsecond offset', () => {
    expect(parseHeader(frameHeader(1, 3, 1.5, 4, 2, 8, 12))).toEqual({
      kind: 1,
      gen: 3,
      w: 4,
      h: 2,
      ys: 8,
      t: 1.5,
      len: 12,
      src: null,
    });
    expect(parseHeader(frameHeader(1, 3, 2, 4, 2, 8, 12, 2.000123))?.src).toBeCloseTo(2.000123, 9);
    expect(parseHeader(frameHeader(1, 3, 0, 4, 2, 8, 12, -3))?.src).toBe(-3);
    expect(parseHeader(frameHeader(1, 3, 0, 4, 2, 8, 12, 1e7))?.src).toBeNull();
  });

  it('wraps the generation to 32 bits', () => {
    expect(parseHeader(frameHeader(1, -1, 0, 0, 0, 0, 0))?.gen).toBe(0xffffffff);
    expect(parseHeader(frameHeader(1, 2 ** 32 + 5, 0, 0, 0, 0, 0))?.gen).toBe(5);
  });

  it('refuses a short buffer or a wrong magic', () => {
    const b = frameHeader(KIND_END, 1, 0, 0, 0, 0, 0);
    expect(parseHeader(b.subarray(0, HEADER - 1))).toBeNull();
    const bad = Buffer.from(b);
    bad.writeUInt32LE(0, 0);
    expect(parseHeader(bad)).toBeNull();
    expect(parseHeader(Buffer.concat([b, Buffer.alloc(8, 1)]))?.kind).toBe(KIND_END);
  });
});

describe('wsHeader', () => {
  it('encodes a final binary frame with a 7-bit, 16-bit or 64-bit length', () => {
    expect([...wsHeader(0)]).toEqual([0x82, 0]);
    expect([...wsHeader(125)]).toEqual([0x82, 125]);
    expect([...wsHeader(126)]).toEqual([0x82, 126, 0, 126]);
    expect([...wsHeader(65535)]).toEqual([0x82, 126, 0xff, 0xff]);
    expect([...wsHeader(65536)]).toEqual([0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0]);
    const huge = wsHeader(2 ** 32 + 7);
    expect(huge.readUInt32BE(2)).toBe(1);
    expect(huge.readUInt32BE(6)).toBe(7);
  });

  it('takes another opcode', () => {
    expect([...wsHeader(2, 8)]).toEqual([0x88, 2]);
  });
});

describe('Channel without a connection', () => {
  it('requires a vscode-webview origin', () => {
    for (const bad of [
      '',
      'https://evil.example',
      'vscode-webview://ABC',
      'vscode-webview://abc/x',
      'vscode-webview://',
    ]) {
      expect(() => new Channel({ origin: bad })).toThrow('Missing or invalid frame channel origin');
    }
  });

  it('has a random id and a 256-bit token in its URLs', () => {
    const a = new Channel({ origin });
    const b = new Channel({ origin });
    expect(a.id).toMatch(/^[0-9a-f]{16}$/);
    expect(a.token).toMatch(/^[0-9a-f]{64}$/);
    expect(a.id).not.toBe(b.id);
    expect(a.token).not.toBe(b.token);
    const urls = a.urls();
    expect(urls.http).toBe(`http://127.0.0.1:${server.port}/f/${a.id}/${a.token}`);
    expect(urls.ws).toBe(`ws://127.0.0.1:${server.port}/f/${a.id}/${a.token}`);
    a.close();
    b.close();
  });

  it('sends nothing, reports no backlog and drains at once', () => {
    const ch = new Channel({ origin });
    expect(ch.connected).toBe(false);
    expect(ch.buffered).toBe(0);
    expect(ch.sendFrame(1, 0, 2, 2, 4, Buffer.alloc(6))).toBe(false);
    expect(ch.sendEnd(1)).toBe(false);
    const drained = vi.fn();
    ch.onDrain(drained);
    expect(drained).toHaveBeenCalledOnce();
    ch.close();
  });

  it('calls onClose once and drops its callbacks', () => {
    const onClose = vi.fn();
    const ch = new Channel({ origin, onClose, onConnect: () => {}, onLost: () => {} });
    ch.close();
    ch.close();
    expect(onClose).toHaveBeenCalledOnce();
    expect(ch.closed).toBe(true);
    expect([ch.onConnect, ch.onLost, ch.onClose]).toEqual([null, null, null]);
  });

  it('expires after expiresIn and not after an earlier close', async () => {
    const expired = vi.fn();
    const ch = new Channel({ origin, expiresIn: 10, onClose: expired });
    await vi.waitFor(() => expect(expired).toHaveBeenCalledOnce());
    expect(ch.closed).toBe(true);

    const early = vi.fn();
    new Channel({ origin, expiresIn: 10, onClose: early }).close();
    await new Promise((r) => {
      globalThis.setTimeout(r, 30);
    });
    expect(early).toHaveBeenCalledOnce();
  });
});

describe('frame server on 127.0.0.1', () => {
  beforeAll(async () => {
    await start();
  });

  afterAll(() => {
    stop();
  });

  it('listens once on a loopback port', async () => {
    expect(server.port).toBeGreaterThan(0);
    const srv = await start();
    expect(start()).toBe(start());
    const address = srv.address();
    expect(address && typeof address === 'object' ? [address.address, address.port] : null).toEqual([
      '127.0.0.1',
      server.port,
    ]);
  });

  it('streams frame and end records over HTTP to the owner, with CORS for its origin only', async () => {
    const kinds: string[] = [];
    const ch = new Channel({ origin, onConnect: (k) => kinds.push(k) });
    const res = await request(ch.urls().http, owner);
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(origin);
    expect(res.headers.vary).toBe('Origin');
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(kinds).toEqual(['http']);
    expect(ch.connected).toBe(true);

    const frame = Buffer.alloc(1000, 9);
    expect(ch.sendFrame(3, 1.5, 20, 10, 20 * 10, frame, 1.52)).toBe(true);
    expect(ch.sendFrame(3, 1.6, 20, 10, 200, [Buffer.alloc(300, 1), Buffer.alloc(0), Buffer.alloc(200, 2)])).toBe(true);
    expect(ch.sendFrame(3, 1.7, 20, 10, 200, null)).toBe(true);
    expect(ch.sendEnd(3)).toBe(true);
    const recs = await readRecords(res.stream, 4);
    expect(recs.map((r) => [r.kind, r.gen, r.w, r.h, r.ys, r.len])).toEqual([
      [KIND_FRAME, 3, 20, 10, 200, 1000],
      [KIND_FRAME, 3, 20, 10, 200, 500],
      [KIND_FRAME, 3, 20, 10, 200, 0],
      [KIND_END, 3, 0, 0, 0, 0],
    ]);
    expect(recs[0]?.t).toBe(1.5);
    expect(recs[0]?.src).toBeCloseTo(1.52, 9);
    expect(recs[0]?.data.every((x) => x === 9)).toBe(true);
    expect(recs[1]?.data.equals(Buffer.concat([Buffer.alloc(300, 1), Buffer.alloc(200, 2)]))).toBe(true);
    ch.close();
    res.stream.resume();
    await once(res.stream, 'end');
  });

  it('ignores a query string', async () => {
    const ch = new Channel({ origin });
    const res = await request(`${ch.urls().http}?cachebust=1`, owner);
    expect(res.status).toBe(200);
    ch.close();
  });

  it('answers 409 to a second reader on either transport', async () => {
    const ch = new Channel({ origin });
    const first = await request(ch.urls().http, owner);
    expect(first.status).toBe(200);
    expect((await request(ch.urls().http, owner)).status).toBe(409);
    expect((await upgrade(ch.urls().ws, owner)).status).toBe(409);
    ch.close();
  });

  it('answers 403 without the right token, origin, channel or method', async () => {
    const ch = new Channel({ origin });
    const url = ch.urls().http;
    const base = url.slice(0, url.indexOf('/f/'));
    const cases: Array<[string, http.OutgoingHttpHeaders, string]> = [
      [url.replace(/[0-9a-f]{64}$/, '0'.repeat(64)), owner, 'GET'],
      [url.slice(0, -1), owner, 'GET'],
      [`${url}0`, owner, 'GET'],
      [url.replace(/\/f\/[0-9a-f]{16}\//, `/f/${'0'.repeat(16)}/`), owner, 'GET'],
      [url, { Origin: 'https://evil.example' }, 'GET'],
      [url, { Origin: 'vscode-webview://other' }, 'GET'],
      [url, {}, 'GET'],
      [url, owner, 'POST'],
      [url, owner, 'PUT'],
      [`${base}/`, owner, 'GET'],
      [`${base}/f/${ch.id}`, owner, 'GET'],
    ];
    for (const [target, headers, method] of cases) {
      const res = await request(target, headers, method);
      expect([target === url ? method : target, res.status]).toEqual([target === url ? method : target, 403]);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(ch.connected).toBe(false);
    ch.close();
  });

  it("answers the owner's CORS and Private Network Access preflight and no one else's", async () => {
    const ch = new Channel({ origin });
    const ok = await request(ch.urls().http, owner, 'OPTIONS');
    expect(ok.status).toBe(204);
    expect(ok.headers['access-control-allow-origin']).toBe(origin);
    expect(ok.headers['access-control-allow-methods']).toBe('GET');
    expect(ok.headers['access-control-allow-private-network']).toBe('true');
    expect(ok.headers['access-control-max-age']).toBe('600');
    expect((await request(ch.urls().http, {}, 'OPTIONS')).status).toBe(403);
    expect((await request(ch.urls().http, { Origin: 'https://evil.example' }, 'OPTIONS')).status).toBe(403);
    expect(ch.connected).toBe(false);
    ch.close();
  });

  it('refuses a closed channel', async () => {
    const ch = new Channel({ origin });
    ch.close();
    expect((await request(ch.urls().http, owner)).status).toBe(403);
    expect((await upgrade(ch.urls().ws, owner)).status).toBe(403);
  });

  it('calls onLost when the HTTP reader goes away', async () => {
    const onLost = vi.fn();
    const ch = new Channel({ origin, onLost });
    const res = await request(ch.urls().http, owner);
    res.stream.destroy();
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledOnce());
    expect(onLost.mock.calls[0]?.[0]).toBe('connection closed');
    expect(ch.connected).toBe(false);
    expect(ch.conn).toBeNull();
    ch.close();
  });

  it('accepts a WebSocket upgrade with the RFC 6455 accept key and sends one message per record', async () => {
    const kinds: string[] = [];
    const ch = new Channel({ origin, onConnect: (k) => kinds.push(k) });
    const ws = await upgrade(ch.urls().ws, owner);
    expect(ws.status).toBe(101);
    expect(ws.headers.upgrade).toBe('websocket');
    expect(ws.headers['sec-websocket-accept']).toBe(
      createHash('sha1').update(`${WS_KEY}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64'),
    );
    expect(kinds).toEqual(['ws']);
    const small = Buffer.alloc(6, 5);
    expect(ch.sendFrame(1, 0, 2, 2, 4, small)).toBe(true);
    expect(ch.sendEnd(1)).toBe(true);
    const expected = Buffer.concat([
      wsHeader(HEADER + small.length),
      frameHeader(1, 1, 0, 2, 2, 4, small.length),
      small,
      wsHeader(HEADER),
      frameHeader(2, 1, 0, 0, 0, 0, 0),
    ]);
    expect((await readBytes(ws.stream, expected.length)).equals(expected)).toBe(true);
    ch.close();
  });

  it('sends a WebSocket close frame when the channel closes', async () => {
    const ch = new Channel({ origin });
    const ws = await upgrade(ch.urls().ws, owner);
    const closing = readBytes(ws.stream, 2);
    ch.close();
    expect([...(await closing)]).toEqual([0x88, 0]);
    await once(ws.socket, 'close');
  });

  it('ends the WebSocket and reports the loss when the client sends a close frame', async () => {
    const onLost = vi.fn();
    const ch = new Channel({ origin, onLost });
    const ws = await upgrade(ch.urls().ws, owner);
    ws.socket.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0]));
    await vi.waitFor(() => expect(onLost).toHaveBeenCalledOnce());
    expect(ch.connected).toBe(false);
    ch.close();
  });

  it('refuses an upgrade without a key, of another protocol or from a foreign origin', async () => {
    const ch = new Channel({ origin });
    const url = ch.urls().http;
    const base = { Connection: 'Upgrade', 'Sec-WebSocket-Version': '13' };
    expect((await request(url, { ...owner, ...base, Upgrade: 'websocket' })).status).toBe(403);
    expect((await request(url, { ...owner, ...base, Upgrade: 'h2c', 'Sec-WebSocket-Key': WS_KEY })).status).toBe(403);
    expect((await upgrade(ch.urls().ws, {})).status).toBe(403);
    expect((await upgrade(ch.urls().ws, { Origin: 'vscode-webview://other' })).status).toBe(403);
    expect(ch.connected).toBe(false);
    ch.close();
  });

  it('waits for a slow reader to drain before calling back', async () => {
    const ch = new Channel({ origin });
    const res = await request(ch.urls().http, owner);
    res.stream.pause();
    const big = Buffer.alloc(4 << 20, 1);
    for (let i = 0; i < 64 && ch.buffered === 0; i++) ch.sendFrame(1, 0, 0, 0, 0, big);
    expect(ch.buffered).toBeGreaterThan(0);
    const drained = vi.fn();
    ch.onDrain(drained);
    expect(drained).not.toHaveBeenCalled();
    res.stream.on('data', () => {});
    res.stream.resume();
    await vi.waitFor(() => expect(drained).toHaveBeenCalledOnce(), { timeout: 12000 });
    ch.close();
  });

  it('ends an HTTP reader on close without reporting a loss', async () => {
    const onConnect = vi.fn();
    const onLost = vi.fn();
    const ch = new Channel({ origin, onConnect, onLost });
    const res = await request(ch.urls().http, owner);
    ch.close();
    res.stream.resume();
    await once(res.stream, 'end');
    expect(onConnect).toHaveBeenCalledOnce();
    expect(onLost).not.toHaveBeenCalled();
    expect(ch.sendEnd(1)).toBe(false);
  });

  it('stop closes every channel and a new start listens again', async () => {
    const first = vi.fn();
    const second = vi.fn();
    const a = new Channel({ origin, onClose: first });
    const live = new Channel({ origin, onClose: second });
    const res = await request(live.urls().http, owner);
    const oldPort = server.port;
    stop();
    expect(server.port).toBe(0);
    expect(first).toHaveBeenCalledOnce();
    expect(second).toHaveBeenCalledOnce();
    expect(a.closed && live.closed).toBe(true);
    res.stream.resume();
    await once(res.stream, 'end');
    stop();
    await start();
    expect(server.port).toBeGreaterThan(0);
    const again = new Channel({ origin });
    expect((await request(again.urls().http, owner)).status).toBe(200);
    again.close();
    expect(oldPort).toBeGreaterThan(0);
  });
});
