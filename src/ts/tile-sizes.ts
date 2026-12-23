// Pure: the picture sizes the page reports for its tiles, one per shown clip and the last of any.
import type { TileSizePayload } from '../../media/unified-contracts';
import { isRec } from '../../media/wire/schema';
import type { PageToHostRead } from './host-wire';

export type TileSize = TileSizePayload;
type TileSizeMessage = Extract<PageToHostRead, { type: 'tileSize' }>;
type Fields = { readonly [field: string]: unknown };

const MAX_CELLS = 64;
const TILE_SIZE_NUMBERS = ['n', 'cols', 'rows', 'zoom', 'rate', 'factor', 'aspect'] as const;

/** A tileSize message's own size: its `tile`, or older pages' fields on the message itself. */
const tileFieldsOf = (m: TileSizeMessage): Fields => (isRec(m.tile) ? m.tile : m);

function pictureOf(f: Fields): { w: number; h: number } | null {
  const w = Number(f.w);
  const h = Number(f.h);
  return w > 0 && h > 0 && Number.isFinite(w) && Number.isFinite(h) ? { w, h } : null;
}

function tileSizeOf(f: Fields): TileSize | null {
  const size: TileSize | null = pictureOf(f);
  if (!size) return null;
  for (const k of TILE_SIZE_NUMBERS) {
    const v = f[k];
    if (typeof v === 'number' && Number.isFinite(v)) size[k] = v;
  }
  if (typeof f.layout === 'string') size.layout = f.layout;
  if (typeof f.actual === 'boolean') size.actual = f.actual;
  return size;
}

export class TileSizeBook {
  private readonly sizes = new Map<string, TileSize>();
  private lastSize: TileSize | null = null;

  /** The last size of any tile. Never cleared: it still sizes the next decoder after its own tile is gone. */
  get last(): TileSize | null {
    return this.lastSize;
  }

  get(id: string): TileSize | null {
    return this.sizes.get(id) ?? null;
  }

  /** The size the message reports; null, and nothing recorded, when it is unusable or names a clip not shown. */
  record(m: TileSizeMessage, isShown: (id: unknown) => id is string): TileSize | null {
    const fields = tileFieldsOf(m);
    const size = tileSizeOf(fields);
    if (!size || (m.clipId !== undefined && !isShown(m.clipId))) return null;
    this.lastSize = size;
    if (m.clipId !== undefined) this.sizes.set(m.clipId, size);
    const cells: readonly unknown[] = Array.isArray(fields.tiles) ? fields.tiles.slice(0, MAX_CELLS) : [];
    for (const cell of cells) {
      const picture = isRec(cell) && pictureOf(cell);
      if (picture && isShown(cell.clipId)) this.sizes.set(cell.clipId, { ...size, ...picture });
    }
    return size;
  }

  rekey(oldId: string, newId: string): void {
    const size = this.sizes.get(oldId);
    this.sizes.delete(oldId);
    if (size) this.sizes.set(newId, size);
  }

  drop(id: string): void {
    this.sizes.delete(id);
  }

  retain(ids: readonly string[]): void {
    for (const id of [...this.sizes.keys()]) if (!ids.includes(id)) this.sizes.delete(id);
  }
}
