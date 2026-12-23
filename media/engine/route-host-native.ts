import { BackLeadPlanner, type BackLeadRequest } from './back-lead';
import {
  type DecodeRoute,
  PLAY_AHEAD_S,
  type RouteCost,
  type RouteEvent,
  type RouteMessage,
  type RouteSeek,
  type RouteTraits,
} from './decode-route';
import {
  type LinkFrame,
  type LinkWorker,
  NativeLink,
  type NativeDecoderPort,
  type NativeLinkOptions,
} from './native-link';
import type { YuvFrame } from './video-sink';

const DEFAULT_RATE = 48_000;

/** The picture as the host sends it; `source*`: the file's own size, which ffmpeg can scale down for the way here. */
export interface NativeVideo {
  readonly codec: string;
  readonly pixFmt?: string;
  readonly width: number;
  readonly height: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly depth?: number;
  readonly colorTrc?: number;
  readonly colorPrimaries?: number;
}

export interface NativeStreams<Video extends NativeVideo> {
  readonly video?: Video | null;
  readonly audio?: { readonly codec: string } | null;
}

/** How the shader reads the planes; `depth`: over 8 bits, samples come in 16-bit words. */
export interface NativeColour {
  readonly space?: number;
  readonly trc?: number;
  readonly prim?: number;
  readonly depth?: number;
}

export interface NativePicture {
  readonly t: number;
  readonly bytes: number;
  /** ffmpeg's own timestamp; without it, `t` is only a slot count (`nativeTimestamp`). */
  readonly srcT: number | undefined;
  readonly nativeTimestamp: boolean;
  readonly yuv: YuvFrame &
    NativeColour & {
      readonly data: Uint8Array;
      readonly fullRange: false;
      readonly recycle: boolean;
      readonly layout: readonly { readonly offset: number; readonly stride: number }[];
    };
}

/** Interleaved stereo f32; `n`: samples of each channel. */
export interface NativeSound {
  readonly gen: number;
  readonly t: number;
  readonly n: number;
  readonly rate?: number;
  readonly data: Uint8Array;
}

export type HostReply<Message> =
  | { readonly type: 'message'; readonly message: Message }
  | { readonly type: 'video'; readonly frame: LinkFrame }
  | { readonly type: 'audio'; readonly audio: NativeSound }
  | { readonly type: 'resize' };

export interface NativeEnd {
  readonly type: 'batch';
  readonly gen: number;
  readonly eof: true;
  readonly video: readonly never[];
  readonly audio: readonly never[];
}

export type NativeCommand =
  | { readonly type: 'config'; readonly video: 'soft' | 'none'; readonly audio: 'soft' | 'none' }
  | { readonly type: 'transport'; readonly failed: string };

export interface NativeRouteOptions<Batch, Message, Video extends NativeVideo> {
  readonly openStream: NativeLinkOptions['openStream'];
  readonly post: (command: NativeCommand) => void;
  readonly gen: () => number;
  /** A message of the host's decoder, as a decoder worker would send it. */
  readonly onMessage: (message: Message | NativeEnd) => void;
  /** The view changed its size: the host sends other pictures from now on. */
  readonly onResize: () => void;
  readonly deliver: (batch: Batch) => void;
  /** The host answered the read in flight. */
  readonly onAnswered: () => void;
  readonly onPicture: (picture: NativePicture) => void;
  /** False for sound the player reads again from elsewhere. */
  readonly takesSound: (sound: NativeSound) => boolean;
  readonly onSound: (t: number, sampleRate: number, planes: Float32Array[]) => void;
  /** The YUV matrix: the source's tag, else by the source's size (ffmpeg can scale an untagged picture down). */
  readonly matrix: (video: Video) => number;
  /** Makes the renderer ready for pictures of this size. */
  readonly prepare: (width: number, height: number) => void;
  /** What a paused step back would start from; `eligible`: it may ask for pictures before its target. */
  readonly steps: () => Omit<BackLeadRequest, 'target'>;
  readonly wake: () => void;
  readonly log: (message: string) => void;
}

const NATIVE: RouteTraits = Object.freeze({
  rendition: 'native',
  sound: 'native',
  hosted: true,
  resamples: true,
  rebuffers: false,
  playAheadS: PLAY_AHEAD_S,
  pausedAheadS: undefined,
  coversTime: true,
  sizeVaries: false,
  viewTellsPlaying: false,
  report: Object.freeze({ native: true }),
});

/** Native ffmpeg in the extension host: raw pictures over the direct stream or by message, raw sound by message. */
export class NativeRoute<Batch, Message, Video extends NativeVideo> implements DecodeRoute<Batch> {
  readonly traits = NATIVE;
  readonly link: NativeLink;
  /** Undefined before the host named its streams. */
  colour: NativeColour | undefined;
  private readonly backLeads = new BackLeadPlanner();

  constructor(private readonly options: NativeRouteOptions<Batch, Message, Video>) {
    const { log, onMessage, openStream, post } = options;
    this.link = new NativeLink({
      openStream,
      onFrame: (frame, owned) => this.onVideo(frame, owned),
      onEnd: (gen) => onMessage({ type: 'batch', gen, eof: true, video: [], audio: [] }),
      onFailed: (failed) => post({ type: 'transport', failed }),
      log,
    });
  }

  /** The host's decoder in place of a worker. A remote stream's messages come through it too. */
  connect(native: NativeDecoderPort<HostReply<Message>>): LinkWorker {
    return this.link.connect(native, (reply) => this.onReply(reply));
  }

  /** The streams the host decodes: it sends pictures once it has the answer. */
  adopt({ video, audio }: NativeStreams<Video>): void {
    this.colour = video
      ? {
          space: this.options.matrix(video),
          trc: video.colorTrc,
          prim: video.colorPrimaries,
          ...(video.depth !== undefined && video.depth > 8 ? { depth: video.depth } : {}),
        }
      : {};
    this.options.post({ type: 'config', video: video ? 'soft' : 'none', audio: audio ? 'soft' : 'none' });
    if (video && video.width > 0 && video.height > 0) this.options.prepare(video.width, video.height);
  }

  /** What the player says about the picture as it arrives; `hdr` names its HDR treatment, if any. */
  describe(
    { video: v, audio: a }: NativeStreams<Video>,
    hdr: string,
  ): { readonly label: string; readonly lossy: boolean } {
    const picture = v ? `${v.codec} ${v.pixFmt}` : 'no video';
    const shown = v && v.height !== v.sourceHeight ? ` · shown at ${v.width}×${v.height}` : '';
    const scaled = !!v && (v.height !== v.sourceHeight || v.width !== v.sourceWidth);
    return {
      label: `${picture}${a ? ` + ${a.codec}` : ''}${hdr} · decoded by native ffmpeg${shown}`,
      lossy: scaled || (!!v && !/^(yuv420p|yuvj420p|nv12)$/.test(v.pixFmt || '')),
    };
  }

  receive(message: RouteMessage<Batch>): void {
    if (message.type === 'batch') this.options.deliver(message);
    else if (message.type === 'link') this.link.open(message);
    else if (message.type === 'transport') this.link.close();
  }

  seek({ t, playing, recover }: RouteSeek): object {
    if (playing || recover) {
      this.backLeads.reset();
      return {};
    }
    const back = this.backLeads.plan({ ...this.options.steps(), target: t });
    return back ? { back } : {};
  }

  seeked(): void {}

  cost(): RouteCost {
    return 'restart';
  }

  /** Steps back count as a run only while nothing else moved the picture. */
  notify(event: RouteEvent): void {
    if (event === 'play' || event === 'scrub') this.backLeads.reset();
  }

  tick(): void {}

  dispose(): void {
    this.link.dispose();
  }

  private onReply(reply: HostReply<Message>): void {
    switch (reply.type) {
      case 'message':
        this.options.onMessage(reply.message);
        break;
      case 'video':
        this.onVideo(reply.frame, false);
        break;
      case 'audio':
        this.onSound(reply.audio);
        break;
      case 'resize':
        this.options.onResize();
        break;
    }
  }

  private onVideo({ gen, t, src, w, h, ys, data }: LinkFrame, recycle: boolean): void {
    const { options } = this;
    options.wake();
    this.link.count(data.byteLength);
    if (gen !== options.gen()) return;
    options.onAnswered();
    const sampleBytes = (this.colour?.depth ?? 8) > 8 ? 2 : 1;
    const half = (w / 2) * sampleBytes;
    const layout = [
      { offset: 0, stride: w * sampleBytes },
      { offset: ys, stride: half },
      { offset: ys + ys / 4, stride: half },
    ];
    const srcT = src !== null && Number.isFinite(src) ? src : undefined;
    options.onPicture({
      t,
      bytes: data.byteLength,
      srcT,
      nativeTimestamp: srcT === undefined,
      yuv: { width: w, height: h, data, fullRange: false, recycle, layout, ...this.colour },
    });
  }

  private onSound(sound: NativeSound): void {
    const { options } = this;
    if (sound.gen !== options.gen()) return;
    options.onAnswered();
    if (!options.takesSound(sound)) return;
    const { data, n } = sound;
    const raw = data.byteOffset % 4 ? data.slice() : data;
    const samples = new Float32Array(raw.buffer, raw.byteOffset, n * 2);
    const left = new Float32Array(n);
    const right = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      left[i] = samples[i * 2] ?? 0;
      right[i] = samples[i * 2 + 1] ?? 0;
    }
    options.onSound(sound.t, sound.rate || DEFAULT_RATE, [left, right]);
  }
}
