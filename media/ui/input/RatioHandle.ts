import { RECENT_DRAG_MS, type Clock } from './clock';

export interface RatioHandleSink {
  /** Spotlight's splitter drags only in Spotlight. */
  canStart?(): boolean;
  dragTo(at: { clientX: number; clientY: number }): void;
  /** `true`: the key moved the handle; it is not also a player key. */
  key(e: KeyboardEvent): boolean;
  /** Double-click. */
  reset?(): void;
}

export interface RatioHandleOptions {
  /** Added while dragging. */
  readonly dragClass?: string;
  /** `release`: any release guards the next tile click; `move`: only a release after a move. */
  readonly guard: 'release' | 'move';
}

/** The Spotlight splitter and the Split Wipe divider: a pointer drag along the stage and arrow keys. */
export class RatioHandle {
  private drag: { id: number; moved: boolean } | null = null;
  private endedAt = -Infinity;

  constructor(private readonly el: HTMLElement, private readonly sink: RatioHandleSink, private readonly options: RatioHandleOptions,
    private readonly now: Clock, signal: AbortSignal) {
    const on = (type: string, fn: (e: PointerEvent) => void) => el.addEventListener(type, (e) => fn(e as PointerEvent), { signal });
    on('pointerdown', (e) => this.onDown(e));
    on('pointermove', (e) => {
      if (!this.drag || e.pointerId !== this.drag.id) return;
      this.drag.moved = true;
      this.sink.dragTo({ clientX: e.clientX, clientY: e.clientY });
    });
    on('pointerup', (e) => this.end(e));
    on('pointercancel', (e) => this.end(e));
    on('lostpointercapture', (e) => this.end(e));
    el.addEventListener('click', (e) => e.stopPropagation(), { signal });
    const reset = sink.reset;
    if (reset) {
      el.addEventListener('dblclick', (e) => { e.stopPropagation(); reset.call(sink); }, { signal });
    }
    el.addEventListener('keydown', (e) => {
      if (!this.sink.key(e as KeyboardEvent)) return;
      e.preventDefault();
      e.stopPropagation();
    }, { signal });
    signal.addEventListener('abort', () => this.finish(), { once: true });
  }

  wasRecentDrag(at = this.now()): boolean {
    return at - this.endedAt < RECENT_DRAG_MS;
  }

  private onDown(e: PointerEvent): void {
    if (e.button !== 0 || this.drag || (this.sink.canStart && !this.sink.canStart())) return;
    e.preventDefault();
    e.stopPropagation();
    this.drag = { id: e.pointerId, moved: false };
    if (this.options.dragClass) this.el.classList.add(this.options.dragClass);
    try { this.el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
  }

  private end(e: PointerEvent): void {
    if (this.drag && (e.pointerId === undefined || e.pointerId === this.drag.id)) this.finish();
  }

  private finish(): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (this.options.dragClass) this.el.classList.remove(this.options.dragClass);
    try { if (this.el.hasPointerCapture(drag.id)) this.el.releasePointerCapture(drag.id); } catch { /* synthetic pointer */ }
    if (drag.moved || this.options.guard === 'release') this.endedAt = this.now();
  }
}
