import { computed, signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import type { PictureMode, PictureTransform, PictureView, Point, Size } from './contracts';

const MODES: readonly PictureMode[] = ['fit', 'fill', 'stretch', 'actual'];
/** Device pixels per video pixel at most, and 100 % zoomed out to a sixteenth (media/picture.js). */
const ABS_MAX = 64;
const ACTUAL_MIN = 1 / 16;

type Transform = PictureTransform;

interface Geometry {
  /** The picture's shape and its own pixel size (100 % shows this many device pixels). */
  readonly source: Size;
  readonly viewport: Size;
  readonly dpr: number;
}

const fresh = (mode: PictureMode): Transform => ({ mode, zoom: 1, cx: 0.5, cy: 0.5 });

function baseSize(mode: PictureMode, g: Geometry): Size {
  const { source: s, viewport: v } = g;
  if (!(s.w > 0 && s.h > 0 && v.w > 0 && v.h > 0)) return { w: 0, h: 0 };
  if (mode === 'stretch') return { w: v.w, h: v.h };
  if (mode === 'actual') return { w: s.w / g.dpr, h: s.h / g.dpr };
  const k = mode === 'fill' ? Math.max(v.w / s.w, v.h / s.h) : Math.min(v.w / s.w, v.h / s.h);
  return { w: s.w * k, h: s.h * k };
}

function limits(mode: PictureMode, base: Size, g: Geometry): { min: number; max: number } {
  const max = base.w > 0 && g.source.w > 0 ? Math.max(1, (ABS_MAX * g.source.w) / g.dpr / base.w) : ABS_MAX;
  return { min: mode === 'actual' ? ACTUAL_MIN : 1, max };
}

/** Centred when the picture fits the area on that axis, else the middle point kept within bounds. */
function clampAxis(c: number, size: number, area: number): number {
  if (!(size > area)) return 0.5;
  const half = area / (2 * size);
  return Math.max(half, Math.min(1 - half, c));
}

const isZoomed = (t: Transform): boolean => (t.mode === 'actual' ? Math.abs(t.zoom - 1) > 0.001 : t.zoom > 1.001);

/**
 * Picture size and the magnifier: mode, zoom about a focal point and pan, as one view every tile shares (Compare
 * lockstep: each tile shows the same part of its own picture, because the pan is a picture point, not pixels).
 */
export class PictureTransformController {
  private readonly transform: Signal<Transform>;
  private readonly viewport = signal<Size>({ w: 0, h: 0 });
  private dpr = 1;
  /** The picture a gesture over another tile measures (its own video); null: the clock's. */
  private sourceOverride: Size | null = null;
  readonly view: ReadonlySignal<PictureView>;

  constructor(initialMode: PictureMode, private readonly source: ReadonlySignal<Size>) {
    this.transform = signal(fresh(initialMode));
    this.view = computed(() => {
      const t = this.transform.value;
      return Object.freeze({ mode: t.mode, zoom: t.zoom, cx: t.cx, cy: t.cy, zoomed: isZoomed(t) });
    });
  }

  /** A new area or display scale keeps the view, clamped to what the new geometry allows. */
  setViewport(size: Size, dpr?: number, source?: Size): void {
    if (!(size.w >= 0 && size.h >= 0)) return;
    const wasOverride = this.sourceOverride !== null;
    const prev = this.viewport.peek();
    const prevDpr = this.dpr;
    if (dpr !== undefined && Number.isFinite(dpr) && dpr > 0) this.dpr = dpr;
    this.sourceOverride = source && source.w > 0 && source.h > 0 ? Object.freeze({ w: source.w, h: source.h }) : null;
    this.viewport.value = Object.freeze({ w: size.w, h: size.h });
    // Returning from a non-clock tile gesture keeps the shared center (each tile clamps its own pan at draw time).
    const returningFromOverride = wasOverride && this.sourceOverride === null;
    if (!returningFromOverride && (prev.w !== size.w || prev.h !== size.h || prevDpr !== this.dpr || this.sourceOverride !== null)) {
      this.apply(this.clamped(this.transform.peek()));
    }
  }

  mode(): PictureMode {
    return this.transform.peek().mode;
  }

  setMode(mode: PictureMode): boolean {
    return this.apply(fresh(mode));
  }

  /** Z: zoomed or panned goes back to Fit; otherwise the next mode, at its own size. */
  cycle(): PictureMode {
    const t = this.transform.peek();
    const plain = t.zoom === 1 && t.cx === 0.5 && t.cy === 0.5;
    const mode = plain ? (MODES[(MODES.indexOf(t.mode) + 1) % MODES.length] ?? 'fit') : 'fit';
    this.apply(fresh(mode));
    return mode;
  }

  /** A saved view (another tab's): an unknown mode or a zoom that is not a number changes nothing. */
  setView(view: Transform): boolean {
    if (!MODES.includes(view.mode) || !(view.zoom > 0) || !Number.isFinite(view.cx) || !Number.isFinite(view.cy)) return false;
    return this.apply(this.clamped({ mode: view.mode, zoom: view.zoom, cx: view.cx, cy: view.cy }));
  }

  reset(): boolean {
    return this.apply(fresh(this.transform.peek().mode));
  }

  /** Multiplies the zoom keeping the picture point under `at` (area px; default the middle) where it is. */
  zoomBy(factor: number, at?: Point): boolean {
    const g = this.geometry();
    const t = this.transform.peek();
    const b = baseSize(t.mode, g);
    if (!b.w || !(factor > 0)) return false;
    const r = this.rectOf(t, g);
    const lim = limits(t.mode, b, g);
    const z = Math.max(lim.min, Math.min(lim.max, t.zoom * factor));
    const px = at ? at.x : g.viewport.w / 2;
    const py = at ? at.y : g.viewport.h / 2;
    const w = b.w * z;
    const h = b.h * z;
    const u = r.w > 0 ? (px - r.x) / r.w : 0.5;
    const v = r.h > 0 ? (py - r.y) / r.h : 0.5;
    return this.apply({
      mode: t.mode, zoom: z,
      cx: clampAxis((g.viewport.w / 2 - px) / w + u, w, g.viewport.w),
      cy: clampAxis((g.viewport.h / 2 - py) / h + v, h, g.viewport.h),
    });
  }

  /** Drags the picture by (dx, dy) area px; a picture that fits on an axis stays centred there. */
  panBy(dx: number, dy: number): boolean {
    const g = this.geometry();
    const t = this.transform.peek();
    const r = this.rectOf(t, g);
    if (!(r.w > 0 && r.h > 0)) return false;
    return this.apply({
      ...t, cx: clampAxis(t.cx - dx / r.w, r.w, g.viewport.w), cy: clampAxis(t.cy - dy / r.h, r.h, g.viewport.h),
    });
  }

  private geometry(): Geometry {
    return { source: this.sourceOverride ?? this.source.peek(), viewport: this.viewport.peek(), dpr: this.dpr };
  }

  private rectOf(t: Transform, g: Geometry): { x: number; y: number; w: number; h: number } {
    const b = baseSize(t.mode, g);
    const w = b.w * t.zoom;
    const h = b.h * t.zoom;
    const cx = clampAxis(t.cx, w, g.viewport.w);
    const cy = clampAxis(t.cy, h, g.viewport.h);
    return { x: g.viewport.w / 2 - cx * w, y: g.viewport.h / 2 - cy * h, w, h };
  }

  private clamped(t: Transform): Transform {
    const g = this.geometry();
    const b = baseSize(t.mode, g);
    if (!b.w) return t;
    const lim = limits(t.mode, b, g);
    const zoom = Math.max(lim.min, Math.min(lim.max, t.zoom));
    return { mode: t.mode, zoom, cx: clampAxis(t.cx, b.w * zoom, g.viewport.w), cy: clampAxis(t.cy, b.h * zoom, g.viewport.h) };
  }

  private apply(next: Transform): boolean {
    const t = this.transform.peek();
    if (t.mode === next.mode && t.zoom === next.zoom && t.cx === next.cx && t.cy === next.cy) return false;
    this.transform.value = next;
    return true;
  }
}
