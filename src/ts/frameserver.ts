// postMessage carried 150-460 MB/s and kept the host thread 50-75 % busy at 4K; this server costs ~0-4 %.
// Local windows only: in remote windows 127.0.0.1 is the remote machine.

import * as http from 'node:http';
import * as crypto from 'node:crypto';
import type { Socket } from 'node:net';
import type { Duplex, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { bestEffort } from './best-effort';
import { decodeSrc, encodeSrc } from './nativepts';

export { SRC_UNKNOWN } from './nativepts';

export const HEADER = 40;
export const MAGIC = 0x46455056; // 'VPEF' little-endian
export const KIND_FRAME = 1;
export const KIND_END = 2;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export type ConnectionKind = 'http' | 'ws';

type Connection =
  | { readonly kind: 'http'; readonly res: http.ServerResponse; readonly sock: Socket }
  | { readonly kind: 'ws'; readonly sock: Socket };

/** A parsed frame record header; `src` is the picture's source time in seconds, null when unknown. */
export interface FrameHeader {
  kind: number;
  gen: number;
  w: number;
  h: number;
  ys: number;
  t: number;
  len: number;
  src: number | null;
}

export interface ChannelOptions {
  /** The webview's `vscode-webview://` origin; only it may connect. */
  readonly origin: string;
  readonly onConnect?: ((kind: ConnectionKind) => void) | null;
  readonly onLost?: ((why: string) => void) | null;
  readonly onClose?: (() => void) | null;
  /** Milliseconds after which the channel closes itself. */
  readonly expiresIn?: number;
}

export interface ChannelUrls {
  http: string;
  ws: string;
}

export type FramePayload = Uint8Array | readonly Uint8Array[] | null | undefined;

let serverP: Promise<http.Server> | null = null;
export let port = 0;
const channels = new Map<string, Channel>();

export function start(): Promise<http.Server> {
  if (!serverP) {
    serverP = new Promise<http.Server>((resolve, reject) => {
      const srv = http.createServer(onRequest);
      srv.on('upgrade', onUpgrade);
      srv.on('clientError', (_e: Error, sock: Duplex) => sock.destroy());
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        srv.on('error', () => {});
        const address = srv.address();
        port = address && typeof address === 'object' ? address.port : 0;
        srv.unref();
        resolve(srv);
      });
    });
    serverP.catch(() => {
      serverP = null;
    });
  }
  return serverP;
}

export function stop(): void {
  const p = serverP;
  serverP = null;
  port = 0;
  for (const c of channels.values()) c.close();
  channels.clear();
  if (p)
    p.then(
      (s) => s.close(),
      () => {},
    );
}

// 40-byte header is a wire contract with the page: do not move fields (src: int32 us offset, INT32_MIN = unknown).
export function frameHeader(
  kind: number,
  gen: number,
  t: number,
  w: number,
  h: number,
  ys: number,
  len: number,
  src = NaN,
): Buffer {
  const b = Buffer.alloc(HEADER);
  b.writeUInt32LE(MAGIC, 0);
  b.writeUInt32LE(kind, 4);
  b.writeUInt32LE(gen >>> 0, 8);
  b.writeUInt32LE(w, 12);
  b.writeUInt32LE(h, 16);
  b.writeUInt32LE(ys, 20);
  b.writeDoubleLE(t, 24);
  b.writeUInt32LE(len, 32);
  b.writeInt32LE(encodeSrc(t, src), 36);
  return b;
}

export function parseHeader(b: Buffer): FrameHeader | null {
  if (b.length < HEADER || b.readUInt32LE(0) !== MAGIC) return null;
  return {
    kind: b.readUInt32LE(4),
    gen: b.readUInt32LE(8),
    w: b.readUInt32LE(12),
    h: b.readUInt32LE(16),
    ys: b.readUInt32LE(20),
    t: b.readDoubleLE(24),
    len: b.readUInt32LE(32),
    src: decodeSrc(b.readDoubleLE(24), b.readInt32LE(36)),
  };
}

export function wsHeader(n: number, opcode = 2): Buffer {
  if (n < 126) return Buffer.from([0x80 | opcode, n]);
  if (n < 65536) {
    const b = Buffer.alloc(4);
    b[0] = 0x80 | opcode;
    b[1] = 126;
    b.writeUInt16BE(n, 2);
    return b;
  }
  const b = Buffer.alloc(10);
  b[0] = 0x80 | opcode;
  b[1] = 127;
  b.writeUInt32BE(Math.floor(n / 2 ** 32), 2);
  b.writeUInt32BE(n >>> 0, 6);
  return b;
}

const sameToken = (a: unknown, b: unknown): boolean => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

function channelFor(req: http.IncomingMessage): Channel | null {
  const m = /^\/f\/([0-9a-f]{16})\/([0-9a-f]{64})$/.exec((req.url || '').split('?')[0] ?? '');
  const c = m && m[1] !== undefined ? channels.get(m[1]) : undefined;
  if (!m || !c || !sameToken(c.token, m[2]) || req.headers.origin !== c.origin) return null;
  return c;
}

const cors = (c: Channel): http.OutgoingHttpHeaders => ({ 'Access-Control-Allow-Origin': c.origin, Vary: 'Origin' });

function onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
  if (req.method === 'OPTIONS') {
    // CORS / Private Network Access preflight: the answer reveals nothing without the token.
    const c = channelFor(req);
    if (c)
      res.writeHead(204, {
        ...cors(c),
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Private-Network': 'true',
        'Access-Control-Max-Age': '600',
      });
    else res.writeHead(403);
    res.end();
    return;
  }
  const c = req.method === 'GET' ? channelFor(req) : null;
  if (!c) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('forbidden');
    return;
  }
  if (c.conn) {
    res.writeHead(409);
    res.end();
    return;
  }
  res.writeHead(200, {
    ...cors(c),
    'Content-Type': 'application/octet-stream',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.flushHeaders();
  c.attach({ kind: 'http', res, sock: req.socket });
}

function onUpgrade(req: http.IncomingMessage, duplex: Duplex): void {
  // An http.Server hands 'upgrade' its own net.Socket; the Duplex type only covers custom servers.
  const sock = duplex as Socket;
  const c = channelFor(req);
  const key = req.headers['sec-websocket-key'];
  if (!c || !key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    sock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return;
  }
  if (c.conn) {
    sock.end('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
    return;
  }
  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  sock.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  // The client sends nothing but control frames (close, pong): read only to notice a close.
  sock.on('data', (d: Buffer) => {
    if (d.length && ((d[0] ?? 0) & 0x0f) === 8) sock.end();
  });
  c.attach({ kind: 'ws', sock });
}

/** One page's authenticated frame link: a single HTTP or WebSocket connection at a secret URL. */
export class Channel {
  readonly id: string;
  readonly token: string;
  readonly origin: string;
  onConnect: ((kind: ConnectionKind) => void) | null;
  onLost: ((why: string) => void) | null;
  onClose: (() => void) | null;
  conn: Connection | null = null;
  closed = false;
  private readonly expiry = new AbortController();

  constructor({ origin, onConnect, onLost, onClose, expiresIn }: ChannelOptions) {
    if (!/^vscode-webview:\/\/[a-z0-9-]+$/.test(origin)) throw new Error('Missing or invalid frame channel origin');
    this.id = crypto.randomBytes(8).toString('hex');
    this.token = crypto.randomBytes(32).toString('hex');
    this.origin = origin;
    this.onConnect = onConnect || (() => {});
    this.onLost = onLost || (() => {});
    this.onClose = onClose ?? null;
    channels.set(this.id, this);
    if (expiresIn)
      delay(expiresIn, undefined, { signal: this.expiry.signal, ref: false }).then(
        () => this.close(),
        () => {},
      );
  }

  urls(): ChannelUrls {
    const p = `127.0.0.1:${port}/f/${this.id}/${this.token}`;
    return { http: `http://${p}`, ws: `ws://${p}` };
  }

  attach(conn: Connection): void {
    if (this.closed || this.conn) {
      end(conn);
      return;
    }
    this.conn = conn;
    conn.sock.setNoDelay(true);
    const lost = (why: string): void => {
      if (this.conn !== conn) return;
      this.conn = null;
      this.onLost?.(why);
    };
    conn.sock.on('close', () => lost('connection closed'));
    conn.sock.on('error', (e: Error) => lost(e.message));
    this.onConnect?.(conn.kind);
  }

  get connected(): boolean {
    return !!this.conn && this.conn.sock.writable;
  }

  get buffered(): number {
    return this.conn ? this.conn.sock.writableLength : 0;
  }

  send(
    kind: number,
    gen: number,
    t: number,
    w: number,
    h: number,
    ys: number,
    payload: FramePayload,
    src = NaN,
  ): boolean {
    if (!this.connected || !this.conn) return false;
    const parts: readonly Uint8Array[] = !payload ? [] : isPartList(payload) ? payload : [payload];
    const len = parts.reduce((n, p) => n + p.length, 0);
    const head = frameHeader(kind, gen, t, w, h, ys, len, src);
    const c = this.conn;
    const out: Writable = c.kind === 'ws' ? c.sock : c.res;
    out.cork();
    out.write(c.kind === 'ws' ? Buffer.concat([wsHeader(HEADER + len), head]) : head);
    for (const p of parts) if (p.length) out.write(p);
    out.uncork();
    return true;
  }

  // src is in seconds, same origin as t.
  sendFrame(gen: number, t: number, w: number, h: number, ys: number, data: FramePayload, src = NaN): boolean {
    return this.send(KIND_FRAME, gen, t, w, h, ys, data, src);
  }

  sendEnd(gen: number): boolean {
    return this.send(KIND_END, gen, 0, 0, 0, 0, null);
  }

  onDrain(fn: () => void): void {
    if (!this.conn || !this.conn.sock.writableLength) {
      fn();
      return;
    }
    this.conn.sock.once('drain', fn);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.expiry.abort();
    channels.delete(this.id);
    const c = this.conn;
    this.conn = null;
    if (c) end(c);
    const onClose = this.onClose;
    this.onConnect = this.onLost = this.onClose = null;
    if (onClose) onClose();
  }
}

const isPartList = (payload: Uint8Array | readonly Uint8Array[]): payload is readonly Uint8Array[] =>
  Array.isArray(payload);

function end(conn: Connection): void {
  bestEffort(() => (conn.kind === 'ws' ? conn.sock.end(Buffer.from([0x88, 0])) : conn.res.end()));
  const closed = new AbortController();
  conn.sock.once('close', () => closed.abort());
  delay(200, undefined, { signal: closed.signal, ref: false }).then(
    () => conn.sock.destroy(),
    () => {},
  );
}
