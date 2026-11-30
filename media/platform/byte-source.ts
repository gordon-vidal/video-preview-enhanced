/**
 * Random access to one file's bytes, whatever holds them: the VS Code extension host, a browser `File`, memory.
 * The engine's block cache is the only reader; it caches, so a source does not.
 */
export interface ByteSource {
  /** Total length in bytes. */
  readonly size: number;
  /**
   * Up to `len` bytes from `pos`: shorter only at the end of the file. A source that cannot deliver the whole range
   * (an HTTP server answering a shorter 206 or a 200) rejects with a ByteSourceError rather than return less; so does
   * an unreadable range (also `pos` at or past the end). Rejects with an AbortError when `signal` aborts first.
   */
  read(pos: number, len: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Rejects every pending read; later reads reject at once. */
  dispose(): void;
}

export class ByteSourceError extends Error {
  override readonly name = 'ByteSourceError';
}

export class ReadAbortedError extends Error {
  override readonly name = 'AbortError';
  constructor() { super('read aborted'); }
}

export function checkRange(size: number, pos: number, len: number): void {
  if (!Number.isSafeInteger(pos) || pos < 0 || pos >= size || !Number.isSafeInteger(len) || len < 0) {
    throw new ByteSourceError(`invalid range ${pos}+${len} of ${size}`);
  }
}

/** The part of a `Blob` a source needs (a browser `File`, Node's `Blob`). */
export interface BlobLike {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

/** Bytes from a `Blob` or `File` (a web build's opened file) or from memory (`new Blob([bytes])`). */
export class BlobByteSource implements ByteSource {
  private disposed = false;

  constructor(private readonly blob: BlobLike) {}

  get size(): number { return this.blob.size; }

  async read(pos: number, len: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.disposed) throw new ByteSourceError('closed');
    if (signal?.aborted) throw new ReadAbortedError();
    checkRange(this.size, pos, len);
    let buffer: ArrayBuffer;
    try {
      buffer = await this.blob.slice(pos, Math.min(this.size, pos + len)).arrayBuffer();
    } catch (err) {
      throw new ByteSourceError(err instanceof Error ? err.message : String(err));
    }
    if (signal?.aborted) throw new ReadAbortedError();
    if (this.disposed) throw new ByteSourceError('closed');
    return new Uint8Array(buffer);
  }

  dispose(): void { this.disposed = true; }
}
