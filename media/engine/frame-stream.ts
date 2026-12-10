// Record layout must match src/frameserver.js (40-byte LE header; src: µs from t to source pts, -2^31 unknown).
// Reading in a worker was measured no faster, and its fetch once failed to connect within 3 s.

export const FRAME_HEADER = 40;
export const FRAME_MAGIC = 0x46455056;
const SRC_UNKNOWN = -0x80000000;
const MAX_POOL = 4;

export interface FrameRecordHead {
  readonly kind: number;
  readonly gen: number;
  readonly w: number;
  readonly h: number;
  readonly ys: number;
  readonly t: number;
  readonly len: number;
  /** Source pts in seconds; null when ffmpeg gave none. */
  readonly src: number | null;
}

export interface ByobReadResult {
  readonly done: boolean;
  readonly value?: Uint8Array;
}

export interface ByobReaderLike {
  read(view: Uint8Array): Promise<ByobReadResult>;
}

export interface ResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly body: { getReader(opts: { mode: 'byob' }): ByobReaderLike } | null;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
}

export interface AbortControllerLike {
  readonly signal: AbortSignalLike;
  abort(): void;
}

export type FetchLike = (url: string, init: { cache: 'no-store'; signal: AbortSignalLike }) => Promise<ResponseLike>;

export interface WebSocketLike {
  binaryType: string;
  onopen: ((e: unknown) => void) | null;
  onmessage: ((e: { readonly data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  onclose: ((e: { readonly code?: number }) => void) | null;
  close(): void;
}

export interface FrameStreamOptions {
  readonly mode: 'http' | 'ws';
  readonly url: string;
  onOpen(): void;
  /** owned: the payload's buffer is the stream's to give back through recycle(). */
  onRecord(head: FrameRecordHead, data: Uint8Array, owned: boolean): void;
  /** Never called after close(). */
  onClose(err: Error | null): void;
  readonly fetch?: FetchLike;
  readonly createWebSocket?: (url: string) => WebSocketLike;
  readonly createAbortController?: () => AbortControllerLike;
}

export interface FrameStreamHandle {
  close(): void;
  /** Takes back the buffer of a record delivered with owned = true. */
  recycle(buf: ArrayBuffer | null | undefined): void;
}

/** null when the record is not one of ours. */
export function parseFrameHead(dv: DataView): FrameRecordHead | null {
  if (dv.byteLength < FRAME_HEADER || dv.getUint32(0, true) !== FRAME_MAGIC) return null;
  const t = dv.getFloat64(24, true);
  const word = dv.getInt32(36, true);
  const len = dv.getUint32(32, true);
  return {
    kind: dv.getUint32(4, true),
    gen: dv.getUint32(8, true),
    w: dv.getUint32(12, true),
    h: dv.getUint32(16, true),
    ys: dv.getUint32(20, true),
    t,
    len,
    src: word === SRC_UNKNOWN ? null : t + word / 1e6,
  };
}

const badHeader = (): Error => new Error('frame stream: bad record header');
const asError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)));

interface Globals {
  fetch?: FetchLike;
  WebSocket?: new (url: string) => WebSocketLike;
  AbortController?: new () => AbortControllerLike;
}

class BufferPool {
  private readonly bufs: ArrayBuffer[] = [];

  take(len: number): ArrayBuffer | null {
    const i = this.bufs.findIndex((b) => b.byteLength === len);
    return i < 0 ? null : (this.bufs.splice(i, 1)[0] ?? null);
  }

  give(buf: ArrayBuffer): void {
    // A compare tile can change size mid-stream: drop the oldest buffer rather than refuse the new size.
    if (this.bufs.length === MAX_POOL) this.bufs.shift();
    this.bufs.push(buf);
  }

  clear(): void {
    this.bufs.length = 0;
  }
}

class HttpFrameStream implements FrameStreamHandle {
  private closed = false;
  private readonly pool = new BufferPool();
  private readonly ctl: AbortControllerLike;

  constructor(
    private readonly opts: FrameStreamOptions,
    fetchFn: FetchLike,
    ctl: AbortControllerLike,
  ) {
    this.ctl = ctl;
    this.read(fetchFn).catch((err: unknown) => {
      if (this.closed) return;
      this.ctl.abort();
      this.finish(asError(err));
    });
  }

  close(): void {
    this.closed = true;
    this.pool.clear();
    this.ctl.abort();
  }

  recycle(buf: ArrayBuffer | null | undefined): void {
    if (this.closed || !buf || !buf.byteLength) return;
    this.pool.give(buf);
  }

  private finish(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.opts.onClose(err);
  }

  private async read(fetchFn: FetchLike): Promise<void> {
    const res = await fetchFn(this.opts.url, { cache: 'no-store', signal: this.ctl.signal });
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    if (this.closed) return;
    this.opts.onOpen();
    const reader = res.body.getReader({ mode: 'byob' });
    // BYOB detaches buf on every read: continue with value.buffer.
    const fill = async (start: ArrayBuffer, n: number): Promise<ArrayBuffer> => {
      let buf = start;
      let off = 0;
      while (off < n) {
        const { value, done } = await reader.read(new Uint8Array(buf, off, n - off));
        if (done || !value) throw new Error('frame stream ended');
        buf = value.buffer as ArrayBuffer;
        off += value.byteLength;
      }
      return buf;
    };
    let hb = new ArrayBuffer(FRAME_HEADER);
    for (;;) {
      hb = await fill(hb, FRAME_HEADER);
      const head = parseFrameHead(new DataView(hb));
      if (!head) throw badHeader();
      const buf = head.len
        ? await fill(this.pool.take(head.len) ?? new ArrayBuffer(head.len), head.len)
        : new ArrayBuffer(0);
      if (this.closed) return;
      this.opts.onRecord(head, new Uint8Array(buf), true);
    }
  }
}

class WsFrameStream implements FrameStreamHandle {
  private closed = false;

  constructor(
    private readonly opts: FrameStreamOptions,
    private readonly ws: WebSocketLike,
  ) {
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      if (!this.closed) opts.onOpen();
    };
    ws.onmessage = (e) => {
      if (this.closed) return;
      try {
        const ab = e.data;
        if (!(ab instanceof ArrayBuffer) || ab.byteLength < FRAME_HEADER) throw badHeader();
        const head = parseFrameHead(new DataView(ab, 0, FRAME_HEADER));
        if (!head) throw badHeader();
        if (ab.byteLength < FRAME_HEADER + head.len) throw new Error('frame stream: truncated record');
        opts.onRecord(head, new Uint8Array(ab, FRAME_HEADER, head.len), false);
      } catch (err) {
        this.shut();
        this.finish(asError(err));
      }
    };
    ws.onerror = () => {
      this.shut();
      this.finish(new Error('WebSocket error'));
    };
    ws.onclose = (e) => this.finish(new Error(`WebSocket closed (${e.code})`));
  }

  close(): void {
    this.closed = true;
    this.shut();
  }

  recycle(): void {}

  private shut(): void {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }

  private finish(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.opts.onClose(err);
  }
}

/** Opens the native frame link (src/frameserver.js) over HTTP (BYOB reads into pooled buffers) or a WebSocket. */
export function openFrameStream(opts: FrameStreamOptions): FrameStreamHandle {
  const g = globalThis as unknown as Globals;
  if (opts.mode === 'ws') {
    const create =
      opts.createWebSocket ??
      ((url: string) => {
        if (!g.WebSocket) throw new Error('WebSocket is not available');
        return new g.WebSocket(url);
      });
    return new WsFrameStream(opts, create(opts.url));
  }
  const globalFetch = g.fetch;
  const fetchFn =
    opts.fetch ?? (globalFetch ? (url: string, init: Parameters<FetchLike>[1]) => globalFetch(url, init) : null);
  if (!fetchFn) throw new Error('fetch is not available');
  const ctl = opts.createAbortController?.() ?? (g.AbortController ? new g.AbortController() : null);
  if (!ctl) throw new Error('AbortController is not available');
  return new HttpFrameStream(opts, fetchFn, ctl);
}

/** The shape media/engine.js has always called: `FrameStream.open(opts)`. */
export const FrameStream = { open: openFrameStream, HEADER: FRAME_HEADER } as const;
