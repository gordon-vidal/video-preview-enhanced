import type { Attachment } from 'svelte/attachments';
import type { ClipId, DockSide, TileView } from './session';
import { slotAt, type SlotRect, type StageGeometry, type StageView } from './stageGeometry';

/** Matches Chromium's native 500 ms dblclick window so a slow double-click never toggles play first. */
const DBLCLICK_MS = 220;
const LIFT_PX = 6;
const PAN_PX = 4;
const NOT_A_DRAG = 'button, input, select, textarea, a, [role="separator"], [role="menu"], [data-tile-actions]';

export interface TileDrag {
  readonly pointerId: number;
  readonly clipId: ClipId;
  readonly from: number;
  readonly hero: boolean;
  readonly x: number;
  readonly y: number;
  readonly originLeft: number;
  readonly originTop: number;
  readonly originW: number;
  readonly originH: number;
  readonly slots: readonly SlotRect[];
  dx: number;
  dy: number;
  lifted: boolean;
  target: ClipId | null;
  targetIndex: number;
  dock: DockSide | null;
}

interface Pan {
  readonly pointerId: number;
  readonly clipId: ClipId;
  readonly x: number;
  readonly y: number;
  lastX: number;
  lastY: number;
  moved: boolean;
}

/**
 * The stage's pointer gestures: a click that waits out the double-click window, a Grid or strip tile dragged onto
 * another to move it there, a strip tile onto the hero to swap it into the Spotlight, or the hero to an edge to dock
 * it; while the picture can pan (zoomed, or 100 % larger than the tile) the same press pans every tile in lockstep. Everything it starts (pointer capture, the Escape
 * listener, the click timer) ends with the stage.
 */
export class StageGestures {
  readonly #host: StageView;
  readonly #geometry: StageGeometry;
  #clickTimer: ReturnType<typeof setTimeout> | null = null;
  #pan: Pan | null = null;
  #swallowClick = false;

  tileDrag = $state<TileDrag | null>(null);
  panning = $state(false);
  readonly lifted = $derived(this.tileDrag?.lifted ? this.tileDrag.clipId : null);
  readonly dropTarget = $derived(this.tileDrag?.lifted ? this.tileDrag.target : null);
  readonly dropDock = $derived(this.tileDrag?.lifted ? this.tileDrag.dock : null);
  readonly heroDragging = $derived(Boolean(this.tileDrag?.lifted && this.tileDrag.hero));

  /** Live reordered tiles while dragging in Grid (or Spotlight strip) so other tiles animate smoothly around the skeleton. */
  readonly displayTiles = $derived.by((): readonly TileView[] => {
    const { shown, kind, heroId } = this.#host;
    const d = this.tileDrag;
    if (!d?.lifted || d.hero) return shown;
    if (kind === 'spotlight' && d.target === heroId) return shown;
    if (d.targetIndex === d.from || d.targetIndex < 0 || d.targetIndex >= shown.length) return shown;
    const next = shown.slice();
    const [moved] = next.splice(d.from, 1);
    if (!moved) return shown;
    next.splice(d.targetIndex, 0, moved);
    return next;
  });

  constructor(host: StageView, geometry: StageGeometry) {
    this.#host = host;
    this.#geometry = geometry;
  }

  cancelClick(): void {
    if (this.#clickTimer !== null) clearTimeout(this.#clickTimer);
    this.#clickTimer = null;
  }

  /** Runs `play` once the double-click window passed without a second click. */
  armClick(play: () => void): void {
    this.#clickTimer = setTimeout(() => {
      this.#clickTimer = null;
      play();
    }, DBLCLICK_MS);
  }

  /** True once for the click that ends a drag or a pan, which must not play or pause. */
  takeSwallowedClick(): boolean {
    if (!this.#swallowClick) return false;
    this.#swallowClick = false;
    return true;
  }

  readonly attach: Attachment<HTMLElement> = (node) => {
    const host = this.#host;
    const geometry = this.#geometry;
    const lifetime = new AbortController();
    const opts = { signal: lifetime.signal };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      if (this.tileDrag?.lifted || this.#pan?.moved) {
        event.preventDefault();
        event.stopPropagation();
        end(false);
      }
    };
    const release = (pointerId: number): void => {
      if (node.hasPointerCapture?.(pointerId)) node.releasePointerCapture(pointerId);
    };
    const end = (commit: boolean): void => {
      const drag = this.tileDrag;
      const panned = this.#pan;
      this.tileDrag = null;
      this.#pan = null;
      this.panning = false;
      window.removeEventListener('keydown', onKey, true);
      if (panned) {
        release(panned.pointerId);
        if (panned.moved) this.#swallowClick = true;
      }
      if (!drag) return;
      release(drag.pointerId);
      if (!drag.lifted) return;
      this.#swallowClick = true;
      if (!commit) return;
      const { view } = host;
      if (drag.hero) {
        if (drag.dock && drag.dock !== view.dock) host.execute({ type: 'setDock', dock: drag.dock });
        return;
      }
      if (host.kind === 'spotlight' && drag.target === host.heroId) {
        host.execute({ type: 'toggleEnlarge', clipId: drag.clipId });
        return;
      }
      if (drag.targetIndex !== drag.from && drag.targetIndex >= 0 && drag.targetIndex < view.tiles.length) {
        const nextOrder = view.tiles.slice();
        const [moved] = nextOrder.splice(drag.from, 1);
        if (moved) nextOrder.splice(drag.targetIndex, 0, moved);
        host.execute({ type: 'moveTile', from: drag.from, to: drag.targetIndex });
        if ((drag.targetIndex === 0 || drag.from === 0) && nextOrder[0] && nextOrder[0].clipId !== view.clockId) {
          host.execute({ type: 'setClock', clipId: nextOrder[0].clipId });
        }
      }
    };
    const down = (event: PointerEvent): void => {
      if (event.button !== 0 || this.tileDrag || this.#pan) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || target.closest(NOT_A_DRAG)) return;
      const cell = target.closest<HTMLElement>('[data-tile]');
      const clipId = cell?.dataset['tile'];
      if (!clipId || !node.contains(cell)) return;
      this.#swallowClick = false;
      if (!host.zoomed && host.pictureMode === 'actual') geometry.measure(clipId);
      if (host.view.picture.pannable) {
        this.#pan = {
          pointerId: event.pointerId,
          clipId,
          x: event.clientX,
          y: event.clientY,
          lastX: event.clientX,
          lastY: event.clientY,
          moved: false,
        };
        this.panning = true;
        return;
      }
      const { kind } = host;
      if (kind !== 'grid' && kind !== 'spotlight') return;
      const from = host.view.tiles.findIndex((t) => t.clipId === clipId);
      if (from < 0) return;
      const box = cell.getBoundingClientRect();
      this.tileDrag = {
        pointerId: event.pointerId,
        clipId,
        from,
        hero: kind === 'spotlight' && clipId === host.heroId,
        x: event.clientX,
        y: event.clientY,
        originLeft: box.left,
        originTop: box.top,
        originW: box.width,
        originH: box.height,
        slots: geometry.snapshotSlots(),
        dx: 0,
        dy: 0,
        lifted: false,
        target: null,
        targetIndex: from,
        dock: null,
      };
    };
    const move = (event: PointerEvent): void => {
      if (event.type === 'pointermove' && event.buttons === 0 && (this.#pan || this.tileDrag)) {
        end(false);
        return;
      }
      const p = this.#pan;
      if (p && event.pointerId === p.pointerId) {
        if (!p.moved) {
          if (Math.hypot(event.clientX - p.x, event.clientY - p.y) < PAN_PX) return;
          p.moved = true;
          try {
            node.setPointerCapture(event.pointerId);
          } catch {
            /* synthetic pointer */
          }
          window.addEventListener('keydown', onKey, { capture: true, signal: lifetime.signal });
        }
        const dx = event.clientX - p.lastX;
        const dy = event.clientY - p.lastY;
        p.lastX = event.clientX;
        p.lastY = event.clientY;
        geometry.measure(p.clipId);
        host.execute({ type: 'panBy', dx, dy });
        return;
      }
      const d = this.tileDrag;
      if (!d || event.pointerId !== d.pointerId) return;
      if (!d.lifted) {
        if (Math.hypot(event.clientX - d.x, event.clientY - d.y) < LIFT_PX) return;
        d.lifted = true;
        this.cancelClick();
        try {
          node.setPointerCapture(event.pointerId);
        } catch {
          /* synthetic pointer */
        }
        window.addEventListener('keydown', onKey, { capture: true, signal: lifetime.signal });
      }
      d.dx = event.clientX - d.x;
      d.dy = event.clientY - d.y;
      if (d.hero) {
        d.dock = geometry.edgeDock(event.clientX, event.clientY);
      } else {
        const hit = slotAt(d.slots, event.clientX, event.clientY);
        if (hit && hit.clipId !== d.clipId) {
          d.target = hit.clipId;
          d.targetIndex = hit.index;
        } else if (hit && hit.clipId === d.clipId) {
          d.target = null;
          d.targetIndex = d.from;
        }
      }
    };
    const up = (event: PointerEvent): void => {
      if (this.tileDrag?.pointerId === event.pointerId) {
        move(event);
        end(true);
      } else if (this.#pan?.pointerId === event.pointerId) end(true);
    };
    const cancel = (event: PointerEvent): void => {
      if (this.tileDrag?.pointerId === event.pointerId || this.#pan?.pointerId === event.pointerId) end(false);
    };
    node.addEventListener('pointerdown', down, opts);
    node.addEventListener('pointermove', move, opts);
    window.addEventListener('pointerup', up, opts);
    window.addEventListener('pointercancel', cancel, opts);
    node.addEventListener('lostpointercapture', cancel, opts);
    node.addEventListener('dragstart', (event) => event.preventDefault(), opts);
    return () => {
      end(false);
      lifetime.abort();
    };
  };
}
