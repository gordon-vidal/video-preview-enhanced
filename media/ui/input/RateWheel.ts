const WHEEL_NOTCH = 50;

/** `dir` 1: faster (wheel up). `fine`: Shift, a small step instead of the next preset. */
export type RateWheelSink = (dir: 1 | -1, fine: boolean) => void;

// Chromium turns Shift+wheel into a horizontal scroll, hence deltaX.
export class RateWheel {
  private accumulated = 0;

  constructor(button: HTMLElement, private readonly sink: RateWheelSink, signal: AbortSignal) {
    button.addEventListener('wheel', (e) => this.onWheel(e as WheelEvent), { passive: false, signal });
  }

  private onWheel(e: WheelEvent): void {
    const d = e.deltaY || e.deltaX;
    if (!d) return;
    e.preventDefault();
    const dir = d < 0 ? 1 : -1;
    if (e.shiftKey) {
      this.sink(dir, true);
      return;
    }
    this.accumulated = Math.sign(this.accumulated) === Math.sign(d) ? this.accumulated + d : d;
    // Pixel-mode touchpads send many small deltas: one step per notch's worth.
    if (Math.abs(this.accumulated) < WHEEL_NOTCH && e.deltaMode === 0) return;
    this.accumulated = 0;
    this.sink(dir, false);
  }
}
