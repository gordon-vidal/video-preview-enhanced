import { ByteSourceError, checkRange, ReadAbortedError, type ByteSource } from './byte-source';

/** The webview side of `acquireVsCodeApi()` (or the page's per-clip channel that tags each message). */
export interface WebviewChannel {
  postMessage(message: unknown): void;
}

/** Page -> host: one range of the opened file (src/read-block.js answers it). */
export interface ReadBlockRequest {
  readonly type: 'readBlock';
  readonly page: number | undefined;
  readonly pos: number;
  readonly len: number;
}

/** Host -> page: the answer to a ReadBlockRequest, matched by `pos`; empty data or `error` is a failed read. */
export interface BlockReply {
  readonly type: 'block';
  readonly pos: number;
  readonly data?: Uint8Array | null;
  readonly error?: string;
}

interface Waiter {
  resolve(data: Uint8Array): void;
  reject(err: Error): void;
}

/**
 * Bytes over VS Code's webview messages: `readBlock` out, `block` back. Replies carry only `pos`, so reads of the
 * same `pos` share one request. A reader that aborts leaves; when none is left the next read asks again (the host's
 * answer may have been lost).
 */
export class VsCodeByteSource implements ByteSource {
  private readonly pending = new Map<number, Set<Waiter>>();
  private readonly asked = new Map<number, number>();
  private disposed = false;

  constructor(
    private readonly channel: WebviewChannel,
    private readonly page: number | undefined,
    readonly size: number,
  ) {}

  get closed(): boolean { return this.disposed; }

  read(pos: number, len: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.disposed) return Promise.reject(new ByteSourceError('closed'));
    if (signal?.aborted) return Promise.reject(new ReadAbortedError());
    try { checkRange(this.size, pos, len); } catch (err) { return Promise.reject(err); }
    let waiters = this.pending.get(pos);
    if (waiters && len > (this.asked.get(pos) ?? 0)) {
      // The reply names only `pos`, so a longer read cannot share the shorter request in flight.
      return Promise.reject(new ByteSourceError(`a shorter read of ${pos} is pending`));
    }
    if (!waiters) {
      waiters = new Set();
      this.pending.set(pos, waiters);
      this.asked.set(pos, len);
      const request: ReadBlockRequest = { type: 'readBlock', page: this.page, pos, len };
      this.channel.postMessage(request);
    }
    const set = waiters;
    return new Promise<Uint8Array>((resolve, reject) => {
      const onAbort = (): void => {
        set.delete(waiter);
        if (!set.size && this.pending.get(pos) === set) { this.pending.delete(pos); this.asked.delete(pos); }
        reject(new ReadAbortedError());
      };
      const waiter: Waiter = {
        resolve: (data) => { signal?.removeEventListener('abort', onAbort); resolve(data.byteLength > len ? data.subarray(0, len) : data); },
        reject: (err) => { signal?.removeEventListener('abort', onAbort); reject(err); },
      };
      set.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** A `block` reply from the host. False when no read waits for it (late, or after an abort). */
  deliver(reply: BlockReply): boolean {
    const waiters = this.pending.get(reply.pos);
    if (!waiters) return false;
    this.pending.delete(reply.pos);
    this.asked.delete(reply.pos);
    const data = reply.data;
    if (reply.error || !data?.byteLength) {
      const err = new ByteSourceError(reply.error || 'no data');
      for (const w of waiters) w.reject(err);
    } else {
      for (const w of waiters) w.resolve(data);
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const err = new ByteSourceError('closed');
    for (const waiters of this.pending.values()) for (const w of waiters) w.reject(err);
    this.pending.clear();
    this.asked.clear();
  }
}
