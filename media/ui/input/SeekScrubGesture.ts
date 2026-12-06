export interface SeekScrubSink {
  showAt(clientX: number, scrubbing: boolean): void;
  /** While scrubbing: the slider's value moved. */
  showValue(): void;
  hide(immediate: boolean): void;
}

export interface SeekScrubBinding {
  scrubbing(): boolean;
  cancel(immediate?: boolean): void;
}

export class SeekScrubGesture implements SeekScrubBinding {
  private dragging = false;
  private over = false;

  constructor(seek: HTMLElement, win: EventTarget, private readonly sink: SeekScrubSink, signal: AbortSignal) {
    const on = (target: EventTarget, type: string, fn: (e: Event) => void) => target.addEventListener(type, fn, { signal });
    for (const type of ['mousemove', 'pointermove']) on(seek, type, (e) => this.onMove(e as MouseEvent));
    for (const type of ['mouseleave', 'pointerleave']) on(seek, type, () => this.onLeave());
    on(seek, 'pointerdown', (e) => this.onDown(e as PointerEvent));
    on(seek, 'input', () => { if (this.dragging) this.sink.showValue(); });
    for (const type of ['pointerup', 'pointercancel']) on(win, type, () => this.onUp());
    signal.addEventListener('abort', () => { if (this.dragging || this.over) this.cancel(true); }, { once: true });
  }

  scrubbing(): boolean {
    return this.dragging;
  }

  cancel(immediate = true): void {
    this.dragging = false;
    this.sink.hide(immediate);
  }

  private onMove(e: MouseEvent): void {
    this.over = true;
    if (!this.dragging) this.sink.showAt(e.clientX, false);
  }

  private onLeave(): void {
    this.over = false;
    if (!this.dragging) this.sink.hide(false);
  }

  private onDown(e: PointerEvent): void {
    if (e.button !== 0 && e.button !== undefined) return;
    this.dragging = true;
    if (Number.isFinite(e.clientX)) this.sink.showAt(e.clientX, true);
  }

  private onUp(): void {
    if (!this.dragging) return;
    this.dragging = false;
    if (!this.over) this.sink.hide(false);
  }
}
