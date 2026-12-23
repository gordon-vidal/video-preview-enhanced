import type { TileSpec } from '../transcode_policy';
import { autoMaxKbps } from '../transcode_policy';
import { fpsOr } from '../frame-rate';

export interface TileOutput {
  readonly h: number;
  readonly kbps: number;
}

const HEIGHTS = [2160, 1440, 1080, 720, 540, 432, 360, 288, 216, 180, 144];
/** Below this many bits per pixel H.264 smears: a smaller, cleaner picture looks better scaled up. */
const MIN_BPP = 0.08;
const LOWEST_KBPS = 60;
/** Each picture travels as a message part of its own, with its time and flags around it: about 100 bytes. */
const PICTURE_OVERHEAD_KBIT = 0.8;
/** ADR 0012: a tile shown larger gets more, but less than its share of the pixels. */
const SIZE_WEIGHT = 0.75;

const pixels = (t: TileSpec): number => Math.max(1, t.w * t.h);
/** Pictures above 30 a second differ less from one to the next. */
const paidFps = (fps: number | undefined): number => {
  const f = fpsOr(fps);
  return f <= 30 ? f : 30 * Math.sqrt(f / 30);
};

function heightFor(t: TileSpec, kbps: number): number {
  const affordable = (kbps * 1000) / (MIN_BPP * paidFps(t.fps));
  const fits = (h: number): boolean => (h * h * t.w) / t.h <= affordable;
  if (fits(t.h)) return t.h;
  return Math.min(t.h, HEIGHTS.find((h) => h < t.h && fits(h)) ?? (HEIGHTS.at(-1) as number));
}

/** What each tile of a Compare may send so that all of them together fit `totalKbps`, sound included. */
export function shareOut(tiles: readonly TileSpec[], totalKbps: number, soundKbps: number): TileOutput[] {
  const weights = tiles.map((t) => pixels(t) ** SIZE_WEIGHT);
  const sum = weights.reduce((n, w) => n + w, 0);
  const overhead = tiles.reduce((n, t) => n + fpsOr(t.fps) * PICTURE_OVERHEAD_KBIT, 0);
  const forPicture = Math.max(0, totalKbps - soundKbps - overhead);
  return tiles.map((t, i) => {
    const share = Math.max(LOWEST_KBPS, Math.floor((forPicture * (weights[i] ?? 0)) / sum));
    return { h: heightFor(t, share), kbps: Math.min(autoMaxKbps(t), share) };
  });
}
