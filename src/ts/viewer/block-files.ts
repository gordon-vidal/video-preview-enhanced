// The page's byte-range reads: a file clip's open handle, or a source decoder's own reader (URLs).
import * as nodeFs from 'node:fs';
import { readFileBlock, serveBlock, type BlockReader } from '../read-block';
import type { ClipDecoders } from './clip-decoders';
import { isFileClip } from './clip-prepare';
import type { FileClip, ViewerClip } from './ports';
import type { ViewerCore } from './viewer-core';
import { messageOf } from '../activation/errors';

const MAX_BLOCK = 8 * 1024 * 1024;

interface OpenFile {
  readonly fh: BlockReader & { close(): Promise<void> };
  readonly size: number;
}

/** A readBlock request's fields; the session checked their types. */
export interface BlockRequest {
  readonly page?: unknown;
  readonly pos?: unknown;
  readonly len?: unknown;
}

const range = (m: BlockRequest): { type: 'readBlock'; page: number; pos: number; len: number } => ({
  type: 'readBlock',
  page: m.page as number,
  pos: m.pos as number,
  len: m.len as number,
});

export class BlockFiles {
  private readonly files = new Map<string, Promise<OpenFile>>();

  constructor(
    private readonly core: ViewerCore,
    private readonly decoders: ClipDecoders,
  ) {}

  ids(): string[] {
    return [...this.files.keys()];
  }

  // One open per file, even when reads race; the size is taken at open.
  private open(c: FileClip): Promise<OpenFile> {
    let p = this.files.get(c.id);
    if (!p) {
      p = nodeFs.promises.open(c.fsPath, 'r').then(async (fh) => {
        try {
          return { fh, size: (await fh.stat()).size };
        } catch (e) {
          fh.close().catch(() => {});
          throw e;
        }
      });
      const opened = p;
      opened.catch(() => {
        if (this.files.get(c.id) === opened) this.files.delete(c.id);
      });
      this.files.set(c.id, p);
    }
    return p;
  }

  close(id: string): void {
    const p = this.files.get(id);
    this.files.delete(id);
    if (p)
      p.then(
        (h) => h.fh.close(),
        () => {},
      ).catch(() => {});
  }

  closeAll(): void {
    for (const id of this.ids()) this.close(id);
  }

  read(c: ViewerClip, m: BlockRequest): Promise<void> | undefined {
    if (!isFileClip(c)) return this.readSource(c, m);
    const { core } = this;
    // A reply for a clip the panel dropped, or for the page before a reload, is not sent.
    const isCurrent = core.currentFor(c.id);
    return serveBlock(
      range(m),
      isCurrent,
      async (pos, len) => {
        try {
          const { fh, size } = await this.open(c);
          if (!isCurrent()) return undefined;
          return await readFileBlock(fh, size, pos, len, MAX_BLOCK);
        } catch (e) {
          core.log(`${c.label}: read failed: ${messageOf(e)}`);
          // Always answer (empty on error), or the decoder keeps the block in flight forever.
          return new Uint8Array(0);
        }
      },
      (reply) => core.postAny({ ...reply, key: c.id, clipId: c.id }),
    );
  }

  private readSource(c: ViewerClip, m: BlockRequest): Promise<void> | undefined {
    const { core } = this;
    const d = this.decoders.decoderOf(c.id);
    const reader = d?.readBlock;
    if (!d || typeof reader !== 'function') return undefined;
    const at = core.page;
    const isCurrent = (): boolean => !core.disposed && at === core.page && this.decoders.decoderOf(c.id) === d;
    return serveBlock(
      range(m),
      isCurrent,
      async (pos, len) => (await reader.call(d, pos, len)) || new Uint8Array(0),
      (reply) => core.postAny({ ...reply, key: c.id, clipId: c.id }),
    );
  }
}
