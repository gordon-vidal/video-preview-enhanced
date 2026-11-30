import type {
  HostThumb, HostThumbAsk, NativeAudioChunk, NativeCommand, NativeDecoderHost, NativeMessage, NativeReply,
  NativeVideoFrame,
} from './engine-host';
import { HostThumbnailClient, type HostThumbReply } from './host-thumbnails';
import type { TimerClock } from './timer';
import type { WebviewChannel } from './vscode-byte-source';

/**
 * Host -> page, for this clip: `nd {m}` a decoder message (src/unified-session.js postNativeReply), `ndv` one frame
 * and `nda` sound (src/native.js), `resize` the frames' new size (src/unified-viewer.js). Untrusted until parsed.
 */
export interface NativeWireReply {
  readonly type: 'nd' | 'ndv' | 'nda' | 'resize';
  readonly [field: string]: unknown;
}

const isNum = (x: unknown): x is number => typeof x === 'number';
// Not instanceof: the bytes may come from another realm (a test's vm context).
const isBytes = (x: unknown): x is Uint8Array => Object.prototype.toString.call(x) === '[object Uint8Array]';

/** null: nothing the engine could use (before the seam it threw in the engine). */
export function parseNativeReply(m: NativeWireReply): NativeReply | null {
  switch (m.type) {
    case 'nd': {
      const message: unknown = m['m'];
      if (!message || typeof message !== 'object' || typeof (message as { type?: unknown }).type !== 'string') return null;
      return { type: 'message', message: message as NativeMessage };
    }
    case 'ndv': {
      const { gen, t, src, w, h, ys, data } = m;
      if (!isNum(gen) || !isNum(t) || !isNum(w) || !isNum(h) || !isNum(ys) || !isBytes(data)) return null;
      const frame: NativeVideoFrame = { gen, t, ...(isNum(src) ? { src } : {}), w, h, ys, data };
      return { type: 'video', frame };
    }
    case 'nda': {
      const { gen, t, rate, n, data } = m;
      if (!isNum(gen) || !isNum(t) || !isNum(n) || !isBytes(data)) return null;
      const audio: NativeAudioChunk = { gen, t, ...(isNum(rate) ? { rate } : {}), n, data };
      return { type: 'audio', audio };
    }
    case 'resize': return { type: 'resize' };
    default: return null;
  }
}

/** Native ffmpeg or Live transcode in the VS Code host: `nd` commands out, typed replies to the engine. */
export class VsCodeNativeDecoder implements NativeDecoderHost {
  private readonly thumbs: HostThumbnailClient;
  private readonly listeners = new Set<(reply: NativeReply) => void>();
  private disposed = false;
  private readonly logged = new Set<string>();

  constructor(
    private readonly channel: WebviewChannel,
    page: number | undefined,
    clock?: TimerClock,
    private readonly log: (line: string) => void = () => {},
  ) {
    this.thumbs = new HostThumbnailClient(channel, page, clock);
  }

  post(command: NativeCommand): void { if (!this.disposed) this.channel.postMessage({ type: 'nd', m: command }); }

  onReply(listener: (reply: NativeReply) => void): () => void {
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  thumbnail(ask: HostThumbAsk, signal: AbortSignal): Promise<HostThumb | null> {
    return this.disposed ? Promise.resolve(null) : this.thumbs.request(ask, signal);
  }

  receive(m: NativeWireReply | HostThumbReply): void {
    if (this.disposed) return;
    if (m.type === 'thumb') { this.thumbs.receive(m); return; }
    const reply = parseNativeReply(m);
    if (!reply) {
      // Once per type: a changed sender in src/ would otherwise freeze the picture with nothing in the log.
      if (!this.logged.has(m.type)) { this.logged.add(m.type); this.log(`native reply dropped: malformed '${m.type}'`); }
      return;
    }
    for (const listener of [...this.listeners]) listener(reply);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.thumbs.dispose();
  }
}
