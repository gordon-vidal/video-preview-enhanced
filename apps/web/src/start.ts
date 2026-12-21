import { FileBar } from './file-bar';
import { FileDrop } from './file-drop';
import { LocalFileHost } from './local-file-host';
import { bootWebPage, type PageGlobals, WebClipFiles } from './main';
import { PageScroll } from './page-scroll';

/** What the static page reports on <html data-vpe-web>: the smoke test (test/web/smoke.js) waits for it. */
export type WebStartState = 'booting' | 'ready' | 'failed';

/** The web page's start: boots the shared page with its manifest scripts' classes and reports how it went.
 * WebPagePlatform's own pagehide listener disposes the page; the start removes its file bar, drop and scroll handling on the same event. */
export class WebStart {
  constructor(
    private readonly win: Window & Partial<PageGlobals>,
    private readonly doc: Document,
  ) {}

  run(): void {
    this.report('booting');
    const files = new WebClipFiles();
    const bar = new FileBar(this.doc, (file) => host.open(file));
    const host = new LocalFileHost(files, {
      onStatus: (text) => bar.say(text),
      onShow: (name) => {
        bar.show(name);
        scroll?.toPlayer();
      },
    });
    let drop: FileDrop | null = null;
    let scroll: PageScroll | null = null;
    const dispose = (): void => {
      drop?.dispose();
      scroll?.dispose();
      bar.dispose();
    };
    try {
      const { VpeSession, VpePlatform, VpeUnified } = this.win;
      if (!VpeSession || !VpePlatform || !VpeUnified) {
        throw new Error('the page scripts did not load (VpeSession, VpePlatform or VpeUnified is missing)');
      }
      const root = this.doc.getElementById('vpe-svelte');
      if (!root) throw new Error('the page has no #vpe-svelte root');
      const frame = root.parentElement;
      if (!frame) throw new Error('#vpe-svelte has no frame around it');
      bar.placeBefore(root);
      // Before boot: its key listener must come ahead of the player's.
      scroll = new PageScroll(this.win, frame, () => bar.loaded);
      drop = new FileDrop(this.win, frame, {
        onFile: (file) => host.open(file),
        onRefused: (why) => {
          bar.say(why);
          scroll?.toPlayer();
        },
      });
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
      this.win.addEventListener('pagehide', dispose, { once: true });
    } catch (error) {
      dispose();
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
