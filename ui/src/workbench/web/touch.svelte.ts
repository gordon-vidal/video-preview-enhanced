import type { Attachment } from 'svelte/attachments';

interface Point {
  readonly x: number;
  readonly y: number;
}

export interface PinchMove {
  readonly factor: number;
  /** The fingers' middle, in client pixels. */
  readonly at: Point;
  readonly dx: number;
  readonly dy: number;
}

/**
 * Two fingers on the stage zoom and pan. One finger stays the stage's own; from the second finger until the last one
 * lifts, the stage hears no move, so its one-finger pan cannot jump to the finger that stayed.
 */
export class PinchZoom {
  readonly #fingers = new Map<number, Point>();
  readonly #onPinch: (move: PinchMove) => void;
  #pinched = false;

  constructor(onPinch: (move: PinchMove) => void) {
    this.#onPinch = onPinch;
  }

  get active(): boolean {
    return this.#fingers.size > 1;
  }

  #spread(): { readonly mid: Point; readonly gap: number } {
    const [a, b] = [...this.#fingers.values()] as [Point, Point];
    return { mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, gap: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  readonly attach: Attachment<HTMLElement> = (node) => {
    const lifetime = new AbortController();
    const capture = { capture: true, signal: lifetime.signal };
    const down = (event: PointerEvent): void => {
      if (event.pointerType !== 'touch') return;
      if (!this.#fingers.size) this.#pinched = false;
      if (this.#fingers.size < 2) this.#fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (this.active) this.#pinched = true;
    };
    const move = (event: PointerEvent): void => {
      if (!this.#pinched || event.pointerType !== 'touch') {
        if (this.#fingers.has(event.pointerId))
          this.#fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
        return;
      }
      event.stopPropagation();
      if (!this.active || !this.#fingers.has(event.pointerId)) return;
      const before = this.#spread();
      this.#fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const after = this.#spread();
      if (!(before.gap > 0) || !(after.gap > 0)) return;
      this.#onPinch({
        factor: after.gap / before.gap,
        at: after.mid,
        dx: after.mid.x - before.mid.x,
        dy: after.mid.y - before.mid.y,
      });
    };
    const lift = (event: PointerEvent): void => {
      this.#fingers.delete(event.pointerId);
    };
    const click = (event: MouseEvent): void => {
      if (this.#pinched) event.stopPropagation();
      this.#pinched = false;
    };
    node.addEventListener('pointerdown', down, capture);
    node.addEventListener('pointermove', move, capture);
    node.addEventListener('click', click, capture);
    window.addEventListener('pointerup', lift, capture);
    window.addEventListener('pointercancel', lift, capture);
    return () => {
      lifetime.abort();
      this.#fingers.clear();
      this.#pinched = false;
    };
  };
}

interface Held {
  readonly pointerId: number;
  readonly start: number;
  readonly size: number;
}

const TAP_SLOP_PX = 4;

/** The sheet's grab handle: a drag past a third of the sheet closes it, a shorter one springs back, a tap closes it. */
export class SheetDrag {
  readonly #axis: () => 'x' | 'y';
  readonly #onClose: () => void;
  #held: Held | null = null;
  #dragged = false;
  offset = $state(0);
  dragging = $state(false);

  constructor(axis: () => 'x' | 'y', onClose: () => void) {
    this.#axis = axis;
    this.#onClose = onClose;
  }

  readonly attach: Attachment<HTMLElement> = (handle) => {
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    const at = (event: PointerEvent): number => (this.#axis() === 'x' ? event.clientX : event.clientY);
    const letGo = (): void => {
      const held = this.#held;
      this.#held = null;
      this.offset = 0;
      this.dragging = false;
      if (held && handle.hasPointerCapture(held.pointerId)) handle.releasePointerCapture(held.pointerId);
    };
    const down = (event: PointerEvent): void => {
      if (event.button !== 0 || this.#held) return;
      const box = handle.closest('[data-sheet]')?.getBoundingClientRect();
      if (!box) return;
      this.#dragged = false;
      this.#held = {
        pointerId: event.pointerId,
        start: at(event),
        size: this.#axis() === 'x' ? box.width : box.height,
      };
      this.dragging = true;
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {
        /* a synthetic pointer */
      }
    };
    const move = (event: PointerEvent): void => {
      const held = this.#held;
      if (event.pointerId !== held?.pointerId) return;
      const by = at(event) - held.start;
      if (Math.abs(by) > TAP_SLOP_PX) this.#dragged = true;
      this.offset = Math.max(0, by);
    };
    const up = (event: PointerEvent): void => {
      const held = this.#held;
      if (event.pointerId !== held?.pointerId) return;
      const far = at(event) - held.start > held.size / 3;
      letGo();
      if (far) this.#onClose();
    };
    const cancel = (event: PointerEvent): void => {
      if (event.pointerId === this.#held?.pointerId) letGo();
    };
    const click = (): void => {
      if (!this.#dragged) this.#onClose();
      this.#dragged = false;
    };
    handle.addEventListener('pointerdown', down, options);
    handle.addEventListener('pointermove', move, options);
    handle.addEventListener('pointerup', up, options);
    handle.addEventListener('pointercancel', cancel, options);
    handle.addEventListener('lostpointercapture', cancel, options);
    handle.addEventListener('click', click, options);
    return () => {
      lifetime.abort();
      letGo();
    };
  };
}
