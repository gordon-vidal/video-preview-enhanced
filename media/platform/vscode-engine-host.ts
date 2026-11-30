import type { ByteSource } from './byte-source';
import type { EngineHost, EngineReport, HostReply, NativeDecoderHost } from './engine-host';
import { HostThumbnailClient } from './host-thumbnails';
import type { TimerClock } from './timer';
import { VsCodeByteSource, type WebviewChannel } from './vscode-byte-source';

export interface VsCodeEngineHostOptions {
  /** The page's channel for this decoder (media/player-unified.js tags each message with the clip). */
  readonly channel: WebviewChannel;
  /** The webview's page id (src/unified-viewer.js) that block and thumbnail replies come back with. */
  readonly page: number | undefined;
  readonly clock?: TimerClock;
}

/** The engine inside a VS Code webview: today's wire protocol to src/, unchanged (docs/notes/engine-host-seam.md). */
export class VsCodeEngineHost implements EngineHost {
  readonly native: NativeDecoderHost;
  private readonly channel: WebviewChannel;
  private readonly page: number | undefined;
  private readonly thumbs: HostThumbnailClient;
  private readonly sources = new Set<VsCodeByteSource>();
  private disposed = false;

  constructor(o: VsCodeEngineHostOptions) {
    this.channel = o.channel;
    this.page = o.page;
    this.thumbs = new HostThumbnailClient(o.channel, o.page, o.clock);
    this.native = {
      post: (m) => { if (!this.disposed) this.channel.postMessage({ type: 'nd', m }); },
      thumbnail: (ask, signal) => (this.disposed ? Promise.resolve(null) : this.thumbs.request(ask, signal)),
    };
  }

  openBytes(size: number): ByteSource {
    if (this.disposed) throw new Error('VsCodeEngineHost: openBytes after dispose');
    for (const old of this.sources) if (old.closed) this.sources.delete(old);
    const source = new VsCodeByteSource(this.channel, this.page, size);
    this.sources.add(source);
    return source;
  }

  report(report: EngineReport): void { if (!this.disposed) this.channel.postMessage(report); }

  receive(reply: HostReply): void {
    if (this.disposed) return;
    if (reply.type === 'thumb') { this.thumbs.receive(reply); return; }
    for (const source of this.sources) if (source.deliver(reply)) return;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.thumbs.dispose();
    for (const source of this.sources) source.dispose();
    this.sources.clear();
  }
}
