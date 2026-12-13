import { LocalFileHost } from './local-file-host';
import { bootWebPage, type PageGlobals, WebClipFiles } from './main';

/** What the static page reports on <html data-vpe-web>: the smoke test (test/web/smoke.js) waits for it. */
export type WebStartState = 'booting' | 'ready' | 'failed';

/** The player's one host-owned action: pick a file on this computer. The browser's own picker, no upload. */
class OpenFileAction {
  readonly button: HTMLButtonElement;
  private readonly input: HTMLInputElement;
  private disposed = false;

  constructor(doc: Document, open: (file: File) => void) {
    this.button = doc.createElement('button');
    this.button.type = 'button';
    this.button.className = 'vpe-web-open';
    this.button.textContent = 'Open video…';
    // The page's CSP allows no inline <style>; the CSSOM is not inline style.
    Object.assign(this.button.style, {
      position: 'fixed',
      top: '8px',
      left: '8px',
      // Inside #vpe-svelte's stacking context (z-index 100): over the stage and tile chrome, under every panel and scrim.
      zIndex: 'calc(var(--vpe-z-panel, 7) - 1)',
      padding: '4px 10px',
      border: '0',
      borderRadius: '4px',
      font: '13px system-ui, sans-serif',
      background: 'var(--vpe-button-bg, #0e639c)',
      color: 'var(--vpe-button-fg, #fff)',
      cursor: 'pointer',
    });
    this.input = doc.createElement('input');
    this.input.type = 'file';
    this.input.hidden = true;
    this.input.tabIndex = -1;
    this.input.setAttribute('aria-hidden', 'true');
    this.input.addEventListener('change', () => {
      const file = this.input.files?.[0];
      this.input.value = '';
      if (file && !this.disposed) open(file);
    });
    this.button.addEventListener('click', () => this.input.click());
  }

  attach(parent: HTMLElement): void {
    parent.append(this.button, this.input);
  }

  dispose(): void {
    this.disposed = true;
    this.button.remove();
    this.input.remove();
  }
}

/**
 * The web page's start: boots the shared page with the classes its manifest scripts defined, and reports how it went.
 * WebPagePlatform's own pagehide listener disposes the page; the start removes its file action on the same event.
 */
export class WebStart {
  constructor(
    private readonly win: Window & Partial<PageGlobals>,
    private readonly doc: Document,
  ) {}

  run(): void {
    this.report('booting');
    let action: OpenFileAction | null = null;
    try {
      const { VpeSession, VpePlatform, VpeUnified } = this.win;
      if (!VpeSession || !VpePlatform || !VpeUnified) {
        throw new Error('the page scripts did not load (VpeSession, VpePlatform or VpeUnified is missing)');
      }
      const files = new WebClipFiles();
      const host = new LocalFileHost(files);
      const open = new OpenFileAction(this.doc, (file) => host.open(file));
      action = open;
      const root = this.doc.getElementById('vpe-svelte');
      if (!root) throw new Error('the page has no #vpe-svelte root');
      // In the DOM before boot, so ready is never observed without it; Svelte's mount appends beside it.
      open.attach(root);
      bootWebPage({
        globals: { VpeSession, VpePlatform, VpeUnified },
        host,
        files,
        onReady: () => {
          host.pageReady();
          this.report('ready');
        },
      });
      // After boot: a boot that throws leaves no listener behind.
      this.win.addEventListener('pagehide', () => open.dispose(), { once: true });
    } catch (error) {
      action?.dispose();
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
