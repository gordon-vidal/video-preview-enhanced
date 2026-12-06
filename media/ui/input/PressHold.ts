/** Held from a primary press on `target` until the pointer is released anywhere: the volume slider stays unfolded while
 * a drag leaves it. The signal ends the hold without calling back. */
export class PressHold {
  private held = false;
  private readonly release = () => this.end(true);

  constructor(
    target: EventTarget,
    private readonly win: EventTarget,
    private readonly onChange: (held: boolean) => void,
    private readonly signal: AbortSignal,
  ) {
    target.addEventListener('pointerdown', (e) => {
      if ((e as PointerEvent).button !== 0 || this.held) return;
      this.held = true;
      for (const type of ['pointerup', 'pointercancel']) win.addEventListener(type, this.release, { capture: true, signal });
      this.onChange(true);
    }, { signal });
    signal.addEventListener('abort', () => this.end(false), { once: true });
  }

  holding(): boolean {
    return this.held;
  }

  private end(notify: boolean): void {
    if (!this.held) return;
    this.held = false;
    for (const type of ['pointerup', 'pointercancel']) this.win.removeEventListener(type, this.release, true);
    if (notify && !this.signal.aborted) this.onChange(false);
  }
}
