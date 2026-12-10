// Native ffmpeg frame heights per Compare tile, and the shared frame-rate budget of the host's transport.
import { FRAME_SERVER_BPS, TRANSPORT_BPS } from '../decide';
import type { ViewerClip } from './ports';
import { fpsOr } from '../frame-rate';

// Mirrors media/compare-grid.js LARGE and nativeQueuePerTile (an IIFE the host cannot import);
// test/vitest/unified-viewer.test.ts holds them equal.
const LARGE_GRID = 5;
export const isLargeGrid = (n: number): boolean => n >= LARGE_GRID;
export const nativeQueuePerTile = (queue: number, n: number): number => Math.max(1, Math.floor(queue / Math.max(1, n)));

/** The tile a page reported (session TileSize) or the fields of it the height math reads. */
export interface TileBox {
  readonly w?: number | undefined;
  readonly h?: number | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
  readonly factor?: number | undefined;
  readonly actual?: boolean | undefined;
  readonly rate?: number | undefined;
}

export function nativeHeightFor(c: ViewerClip, size: TileBox, perTile: boolean): number {
  const d = c.decision;
  const v = d?.probed?.video;
  if (!d || !v || !v.width || !v.height) return d && d.maxHeight > 0 ? d.maxHeight : 0;
  const factor = Number(size.factor) > 0 ? Math.max(0.1, Math.min(64, Number(size.factor))) : 1;
  const cols = perTile ? 1 : Math.max(1, Math.floor(Number(size.cols)) || 1);
  const rows = perTile ? 1 : Math.max(1, Math.floor(Number(size.rows)) || 1);
  const sw = Number(size.w);
  const sh = Number(size.h);
  const tw = !size.actual && sw > 0 ? (sw / cols) * factor : Infinity;
  const th = !size.actual && sh > 0 ? (sh / rows) * factor : Infinity;
  const [w, h] = c.rotation % 180 !== 0 ? [th, tw] : [tw, th];
  const height = Math.min(v.height, d.maxHeight > 0 ? d.maxHeight : Infinity, h, (w * v.height) / v.width);
  return Math.max(2, Math.round(height));
}

export interface BudgetOptions {
  readonly rate?: number | undefined;
  readonly onMessages?: boolean;
  readonly large?: boolean;
}

export function applyNativeBudget(
  entries: ReadonlyArray<{ clip: ViewerClip; height: number }>,
  opts: BudgetOptions = {},
): Map<string, number> {
  const out = new Map<string, number>();
  let bytes = 0;
  let rounding = 0;
  const large = !!opts.large;
  for (const { clip, height } of entries) {
    out.set(clip.id, height);
    const v = clip.decision?.probed?.video;
    if (!v || !v.width || !v.height || !(height > 0)) continue;
    const fps = fpsOr(v.fps);
    bytes += ((1.5 * height * height * v.width) / v.height) * fps;
    // ffmpeg rounds each width up to even: at 16 small tiles that adds up, so leave room for it.
    if (large) rounding += 0.75 * height * fps;
  }
  if (!(bytes > 0)) return out;
  const speed = Number.isFinite(opts.rate) ? Math.max(1, Number(opts.rate)) : 1;
  const budget = (opts.onMessages ? TRANSPORT_BPS : FRAME_SERVER_BPS) / speed;
  if (bytes <= budget - rounding) return out;
  const scale = Math.min(1, Math.sqrt(Math.max(0, budget - rounding) / bytes));
  for (const { clip, height } of entries) {
    if (height > 0) out.set(clip.id, Math.max(2, Math.floor((height * scale) / 2) * 2));
  }
  return out;
}
