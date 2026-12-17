import { baseSize, type FitMode } from '../playback/picture-geometry';
import { displayToSource, type PictureProvenance } from './PictureProvenance';

/** Odd: the centre pixel is the cursor. Same values as media/inspect.js. */
export const LOUPE_PX = 15;
export const LOUPE_SCALE = 8;
/** Same threshold as media/inspect.js: 8 CSS px per video pixel. */
export const GRID_AT = 8;

export interface PixelRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface PixelTarget {
  readonly rect: PixelRect;
  readonly width: number;
  readonly height: number;
}

export interface Yuv {
  readonly y: number;
  readonly u: number;
  readonly v: number;
  readonly depth: number;
}

/** `block`: LOUPE_PX² RGBA around the pixel; `yuv` may arrive later (WebCodecs frames answer through copyTo). */
export interface PixelRead {
  readonly block?: ArrayLike<number> | null;
  readonly rgb?: readonly number[] | null;
  readonly yuv?: Yuv | Promise<Yuv | null> | null;
  readonly rot?: number;
  /** The committed picture the colour was read from: the canvas as drawn, or the host's exact picture. */
  readonly provenance?: PictureProvenance | null;
  /** The committed picture the YUV comes from: `original` only for full-quality planes at the source's size. */
  readonly planes?: PictureProvenance | null;
}

/** What one probe shows: the lines are final but for the YUV line, which `yuv` may still bring. */
export interface PixelReadout {
  readonly x: number;
  readonly y: number;
  readonly rgb: readonly [number, number, number];
  readonly hex: string;
  readonly lines: readonly string[];
  /** LOUPE_PX² RGBA, or null when only the centre pixel is known (no loupe). */
  readonly block: ArrayLike<number> | null;
  readonly yuv: Promise<Yuv | null> | null;
}

export interface GridLayout {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly offsetX: number;
  readonly offsetY: number;
}

export const hexOf = (r: number, g: number, b: number): string =>
  `#${[r, g, b]
    .map((c) => c.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase()}`;

export const yuvLine = (v: Yuv): string => `YUV ${v.y} ${v.u} ${v.v}  ${v.depth}-bit`;

/** The picture pixel under a client point, or null outside the picture. */
export function pixelUnder(t: PixelTarget | null, clientX: number, clientY: number): { x: number; y: number } | null {
  if (!t || !(t.rect.width > 0 && t.rect.height > 0) || !(t.width > 0 && t.height > 0)) return null;
  const x = Math.floor(((clientX - t.rect.left) / t.rect.width) * t.width);
  const y = Math.floor(((clientY - t.rect.top) / t.rect.height) * t.height);
  return x < 0 || y < 0 || x >= t.width || y >= t.height ? null : { x, y };
}

/** The lines of the read-out at picture pixel (x, y); null when the read has no colour. */
export function readout(x: number, y: number, px: PixelRead | null): PixelReadout | null {
  const c = ((LOUPE_PX >> 1) * LOUPE_PX + (LOUPE_PX >> 1)) * 4;
  const block = px?.block && px.block.length >= LOUPE_PX * LOUPE_PX * 4 ? px.block : null;
  const rgb = block ? [block[c] ?? 0, block[c + 1] ?? 0, block[c + 2] ?? 0] : (px?.rgb ?? null);
  if (!rgb) return null;
  const [R = 0, G = 0, B = 0] = rgb;
  const rot = px?.rot || 0;
  const hex = hexOf(R, G, B);
  const lines = [`x ${x}  y ${y}${rot ? `  (turned ${rot}°)` : ''}`, `RGB ${R} ${G} ${B}  ${hex}`];
  const yuv = px?.yuv ?? null;
  let later: Promise<Yuv | null> | null = null;
  if (yuv && 'then' in yuv) later = yuv;
  else if (yuv) lines.push(yuvLine(yuv));
  return { x, y, rgb: [R, G, B], hex, lines, block, yuv: later };
}

/** The pixel grid over the picture's visible part of `box`; null below GRID_AT CSS px per pixel. */
export function gridLayout(t: PixelTarget | null, box: PixelRect, allowed = true): GridLayout | null {
  const k = t && t.width > 0 ? t.rect.width / t.width : 0;
  if (!t || !(k >= GRID_AT) || !allowed) return null;
  const r = { x: t.rect.left - box.left, y: t.rect.top - box.top, w: t.rect.width, h: t.rect.height };
  const x0 = Math.max(0, r.x);
  const y0 = Math.max(0, r.y);
  const x1 = Math.min(box.width, r.x + r.w);
  const y1 = Math.min(box.height, r.y + r.h);
  if (x1 <= x0 || y1 <= y0) return null;
  return {
    left: x0,
    top: y0,
    width: x1 - x0,
    height: y1 - y0,
    cellWidth: r.w / t.width,
    cellHeight: r.h / t.height,
    offsetX: r.x - x0,
    offsetY: r.y - y0,
  };
}

/** Beside the pointer, flipped to the other side at the box's right and bottom edges. */
export function besidePointer(
  mouse: { readonly x: number; readonly y: number },
  box: PixelRect,
  width: number,
  height: number,
  gap = 18,
): { left: number; top: number } {
  let left = mouse.x - box.left + gap;
  let top = mouse.y - box.top + gap;
  if (left + width > box.width - 4) left = mouse.x - box.left - width - gap;
  if (top + height > box.height - 4) top = mouse.y - box.top - height - gap;
  return { left: Math.max(4, left), top: Math.max(4, top) };
}

const CSS_FIT: Readonly<Record<string, FitMode>> = { fill: 'stretch', contain: 'fit', cover: 'fill', none: 'actual' };

/** Where a `w`×`h` picture lands in `box` under CSS object-fit (fill, contain, cover, none: centred). */
export function objectFitRect(box: PixelRect, w: number, h: number, fit: string): PixelRect | null {
  if (!(box.width > 0 && box.height > 0 && w > 0 && h > 0)) return null;
  if (!Object.hasOwn(CSS_FIT, fit)) return { ...box };
  const mode = CSS_FIT[fit] as FitMode;
  const size = { w, h };
  const { w: width, h: height } = baseSize(mode, {
    drawn: size,
    source: size,
    viewport: { w: box.width, h: box.height },
    dpr: 1,
  });
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

/** Paints the block 8× into `loupe` with the centre pixel framed; false when the canvas cannot draw. */
export function drawLoupe(
  loupe: HTMLCanvasElement,
  block: ArrayLike<number>,
  scratch: { tile: HTMLCanvasElement | null },
): boolean {
  const doc = loupe.ownerDocument;
  const ImageDataCtor = doc.defaultView?.ImageData ?? (globalThis as { ImageData?: typeof ImageData }).ImageData;
  const lctx = typeof loupe.getContext === 'function' ? loupe.getContext('2d') : null;
  if (!ImageDataCtor || !lctx) return false;
  if (!scratch.tile) {
    scratch.tile = doc.createElement('canvas');
    scratch.tile.width = LOUPE_PX;
    scratch.tile.height = LOUPE_PX;
  }
  const tctx = typeof scratch.tile.getContext === 'function' ? scratch.tile.getContext('2d') : null;
  if (!tctx) return false;
  tctx.putImageData(new ImageDataCtor(Uint8ClampedArray.from(block), LOUPE_PX, LOUPE_PX), 0, 0);
  lctx.imageSmoothingEnabled = false;
  lctx.clearRect(0, 0, loupe.width, loupe.height);
  lctx.drawImage(scratch.tile, 0, 0, loupe.width, loupe.height);
  const c = ((LOUPE_PX >> 1) * LOUPE_PX + (LOUPE_PX >> 1)) * 4;
  const sum = (block[c] ?? 0) + (block[c + 1] ?? 0) + (block[c + 2] ?? 0);
  const m = (LOUPE_PX >> 1) * (loupe.width / LOUPE_PX);
  const s = loupe.width / LOUPE_PX;
  lctx.strokeStyle = sum > 382 ? '#000' : '#fff';
  lctx.strokeRect(m + 0.5, m + 0.5, s - 1, s - 1);
  return true;
}

interface GlLike {
  readonly READ_FRAMEBUFFER: number;
  readonly RGBA: number;
  readonly UNSIGNED_BYTE: number;
  getParameter(p: number): unknown;
  bindFramebuffer(target: number, fb: unknown): void;
  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, out: ArrayBufferView): void;
}

/** The decoder's drawing surfaces, as the page's players carry them. */
export interface ProbeDecoder {
  readonly gl?: { readonly gl?: GlLike | null; readonly rot?: number } | null;
  readonly ctx?: { getImageData(x: number, y: number, w: number, h: number): ImageData } | null;
  snapshotSource?(): CanvasImageSource | null;
  readonly lastShown?: { readonly yuv?: unknown; readonly vf?: ProbeFrame | null } | null;
}

interface ProbeFrame {
  readonly format?: string | null;
  readonly codedWidth: number;
  readonly codedHeight: number;
  readonly visibleRect?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
  allocationSize(o: { rect: { x: number; y: number; width: number; height: number } }): number;
  copyTo(
    buf: Uint8Array,
    o: { rect: { x: number; y: number; width: number; height: number } },
  ): Promise<unknown> | unknown;
}

/** media/inspect.js, as the probe reads YUV. */
export interface InspectMath {
  yuvAt?(yuv: unknown, x: number, y: number): Yuv | null;
  vfSample?(format: string, buf: Uint8Array, layouts: unknown, x: number, y: number): Yuv | null;
}

/** `n`² RGBA around (x, y) of the decoder's own canvas; GL reads the default framebuffer, rows flipped. */
export function readBlock(
  p: ProbeDecoder,
  cv: { readonly width: number; readonly height: number },
  x: number,
  y: number,
  n: number,
  doc: Document | null,
): ArrayLike<number> | null {
  const h = n >> 1;
  const gl = p.gl && p.gl.gl;
  if (gl && typeof gl.readPixels === 'function') {
    const out = new Uint8ClampedArray(n * n * 4);
    const x0 = Math.max(0, x - h);
    const x1 = Math.min(cv.width, x + h + 1);
    const y0 = Math.max(0, y - h);
    const y1 = Math.min(cv.height, y + h + 1);
    if (x1 <= x0 || y1 <= y0) return out;
    const w = x1 - x0;
    const hh = y1 - y0;
    const buf = new Uint8Array(w * hh * 4);
    const prev = gl.getParameter(gl.READ_FRAMEBUFFER);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.readPixels(x0, cv.height - y1, w, hh, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev);
    for (let r = 0; r < hh; r++) {
      const src = (hh - 1 - r) * w * 4;
      out.set(buf.subarray(src, src + w * 4), ((y0 + r - (y - h)) * n + (x0 - (x - h))) * 4);
    }
    return out;
  }
  if (p.ctx && typeof p.ctx.getImageData === 'function') return p.ctx.getImageData(x - h, y - h, n, n).data;
  const src = typeof p.snapshotSource === 'function' ? p.snapshotSource() : null;
  if (!src || !doc || typeof doc.createElement !== 'function') return null;
  const scratch = doc.createElement('canvas');
  scratch.width = n;
  scratch.height = n;
  const ctx = typeof scratch.getContext === 'function' ? scratch.getContext('2d') : null;
  if (!ctx || typeof ctx.getImageData !== 'function') return null;
  ctx.drawImage(src, x - h, y - h, n, n, 0, 0, n, n);
  return ctx.getImageData(0, 0, n, n).data;
}

/** The shown frame's YUV at a display pixel: CPU frames answer at once, WebCodecs frames through copyTo. */
export function yuvOf(
  I: InspectMath | null | undefined,
  p: ProbeDecoder,
  cv: { readonly width: number; readonly height: number },
  x: number,
  y: number,
  rot: number,
): Yuv | Promise<Yuv | null> | null {
  const shown = p.lastShown;
  if (!I || !shown) return null;
  try {
    if (shown.yuv && typeof I.yuvAt === 'function') {
      const yuv = shown.yuv as { width: number; height: number };
      const [sx, sy] = displayToSource(x, y, { width: cv.width, height: cv.height, rot }, yuv);
      return I.yuvAt(shown.yuv, sx, sy) || null;
    }
    const vf = shown.vf;
    if (!vf || typeof I.vfSample !== 'function' || !vf.format || /^(RGBA|BGRA|RGBX|BGRX)$/.test(vf.format)) return null;
    const vr = vf.visibleRect || { x: 0, y: 0, width: vf.codedWidth, height: vf.codedHeight };
    const [sx, sy] = displayToSource(x, y, { width: cv.width, height: cv.height, rot }, vr);
    const ax = vr.x + (sx & ~1);
    const ay = vr.y + (sy & ~1);
    const rect = { x: ax, y: ay, width: Math.min(2, vf.codedWidth - ax), height: Math.min(2, vf.codedHeight - ay) };
    const buf = new Uint8Array(vf.allocationSize({ rect }));
    const format = vf.format;
    const sample = I.vfSample.bind(I);
    return Promise.resolve(vf.copyTo(buf, { rect })).then(
      (layouts) => sample(format, buf, layouts, vr.x + sx - ax, vr.y + sy - ay) || null,
      () => null,
    );
  } catch {
    return null;
  }
}
