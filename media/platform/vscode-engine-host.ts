import type { ByteSource } from './byte-source';
import type { EngineHost, EngineReport } from './engine-host';
import type { HostThumbReply } from './host-thumbnails';
import type { TimerClock } from './timer';
import { VsCodeByteSource, type BlockReply, type WebviewChannel } from './vscode-byte-source';
import { VsCodeNativeDecoder, type NativeWireReply } from './vscode-native-decoder';

/** Host -> page messages for one decoder that its host object answers (media/player-unified.js routes them). */
export type VsCodeHostReply = BlockReply | HostThumbReply | NativeWireReply;

export interface VsCodeEngineHostOptions {
  /** The page's channel for this decoder (media/player-unified.js tags each message with the clip). */
  readonly channel: WebviewChannel;
  /** The webview's page id (src/unified-viewer.js) that block and thumbnail replies come back with. */
  readonly page: number | undefined;
  readonly clock?: TimerClock;
  /** Where a malformed native reply is reported (once per message type). */
  readonly log?: (line: string) => void;
}

/** The engine inside a VS Code webview: today's wire protocol to src/, unchanged (docs/adr/0008-engine-host-and-byte-source.md). */
export class VsCodeEngineHost implements EngineHost {
  readonly native: VsCodeNativeDecoder;
  private readonly channel: WebviewChannel;
  private readonly page: number | undefined;
  private readonly sources = new Set<VsCodeByteSource>();
  private disposed = false;

  constructor(o: VsCodeEngineHostOptions) {
    this.channel = o.channel;
    this.page = o.page;
    this.native = new VsCodeNativeDecoder(o.channel, o.page, o.clock, o.log);
  }

  openBytes(size: number): ByteSource {
    if (this.disposed) throw new Error('VsCodeEngineHost: openBytes after dispose');
    for (const old of this.sources) if (old.closed) this.sources.delete(old);
    const source = new VsCodeByteSource(this.channel, this.page, size);
    this.sources.add(source);
    return source;
  }

  report(report: EngineReport): void { if (!this.disposed) this.channel.postMessage(report); }

  /** A reply the page routed to this decoder; other message types are ignored. */
  receive(reply: VsCodeHostReply): void {
    if (this.disposed) return;
    switch (reply.type) {
      case 'block': for (const source of this.sources) if (source.deliver(reply)) return; break;
      case 'thumb': case 'nd': case 'ndv': case 'nda': case 'resize': this.native.receive(reply); break;
      default: break;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.native.dispose();
    for (const source of this.sources) source.dispose();
    this.sources.clear();
  }
}
