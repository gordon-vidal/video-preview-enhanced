import { allocateTileMemory, TILE_WEIGHTS, type TileRole } from '../engine/memory-policy';

/** videoPreviewEnhanced.frameCacheMB as src/settings.js resolves it. */
export type FrameCacheSetting = number | 'auto';

export interface BudgetTile {
  readonly id: string;
  readonly role: TileRole;
}

/** What a decoder takes: media/engine.js LibavPlayer.setBudget (undefined: its own default). */
export interface BudgetTarget {
  setBudget?(bytes: number | undefined): void;
}

/** media/playback/compare-grid.ts tileMemory: the frame memory one tile of an `n`-tile grid had before it was shared. */
export type AutoTileBytes = (n: number) => number;

export function frameCacheSettingOf(v: unknown): FrameCacheSetting {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 'auto';
}

/**
 * Splits the page's frame memory between its tiles by role (media/engine/memory-policy.ts) and hands each decoder
 * its share. `auto` with one tile leaves a shown decoder its own default (off-screen and hidden ones keep nothing); a share is sent again only when it changed.
 */
export class TileBudgets {
  private setting: FrameCacheSetting;
  private readonly sent = new Map<string, number | undefined>();

  constructor(
    setting: unknown,
    private readonly autoTileBytes: AutoTileBytes,
  ) {
    this.setting = frameCacheSettingOf(setting);
  }

  get current(): FrameCacheSetting {
    return this.setting;
  }

  /** True when the setting changed. */
  setSetting(v: unknown): boolean {
    const next = frameCacheSettingOf(v);
    if (next === this.setting) return false;
    this.setting = next;
    return true;
  }

  /** The bytes all tiles share; undefined: `auto` with one tile (each decoder's own default). */
  totalBytes(tileCount: number): number | undefined {
    if (this.setting !== 'auto') return Math.floor(this.setting * 1e6);
    if (tileCount < 2) return undefined;
    const per = this.autoTileBytes(tileCount);
    return Number.isFinite(per) && per > 0 ? Math.floor(per * tileCount) : undefined;
  }

  /** `tileCount`: the tiles of the shown tab (the grid's size), whatever their roles. */
  apply(
    tiles: readonly BudgetTile[],
    tileCount: number,
    decoderOf: (id: string) => BudgetTarget | null | undefined,
  ): Map<string, number | undefined> {
    const total = this.totalBytes(tileCount);
    const shares = new Map<string, number | undefined>();
    if (total === undefined) for (const t of tiles) shares.set(t.id, TILE_WEIGHTS[t.role] > 0 ? undefined : 0);
    else for (const [id, bytes] of allocateTileMemory(total, tiles)) shares.set(id, bytes);
    for (const id of [...this.sent.keys()]) if (!shares.has(id)) this.sent.delete(id);
    for (const [id, bytes] of shares) {
      const d = decoderOf(id);
      if (!d || typeof d.setBudget !== 'function') continue;
      if (this.sent.has(id) && this.sent.get(id) === bytes) continue;
      this.sent.set(id, bytes);
      d.setBudget(bytes);
    }
    return shares;
  }

  forget(id: string): void {
    this.sent.delete(id);
  }
}
