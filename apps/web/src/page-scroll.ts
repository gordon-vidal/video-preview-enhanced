const SCROLL_KEYS = new Set([' ', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown']);

/**
 * The shared player expects a window that never scrolls. On a page around it: keys that scroll belong to the browser
 * while the player is empty or mostly out of view, and subtitles, placed in window coordinates, follow the scroll.
 */
export class PageScroll {
  private readonly listeners = new AbortController();
  private raf = 0;

  constructor(
    private readonly win: Window,
    private readonly frame: HTMLElement,
    private readonly loaded: () => boolean,
  ) {
    const { signal } = this.listeners;
    win.addEventListener('keydown', (event) => this.key(event), { signal, capture: true });
    win.addEventListener('scroll', () => this.scrolled(), { signal, passive: true });
  }

  toPlayer(): void {
    this.win.scrollTo({ top: 0, behavior: 'instant' });
  }

  dispose(): void {
    this.listeners.abort();
    this.win.cancelAnimationFrame(this.raf);
  }

  private key(event: KeyboardEvent): void {
    if (event.ctrlKey || event.metaKey || event.altKey || !SCROLL_KEYS.has(event.key)) return;
    if (this.loaded() && event.target instanceof Node && this.frame.contains(event.target)) return;
    if (!this.loaded() || !this.inView()) event.stopImmediatePropagation();
  }

  private inView(): boolean {
    const box = this.frame.getBoundingClientRect();
    const shown = Math.min(box.bottom, this.win.innerHeight) - Math.max(box.top, 0);
    return shown > box.height / 2;
  }

  // The player re-places its subtitles on the window's resize; it has no scroll of its own to listen to.
  private scrolled(): void {
    if (this.raf || !this.loaded()) return;
    this.raf = this.win.requestAnimationFrame(() => {
      this.raf = 0;
      this.win.dispatchEvent(new Event('resize'));
    });
  }
}
