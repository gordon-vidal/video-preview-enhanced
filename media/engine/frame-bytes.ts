import type { StoredFrame } from './types';

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/**
 * The memory one picture holds, as a finite positive integer for any frame: planes in memory count their bytes, a
 * VideoFrame its 4:2:0 size. One function for every budget, so no path can sum NaN.
 */
export function frameBytes(fr: StoredFrame | null | undefined): number {
  if (!fr) return 1;
  const data = fr.yuv?.data;
  let n: number | undefined = positive(data?.byteLength) ? data.byteLength : undefined;
  const vf = fr.vf;
  if (n === undefined && vf) {
    const area =
      (positive(vf.displayWidth) && positive(vf.displayHeight) ? vf.displayWidth * vf.displayHeight : 0) ||
      (positive(vf.codedWidth) && positive(vf.codedHeight) ? vf.codedWidth * vf.codedHeight : 0);
    if (area) n = area * 1.5;
  }
  if (n === undefined && positive(fr.bytes)) n = fr.bytes;
  const w = fr.yuv?.width;
  const h = fr.yuv?.height;
  if (n === undefined && positive(w) && positive(h)) n = w * h * 1.5;
  return Math.max(1, Math.ceil(n ?? 1));
}
