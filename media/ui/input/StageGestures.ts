import { RECENT_DRAG_MS, type Clock } from './clock';

const PAN_THRESHOLD = 4;
const PAN_IGNORE = 'button, input, select, textarea, a, [role="button"], [role="slider"], [contenteditable], '
  + '#divider, #splitter, #menu, [data-zoom-drag]';

export interface StageGestureSink {
  isPlaying(): boolean;
  isZoomed(): boolean;
  /** A tile drag owns the pointer: the wheel is eaten. */
  isBlocked(): boolean;
  stepWheel(dir: 1 | -1, shift: boolean): void;
  zoomWheel(factor: number, clientX: number, clientY: number): void;
  /** `false` refuses the pan. */
  panStart(at: { clientX: number; clientY: number }): boolean;
  /** Travel from the press, not from the last move. */
  panMove(dx: number, dy: number): void;
}

export interface StageGestureBinding {
  panning(): boolean;
  wasRecentPan(at?: number): boolean;
  cancel(): void;
}

const zoomFactor = (deltaY: number): number => Math.exp(-Math.max(-300, Math.min(300, Number(deltaY) || 0)) * 0.002);

const closest = (target: EventTarget | null, selector: string): Element | null =>
  target && typeof (target as Element).closest === 'function' ? (target as Element).closest(selector) : null;

export class StageGestures implements StageGestureBinding {
  private drag: { x: number; y: number; id: number; moved: boolean } | null = null;
  private panEndedAt = -Infinity;

  constructor(private readonly stage: HTMLElement, win: EventTarget, private readonly sink: StageGestureSink,
    private readonly now: Clock, signal: AbortSignal) {
    const on = (type: string, fn: (e: PointerEvent) => void) => stage.addEventListener(type, (e) => fn(e as PointerEvent), { signal });
    stage.addEventListener('wheel', (e) => this.onWheel(e as WheelEvent), { passive: false, signal });
    on('pointerdown', (e) => this.onDown(e));
    on('pointermove', (e) => this.onMove(e));
    on('pointerup', (e) => { if (this.drag && e.pointerId === this.drag.id) this.end(false); });
    for (const type of ['pointercancel', 'lostpointercapture']) {
      on(type, (e) => { if (this.drag && e.pointerId === this.drag.id) this.end(true); });
    }
    win.addEventListener('keydown', (e) => this.onKey(e as KeyboardEvent), { capture: true, signal });
    signal.addEventListener('abort', () => this.end(true), { once: true });
  }

  panning(): boolean {
    return !!this.drag?.moved;
  }

  wasRecentPan(at = this.now()): boolean {
    return at - this.panEndedAt < RECENT_DRAG_MS;
  }

  cancel(): void {
    this.end(true);
  }

  // Chromium on Windows reports Shift+wheel on deltaX with deltaY 0.
  private onWheel(e: WheelEvent): void {
    if (this.sink.isBlocked()) {
      e.preventDefault();
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      this.sink.zoomWheel(zoomFactor(e.deltaY), e.clientX, e.clientY);
      return;
    }
    if (this.sink.isPlaying()) return;
    e.preventDefault();
    const delta = e.deltaY || (e.shiftKey ? e.deltaX : 0);
    if (delta) this.sink.stepWheel(delta > 0 ? 1 : -1, !!e.shiftKey);
  }

  private onDown(e: PointerEvent): void {
    if (e.button !== 0 || this.drag || !this.sink.isZoomed()) return;
    if (closest(e.target, PAN_IGNORE)) return;
    if (!this.sink.panStart({ clientX: e.clientX, clientY: e.clientY })) return;
    this.drag = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false };
  }

  private onMove(e: PointerEvent): void {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < PAN_THRESHOLD) return;
    if (!drag.moved) {
      drag.moved = true;
      this.stage.setPointerCapture(e.pointerId);
      this.stage.classList.add('panning');
    }
    this.sink.panMove(dx, dy);
  }

  private onKey(e: KeyboardEvent): void {
    if (e.key !== 'Escape' || !this.drag) return;
    const moved = this.drag.moved;
    this.end(true);
    if (!moved) return;
    // This Esc ended a pan; it is not also a player key.
    e.preventDefault();
    e.stopPropagation();
  }

  private end(cancelled: boolean): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (drag.moved && !cancelled) this.panEndedAt = this.now();
    this.stage.classList.remove('panning');
    if (this.stage.hasPointerCapture?.(drag.id)) this.stage.releasePointerCapture(drag.id);
  }
}
