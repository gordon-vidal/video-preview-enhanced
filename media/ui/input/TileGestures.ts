import { RECENT_DRAG_MS, type Clock } from './clock';

const DRAG_IGNORE = '#divider, #splitter, #menu, .move, .tbtn, .mute-mini, .tile-stats-close, .sync-pill, .addcell';
const LIFT_PX = 6;

export interface TileRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface TileCell extends TileRect {
  readonly tiles: readonly number[];
  readonly add?: boolean;
  readonly split?: boolean;
}

/** Stage px of the Split Wipe picture; `tiles` [left, right], `ratio` 0-1 of the picture. */
export interface SplitInfo {
  readonly tiles: readonly [number, number];
  readonly picX: number;
  readonly picW: number;
  readonly ratio: number;
}

export interface TileDragPreview {
  readonly video: number;
  readonly order: number[];
  readonly dock: string;
  /** The order or dock differs from the last preview: the tiles move. */
  readonly changed: boolean;
  readonly skeleton: { readonly rect: TileRect; readonly label: string; readonly sub: TileRect | null } | null;
  readonly dx: number;
  readonly dy: number;
}

export interface TileGestureSink {
  layout(): { mode: string; dock: string };
  /** Tile numbers in drag order (the Spotlight main tile first). */
  order(): number[];
  cellsFor(order: readonly number[], dock: string): readonly TileCell[];
  isZoomed(): boolean;
  detectEdgeDock(px: number, py: number, width: number, height: number): string | null;
  moveTile(order: readonly number[], from: number, to: number): number[];
  split(): SplitInfo | null;
  busy(busy: boolean): void;
  preview(preview: TileDragPreview): void;
  commitOrder(order: number[], fromIdx: number, toIdx: number): void;
  commitDock(edge: string): void;
  cancel(): void;
  hoverChange(next: number | null, prev: number | null): void;
  /** `true`: the tile menu opened, so the page's own menu stays shut. */
  openMenu(tile: number, clientX: number, clientY: number): boolean;
}

export interface TileGestureBinding {
  isDragging(): boolean;
  liftedVideo(): number;
  wasRecentDrag(at?: number): boolean;
  cancel(): void;
  /** The tile under the pointer. */
  hovered(): number | null;
}

interface Drag {
  readonly id: number;
  readonly video: number;
  readonly fromIdx: number;
  readonly x: number;
  readonly y: number;
  readonly mode: string;
  readonly origOrder: number[];
  readonly origDock: string;
  readonly isHero: boolean;
  lifted: boolean;
  previewOrder: number[];
  previewDock: string;
  toIdx: number;
}

const closest = (target: EventTarget | null, selector: string): HTMLElement | null =>
  target && typeof (target as Element).closest === 'function' ? (target as Element).closest<HTMLElement>(selector) : null;

const sameOrder = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);

const isTile = (c: TileCell) => !c.add && !c.split;

function hitCell(cells: readonly TileCell[], px: number, py: number): TileCell | null {
  return cells.find((c) => isTile(c) && px >= c.x && px <= c.x + c.w && py >= c.y && py <= c.y + c.h) || null;
}

function boundsOf(rects: readonly TileRect[]): TileRect | null {
  if (!rects.length) return null;
  const x = Math.min(...rects.map((r) => r.x)), y = Math.min(...rects.map((r) => r.y));
  return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
}

/** The tile under `clientX`: a Split Wipe cell holds both tiles, split at the divider. */
export function tileAt(target: EventTarget | null, clientX: number, o: { stageLeft?: number; split?: SplitInfo | null } = {}): number | null {
  const t = closest(target, '.cell')?.getAttribute('data-tile');
  if (t === null || t === undefined) return null;
  if (t !== 'split') {
    const n = Number(t);
    return Number.isInteger(n) ? n : null;
  }
  const s = o.split;
  if (!s) return null;
  return clientX - (o.stageLeft || 0) < s.picX + s.picW * s.ratio ? s.tiles[0] : s.tiles[1];
}

/** Drag a tile to reorder, swap into Spotlight or dock the Spotlight; hover and right-click name the tile. */
export class TileGestures implements TileGestureBinding {
  private drag: Drag | null = null;
  private dragEnded = -Infinity;
  private hover: number | null = null;
  private readonly onKey = (e: Event) => this.escape(e as KeyboardEvent);

  constructor(private readonly stage: HTMLElement, private readonly cells: HTMLElement, private readonly win: EventTarget,
    private readonly sink: TileGestureSink, private readonly now: Clock, private readonly signal: AbortSignal) {
    const on = (target: EventTarget, type: string, fn: (e: PointerEvent) => void) =>
      target.addEventListener(type, (e) => fn(e as PointerEvent), { signal });
    on(stage, 'pointerdown', (e) => this.onDown(e));
    on(stage, 'pointermove', (e) => this.onMove(e));
    on(stage, 'pointerup', (e) => this.onUp(e));
    for (const type of ['pointercancel', 'lostpointercapture']) {
      on(stage, type, (e) => { if (this.drag && e.pointerId === this.drag.id) this.finish(false); });
    }
    // No native drag ghost across tiles or pills.
    stage.addEventListener('dragstart', (e) => e.preventDefault(), { signal });
    on(stage, 'contextmenu', (e) => this.onContextMenu(e));
    on(cells, 'pointermove', (e) => this.setHover(this.tileAt(e)));
    on(cells, 'pointerleave', () => this.setHover(null));
    signal.addEventListener('abort', () => this.finish(false), { once: true });
  }

  isDragging(): boolean {
    return !!this.drag?.lifted;
  }

  liftedVideo(): number {
    return this.drag?.lifted ? this.drag.video : -1;
  }

  wasRecentDrag(at = this.now()): boolean {
    return at - this.dragEnded < RECENT_DRAG_MS;
  }

  cancel(): void {
    this.finish(false);
  }

  hovered(): number | null {
    return this.hover;
  }

  private tileAt(e: MouseEvent): number | null {
    return tileAt(e.target, e.clientX, { stageLeft: this.stage.getBoundingClientRect().left, split: this.sink.split() });
  }

  private setHover(next: number | null): void {
    if (next === this.hover) return;
    const prev = this.hover;
    this.hover = next;
    this.sink.hoverChange(next, prev);
  }

  private onContextMenu(e: MouseEvent): void {
    const tile = this.tileAt(e);
    if (tile === null || !this.sink.openMenu(tile, e.clientX, e.clientY)) return;
    e.preventDefault();
    e.stopPropagation();
  }

  private cellOf(video: number): HTMLElement | null {
    return this.cells.querySelector<HTMLElement>(`.cell[data-tile="${video}"]`);
  }

  private onDown(e: PointerEvent): void {
    if (e.button !== 0 || this.drag) return;
    const target = e.target as Element | null;
    if (!target || typeof target.closest !== 'function' || target.closest(DRAG_IGNORE)) return;
    if (this.sink.isZoomed() && !closest(e.target, '[data-zoom-drag]')) return;
    const layout = this.sink.layout();
    const order = this.sink.order().slice();
    if (layout.mode === 'split' || order.length < 2) return;
    const cell = closest(e.target, '.cell');
    if (!cell || !this.cells.contains(cell)) return;
    const video = Number(cell.dataset.tile);
    if (!Number.isInteger(video)) return;
    const fromIdx = order.indexOf(video);
    if (fromIdx < 0) return;
    this.drag = {
      id: e.pointerId, video, fromIdx, x: e.clientX, y: e.clientY, lifted: false, mode: layout.mode,
      origOrder: order, previewOrder: order, origDock: layout.dock, previewDock: layout.dock,
      isHero: layout.mode === 'spotlight' && fromIdx === 0, toIdx: fromIdx,
    };
  }

  private lift(drag: Drag): void {
    drag.lifted = true;
    this.stage.classList.add('tile-dragging');
    this.cellOf(drag.video)?.classList.add('lifted');
    try { this.stage.setPointerCapture(drag.id); } catch { /* synthetic pointer */ }
    this.win.addEventListener('keydown', this.onKey, { capture: true, signal: this.signal });
    this.sink.busy(true);
  }

  private onMove(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.lifted) {
      if (Math.hypot(dx, dy) < LIFT_PX) return;
      this.lift(drag);
    }
    const sr = this.stage.getBoundingClientRect();
    const px = e.clientX - sr.left, py = e.clientY - sr.top;
    let skeleton: TileDragPreview['skeleton'] = null;
    let order = drag.origOrder, dock = drag.origDock, toIdx = drag.fromIdx;
    if (drag.isHero) {
      dock = this.sink.detectEdgeDock(px, py, sr.width, sr.height) || drag.origDock;
      const cells = this.sink.cellsFor(drag.origOrder, dock).filter(isTile);
      const main = cells.find((c) => c.tiles[0] === drag.video);
      if (main) {
        const sub = boundsOf(cells.filter((c) => c !== main));
        skeleton = { rect: main, label: dock === drag.origDock ? `Spotlight (${dock})` : `Dock Spotlight ${dock}`, sub };
      }
    } else {
      // Hit-test the original cells so the targets stay put while the preview moves the tiles.
      const hit = hitCell(this.sink.cellsFor(drag.origOrder, drag.origDock), px, py);
      const target = hit ? hit.tiles[0] : undefined;
      const targetIdx = target !== undefined ? drag.origOrder.indexOf(target) : -1;
      if (hit && targetIdx >= 0) {
        toIdx = targetIdx;
        if (drag.mode === 'spotlight' && targetIdx === 0) {
          order = drag.origOrder.slice();
          const [hero, from] = [order[0], order[drag.fromIdx]];
          if (hero !== undefined && from !== undefined) [order[0], order[drag.fromIdx]] = [from, hero];
          skeleton = { rect: hit, label: 'Swap into Spotlight', sub: null };
        } else {
          order = this.sink.moveTile(drag.origOrder, drag.fromIdx, targetIdx);
          const dest = this.sink.cellsFor(order, drag.origDock).find((c) => isTile(c) && c.tiles[0] === drag.video);
          if (dest) skeleton = { rect: dest, label: 'Move here', sub: null };
        }
      }
    }
    const changed = !sameOrder(order, drag.previewOrder) || dock !== drag.previewDock;
    drag.previewOrder = order;
    drag.previewDock = dock;
    drag.toIdx = toIdx;
    this.sink.preview({ video: drag.video, order, dock, changed, skeleton, dx, dy });
  }

  private onUp(e: PointerEvent): void {
    if (!this.drag || e.pointerId !== this.drag.id) return;
    if (this.drag.lifted) this.onMove(e);
    this.finish(true);
  }

  private escape(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !this.drag?.lifted) return;
    e.preventDefault();
    e.stopPropagation();
    this.finish(false);
  }

  private finish(commit: boolean): void {
    const d = this.drag;
    if (!d) return;
    // First: releasing the capture below may fire lostpointercapture.
    this.drag = null;
    if (!d.lifted) return;
    this.win.removeEventListener('keydown', this.onKey, { capture: true });
    this.stage.classList.remove('tile-dragging');
    this.cellOf(d.video)?.classList.remove('lifted');
    try { if (this.stage.hasPointerCapture(d.id)) this.stage.releasePointerCapture(d.id); } catch { /* synthetic pointer */ }
    this.dragEnded = this.now();
    this.sink.busy(false);
    if (commit && d.isHero && d.previewDock !== d.origDock) this.sink.commitDock(d.previewDock);
    else if (commit && !d.isHero && !sameOrder(d.previewOrder, d.origOrder)) this.sink.commitOrder(d.previewOrder, d.fromIdx, d.toIdx);
    else this.sink.cancel();
  }
}
