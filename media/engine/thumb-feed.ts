import type { AbortSignalLike } from './frame-stream';

/** First guess of the decode cost: measured 1.6e-6 (1080p H.264) to 3.3e-6 (4K HEVC) ms/px in WebAssembly. */
const WASM_MS_PER_PX = 3.5e-6;
/** Measured: ~1 ns/source pixel for native ffmpeg (cheap flags); it decodes the source, not the sent size. */
const NATIVE_MS_PER_PX = 1e-6;
const UNKNOWN_PX = 2e6;
/** A preview may take the decoder only with this much video decoded ahead. */
const SPARE_AHEAD_S = 0.5;

export type ThumbMode = 'key' | 'near' | 'exact' | 'run' | 'sweep';

/** What the host's native ffmpeg is asked for: seconds from the clip's first picture. */
export interface NativeThumbAsk {
  readonly t: number;
  readonly w: number;
  readonly h: number;
  readonly mode: ThumbMode;
  readonly pass: boolean;
  readonly to?: number | undefined;
  readonly step?: number | undefined;
  readonly gpu?: boolean;
}

interface NativePicture {
  readonly rel: number | undefined;
  readonly data: unknown;
}

export interface NativeThumb extends NativePicture {
  readonly next?: NativePicture | undefined;
  readonly more?: readonly NativePicture[] | undefined;
}

export type NativeThumbs = (ask: NativeThumbAsk, signal: AbortSignalLike) => Promise<NativeThumb | null>;

/** media/thumbs.js asks in absolute seconds. */
export type ThumbRequestArgs = [
  t: number,
  w: number,
  h: number,
  signal: AbortSignalLike,
  mode: ThumbMode,
  options?: { readonly pass?: boolean; readonly to?: number; readonly step?: number; readonly gpu?: boolean },
];

interface TimedPicture {
  readonly kt: number | undefined;
  readonly data: unknown;
}

export interface TimedThumb extends Omit<NativeThumb, 'next' | 'more'> {
  readonly kt: number | undefined;
  readonly next: TimedPicture | undefined;
  readonly more: readonly TimedPicture[] | undefined;
  readonly covered: boolean;
}

export interface ThumbServiceOptions {
  readonly workerSrcUrl: string;
  readonly libav: unknown;
  readonly size: number;
  readonly duration: number;
  readonly startT: number;
  readonly fps: number;
  readonly rotation: number;
  readonly remote: boolean;
  readonly log: (message: string) => void;
  readonly cap: number;
  readonly onRead: (pos: number, len: number) => void;
  readonly onIdle: () => void;
  readonly busy: () => boolean;
  readonly hidden: () => boolean;
  readonly passOn: () => boolean;
  readonly pass: { readonly delayMs?: number } | undefined;
  readonly playing: () => boolean;
  readonly hw: unknown;
  readonly hwOn: () => boolean;
  readonly frameMs: number;
  readonly request: ((...args: ThumbRequestArgs) => Promise<TimedThumb | null>) | undefined;
}

export interface Bitmap {
  close(): void;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/** media/thumbs.js ThumbService: the clip's previews, decoded lazily and kept. */
export interface ThumbServicePort {
  hover(rel: number, show: (picture: unknown) => void, scrub: boolean): void;
  leave(immediate: boolean): void;
  wants(t: number): boolean;
  offer(t: number, bitmap: Bitmap, rotation: number, ms: number): void;
  passArm(): void;
  post(message: unknown, transfer?: unknown): void;
  stats0(): unknown;
  dispose(): void;
}

export interface ThumbServiceClass {
  /** The largest preview. */
  readonly BOX: { readonly w: number; readonly h: number };
  new (options: ThumbServiceOptions): ThumbServicePort;
}

/** The open clip as far as it is known; its previews start once the first picture gave the start time. */
export interface ThumbClip {
  readonly video:
    | {
        readonly width?: number;
        readonly height?: number;
        readonly sourceWidth?: number;
        readonly sourceHeight?: number;
      }
    | null
    | undefined;
  /** How the picture is decoded: undefined before the decoder is set up. */
  readonly vmode: string | undefined;
  readonly startT: number | null;
  readonly duration: number | undefined;
  readonly size: number;
  readonly fps: number;
  /** The built-in decoder's blob URLs. */
  readonly libav: unknown;
  /** The WebCodecs configuration that plays the clip. */
  readonly vconf: unknown;
  readonly cap: number;
  readonly cfg: {
    readonly native?: boolean;
    /** The host makes the previews of a clip the page decodes itself (Remote-SSH with ffmpeg there). */
    readonly hostPreviews?: boolean;
    readonly net?: boolean;
    readonly remote?: boolean;
    readonly rotation?: number;
    readonly thumbPass?: boolean;
    readonly workerUrl?: string;
  };
}

export interface ThumbFeedOptions {
  readonly Service: ThumbServiceClass | null;
  readonly clip: () => ThumbClip;
  /** null: the host has no native ffmpeg. */
  readonly native: () => NativeThumbs | null;
  readonly onRead: (pos: number, len: number) => void;
  readonly onIdle: () => void;
  /** Not hidden and not disposed. */
  readonly active: () => boolean;
  readonly playing: () => boolean;
  /** Playback is late: previews and captures wait. */
  readonly behind: () => boolean;
  /** More pictures are still to be decoded. */
  readonly decoding: () => boolean;
  /** Seconds of video decoded ahead of the clock. */
  readonly ahead: () => number;
  /** Seconds of video read ahead of the clock, decoded or not. */
  readonly readAhead: () => number;
  /** The tile that sets the time (Compare): the only one that fills previews ahead of a hover. */
  readonly isClock: () => boolean;
  readonly gen: () => number;
  /** The canvas with the picture on screen. */
  readonly surface: () => Size | null | undefined;
  /** null where the page cannot copy a canvas. */
  readonly snapshot:
    | ((
        surface: Size,
        to: { readonly resizeWidth: number; readonly resizeHeight: number; readonly resizeQuality: 'low' },
      ) => Promise<Bitmap>)
    | null;
  readonly now: () => number;
  readonly log: (message: string) => void;
}

interface Hover {
  readonly rel: number;
  readonly show: (picture: unknown) => void;
  readonly scrub: boolean;
}

type ReadyClip = ThumbClip & {
  readonly video: NonNullable<ThumbClip['video']>;
  readonly startT: number;
  readonly duration: number;
};

const madeByHost = ({ native, hostPreviews }: ThumbClip['cfg']): boolean => !!(native || hostPreviews);

/** Clips from a URL have no previews (docs/urls.md). */
function canPreview(clip: ThumbClip): clip is ReadyClip {
  const { video, vmode, startT, duration = 0, libav, cfg } = clip;
  if (!video || vmode === undefined || vmode === 'none' || startT === null) return false;
  return duration > 0 && !cfg.net && (madeByHost(cfg) || !!libav);
}

function firstFrameMs({ video, cfg }: ReadyClip): number {
  const px = (video.sourceWidth || video.width || 0) * (video.sourceHeight || video.height || 0) || UNKNOWN_PX;
  return px * (madeByHost(cfg) ? NATIVE_MS_PER_PX : WASM_MS_PER_PX);
}

/** The player's seek-bar previews: makes the preview service once the clip can have one, and feeds it shown pictures. */
export class ThumbFeed {
  /** Debug switches (media/debug-probe.js). */
  captureOff = false;
  passOff = false;
  previewDecoderOff = false;
  private service: ThumbServicePort | null = null;
  /** The newest hover from before the first picture. */
  private waiting: Hover | null = null;
  private passArmed = false;
  private capturing = false;

  constructor(private readonly options: ThumbFeedOptions) {}

  /** The preview service, once one was needed. */
  get current(): ThumbServicePort | null {
    return this.service;
  }

  /** Shows the preview at `rel` seconds; false when there will be none. */
  hover(rel: number, show: (picture: unknown) => void, scrub = false): boolean {
    const { active, clip, gen } = this.options;
    if (!active()) return false;
    const service = this.open();
    if (!service) {
      const loading = clip().startT === null;
      if (loading) this.waiting = { rel, show, scrub };
      return loading;
    }
    const asked = gen();
    service.hover(
      rel,
      (picture) => {
        if (active() && gen() === asked) show(picture);
      },
      scrub,
    );
    return true;
  }

  leave(immediate = false): void {
    this.waiting = null;
    this.service?.leave(immediate);
  }

  /** The picture at `t` is on screen: it becomes a preview if its place on the seek bar has none. */
  capture(t: number): void {
    const { waiting, options } = this;
    if (waiting) {
      this.waiting = null;
      this.hover(waiting.rel, waiting.show, waiting.scrub);
    }
    if (!this.passArmed) this.armPass();
    const { Service, snapshot } = options;
    if (this.capturing || this.captureOff || !options.active() || !Service || !snapshot) return;
    const surface = options.surface();
    if (!surface || !(surface.width > 0 && surface.height > 0) || !options.isClock()) return;
    const service = this.open();
    if (!service?.wants(t) || options.behind()) return;
    const k = Math.min(Service.BOX.w / surface.width, Service.BOX.h / surface.height);
    const resizeWidth = Math.max(1, Math.round(surface.width * k));
    const resizeHeight = Math.max(1, Math.round(surface.height * k));
    const startedMs = options.now();
    let copy: Promise<Bitmap>;
    try {
      copy = snapshot(surface, { resizeWidth, resizeHeight, resizeQuality: 'low' });
    } catch {
      return;
    }
    this.capturing = true;
    const syncMs = Math.round((options.now() - startedMs) * 100) / 100;
    copy
      .then(
        (bitmap) => {
          if (this.service === service) service.offer(t, bitmap, 0, syncMs);
          else bitmap.close();
        },
        () => {},
      )
      .finally(() => {
        this.capturing = false;
      });
  }

  dispose(): void {
    this.waiting = null;
    this.service?.dispose();
    this.service = null;
  }

  private armPass(): void {
    if (!this.options.active() || !this.options.isClock()) return;
    this.passArmed = true;
    this.open()?.passArm();
  }

  private open(): ThumbServicePort | null {
    if (this.service) return this.service;
    const { Service, onRead, onIdle, active, playing, isClock, log } = this.options;
    const clip = this.options.clip();
    if (!Service || !canPreview(clip)) return null;
    const { cfg, startT } = clip;
    this.service = new Service({
      workerSrcUrl: (cfg.workerUrl ?? '').replace(/decoder-worker\.js(\?.*)?$/, 'thumbs-worker.js$1'),
      libav: clip.libav,
      size: clip.size,
      duration: clip.duration,
      startT,
      fps: clip.fps,
      rotation: cfg.rotation || 0,
      remote: !!cfg.remote,
      log,
      cap: clip.cap,
      onRead,
      onIdle,
      busy: () => this.busy(),
      hidden: () => !active(),
      passOn: () => !this.passOff && isClock(),
      pass: cfg.thumbPass === false ? undefined : {},
      playing,
      hw: !madeByHost(cfg) && clip.vmode === 'webcodecs' && clip.vconf ? clip.vconf : null,
      hwOn: () => !this.previewDecoderOff,
      frameMs: firstFrameMs(clip),
      request: madeByHost(cfg) ? (...args) => this.requestNative(startT, args) : undefined,
    });
    return this.service;
  }

  private busy(): boolean {
    const { behind, playing, decoding, ahead, readAhead, clip } = this.options;
    // Previews from the host cost the page only link time: a hardware decoder holds its pictures back, 0.2 s decoded of 2 s read.
    const spare = clip().cfg.hostPreviews ? readAhead : ahead;
    return behind() || (playing() && decoding() && spare() < SPARE_AHEAD_S);
  }

  private async requestNative(
    startT: number,
    [t, w, h, signal, mode, o = {}]: ThumbRequestArgs,
  ): Promise<TimedThumb | null> {
    const sweep =
      mode === 'sweep' ? { to: o.to === undefined ? undefined : o.to - startT, step: o.step, gpu: !!o.gpu } : {};
    const r = await this.options.native()?.({ t: t - startT, w, h, mode, pass: !!o.pass, ...sweep }, signal);
    if (!r) return null;
    const timed = ({ rel, data }: NativePicture): TimedPicture => ({
      kt: rel !== undefined && Number.isFinite(rel) ? startT + rel : undefined,
      data,
    });
    const { kt } = timed(r);
    const next = r.next && timed(r.next);
    return {
      ...r,
      kt,
      next: next?.kt === undefined ? undefined : next,
      more: r.more?.map(timed),
      covered: kt !== undefined && (mode === 'key' || mode === 'near'),
    };
  }
}
