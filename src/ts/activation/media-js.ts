// Typed views of the webview's plain-JS helpers the host shares (media/*.js have no declarations to import).
import { basisGB, budgets } from '../../../media/engine/mem-budget';
import type { GotoTarget } from '../framelink';

interface CompareGridApi {
  readonly TILE_KEYS: string;
  clampMax(v: unknown): number;
}

interface InspectApi {
  parseFragment(fragment: string): GotoTarget;
}

export type MemoryBudgets = Readonly<Record<string, number>> & { readonly nativeQueue: number };

const grid = require('../../../media/compare-grid.js') as CompareGridApi;
const inspect = require('../../../media/inspect.js') as InspectApi;

export const TILE_KEYS: string = grid.TILE_KEYS;
export const clampMaxVideos = (v: unknown): number => grid.clampMax(v);
export const parseFragment = (fragment: string): GotoTarget => inspect.parseFragment(fragment);
export const memoryBudgets = (gb: number | null | undefined): MemoryBudgets => budgets(gb);
export const memoryBasisGB = (total: number, free?: number): number | null => basisGB(total, free);
