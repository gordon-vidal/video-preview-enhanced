import type { EventTargetLike } from './contracts';
import type { WebviewState, WireMessage, WirePort } from './VsCodeHostAdapter';

export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState?(): unknown;
  setState?(state: unknown): void;
}

export type PageTag = string | number;

export interface VsCodeWebviewPortOptions {
  readonly vscode: VsCodeApi;
  /** null: no incoming messages (a page without a window). */
  readonly win: EventTargetLike | null;
  readonly page?: PageTag | undefined;
  readonly boot?: PageTag | undefined;
}

const MAX_TOAST_MS = 10000;

type Rec = { readonly [key: string]: unknown };
const isMessage = (v: unknown): v is WireMessage =>
  typeof v === 'object' && v !== null && typeof (v as Rec)['type'] === 'string';

function capToast(m: Rec): WireMessage {
  const n = Number(m['ms']);
  const { ms: _ms, ...rest } = m;
  return {
    ...rest,
    type: 'toast',
    text: String(m['text'] || ''),
    ...(n > 0 ? { ms: Math.min(MAX_TOAST_MS, Math.round(n)) } : {}),
  };
}

class VsCodeStorage implements WebviewState {
  constructor(private readonly vscode: VsCodeApi) {}

  getState(): unknown {
    try {
      return typeof this.vscode.getState === 'function' ? this.vscode.getState() : undefined;
    } catch {
      return undefined;
    }
  }

  setState(state: unknown): void {
    try {
      if (typeof this.vscode.setState === 'function') this.vscode.setState(state);
    } catch {
      /* the panel is closing */
    }
  }
}

/**
 * The webview's wire to src/: every message out carries the page's `page` and `boot` tags, and a message in whose tags
 * name another page or boot is dropped (a reloaded page must not act on the old one's replies).
 */
export class VsCodeWebviewPort implements WirePort {
  readonly storage: WebviewState;
  private readonly vscode: VsCodeApi;
  private readonly win: EventTargetLike | null;
  private readonly page: PageTag | undefined;
  private readonly boot: PageTag | undefined;
  private listener: ((message: WireMessage) => void) | null = null;
  private disposed = false;
  private readonly onWindowMessage = (event: unknown): void => this.receive(event);

  constructor(options: VsCodeWebviewPortOptions) {
    if (!options || !options.vscode || typeof options.vscode.postMessage !== 'function') {
      throw new Error('VsCodeWebviewPort: vscode.postMessage is required');
    }
    this.vscode = options.vscode;
    this.win = options.win;
    this.page = options.page;
    this.boot = options.boot;
    this.storage = new VsCodeStorage(options.vscode);
    if (this.win) this.win.addEventListener('message', this.onWindowMessage);
  }

  /** Never throws. A toast goes straight back to the page. */
  post(message: WireMessage): void {
    if (this.disposed || !isMessage(message)) return;
    if (message.type === 'toast') {
      this.deliver(capToast(message));
      return;
    }
    try {
      this.vscode.postMessage({
        ...message,
        ...(this.page !== undefined ? { page: this.page } : {}),
        ...(this.boot !== undefined ? { boot: this.boot } : {}),
      });
    } catch {
      /* the panel is closing */
    }
  }

  connect(listener: ((message: WireMessage) => void) | null): void {
    this.listener = typeof listener === 'function' ? listener : null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listener = null;
    if (this.win) this.win.removeEventListener('message', this.onWindowMessage);
  }

  private receive(event: unknown): void {
    const m = typeof event === 'object' && event !== null ? (event as Rec)['data'] : undefined;
    if (!isMessage(m)) return;
    if (m['page'] !== undefined && this.page !== undefined && m['page'] !== this.page) return;
    if (m['boot'] !== undefined && this.boot !== undefined && m['boot'] !== this.boot) return;
    const { page: _page, boot: _boot, ...msg } = m;
    this.deliver(msg.type === 'toast' ? capToast(msg) : (msg as WireMessage));
  }

  private deliver(message: WireMessage): void {
    if (this.listener && !this.disposed) this.listener(message);
  }
}
