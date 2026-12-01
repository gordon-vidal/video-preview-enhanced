import type { ByteSource } from './byte-source';
import type { EngineHost, EngineReport } from './engine-host';
import type { HostThumbReply } from './host-thumbnails';
import { releaseAll } from './release';
import type { TimerClock } from './timer';
import { VsCodeByteSource, type BlockReply, type WebviewChannel } from './vscode-byte-source';
import { VsCodeNativeDecoder, type NativeWireReply } from './vscode-native-decoder';

export type VsCodeHostReply = BlockReply | HostThumbReply | NativeWireReply;

export interface VsCodeEngineHostOptions {
  readonly channel: WebviewChannel;
  readonly page: number | undefined;
  readonly clock?: TimerClock;
  readonly log?: (line: string) => void;
}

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
    const sources = [...this.sources];
    this.sources.clear();
    releaseAll([() => this.native.dispose(), ...sources.map((source) => () => source.dispose())]);
  }
}
