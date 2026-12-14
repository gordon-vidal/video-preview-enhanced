import { LocalFileHost } from './local-file-host';
import { bootWebPage, type PageGlobals, WebClipFiles } from './main';

/** What the static page reports on <html data-vpe-web>: the smoke test (test/web/smoke.js) waits for it. */
export type WebStartState = 'booting' | 'ready' | 'failed';

/** The player's one host-owned action: pick a file on this computer. The browser's own picker, no upload. */
class OpenFileAction {
  readonly button: HTMLButtonElement;
  private readonly bar: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private readonly text: HTMLSpanElement;
  private readonly dismiss: HTMLButtonElement;
  private readonly input: HTMLInputElement;
  private readonly listeners = new AbortController();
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
    this.status = doc.createElement('div');
    this.status.className = 'vpe-web-status';
    Object.assign(this.status.style, {
      display: 'flex',
      alignItems: 'center',
      gap: '6px',
      minWidth: '0',
      borderRadius: 'var(--vpe-card-radius)',
      backdropFilter: 'var(--vpe-card-blur)',
      color: 'var(--vpe-panel-fg)',
      font: '12px/1.3 var(--vpe-font, system-ui, sans-serif)',
    });
    this.text = doc.createElement('span');
    this.text.setAttribute('role', 'status');
    Object.assign(this.text.style, {
      minWidth: '0',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
    });
    this.dismiss = doc.createElement('button');
    this.dismiss.type = 'button';
    this.dismiss.textContent = '×';
    this.dismiss.setAttribute('aria-label', 'Dismiss message');
    this.dismiss.title = 'Dismiss message';
    Object.assign(this.dismiss.style, {
      flex: 'none',
      padding: '0 2px',
      border: '0',
      background: 'transparent',
      color: 'inherit',
      font: 'inherit',
      cursor: 'pointer',
    });
    this.dismiss.addEventListener('click', () => this.say(''), { signal: this.listeners.signal });
    this.status.append(this.text, this.dismiss);
    this.paint(false);
    this.input = doc.createElement('input');
    this.input.type = 'file';
    this.input.hidden = true;
    this.input.tabIndex = -1;
    this.input.setAttribute('aria-hidden', 'true');
    const signal = this.listeners.signal;
    this.input.addEventListener(
      'change',
      () => {
        const file = this.input.files?.[0];
        this.input.value = '';
        if (file && !this.disposed) open(file);
      },
      { signal },
    );
    this.button.addEventListener('click', () => this.input.click(), { signal });
    this.bar.append(this.button, this.status);
  }

  attach(parent: HTMLElement): void {
    parent.append(this.bar, this.input);
  }

  say(text: string): void {
    if (this.disposed) return;
    this.text.textContent = text;
    this.text.title = text;
    this.paint(!!text);
  }

  // A live region added or unhidden with its text is often not announced: empty, it stays mounted with no box.
  private paint(on: boolean): void {
    Object.assign(this.status.style, {
      padding: on ? '4px 8px' : '0',
      border: on ? '1px solid var(--vpe-panel-border)' : '0',
      background: on ? 'var(--vpe-surface-float)' : 'transparent',
      boxShadow: on ? 'var(--vpe-shadow-low)' : 'none',
      pointerEvents: on ? 'auto' : 'none',
    });
    this.dismiss.hidden = !on;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.abort();
    this.bar.remove();
    this.input.remove();
  }
}

/** The web page's start: boots the shared page with its manifest scripts' classes and reports how it went.
 * WebPagePlatform's own pagehide listener disposes the page; the start removes its file action on the same event. */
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
