export interface ByteSource {
  readonly size: number;
  /** Shorter only at EOF; a source that cannot deliver the whole range rejects with ByteSourceError, never less. */
  read(pos: number, len: number, signal?: AbortSignal): Promise<Uint8Array>;
  /** Rejects every pending read; later reads reject at once. */
  dispose(): void;
}

export class ByteSourceError extends Error {
  override readonly name = 'ByteSourceError';
}

export class ReadAbortedError extends Error {
  override readonly name = 'AbortError';
  constructor() {
    super('read aborted');
  }
}

export function checkRange(size: number, pos: number, len: number): void {
  if (!Number.isSafeInteger(pos) || pos < 0 || pos >= size || !Number.isSafeInteger(len) || len < 0) {
    throw new ByteSourceError(`invalid range ${pos}+${len} of ${size}`);
  }
}

export interface BlobLike {
  readonly size: number;
  slice(start: number, end: number): { arrayBuffer(): Promise<ArrayBuffer> };
}

export class BlobByteSource implements ByteSource {
  private disposed = false;

  constructor(private readonly blob: BlobLike) {}

  get size(): number {
    return this.blob.size;
  }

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

  dispose(): void {
    this.disposed = true;
  }
}
