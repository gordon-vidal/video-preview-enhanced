// The webview's DOM-free modules the host shares.
import { basisGB, budgets } from '../../../media/engine/mem-budget';
import { clampMax, TILE_KEYS as GRID_TILE_KEYS } from '../../../media/playback/compare-grid';
import { parseFragment as parseMediaFragment } from '../../../media/playback/inspect';
import type { GotoTarget } from '../framelink';

export type MemoryBudgets = Readonly<Record<string, number>> & { readonly nativeQueue: number };

export const TILE_KEYS: string = GRID_TILE_KEYS;
export const clampMaxVideos = (v: unknown): number => clampMax(v);
export const parseFragment = (fragment: string): GotoTarget => parseMediaFragment(fragment);
export const memoryBudgets = (gb: number | null | undefined): MemoryBudgets => budgets(gb);
export const memoryBasisGB = (total: number, free?: number): number | null => basisGB(total, free);
