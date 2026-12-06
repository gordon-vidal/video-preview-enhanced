import type { IImageClipboard } from './contracts';

type BlobCtor = new (parts: unknown[], options: { type: string }) => unknown;

/** What a browser window offers for images on the clipboard; each part may be missing. */
export interface ClipboardWindow {
  readonly navigator?: { readonly clipboard?: { write(items: unknown[]): Promise<void> } };
  readonly ClipboardItem?: new (items: Record<string, unknown>) => unknown;
  readonly Blob?: BlobCtor;
}

/** Read again at each copy: the browser may withdraw the clipboard while the page runs. */
export class BrowserImageClipboard implements IImageClipboard {
  /** A window without image copy gets no port at all, so Copy saves at once (ADR 0005: capabilities up front). */
  static offeredBy(win: ClipboardWindow): boolean {
    return typeof win.navigator?.clipboard?.write === 'function' && typeof win.ClipboardItem === 'function';
  }

  constructor(private readonly win: ClipboardWindow) {}

  async writePng(png: Uint8Array): Promise<void> {
    const clipboard = this.win.navigator?.clipboard;
    const Item = this.win.ClipboardItem;
    const Blob = this.win.Blob ?? (globalThis as { Blob?: BlobCtor }).Blob;
    if (!clipboard || typeof Item !== 'function' || typeof Blob !== 'function') throw new Error('no clipboard');
    await clipboard.write([new Item({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
  }
}
