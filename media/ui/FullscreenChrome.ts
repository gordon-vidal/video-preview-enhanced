export class FullscreenChrome {
  private active = false;
  private playing = false;
  private timer: number | undefined;
  private readonly events = ['mousemove', 'focusin', 'keydown'] as const;

  constructor(
    private readonly doc: Document,
    private readonly win: Pick<Window, 'setTimeout' | 'clearTimeout'>,
    private readonly onExit: () => void,
  ) {
    for (const event of this.events) doc.addEventListener(event, this.wake);
  }

  update(active: boolean, playing: boolean): void {
    if (this.active === active && this.playing === playing) return;
    this.active = active;
    this.playing = playing;
    this.doc.body.classList.toggle('maxi', active);
    this.wake();
  }

  onUnhandledEscape(event: KeyboardEvent): void {
    if (!this.active) return;
    event.preventDefault();
    if (!event.repeat) this.onExit();
  }

  dispose(): void {
    for (const event of this.events) this.doc.removeEventListener(event, this.wake);
    this.update(false, false);
  }

  private readonly wake = (): void => {
    if (this.timer !== undefined) this.win.clearTimeout(this.timer);
    this.timer = undefined;
    this.doc.body.classList.remove('idle');
    if (this.active && this.playing) {
      this.timer = this.win.setTimeout(() => {
        this.timer = undefined;
        this.doc.body.classList.add('idle');
      }, 2500);
    }
  };
}
