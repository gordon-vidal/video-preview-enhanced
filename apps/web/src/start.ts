import { LocalFileHost } from './local-file-host';
import { bootWebPage, type PageGlobals, WebClipFiles } from './main';

/** What the static page reports on <html data-vpe-web>: the smoke test (test/web/smoke.js) waits for it. */
export type WebStartState = 'booting' | 'ready' | 'failed';

/** The player's one host-owned action: pick a file on this computer. The browser's own picker, no upload. */
function fileAction(doc: Document, open: (file: File) => void): HTMLLabelElement {
  const label = doc.createElement('label');
  label.className = 'vpe-web-open';
  label.textContent = 'Open video…';
  // The page's CSP allows no inline <style>; the CSSOM is not inline style.
  Object.assign(label.style, {
    position: 'fixed',
    top: '8px',
    left: '8px',
    zIndex: '1000',
    padding: '4px 10px',
    borderRadius: '4px',
    font: '13px system-ui, sans-serif',
    background: 'var(--vpe-button-bg, #0e639c)',
    color: 'var(--vpe-button-fg, #fff)',
    cursor: 'pointer',
  });
  const input = doc.createElement('input');
  input.type = 'file';
  input.hidden = true;
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) open(file);
  });
  label.append(input);
  return label;
}

/**
 * The web page's start: boots the shared page with the classes its manifest scripts defined, and reports how it went.
 * WebPagePlatform's own pagehide listener disposes the page.
 */
export class WebStart {
  constructor(
    private readonly win: Window & Partial<PageGlobals>,
    private readonly doc: Document,
  ) {}

  run(): void {
    this.report('booting');
    try {
      const { VpeSession, VpePlatform, VpeUnified } = this.win;
      if (!VpeSession || !VpePlatform || !VpeUnified) {
        throw new Error('the page scripts did not load (VpeSession, VpePlatform or VpeUnified is missing)');
      }
      const files = new WebClipFiles();
      const host = new LocalFileHost(files);
      bootWebPage({
        globals: { VpeSession, VpePlatform, VpeUnified },
        host,
        files,
        onReady: () => {
          host.pageReady();
          this.report('ready');
        },
      });
      this.doc.body.append(fileAction(this.doc, (file) => host.open(file)));
    } catch (error) {
      this.report('failed', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  private report(state: WebStartState, detail?: string): void {
    const root = this.doc.documentElement;
    root.dataset['vpeWeb'] = state;
    if (detail !== undefined) root.dataset['vpeWebError'] = detail;
  }
}

new WebStart(window as Window & Partial<PageGlobals>, document).run();
