// Typed views of the webview's plain-JS helpers the host shares (media/*.js have no declarations to import).
import type { GotoTarget } from '../framelink';

interface CompareGridApi {
  readonly TILE_KEYS: string;
  clampMax(v: unknown): number;
}

interface InspectApi {
  parseFragment(fragment: string): GotoTarget;
}

export type MemoryBudgets = Readonly<Record<string, number>> & { readonly nativeQueue: number };

interface MemBudgetApi {
  basisGB(total: number, free?: number): number | null;
  budgets(gb: number | null | undefined): MemoryBudgets;
}

const grid = require('../../../media/compare-grid.js') as CompareGridApi;
const inspect = require('../../../media/inspect.js') as InspectApi;
const membudget = require('../../../media/membudget.js') as MemBudgetApi;

export const TILE_KEYS: string = grid.TILE_KEYS;
export const clampMaxVideos = (v: unknown): number => grid.clampMax(v);
export const parseFragment = (fragment: string): GotoTarget => inspect.parseFragment(fragment);
export const memoryBudgets = (gb: number | null | undefined): MemoryBudgets => membudget.budgets(gb);
export const memoryBasisGB = (total: number, free?: number): number | null => membudget.basisGB(total, free);
