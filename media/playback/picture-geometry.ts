export type FitMode = 'fit' | 'fill' | 'stretch' | 'actual';

export interface Size {
  readonly w: number;
  readonly h: number;
}

export interface Rect extends Size {
  readonly x: number;
  readonly y: number;
}

/** A box on screen, in the CSS pixels of getBoundingClientRect. */
export interface ScreenBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** `cx`, `cy` are the picture point (0..1) at the viewport's middle, so one view serves tiles of any size. */
export interface PanZoom {
  readonly mode: FitMode;
  readonly zoom: number;
  readonly cx: number;
  readonly cy: number;
}

export interface PictureGeometry {
  /** The drawn size (the canvas; a native frame can be smaller than the source). */
  readonly drawn: Size;
  /** The video's own size. */
  readonly source: Size;
  readonly viewport: Size;
  readonly dpr: number;
}

/** Device pixels per video pixel at most. */
export const ZOOM_CEILING = 64;
export const ACTUAL_ZOOM_FLOOR = 1 / 16;

const NONE: Size = Object.freeze({ w: 0, h: 0 });

export function baseSize(mode: FitMode, g: PictureGeometry): Size {
  const { drawn: nat, source: src, viewport: view } = g;
  if (!(nat.w > 0 && nat.h > 0 && view.w > 0 && view.h > 0)) return NONE;
  if (mode === 'stretch') return { w: view.w, h: view.h };
  if (mode === 'actual') {
    const s = src.w > 0 && src.h > 0 ? src.w / nat.w : 1; // the source's width: the canvas may hold a smaller native frame
    return { w: (nat.w * s) / g.dpr, h: (nat.h * s) / g.dpr };
  }
  const s = mode === 'fill' ? Math.max(view.w / nat.w, view.h / nat.h) : Math.min(view.w / nat.w, view.h / nat.h); // fit grows a small picture too
  return { w: nat.w * s, h: nat.h * s };
}

export function zoomLimits(mode: FitMode, base: Size, source: Size, dpr: number): { min: number; max: number } {
  const max = base.w > 0 && source.w > 0 ? Math.max(1, (ZOOM_CEILING * source.w) / dpr / base.w) : ZOOM_CEILING;
  return { min: mode === 'actual' ? ACTUAL_ZOOM_FLOOR : 1, max };
}

export function clampAxis(c: number, size: number, area: number): number {
  if (!(size > area)) return 0.5;
  const half = area / (2 * size);
  return Math.max(half, Math.min(1 - half, c));
}

export function rectOf(v: PanZoom, g: PictureGeometry): Rect {
  const b = baseSize(v.mode, g);
  const w = b.w * v.zoom;
  const h = b.h * v.zoom;
  const cx = clampAxis(v.cx, w, g.viewport.w);
  const cy = clampAxis(v.cy, h, g.viewport.h);
  return { x: g.viewport.w / 2 - cx * w, y: g.viewport.h / 2 - cy * h, w, h };
}

export function clampView(v: PanZoom, g: PictureGeometry): PanZoom {
  const b = baseSize(v.mode, g);
  if (!b.w) return { ...v };
  const lim = zoomLimits(v.mode, b, g.source, g.dpr);
  const zoom = Math.max(lim.min, Math.min(lim.max, v.zoom));
  return {
    mode: v.mode,
    zoom,
    cx: clampAxis(v.cx, b.w * zoom, g.viewport.w),
    cy: clampAxis(v.cy, b.h * zoom, g.viewport.h),
  };
}

/** Zooms to `zoom` (clamped) keeping the picture point under (px, py) where it is. */
export function zoomAt(v: PanZoom, zoom: number, px: number, py: number, g: PictureGeometry): PanZoom {
  const b = baseSize(v.mode, g);
  if (!b.w) return { ...v };
  const r = rectOf(v, g);
  const lim = zoomLimits(v.mode, b, g.source, g.dpr);
  const z = Math.max(lim.min, Math.min(lim.max, zoom));
  const w = b.w * z;
  const h = b.h * z;
  const u = r.w > 0 ? (px - r.x) / r.w : 0.5;
  const t = r.h > 0 ? (py - r.y) / r.h : 0.5;
  return {
    mode: v.mode,
    zoom: z,
    cx: clampAxis((g.viewport.w / 2 - px) / w + u, w, g.viewport.w),
    cy: clampAxis((g.viewport.h / 2 - py) / h + t, h, g.viewport.h),
  };
}

export function panBy(v: PanZoom, dx: number, dy: number, g: PictureGeometry): PanZoom {
  const r = rectOf(v, g);
  if (!(r.w > 0 && r.h > 0)) return { ...v };
  return { ...v, cx: clampAxis(v.cx - dx / r.w, r.w, g.viewport.w), cy: clampAxis(v.cy - dy / r.h, r.h, g.viewport.h) };
}

/**
 * Where the whole picture lies on screen, given its canvas's box as measured there: the box already carries the zoom,
 * the pan and any drag. Fit leaves bars inside the box, Fill reaches past it (the crop), Stretch fills it, and at 100 %
 * the canvas is laid out at the picture's own size, so its box is the picture at every zoom. `drawn` is the canvas's
 * size, a turned picture's sides already swapped. Null without a box or a picture.
 */
export function pictureRect(mode: FitMode, box: ScreenBox, drawn: Size): ScreenBox | null {
  if (!(box.width > 0 && box.height > 0 && drawn.w > 0 && drawn.h > 0)) return null;
  if (mode === 'stretch' || mode === 'actual')
    return { left: box.left, top: box.top, width: box.width, height: box.height };
  const { w, h } = baseSize(mode, { drawn, source: drawn, viewport: { w: box.width, h: box.height }, dpr: 1 });
  return { left: box.left + (box.width - w) / 2, top: box.top + (box.height - h) / 2, width: w, height: h };
}

/** A picture point (0..1) as drawn, for a point of the stored picture that is shown turned `deg` clockwise. */
export function storedToDisplay(u: number, v: number, deg: number): [number, number] {
  return deg === 90 ? [1 - v, u] : deg === 180 ? [1 - u, 1 - v] : deg === 270 ? [v, 1 - u] : [u, v];
}
