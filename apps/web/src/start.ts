import { LocalFileHost } from './local-file-host';
import { bootWebPage, type PageGlobals, WebClipFiles } from './main';

/** What the static page reports on <html data-vpe-web>: the smoke test (test/web/smoke.js) waits for it. */
export type WebStartState = 'booting' | 'ready' | 'failed';

/** The player's one host-owned action: pick a file on this computer. The browser's own picker, no upload. */
class OpenFileAction {
  readonly button: HTMLButtonElement;
  private readonly bar: HTMLDivElement;
  private readonly status: HTMLSpanElement;
  private readonly input: HTMLInputElement;
  private disposed = false;

  constructor(doc: Document, open: (file: File) => void) {
    this.bar = doc.createElement('div');
    // The page's CSP allows no inline <style>; the CSSOM is not inline style.
    Object.assign(this.bar.style, {
      position: 'fixed',
      top: '8px',
      left: '8px',
      right: '8px',
      display: 'flex',
      alignItems: 'center',
      gap: '8px',
      pointerEvents: 'none',
      // Inside #vpe-svelte's stacking context (z-index 100): over the stage and tile chrome, under every panel and scrim.
      zIndex: 'calc(var(--vpe-z-panel, 7) - 1)',
      font: '13px system-ui, sans-serif',
    });
    this.button = doc.createElement('button');
    this.button.type = 'button';
    this.button.className = 'vpe-web-open';
    this.button.textContent = 'Open video…';
    Object.assign(this.button.style, {
      flex: 'none',
      padding: '4px 10px',
      border: '0',
      borderRadius: '4px',
      font: 'inherit',
      background: 'var(--vpe-button-bg, #0e639c)',
      color: 'var(--vpe-button-fg, #fff)',
      cursor: 'pointer',
      pointerEvents: 'auto',
    });
    this.status = doc.createElement('span');
    this.status.className = 'vpe-web-status';
    this.status.setAttribute('role', 'status');
    Object.assign(this.status.style, {
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      padding: '3px 8px',
      border: '1px solid var(--vpe-panel-border)',
      borderRadius: 'var(--vpe-card-radius)',
      background: 'var(--vpe-surface-float)',
      backdropFilter: 'var(--vpe-card-blur)',
      color: 'var(--vpe-panel-fg)',
      pointerEvents: 'auto',
    });
    this.status.hidden = true;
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
    this.bar.append(this.button, this.status);
  }

  attach(parent: HTMLElement): void {
    parent.append(this.bar, this.input);
  }

  say(text: string): void {
    if (this.disposed) return;
    this.status.textContent = text;
    this.status.title = text;
    this.status.hidden = !text;
  }

  dispose(): void {
    this.disposed = true;
    this.bar.remove();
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
      const open = new OpenFileAction(this.doc, (file) => host.open(file));
      const host = new LocalFileHost(files, { onStatus: (text) => open.say(text) });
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
