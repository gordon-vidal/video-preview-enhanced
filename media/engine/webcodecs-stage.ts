import type { DecoderToken, EpochTracker } from './epoch';
import type { FrameLike } from './types';

/** After this many errors the clip's picture goes to the built-in decoder. */
const MAX_VIDEO_ERRORS = 3;
const SAME_PICTURE_S = 5e-4;
/** The speed sound comes out at is measured over this long; sound late for LAG_MS is given up. */
const OUT_WINDOW_MS = 500;
const LAG_MS = 400;

/** What a decode of either kind goes through. */
interface CodecPort<Config> {
  readonly state: string;
  readonly decodeQueueSize: number;
  ondequeue: (() => void) | null;
  /** null: no config was chosen; WebCodecs throws. */
  configure(config: Config | null): void;
  decode(chunk: object): void;
  flush(): Promise<void>;
  close(): void;
}

interface CodecClass<Config, Output> {
  new (callbacks: {
    readonly output: (data: Output) => void;
    readonly error: (error: Error) => void;
  }): CodecPort<Config>;
  isConfigSupported(config: Config): Promise<{ readonly supported?: boolean }>;
}

type ChunkClass = new (init: {
  readonly type: 'key' | 'delta';
  readonly timestamp: number;
  readonly data: Uint8Array;
}) => object;

export interface StageVideoConfig {
  readonly codec: string;
  readonly codedWidth?: number;
  readonly codedHeight?: number;
  readonly description?: Uint8Array;
}

export interface StageAudioConfig {
  readonly codec: string;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly description?: Uint8Array;
}

/** The part of a WebCodecs `AudioData` the stage reads. */
export interface DecodedAudio {
  /** microseconds */
  readonly timestamp: number;
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly numberOfFrames: number;
  copyTo(destination: Float32Array, options: { readonly planeIndex: number; readonly format: 'f32-planar' }): void;
  close(): void;
}

/** The WebCodecs globals, read on every use; a browser can lack any of them. */
export interface WebCodecsGlobals {
  readonly VideoDecoder?: CodecClass<StageVideoConfig, FrameLike>;
  readonly AudioDecoder?: CodecClass<StageAudioConfig, DecodedAudio>;
  readonly EncodedVideoChunk?: ChunkClass;
  readonly EncodedAudioChunk?: ChunkClass;
}

export interface VideoPacket {
  /** null: the stream has no presentation times; pictures are counted from the first packet's `dts`. */
  readonly t: number | null;
  readonly dts?: number;
  readonly key?: boolean;
  /** false: an open-GOP keyframe, which WebCodecs cannot start at. */
  readonly idr?: boolean;
  /** Decoded for the pictures after it, not shown. */
  readonly discard?: boolean;
  readonly data: Uint8Array;
}

export interface AudioPacket {
  readonly t: number | null;
  readonly data: Uint8Array;
}

export interface AudioTrack {
  readonly codec: string;
  readonly sampleRate: number;
  readonly channels: number;
  readonly extradata?: Uint8Array;
}

export interface AudioChoice {
  readonly mode: 'webcodecs' | 'soft';
  readonly conf: StageAudioConfig | null;
}

/** Whether WebCodecs decodes the picture, for the statistics panel. */
export interface WebCodecsInfo {
  readonly codec?: string;
  readonly skipped?: string;
  readonly failed?: string;
}

/** The player's sound while it plays. */
export interface SoundClock {
  readonly now: number;
  /** Where the decoded sound ends. */
  readonly end: number | undefined;
  readonly rate: number;
}

export interface WebCodecsStageOptions {
  readonly codecs: WebCodecsGlobals;
  readonly epochs: Pick<EpochTracker, 'nextDecoder' | 'decoderLive'>;
  /** Takes ownership of `vf`. */
  readonly onPicture: (t: number, vf: FrameLike) => void;
  readonly onSound: (t: number, sampleRate: number, planes: Float32Array[]) => void;
  /** The time of each packet on its way to the decoder, once; null when it has none. */
  readonly onPacketTime: (t: number | null) => void;
  /** The time of the picture `count` after `from`, at the clip's rate. */
  readonly countedTime: (from: number, count: number) => number;
  /** A new decoder can resume past pictures the one before never gave out. */
  readonly onVideoOpened: () => void;
  /**
   * The decoder failed with every packet it had and a new one is open. Asks for the packets from `from` again and says
   * how far they had been read; null when they cannot be asked for (always for a null `from`: no time is known).
   */
  readonly onVideoRestarted: (from: number | null) => { readonly readTo: number | undefined } | null;
  /** The decoder keeps failing: the stage has none any more. */
  readonly onVideoToSoft: () => void;
  readonly onAudioToSoft: () => Promise<void>;
  /** The sound track's codec, as the container names it. */
  readonly audioCodec: () => string;
  /** Codecs that failed earlier in this window ('audio-<codec>'). */
  readonly hasFailed: (codec: string) => boolean;
  readonly onCodecFailed: (codec: string, reason: string) => void;
  readonly now: () => number;
  /** Something came out or room came free: the page may rest until then. */
  readonly wake: () => void;
  readonly log: (message: string) => void;
}

const microseconds = (t: number): number => Math.round(t * 1e6);

/** The time a decoded picture carries for a packet at `t`: WebCodecs timestamps are whole microseconds. */
export const decodedTime = (t: number): number => microseconds(t) / 1e6;

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function shut(decoder: { close(): void } | null): void {
  try {
    decoder?.close();
  } catch {
    /* closed by its own error */
  }
}

function planesOf(audio: DecodedAudio): Float32Array[] {
  return Array.from({ length: audio.numberOfChannels }, (_, planeIndex) => {
    const plane = new Float32Array(audio.numberOfFrames);
    audio.copyTo(plane, { planeIndex, format: 'f32-planar' });
    return plane;
  });
}

/**
 * The browser's decoders (WebCodecs) behind a player, for packets from the page's own demuxer and from a remote host
 * alike: which configs they take, the two live decoders, what they were given, and when to give up on them.
 */
export class WebCodecsStage {
  private videoDecoder: CodecPort<StageVideoConfig> | null = null;
  private audioDecoder: CodecPort<StageAudioConfig> | null = null;
  private chosenVideo: StageVideoConfig | null = null;
  private chosenAudio: StageAudioConfig | null = null;
  private choice: WebCodecsInfo | null = null;
  private disposed = false;

  private videoErrors = 0;
  /** WebCodecs starts at an IDR after configure and flush. */
  private needKey = false;
  /** After a restart: only a keyframe after this time brings anything new. */
  private keyAfter: number | undefined;
  /** Packets up to here are read a second time. */
  private rereadTo: number | undefined;
  private lastOutT: number | undefined;
  private lastKeyT: number | undefined;
  private counted = false;
  private countFrom: number | undefined;
  private outputs = 0;

  private submittedT: number | undefined;
  private lagSince: number | null = null;
  private outWindow: { readonly rate: number; readonly samples: (readonly [ms: number, end: number])[] } | null = null;
  private audioGivenUp = false;

  constructor(private readonly options: WebCodecsStageOptions) {}

  get video(): CodecPort<StageVideoConfig> | null {
    return this.videoDecoder;
  }

  /** null: WebCodecs does not decode the picture. */
  get videoConfig(): StageVideoConfig | null {
    return this.chosenVideo;
  }

  get info(): WebCodecsInfo | null {
    return this.choice;
  }

  get videoReady(): boolean {
    return this.videoDecoder?.state === 'configured';
  }

  /** Packets the video decoder has not started on. */
  get videoQueue(): number {
    return this.videoDecoder?.decodeQueueSize ?? 0;
  }

  /** Whether WebCodecs decodes a picture of this `config`. `skipped`: why it must not. */
  async supportsVideo(config: StageVideoConfig, skipped: string | null = null): Promise<boolean> {
    const { codec } = config;
    this.choice = { codec, ...(skipped ? { skipped } : {}) };
    const { VideoDecoder } = this.options.codecs;
    if (skipped || !VideoDecoder) return false;
    try {
      if ((await VideoDecoder.isConfigSupported(config)).supported) return true;
      this.choice = { codec, skipped: 'not supported here' };
    } catch (error) {
      this.options.log(`VideoDecoder check failed: ${error}`);
    }
    return false;
  }

  /** How to decode `track` (`codec`: its WebCodecs name); useAudio() applies it once the packets are that track's. */
  async chooseAudio(track: AudioTrack, codec: string): Promise<AudioChoice> {
    const { codecs, hasFailed, log } = this.options;
    const { AudioDecoder } = codecs;
    const failed = hasFailed(`audio-${track.codec}`);
    if (failed) log(`WebCodecs not used for ${track.codec} sound: it failed earlier in this session`);
    if (!failed && AudioDecoder) {
      const description = track.codec === 'mp3' ? undefined : track.extradata;
      const conf = {
        codec,
        sampleRate: track.sampleRate,
        numberOfChannels: track.channels,
        ...(description ? { description } : {}),
      };
      try {
        if ((await AudioDecoder.isConfigSupported(conf)).supported) return { mode: 'webcodecs', conf };
      } catch (error) {
        log(`AudioDecoder check failed: ${error}`);
      }
    }
    return { mode: 'soft', conf: null };
  }

  useVideo(config: StageVideoConfig): void {
    this.chosenVideo = config;
  }

  useAudio(config: StageAudioConfig | null): void {
    this.chosenAudio = config;
  }

  openVideo(): void {
    this.lastOutT = this.lastKeyT = this.keyAfter = this.rereadTo = undefined;
    this.createVideo();
  }

  openAudio(): void {
    if (this.disposed) return;
    const { codecs, epochs, wake } = this.options;
    if (!codecs.AudioDecoder) throw new Error('AudioDecoder is not available');
    const token = epochs.nextDecoder('audio');
    this.submittedT = undefined;
    this.lagSince = null;
    this.audioDecoder = new codecs.AudioDecoder({
      output: (audio) => this.takeSound(token, audio),
      error: (error) => {
        if (epochs.decoderLive(token))
          void this.audioToSoft(`AudioDecoder error: ${error.message}`, error.name === 'NotSupportedError');
      },
    });
    this.audioDecoder.ondequeue = () => wake();
    this.audioDecoder.configure(this.chosenAudio);
  }

  /** New decoders in place of the open ones, whose packets and outputs are dropped. */
  reopen(): void {
    if (this.videoDecoder) {
      shut(this.videoDecoder);
      this.openVideo();
    }
    this.reopenAudio();
  }

  reopenAudio(): void {
    if (!this.audioDecoder) return;
    shut(this.audioDecoder);
    this.openAudio();
  }

  /** reopen() for packets from another place: pictures without times are counted from there. */
  restart(): void {
    this.outputs = 0;
    this.countFrom = undefined;
    this.reopen();
  }

  closeAudio(): void {
    shut(this.audioDecoder);
    this.audioDecoder = null;
  }

  /** The built-in decoder takes over the picture. */
  giveUpVideo(failed: string): void {
    this.choice = { ...this.choice, failed };
    shut(this.videoDecoder);
    this.videoDecoder = null;
  }

  /** 'open-gop': the stream offers no keyframe to start at; nothing was decoded. */
  decodeVideo(packet: VideoPacket): 'open-gop' | undefined {
    const { videoDecoder } = this;
    if (videoDecoder?.state !== 'configured') return undefined;
    if (this.needKey) {
      const entry = this.entryAt(packet);
      if (entry !== 'start') return entry;
      this.lastKeyT = packet.t ?? undefined;
      this.needKey = false;
    }
    const { t, key, discard, data } = packet;
    const dts = packet.dts !== undefined && Number.isFinite(packet.dts) ? packet.dts : null;
    if (t === null) {
      this.counted = true;
      this.countFrom ??= dts ?? 0;
    }
    if (this.rereadTo === undefined || (t ?? 0) > this.rereadTo) this.options.onPacketTime(t ?? dts);
    try {
      // Discard rides on the timestamp's low bit: edits can give a visible and a decode-only packet one time.
      const timestamp = microseconds(t ?? dts ?? 0) * 2 + (discard ? 1 : 0);
      videoDecoder.decode(this.chunk('EncodedVideoChunk', key ? 'key' : 'delta', timestamp, data));
    } catch (error) {
      this.options.log(`decode: ${reasonOf(error)}`);
    }
    return undefined;
  }

  decodeAudio({ t, data }: AudioPacket): void {
    if (this.audioDecoder?.state !== 'configured' || t === null) return;
    try {
      this.audioDecoder.decode(this.chunk('EncodedAudioChunk', 'key', Math.round(t * 1e6), data));
      this.submittedT = Math.max(this.submittedT ?? -Infinity, t);
    } catch (error) {
      this.options.log(`audio decode: ${reasonOf(error)}`);
    }
  }

  /** Has both decoders give out everything they hold. */
  flush(): Promise<void>[] {
    return [this.videoDecoder, this.audioDecoder].flatMap((d) => (d?.state === 'configured' ? [d.flush()] : []));
  }

  flushVideo(): void {
    if (this.videoReady) this.videoDecoder?.flush().catch(() => {});
  }

  /** Seconds of sound past `from` that the decoder was given and may still hold. */
  audioBacklog(from: number): number {
    return this.submittedT === undefined ? 0 : this.submittedT - from;
  }

  /** Edge's AAC decoder releases sound at about real time, so 2x starved for seconds. null: nothing to measure now. */
  checkAudioLag(clock: SoundClock | null): void {
    if (!clock || !this.audioDecoder || this.audioGivenUp || this.submittedT === undefined) {
      this.lagSince = null;
      this.outWindow = null;
      return;
    }
    const { now, rate } = clock;
    const end = clock.end ?? now;
    const ms = this.options.now();
    const outRate = this.measureOutput(ms, end, rate);
    const backlog = this.audioBacklog(Math.max(end, now));
    const slow = rate > 1 && outRate !== null && outRate < 0.85 * rate;
    const dry = end - now < 0.3 * Math.max(1, rate);
    if (backlog <= 1 || !(slow || dry)) {
      this.lagSince = null;
      return;
    }
    this.lagSince ??= ms;
    if (ms - this.lagSince < LAG_MS) return;
    void this.audioToSoft(
      `WebCodecs ${this.options.audioCodec()} sound lags at ${rate}x (out at ${outRate === null ? '?' : outRate.toFixed(2)}x, ` +
        `${backlog.toFixed(1)} s in the decoder, ${this.audioDecoder.decodeQueueSize} chunks queued)`,
    );
  }

  /** Hands the sound to the built-in decoder, once. `codecFailed`: no later clip in this window tries this codec. */
  audioToSoft(why: string, codecFailed = true): Promise<void> | undefined {
    if (this.audioGivenUp || this.disposed) return undefined;
    this.audioGivenUp = true;
    const { audioCodec, onCodecFailed, onAudioToSoft, log } = this.options;
    if (codecFailed) onCodecFailed(`audio-${audioCodec()}`, why);
    log(`${why}; the built-in decoder takes over the sound`);
    return onAudioToSoft();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const decoder of [this.videoDecoder, this.audioDecoder]) if (decoder?.state !== 'closed') shut(decoder);
  }

  /** Whether a new decoder can start at `packet`; undefined: not yet. */
  private entryAt({ t, key, idr }: VideoPacket): 'start' | 'open-gop' | undefined {
    if (this.keyAfter !== undefined && t !== null && !(t > this.keyAfter + SAME_PICTURE_S)) return undefined;
    if (!key) return undefined;
    // Open-GOP I-frames are no entry after configure or flush, and IDRs can be minutes apart.
    return idr === false ? 'open-gop' : 'start';
  }

  private createVideo(): void {
    if (this.disposed) return;
    const { codecs, epochs, onVideoOpened, wake } = this.options;
    if (!codecs.VideoDecoder) throw new Error('VideoDecoder is not available');
    const token = epochs.nextDecoder('video');
    this.videoDecoder = new codecs.VideoDecoder({
      output: (vf) => this.takePicture(token, vf),
      error: (error) => this.videoFailed(token, error),
    });
    // decodeQueueSize falling can let the player read on: wake a resting page.
    this.videoDecoder.ondequeue = () => wake();
    this.videoDecoder.configure(this.chosenVideo);
    this.needKey = true;
    onVideoOpened();
  }

  private takePicture(token: DecoderToken, vf: FrameLike): void {
    const { epochs, countedTime, onPicture, wake } = this.options;
    wake();
    if (!epochs.decoderLive(token) || vf.timestamp % 2 !== 0) {
      vf.close();
      return;
    }
    const t = this.counted ? countedTime(this.countFrom ?? 0, this.outputs) : vf.timestamp / 2e6;
    this.outputs++;
    this.lastOutT = Math.max(this.lastOutT ?? t, t);
    onPicture(t, vf);
  }

  private takeSound(token: DecoderToken, audio: DecodedAudio): void {
    const { epochs, onSound, wake } = this.options;
    wake();
    if (epochs.decoderLive(token)) onSound(audio.timestamp / 1e6, audio.sampleRate, planesOf(audio));
    audio.close();
  }

  private videoFailed(token: DecoderToken, error: Error): void {
    const { epochs, onVideoToSoft, log } = this.options;
    log(`VideoDecoder error: ${error.message}`);
    if (!epochs.decoderLive(token) || !this.videoDecoder) return;
    if (++this.videoErrors < MAX_VIDEO_ERRORS) {
      this.resumeVideo();
      return;
    }
    log('VideoDecoder keeps failing; decoding the picture in software');
    this.giveUpVideo(`${this.videoErrors} decode errors`);
    onVideoToSoft();
  }

  /** The failed decoder took all its queued packets (in a short file, to the end): reads again from the failure. */
  private resumeVideo(): void {
    const from = Math.max(this.lastOutT ?? -Infinity, this.lastKeyT ?? -Infinity);
    this.createVideo();
    const known = !this.counted && Number.isFinite(from);
    const again = this.options.onVideoRestarted(known ? from : null);
    if (!again) return;
    this.keyAfter = from;
    this.rereadTo = again.readTo;
  }

  /** How many times real time the sound came out at lately; null until measured long enough. */
  private measureOutput(ms: number, end: number, rate: number): number | null {
    if (this.outWindow?.rate !== rate) this.outWindow = { rate, samples: [] };
    const { samples } = this.outWindow;
    samples.push([ms, end]);
    while (samples.length > 2 && ms - (samples[1]?.[0] ?? ms) >= OUT_WINDOW_MS) samples.shift();
    const [firstMs, firstEnd] = samples[0] ?? [ms, end];
    return ms - firstMs >= OUT_WINDOW_MS ? (end - firstEnd) / ((ms - firstMs) / 1000) : null;
  }

  private chunk(
    kind: 'EncodedVideoChunk' | 'EncodedAudioChunk',
    type: 'key' | 'delta',
    timestamp: number,
    data: Uint8Array,
  ): object {
    const Chunk = this.options.codecs[kind];
    if (!Chunk) throw new Error(`${kind} is not available`);
    return new Chunk({ type, timestamp, data });
  }
}
