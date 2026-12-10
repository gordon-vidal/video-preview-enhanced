import { computed, signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import { baseSize, clampView, panBy, zoomAt, type PictureGeometry } from '../playback/picture-geometry';
import type { PictureMode, PictureTransform, PictureView, Point, Size } from './contracts';

const MODES: readonly PictureMode[] = ['fit', 'fill', 'stretch', 'actual'];

type Transform = PictureTransform;

const fresh = (mode: PictureMode): Transform => ({ mode, zoom: 1, cx: 0.5, cy: 0.5 });

const isZoomed = (t: Transform): boolean => (t.mode === 'actual' ? Math.abs(t.zoom - 1) > 0.001 : t.zoom > 1.001);

export class PictureTransformController {
  private readonly transform: Signal<Transform>;
  private readonly viewport = signal<Size>({ w: 0, h: 0 });
  private dpr = 1;
  private sourceOverride: Size | null = null;
  readonly view: ReadonlySignal<PictureView>;

  constructor(
    initialMode: PictureMode,
    private readonly source: ReadonlySignal<Size>,
  ) {
    this.transform = signal(fresh(initialMode));
    this.view = computed(() => {
      const t = this.transform.value;
      const zoomed = isZoomed(t);
      const pannable = zoomed || this.overflows(t, this.viewport.value, this.source.value);
      return Object.freeze({ mode: t.mode, zoom: t.zoom, cx: t.cx, cy: t.cy, zoomed, pannable });
    });
  }

  setViewport(size: Size, dpr?: number, source?: Size): void {
    if (!(size.w >= 0 && size.h >= 0)) return;
    const wasOverride = this.sourceOverride !== null;
    const prev = this.viewport.peek();
    const prevDpr = this.dpr;
    if (dpr !== undefined && Number.isFinite(dpr) && dpr > 0) this.dpr = dpr;
    this.sourceOverride = source && source.w > 0 && source.h > 0 ? Object.freeze({ w: source.w, h: source.h }) : null;
    this.viewport.value = Object.freeze({ w: size.w, h: size.h });
    // Keep the shared center: each tile clamps its own pan at draw time.
    const returningFromOverride = wasOverride && this.sourceOverride === null;
    if (
      !returningFromOverride &&
      (prev.w !== size.w || prev.h !== size.h || prevDpr !== this.dpr || this.sourceOverride !== null)
    ) {
      this.apply(this.clamped(this.transform.peek()));
    }
  }

  mode(): PictureMode {
    return this.transform.peek().mode;
  }

  setMode(mode: PictureMode): boolean {
    return this.apply(fresh(mode));
  }

  cycle(): PictureMode {
    const t = this.transform.peek();
    const plain = t.zoom === 1 && t.cx === 0.5 && t.cy === 0.5;
    const mode = plain ? (MODES[(MODES.indexOf(t.mode) + 1) % MODES.length] ?? 'fit') : 'fit';
    this.apply(fresh(mode));
    return mode;
  }

  setView(view: Transform): boolean {
    if (!MODES.includes(view.mode) || !(view.zoom > 0) || !Number.isFinite(view.cx) || !Number.isFinite(view.cy))
      return false;
    return this.apply(this.clamped({ mode: view.mode, zoom: view.zoom, cx: view.cx, cy: view.cy }));
  }

  reset(): boolean {
    return this.apply(fresh(this.transform.peek().mode));
  }

  zoomBy(factor: number, at?: Point): boolean {
    const g = this.geometry();
    const t = this.transform.peek();
    if (!(factor > 0)) return false;
    return this.apply(zoomAt(t, t.zoom * factor, at ? at.x : g.viewport.w / 2, at ? at.y : g.viewport.h / 2, g));
  }

  panBy(dx: number, dy: number): boolean {
    return this.apply(panBy(this.transform.peek(), dx, dy, this.geometry()));
  }

  private geometry(): PictureGeometry {
    const source = this.sourceOverride ?? this.source.peek();
    return { drawn: source, source, viewport: this.viewport.peek(), dpr: this.dpr };
  }

  /** 100 % larger than the area pans too; Fill's crop stays centred. */
  private overflows(t: Transform, viewport: Size, source: Size): boolean {
    if (t.mode !== 'actual') return false;
    const src = this.sourceOverride ?? source;
    const b = baseSize('actual', { drawn: src, source: src, viewport, dpr: this.dpr });
    return b.w * t.zoom > viewport.w + 0.5 || b.h * t.zoom > viewport.h + 0.5;
  }

  private clamped(t: Transform): Transform {
    const g = this.geometry();
    return baseSize(t.mode, g).w ? clampView(t, g) : t;
  }

  private apply(next: Transform): boolean {
    const t = this.transform.peek();
    if (t.mode === next.mode && t.zoom === next.zoom && t.cx === next.cx && t.cy === next.cy) return false;
    this.transform.value = next;
    return true;
  }
}
