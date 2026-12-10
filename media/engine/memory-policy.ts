/** clock: the tile whose time the others follow; spotlight: the hero tile; offscreen and hidden keep no pictures. */
export type TileRole = 'clock' | 'spotlight' | 'secondary' | 'offscreen' | 'hidden';

export interface TileMemoryRequest {
  readonly id: string;
  readonly role: TileRole;
  /** Bytes a visible tile keeps however tight the total (a couple of its pictures); default DEFAULT_TILE_FLOOR_BYTES. */
  readonly minBytes?: number;
}

export const TILE_WEIGHTS: { readonly [R in TileRole]: number } = {
  clock: 3,
  spotlight: 3,
  secondary: 1,
  offscreen: 0,
  hidden: 0,
};

/** Two 1080p 4:2:0 pictures. */
export const DEFAULT_TILE_FLOOR_BYTES = 2 * 1920 * 1080 * 1.5;

const finitePos = (n: number | undefined): number => (n !== undefined && Number.isFinite(n) && n > 0 ? n : 0);

/**
 * Splits one page's frame memory between its tiles by weight. Every visible tile gets at least its floor (all floors
 * shrink alike when they alone exceed the total); the rest goes by weight. The allocations never sum past `totalBytes`.
 */
export function allocateTileMemory(totalBytes: number, tiles: readonly TileMemoryRequest[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of tiles) out.set(t.id, 0);
  const total = Number.isFinite(totalBytes) && totalBytes > 0 ? Math.floor(totalBytes) : 0;
  const visible = tiles.filter((t) => TILE_WEIGHTS[t.role] > 0);
  if (!total || !visible.length) return out;
  const floorOf = (t: TileMemoryRequest): number =>
    t.minBytes === undefined ? DEFAULT_TILE_FLOOR_BYTES : finitePos(t.minBytes);
  const floors = visible.reduce((n, t) => n + floorOf(t), 0);
  if (floors >= total) {
    for (const t of visible) out.set(t.id, floors > 0 ? Math.floor((total * floorOf(t)) / floors) : 0);
    return out;
  }
  // Water-filling: a tile whose weighted share is under its floor is pinned there, the others share what is left.
  const share = new Map<string, number>();
  let free = visible.slice();
  let left = total;
  for (;;) {
    const weight = free.reduce((n, t) => n + TILE_WEIGHTS[t.role], 0);
    const pinned = free.filter((t) => (left * TILE_WEIGHTS[t.role]) / weight < floorOf(t));
    if (!pinned.length) {
      for (const t of free) share.set(t.id, (left * TILE_WEIGHTS[t.role]) / weight);
      break;
    }
    for (const t of pinned) {
      share.set(t.id, floorOf(t));
      left -= floorOf(t);
    }
    free = free.filter((t) => !pinned.includes(t));
    if (!free.length) break;
  }
  for (const t of visible) out.set(t.id, Math.floor(share.get(t.id) ?? 0));
  return out;
}
