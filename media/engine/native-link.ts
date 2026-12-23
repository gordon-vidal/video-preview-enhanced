import type { FrameRecordHead, FrameStreamHandle, FrameStreamOptions } from './frame-stream';

/** Record kinds of the frame stream (src/frameserver.js). */
const FRAME = 1;
const END = 2;

/** The host's native ffmpeg decoder: commands go out, replies come back until the listener is taken off. */
export interface NativeDecoderPort<Reply> {
  onReply(listener: (reply: Reply) => void): () => void;
  post(command: LinkCommand): void;
}

export interface LinkCommand {
  readonly type: string;
  /** Of a 'recycle' command: frame buffers the page is done with. */
  readonly bufs?: readonly ArrayBuffer[];
}

/** What the player posts to in place of a decoder worker. */
export interface LinkWorker {
  postMessage(command: LinkCommand): void;
  terminate(): void;
}

export type LinkFrame = Pick<FrameRecordHead, 'gen' | 't' | 'src' | 'w' | 'h' | 'ys'> & { readonly data: Uint8Array };

/** Where the host serves the direct stream. */
export type FrameLink = Pick<FrameStreamOptions, 'mode' | 'url'>;

export interface LinkStats {
  n: number;
  bytes: number;
}

export interface NativeLinkOptions {
  readonly openStream: (options: FrameStreamOptions) => FrameStreamHandle;
  /** owned: the buffer goes back to the stream with a 'recycle' command. */
  readonly onFrame: (frame: LinkFrame, owned: boolean) => void;
  readonly onEnd: (gen: number) => void;
  /** The stream broke or did not open: the host has to send frames by message. */
  readonly onFailed: (reason: string) => void;
  readonly log: (message: string) => void;
}

/** The page's end of the native ffmpeg decoder: its replies, and the direct stream its frames take past the host. */
export class NativeLink {
  /** Frames received since the debug probe last reset it, by stream or by message; null before the first. */
  stats: LinkStats | null = null;
  private stream: FrameStreamHandle | null = null;
  private unlisten: (() => void) | null = null;

  constructor(private readonly options: NativeLinkOptions) {}

  /** The open frame stream; null while frames come by message. */
  get current(): FrameStreamHandle | null {
    return this.stream;
  }

  connect<Reply>(native: NativeDecoderPort<Reply>, onReply: (reply: Reply) => void): LinkWorker {
    this.unlisten?.();
    this.unlisten = native.onReply(onReply);
    return {
      postMessage: (command) => {
        // Frame buffers are reused by the stream here on the page; the host never gets them.
        if (command.type === 'recycle') for (const buf of command.bufs ?? []) this.stream?.recycle(buf);
        else native.post(command);
      },
      terminate: () => this.close(),
    };
  }

  count(bytes: number): void {
    this.stats ??= { n: 0, bytes: 0 };
    this.stats.n++;
    this.stats.bytes += bytes;
  }

  /** Replaces the open stream; whatever the old one still delivers is dropped. */
  open({ mode, url }: FrameLink): void {
    this.close();
    const { openStream, onFrame, onEnd, log } = this.options;
    try {
      const stream = openStream({
        mode,
        url,
        onOpen: () => {
          if (this.stream === stream) log(`engine: native frames over ${mode}`);
        },
        onRecord: ({ kind, gen, t, src, w, h, ys }, data, owned) => {
          if (this.stream !== stream) return;
          if (kind === FRAME) onFrame({ gen, t, src, w, h, ys, data }, owned);
          else if (kind === END) onEnd(gen);
        },
        onClose: (error) => {
          if (this.stream !== stream) return;
          this.close();
          this.failed(error);
        },
      });
      this.stream = stream;
    } catch (error) {
      this.failed(error);
    }
  }

  close(): void {
    const { stream } = this;
    this.stream = null;
    stream?.close();
  }

  dispose(): void {
    this.close();
    this.unlisten?.();
    this.unlisten = null;
  }

  private failed(error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.options.log(`engine: frame stream failed (${reason}); frames by message`);
    this.options.onFailed(reason);
  }
}
