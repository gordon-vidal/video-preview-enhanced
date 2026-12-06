export type PinSide = 'a' | 'b';

export interface PinPoint {
  /** 0-based frame. */
  readonly f: number;
  readonly t: number;
  readonly percent: number;
}

export interface PinDragSink {
  /** Where the pin is while it is held, the press included. */
  move(which: PinSide, at: PinPoint, clientX: number): void;
  commit(which: PinSide, at: PinPoint): void;
  /** After a release, cancel or Esc; not after the signal ends the drag. */
  end(): void;
}

/** An A–B pin on the seek bar: press and drag moves it, the release commits the frame under the pointer, a cancel or Esc
 * puts it back. Its events never reach the seek bar under it. The signal ends a drag without a commit. */
export class PinDrag {
  private pointerId: number | null = null;

  constructor(
    private readonly pin: HTMLElement,
    private readonly which: PinSide,
    private readonly at: (clientX: number) => PinPoint,
    private readonly sink: PinDragSink,
    signal: AbortSignal,
  ) {
    const on = (type: string, fn: (e: Event) => void) => pin.addEventListener(type, fn, { signal });
    on('pointerdown', (e) => this.onDown(e as PointerEvent));
    on('pointermove', (e) => {
      if (this.pointerId === null) return;
      e.stopPropagation();
      this.sink.move(this.which, this.at((e as PointerEvent).clientX), (e as PointerEvent).clientX);
    });
    on('pointerup', (e) => { e.stopPropagation(); this.finish(e as PointerEvent); });
    on('pointercancel', () => this.finish(null));
    on('lostpointercapture', () => this.finish(null));
    on('keydown', (e) => {
      if (this.pointerId === null || (e as KeyboardEvent).key !== 'Escape') return;
      e.stopPropagation();
      this.finish(null);
    });
    on('click', (e) => e.stopPropagation());
    signal.addEventListener('abort', () => this.release(), { once: true });
  }

  dragging(): boolean {
    return this.pointerId !== null;
  }

  private onDown(e: PointerEvent): void {
    if (e.button !== undefined && e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    this.pointerId = e.pointerId;
    try { this.pin.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    this.sink.move(this.which, this.at(e.clientX), e.clientX);
  }

  /** `release`: the pointer that commits; null cancels. */
  private finish(release: PointerEvent | null): void {
    if (!this.release()) return;
    if (release) this.sink.commit(this.which, this.at(release.clientX));
    this.sink.end();
  }

  private release(): boolean {
    const id = this.pointerId;
    if (id === null) return false;
    this.pointerId = null;
    try { if (this.pin.hasPointerCapture(id)) this.pin.releasePointerCapture(id); } catch { /* already released */ }
    return true;
  }
}
