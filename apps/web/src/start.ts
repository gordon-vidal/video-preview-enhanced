import { bootWebPage, type PageGlobals, WebClipFiles, type WebHost } from './main';

/** What the static page reports on <html data-vpe-web>: the smoke test (test/web/smoke.js) waits for it. */
export type WebStartState = 'booting' | 'ready' | 'failed';

/** Until a file is opened the web host has nothing to answer: the page's messages end here. */
class IdleHost implements WebHost {
  onPageMessage(_message: unknown, _reply: (message: unknown) => void): void {}
}

/** The web page's start: boots the shared page with the classes its manifest scripts defined, and reports how it went. */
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
      const app = bootWebPage({
        globals: { VpeSession, VpePlatform, VpeUnified },
        host: new IdleHost(),
        files: new WebClipFiles(),
        onReady: () => this.report('ready'),
      });
      this.win.addEventListener('pagehide', () => app.dispose(), { once: true });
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
