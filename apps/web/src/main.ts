import type { BootEnv, EngineHostFactory, PageHostChannel, PageWidgets } from '../../../media/page/types';
import type { UnifiedApp } from '../../../media/page/UnifiedPage';
import type { BlobEngineHost } from '../../../media/platform/blob-engine-host';
import type { EngineReport } from '../../../media/platform/engine-host';
import type { WebPagePlatform } from '../../../media/session/WebPagePlatform';

/** The classic page bundles the web page loads in media/page-manifest.json order; the classes come from them, never a second copy. */
export interface PageGlobals {
  readonly VpeSession: { readonly WebPagePlatform: typeof WebPagePlatform };
  readonly VpePlatform: { readonly BlobEngineHost: typeof BlobEngineHost };
  readonly VpeUnified: { boot(env: BootEnv): UnifiedApp; browserWidgets(): PageWidgets };
}

/** The web page's host: it answers the page's messages itself, there is no extension behind it. */
export interface WebHost {
  /** How the host speaks first (the session state once the page is ready): the channel hands it its wire. */
  connect(post: (message: unknown) => void): void;
  onPageMessage(message: unknown): void;
  /** What a clip's decoder reports: its first picture, or that it cannot play. */
  onEngineReport(clipId: string, report: EngineReport): void;
}

/** The host wire of a browser tab: the page posts to the web host, the host's replies arrive as 'message' events. */
export class WebHostChannel implements PageHostChannel {
  readonly events = new EventTarget();
  readonly api = { postMessage: (message: unknown): void => this.host.onPageMessage(message) };
  private readonly reply = (message: unknown): void => {
    this.events.dispatchEvent(new MessageEvent('message', { data: message }));
  };

  constructor(private readonly host: WebHost) {
    host.connect(this.reply);
  }
}

/** The files the user dropped, by clip id: each clip's decoder reads its own Blob. */
export class WebClipFiles {
  private readonly files = new Map<string, Blob>();

  add(clipId: string, file: Blob): void {
    this.files.set(clipId, file);
  }

  remove(clipId: string): void {
    this.files.delete(clipId);
  }

  fileOf(clipId: string): Blob {
    const file = this.files.get(clipId);
    if (!file) throw new Error(`no file for clip ${clipId}`);
    return file;
  }
}

export interface WebBootOptions {
  readonly globals: PageGlobals;
  readonly host: WebHost;
  readonly files: WebClipFiles;
  readonly storage?: Storage | null;
  readonly onReady?: () => void;
}

/** The composition root of the web app: WebPagePlatform and BlobEngineHost instead of the VS Code webview's. */
export function webBootEnv(options: WebBootOptions): BootEnv {
  const { VpeSession, VpePlatform } = options.globals;
  const engineHostFactory: EngineHostFactory = (clip) =>
    new VpePlatform.BlobEngineHost(options.files.fileOf(clip.id), (report) => {
      // Reported from inside the decoder's own handler: replacing its tile there would dispose it mid-call.
      queueMicrotask(() => options.host.onEngineReport(clip.id, report));
    });
  return {
    channel: new WebHostChannel(options.host),
    widgets: options.globals.VpeUnified.browserWidgets(),
    platformFactory: (ctx) =>
      new VpeSession.WebPagePlatform({
        timers: ctx.timers,
        win: ctx.win,
        doc: ctx.doc,
        storage: options.storage,
        goto: ctx.cfg.goto,
        onReady: options.onReady,
      }),
    engineHostFactory,
  };
}

export function bootWebPage(options: WebBootOptions): UnifiedApp {
  return options.globals.VpeUnified.boot(webBootEnv(options));
}
