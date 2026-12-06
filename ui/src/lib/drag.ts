import type { Attachment } from 'svelte/attachments';

/**
 * One pointer at a time drags a handle: the first primary-button press owns the drag until it lifts, cancels or loses
 * capture; other pointers are ignored meanwhile. `attach` binds it to the handle element, and the drag ends with the
 * element: a handle removed mid-drag leaves nothing held for the next one.
 */
export class PointerDrag {
  #pointerId: number | null = null;
  readonly #onMove: (event: PointerEvent) => void;

  constructor(onMove: (event: PointerEvent) => void) {
    this.#onMove = onMove;
  }

  get active(): boolean {
    return this.#pointerId !== null;
  }

  readonly attach: Attachment<HTMLElement> = (handle) => {
    const down = (event: PointerEvent): void => {
      if (event.button !== 0 || this.#pointerId !== null) return;
      event.preventDefault();
      event.stopPropagation();
      this.#pointerId = event.pointerId;
      handle.focus({ preventScroll: true });
      handle.setPointerCapture(event.pointerId);
      this.#onMove(event);
    };
    const move = (event: PointerEvent): void => {
      if (event.pointerId === this.#pointerId) this.#onMove(event);
    };
    const release = (event: PointerEvent): void => {
      if (event.pointerId === this.#pointerId) this.#pointerId = null;
    };
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    handle.addEventListener('pointerdown', down, options);
    handle.addEventListener('pointermove', move, options);
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      handle.addEventListener(type, release, options);
    }
    return () => {
      lifetime.abort();
      const held = this.#pointerId;
      this.#pointerId = null;
      if (held !== null && handle.hasPointerCapture(held)) handle.releasePointerCapture(held);
    };
  };
}
