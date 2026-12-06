/**
 * One pointer at a time drags a handle: the first primary-button press owns the drag until it lifts, cancels or loses
 * capture; other pointers are ignored meanwhile.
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

  readonly down = (event: PointerEvent): void => {
    if (event.button !== 0 || this.#pointerId !== null) return;
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    event.preventDefault();
    event.stopPropagation();
    this.#pointerId = event.pointerId;
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    this.#onMove(event);
  };

  readonly move = (event: PointerEvent): void => {
    if (event.pointerId === this.#pointerId) this.#onMove(event);
  };

  readonly release = (event: PointerEvent): void => {
    if (event.pointerId === this.#pointerId) this.#pointerId = null;
  };
}
