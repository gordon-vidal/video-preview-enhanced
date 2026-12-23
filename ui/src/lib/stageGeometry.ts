import type { ClipId, DockSide, LayoutView, PictureMode, SessionCommand, TileSizeReport, TileView } from './session';
import { pictureRect, type ScreenBox } from '../../../media/playback/picture-geometry';
import { pictureSize } from './stageLayout';
import type { StageKind } from './stageKind';

const ZOOM_MAX = 64;
/** Fraction of the stage from an edge where a dragged Spotlight hero docks. */
const EDGE_DOCK = 0.18;

/** What the stage shows now, read live: every getter is the component's current value. */
export interface StageView {
  readonly stage: HTMLElement | undefined;
  readonly view: LayoutView;
  readonly kind: StageKind;
  readonly shown: readonly TileView[];
  readonly comparing: boolean;
  readonly split: number;
  readonly heroId: ClipId | null;
  readonly zoomed: boolean;
  readonly zoom: number;
  readonly rate: number;
  readonly pictureMode: PictureMode;
  canvasOf(clipId: ClipId): HTMLCanvasElement | null;
  execute(command: SessionCommand): void;
}

export interface SlotRect {
  readonly clipId: ClipId;
  readonly index: number;
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export function slotAt(slots: readonly SlotRect[], clientX: number, clientY: number): SlotRect | null {
  for (const s of slots) {
    if (clientX >= s.left && clientX <= s.right && clientY >= s.top && clientY <= s.bottom) return s;
  }
  return null;
}

/** Where the stage's tiles are on screen: hit tests, viewport reports, wheel zoom and the tile sizes for transcodes. */
export class StageGeometry {
  readonly #host: StageView;

  constructor(host: StageView) {
    this.#host = host;
  }

  tileEl(clipId: ClipId): HTMLElement | null {
    return this.#host.stage?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(clipId)}"]`) ?? null;
  }

  /** The tile under the point: Split Wipe stacks both tiles, so the divider decides. */
  tileAt(clientX: number, clientY: number, target: EventTarget | null = null): ClipId | null {
    const { stage, kind, shown, split } = this.#host;
    if (!stage) return null;
    if (kind === 'split') {
      const box = stage.getBoundingClientRect();
      const pick = clientX - box.left < box.width * split ? shown[0] : shown[1];
      return pick?.clipId ?? null;
    }
    const own = target instanceof Element ? target.closest<HTMLElement>('[data-tile]') : null;
    if (own && stage.contains(own)) return own.dataset['tile'] ?? null;
    for (const tile of shown) {
      const box = this.tileEl(tile.clipId)?.getBoundingClientRect();
      if (box && clientX >= box.left && clientX <= box.right && clientY >= box.top && clientY <= box.bottom)
        return tile.clipId;
    }
    return null;
  }

  overPicture(event: MouseEvent): boolean {
    const { clientX, clientY } = event;
    const clipId = this.tileAt(clientX, clientY, event.target);
    if (!clipId) return false;
    const canvas = this.#host.canvasOf(clipId);
    const tile = this.tileEl(clipId);
    if (!canvas?.isConnected || !tile) return false;
    const inside = (b: ScreenBox): boolean =>
      clientX >= b.left && clientX <= b.left + b.width && clientY >= b.top && clientY <= b.top + b.height;
    const box = canvas.getBoundingClientRect();
    const drawn = { w: canvas.width, h: canvas.height };
    return inside(pictureRect(this.#host.pictureMode, box, drawn) ?? box) && inside(tile.getBoundingClientRect());
  }

  /** Tells the session the tile's size, so lockstep zoom and pan use the picture under the pointer. */
  measure(clipId: ClipId): DOMRect | null {
    const box = this.tileEl(clipId)?.getBoundingClientRect();
    if (!box?.width || !box.height) return null;
    const canvas = this.#host.canvasOf(clipId);
    const own = clipId !== this.#host.view.clockId && canvas && canvas.width > 0 && canvas.height > 0;
    this.#host.execute({
      type: 'setViewport',
      size: { w: box.width, h: box.height },
      dpr: window.devicePixelRatio || 1,
      ...(own ? { source: { w: canvas.width, h: canvas.height } } : {}),
    });
    return box;
  }

  zoomAt(event: WheelEvent): void {
    const clipId = this.tileAt(event.clientX, event.clientY, event.target) ?? this.#host.shown[0]?.clipId;
    if (!clipId) return;
    const box = this.measure(clipId);
    const raw = Math.exp(-Math.max(-300, Math.min(300, Number(event.deltaY) || 0)) * 0.002);
    const factor = Math.min(raw, ZOOM_MAX / (this.#host.zoom || 1));
    this.#host.execute({
      type: 'zoomBy',
      factor,
      ...(box ? { at: { x: event.clientX - box.left, y: event.clientY - box.top } } : {}),
    });
  }

  snapshotSlots(): SlotRect[] {
    const { shown } = this.#host;
    const out: SlotRect[] = [];
    for (let i = 0; i < shown.length; i++) {
      const t = shown[i]!;
      const box = this.tileEl(t.clipId)?.getBoundingClientRect();
      if (box)
        out.push({ clipId: t.clipId, index: i, left: box.left, top: box.top, right: box.right, bottom: box.bottom });
    }
    return out;
  }

  edgeDock(clientX: number, clientY: number): DockSide | null {
    const box = this.#host.stage?.getBoundingClientRect();
    if (!box?.width || !box.height) return null;
    const fx = (clientX - box.left) / box.width;
    const fy = (clientY - box.top) / box.height;
    const near = [
      ['top', fy],
      ['bottom', 1 - fy],
      ['left', fx],
      ['right', 1 - fx],
    ] as const;
    const best = near.reduce((a, b) => (b[1] < a[1] ? b : a));
    return best[1] <= EDGE_DOCK ? best[0] : null;
  }

  readonly readTileSize = (): TileSizeReport | null => {
    const { stage, shown, comparing, kind, zoom, rate, pictureMode } = this.#host;
    if (!stage || !shown.length) return null;
    const dpr = window.devicePixelRatio || 1;
    const tiles = shown.flatMap((tile) => {
      const el = stage.querySelector<HTMLElement>(`[data-tile="${CSS.escape(tile.clipId)}"]`);
      if (!el) return [];
      const box = el.getBoundingClientRect();
      const size = comparing
        ? { w: box.width, h: box.height }
        : pictureSize(this.#host.canvasOf(tile.clipId), pictureMode, box.width, box.height);
      return [{ clipId: tile.clipId, w: Math.round(size.w * dpr), h: Math.round(size.h * dpr) }];
    });
    const first = tiles[0];
    if (!first) return null;
    return {
      w: first.w,
      h: first.h,
      n: shown.length,
      layout: kind,
      zoom,
      rate,
      actual: pictureMode === 'actual',
      ...(comparing ? { tiles } : {}),
    };
  };
}
