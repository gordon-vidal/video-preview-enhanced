import type { OverlayPart } from './types';

export interface OpeningOverlayDeps {
  readonly doc: Document;
  /** The view's overlay, or null before the view mounted (then the page's #overlay is written). */
  part(): OverlayPart | null;
  /** The host said 'open' and the page is not disposed. */
  started(): boolean;
  disposed(): boolean;
  /** Messages name their clip when the tab shows two or more. */
  many(): boolean;
  nameOf(id: string): string;
}

/** "Opening…" until the first picture, and each decoder's own message over it. */
export class OpeningOverlay {
  private opening = true;
  private clip: string | null = null;

  constructor(private readonly deps: OpeningOverlayDeps) {}

  markReady(): void {
    if (!this.opening || !this.deps.started()) return;
    this.opening = false;
    if (this.clip === null) this.hide();
  }

  /** media/engine.js showMessage: '' takes this clip's message away again. */
  show(id: string, msg: unknown, hint?: unknown): void {
    if (this.deps.disposed()) return;
    const text = String(msg || '');
    if (!text) {
      if (this.clip !== id) return;
      this.clip = null;
      if (!this.opening) this.hide();
      return;
    }
    this.clip = id;
    const message = this.deps.many() ? `${this.deps.nameOf(id)}: ${text}` : text;
    const o = this.deps.part();
    if (o) o.showError({ message, hint: hint ? String(hint) : '' });
    else {
      const el = this.element();
      if (el) {
        el.textContent = message;
        el.hidden = false;
      }
    }
  }

  private hide(): void {
    const o = this.deps.part();
    if (o) o.hide();
    const el = this.element();
    if (el) el.hidden = true;
  }

  private element(): HTMLElement | null {
    return this.deps.doc.getElementById('overlay');
  }
}
