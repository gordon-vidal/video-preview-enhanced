import type { SideChannel, TimerSlot } from './epoch';
import type { FrameLike } from './types';

/** A paused picture rests this long before its sharp still is asked for: a run of steps asks for the last one only. */
const SHARP_WAIT_MS = 150;

/** The config of the playing decoder; a still can need a higher level. */
export interface StillDecoderConfig {
  readonly codec?: string;
  readonly codedWidth?: number;
  readonly codedHeight?: number;
}

export interface StillChunk {
  readonly type: 'key';
  readonly timestamp: number;
  readonly data: Uint8Array;
}

/** The part of a WebCodecs `VideoDecoder` a still needs. */
export interface StillDecoder {
  readonly state: string;
  configure(config: StillDecoderConfig): void;
  decode(chunk: object): void;
  flush(): Promise<void>;
  close(): void;
}

export interface StillDecoderCallbacks {
  readonly output: (vf: FrameLike) => void;
  readonly error: (error: unknown) => void;
}

/** The picture on screen; `count` rises with every picture of the decode run shown. */
export interface ShownPicture {
  readonly t: number;
  readonly gen: number;
  readonly count: number;
}

export interface StillPicture {
  readonly pts: number;
  readonly frame: number;
  readonly gen: number;
  readonly quality: 'quick' | 'sharp';
  readonly replaces?: number;
  readonly width: number;
  readonly height: number;
}

export type StillCommand =
  | { readonly type: 'sharp'; readonly id: number; readonly t: number }
  | { readonly type: 'sharpMore'; readonly id: number }
  | { readonly type: 'sharpStop' };

/** What a sharp still needs of its decoder; left out, the playing config will do. */
interface StillSize {
  readonly w?: number;
  readonly h?: number;
  readonly level?: number;
}

/** One part of a sharp still (`done`: its last), or why there is none. */
export type SharpFrame =
  | { readonly id: number; readonly error: string }
  | (StillSize & {
      readonly id: number;
      readonly error?: undefined;
      readonly data: Uint8Array;
      readonly done?: boolean;
    });

export interface QuickFrame {
  readonly gen: number;
  readonly t: number;
  /** The stream's size: the still itself is smaller. */
  readonly w: number;
  readonly h: number;
  readonly data?: Uint8Array;
}

export interface PausedStillsOptions {
  readonly epochs: {
    timer(name: SideChannel): Pick<TimerSlot, 'start' | 'stop'>;
    sequence(name: SideChannel): number;
    timeout(callback: () => void, ms: number): unknown;
  };
  /** null while the player takes no still: playing, hidden, or not decoding a Live transcode with WebCodecs. */
  readonly stream: () => { readonly config: StillDecoderConfig; readonly lossy: boolean } | null;
  /** null before the first picture. */
  readonly shown: () => ShownPicture | null;
  /** The picture on screen is the one the player rests on: no seek or step is on its way. */
  readonly settled: () => boolean;
  /** A Compare is about to start by itself: a still now would only hold back what the start waits for. */
  readonly aboutToPlay: () => boolean;
  readonly gen: () => number;
  /** The target of the seek on its way (absolute seconds); null without one. */
  readonly seekTarget: () => number | null;
  readonly sinceSeekMs: () => number | null;
  readonly fps: () => number;
  readonly frameAt: (t: number) => number;
  readonly createDecoder: (callbacks: StillDecoderCallbacks) => StillDecoder;
  /** An `EncodedVideoChunk`. */
  readonly createChunk: (init: StillChunk) => object;
  /** The same picture with another display size, a VideoFrame of its own. */
  readonly resized: (vf: FrameLike, displayWidth: number, displayHeight: number) => FrameLike;
  readonly present: (vf: FrameLike, picture: StillPicture) => void;
  /** The sharp still of the picture at `t` is on screen. */
  readonly onSharpShown: (t: number) => void;
  /** After `present`, and after `onSharpShown` for a sharp still. */
  readonly onPicture: (picture: StillPicture) => void;
  /** Debug: what the tests compare a sharp still with the source by; null when off. */
  readonly thumbnail: (vf: FrameLike, t: number) => object | null;
  readonly post: (command: StillCommand) => void;
  /** Debug: bytes per second of a simulated slow link; 0 for none. */
  readonly linkRate: () => number;
  readonly wake: () => void;
  readonly now: () => number;
  /** Seconds from the clip's first picture, for the log. */
  readonly rel: (t: number) => number;
  readonly log: (message: string) => void;
}

export interface SharpShown {
  readonly t: number;
  readonly frame: number;
  readonly bytes: number;
  readonly req: number;
  readonly gen: number;
  readonly ms: number;
  readonly linkMs: number;
  readonly decodeMs: number;
  readonly sinceSeekMs: number | null;
}

export interface QuickShown {
  readonly t: number;
  readonly frame: number;
  readonly bytes: number;
  readonly size: readonly [number, number];
  readonly gen: number;
  readonly shownCount: number;
  readonly sinceSeekMs: number | null;
  readonly decodeMs: number;
}

interface Outcomes<Shown> {
  shown: number;
  dropped: number;
  failed: number;
  last?: Shown;
}
export type SharpStats = Outcomes<SharpShown> & { asked: number };
export type QuickStats = Outcomes<QuickShown> & { got: number };

interface SharpRequest extends ShownPicture {
  readonly id: number;
  readonly askedMs: number;
  readonly stats: SharpStats;
  readonly pieces: Uint8Array[];
  bytes: number;
  arrivedMs: number;
}

interface QuickStill extends Pick<QuickFrame, 'gen' | 't' | 'w' | 'h'> {
  readonly bytes: number;
  readonly arrivedMs: number;
  readonly stats: QuickStats;
}

interface StillJob {
  readonly what: string;
  readonly config: StillDecoderConfig;
  readonly size: StillSize;
  readonly t: number;
  readonly data: Uint8Array;
}

const timestampOf = (t: number): number => Math.round(t * 1e6);
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const kib = (bytes: number): string => (bytes / 1024).toFixed(0);

function joined(pieces: readonly Uint8Array[], bytes: number): Uint8Array {
  const data = new Uint8Array(bytes);
  let at = 0;
  for (const piece of pieces) {
    data.set(piece, at);
    at += piece.byteLength;
  }
  return data;
}

/** `config` raised to decode a still of `level`: one of the tile's size is larger than the playing picture. */
function configFor(
  config: StillDecoderConfig,
  level: number,
  { w = 0, h = 0 }: StillSize,
): { readonly config: StillDecoderConfig; readonly level: number } {
  const [, profile, own] = /^avc1\.([0-9a-f]{4})([0-9a-f]{2})$/i.exec(config.codec ?? '') ?? [];
  const ownLevel = own ? Number.parseInt(own, 16) : 0;
  if (!own || level <= ownLevel) return { config: { ...config }, level: Math.max(level, ownLevel) };
  const codec = `avc1.${profile}${level.toString(16).padStart(2, '0')}`;
  return { config: { ...config, codec, ...(w > 0 && h > 0 ? { codedWidth: w, codedHeight: h } : {}) }, level };
}

/**
 * The stills of a paused Live transcode, drawn over its lossy stream: a quick small one while a seek is on its way,
 * and a sharp one of the picture the player rests on.
 */
export class PausedStills {
  /** No sharp stills: the debug probe's switch, also set when no decoder can be made for them. */
  sharpOff = false;
  sharpStats: SharpStats | undefined;
  quickStats: QuickStats | undefined;
  sharpThumb: object | null = null;
  private sharp: SharpRequest | null = null;
  private quick: QuickStill | null = null;
  private decoder: StillDecoder | null = null;
  private decoderLevel = 0;
  /** What each picture the decoder still owes is for, in decode order. */
  private outputs: ((vf: FrameLike) => void)[] = [];

  constructor(private readonly options: PausedStillsOptions) {}

  /** The sharp still asked for and not shown yet. */
  get pending(): Pick<SharpRequest, 'id' | 't'> | null {
    return this.sharp;
  }

  /** Asks for the sharp still of the picture on screen once it has rested. */
  schedule(): void {
    this.cancel();
    const picture = this.options.shown();
    if (!picture || !this.sharpConfig()) return;
    const { aboutToPlay, epochs } = this.options;
    epochs.timer('sharp').start(() => (aboutToPlay() ? this.schedule() : this.ask(picture)), SHARP_WAIT_MS);
  }

  cancel(): void {
    this.options.epochs.timer('sharp').stop();
    if (!this.sharp) return;
    this.sharp = null;
    this.options.post({ type: 'sharpStop' });
  }

  onSharpFrame(m: SharpFrame): void {
    const request = this.sharp;
    if (!request || m.id !== request.id) return;
    const { stats } = request;
    if (m.error !== undefined) {
      this.sharp = null;
      stats.failed++;
      this.options.log(`sharp frame: none (${m.error})`);
      return;
    }
    this.afterLink(m.data.byteLength, () => {
      if (this.sharp !== request) return;
      const config = this.sharpConfig(request);
      if (!config) {
        this.cancel();
        stats.dropped++;
        return;
      }
      request.pieces.push(m.data);
      request.bytes += m.data.byteLength;
      if (!m.done) {
        this.options.post({ type: 'sharpMore', id: request.id });
        return;
      }
      const data = joined(request.pieces.splice(0), request.bytes);
      request.arrivedMs = this.options.now();
      const job = { what: 'sharp frame', config, size: m, t: request.t, data };
      if (this.decode(job, (vf) => this.showSharp(vf, request))) return;
      this.sharp = null;
      stats.failed++;
    });
  }

  onQuickFrame({ gen, t, w, h, data }: QuickFrame): void {
    if (gen !== this.options.gen() || !data) return;
    this.quickStats ??= { got: 0, shown: 0, dropped: 0, failed: 0 };
    const stats = this.quickStats;
    stats.got++;
    this.afterLink(data.byteLength, () => {
      const config = this.quickConfig({ gen, t });
      if (!config) {
        stats.dropped++;
        return;
      }
      const still: QuickStill = { gen, t, w, h, bytes: data.byteLength, arrivedMs: this.options.now(), stats };
      this.quick = still;
      const job = { what: 'quick picture', config, size: {}, t, data };
      if (this.decode(job, (vf) => this.showQuick(vf, still))) return;
      this.quick = null;
      stats.failed++;
    });
  }

  dispose(): void {
    this.sharp = null;
    this.quick = null;
    this.closeDecoder();
  }

  private ask(picture: ShownPicture): void {
    const { epochs, now, post } = this.options;
    if (!this.sharpConfig(picture)) return;
    const id = epochs.sequence('sharp');
    this.sharpStats ??= { asked: 0, shown: 0, dropped: 0, failed: 0 };
    const stats = this.sharpStats;
    this.sharp = { ...picture, id, askedMs: now(), stats, pieces: [], bytes: 0, arrivedMs: 0 };
    stats.asked++;
    post({ type: 'sharp', id, t: picture.t });
  }

  /** The decoder config while a sharp still can be shown: of `picture`, when given, only while it is on screen. */
  private sharpConfig(picture?: ShownPicture): StillDecoderConfig | null {
    const { settled, shown, stream } = this.options;
    const from = this.sharpOff ? null : stream();
    if (!from?.lossy) return null;
    if (!picture) return from.config;
    const now = settled() ? shown() : null;
    const same = now?.gen === picture.gen && now.count === picture.count && now.t === picture.t;
    return same ? from.config : null;
  }

  /** The decoder config while the seek on its way goes to the quick still's own frame. */
  private quickConfig(still: Pick<QuickStill, 'gen' | 't'>): StillDecoderConfig | null {
    const { fps, gen, seekTarget, stream } = this.options;
    const target = seekTarget();
    const wanted = gen() === still.gen && target !== null && Math.abs(still.t - target) < 0.5 / fps();
    return wanted ? (stream()?.config ?? null) : null;
  }

  private afterLink(bytes: number, receive: () => void): void {
    const rate = this.options.linkRate();
    if (rate > 0) this.options.epochs.timeout(receive, (bytes * 1000) / rate);
    else receive();
  }

  /** False when the still could not be given to a decoder. */
  private decode({ what, config, size, t, data }: StillJob, onOutput: (vf: FrameLike) => void): boolean {
    const decoder = this.decoderFor(config, size);
    if (!decoder) return false;
    try {
      decoder.decode(this.options.createChunk({ type: 'key', timestamp: timestampOf(t), data }));
      this.outputs.push(onOutput);
      decoder.flush().catch(() => {});
      return true;
    } catch (error) {
      this.options.log(`${what}: decode failed (${messageOf(error)})`);
      return false;
    }
  }

  /** Not the playing decoder: a still's IDR would break the references of the P-frames after it there. */
  private decoderFor(playing: StillDecoderConfig, size: StillSize): StillDecoder | null {
    const { createDecoder, log } = this.options;
    const wanted = Math.max(0, size.level ?? 0);
    if (this.decoder?.state === 'configured' && wanted <= this.decoderLevel) return this.decoder;
    this.closeDecoder();
    const { config, level } = configFor(playing, wanted, size);
    try {
      const decoder = createDecoder({
        output: (vf) => this.onOutput(vf),
        error: (error) => {
          log(`sharp frame decoder: ${messageOf(error)}`);
          if (this.decoder === decoder) this.decoder = null;
        },
      });
      decoder.configure(config);
      this.decoder = decoder;
      this.decoderLevel = level;
      return decoder;
    } catch (error) {
      log(`sharp frame decoder unavailable: ${messageOf(error)}`);
      this.sharpOff = true;
      return null;
    }
  }

  private closeDecoder(): void {
    const { decoder } = this;
    this.decoder = null;
    this.outputs = [];
    try {
      decoder?.close();
    } catch {
      /* already closed by its own error */
    }
  }

  /** Outputs answer in decode order (one IDR each), so an older result never stands in for a newer one. */
  private onOutput(vf: FrameLike): void {
    this.options.wake();
    const show = this.outputs.shift();
    if (show) show(vf);
    else vf.close();
  }

  private showSharp(vf: FrameLike, request: SharpRequest): void {
    const { options } = this;
    const { t, gen, id, bytes, askedMs, arrivedMs, stats } = request;
    const current = this.sharp === request;
    // Only its own request ends here; an older request's late picture leaves the current one waiting.
    if (current) this.sharp = null;
    if (!current || timestampOf(t) !== vf.timestamp || !this.sharpConfig(request)) {
      vf.close();
      stats.dropped++;
      return;
    }
    const { displayWidth: width, displayHeight: height } = vf;
    const frame = options.frameAt(t);
    try {
      const thumb = options.thumbnail(vf, t);
      // Tests tell the thumbnail and the stats apart by req and gen.
      if (thumb) this.sharpThumb = { ...thumb, req: id, gen };
      const picture: StillPicture = { pts: t, frame, gen, quality: 'sharp', replaces: t, width, height };
      options.present(vf, picture);
      options.onSharpShown(t);
      options.onPicture(picture);
    } finally {
      vf.close();
    }
    const now = options.now();
    const ms = Math.round(now - askedMs);
    const linkMs = Math.round(arrivedMs - askedMs);
    const decodeMs = Math.round(now - arrivedMs);
    stats.shown++;
    stats.last = { t, frame, bytes, req: id, gen, ms, linkMs, decodeMs, sinceSeekMs: options.sinceSeekMs() };
    options.log(
      `sharp frame shown at ${options.rel(t).toFixed(3)} s: ${kib(bytes)} KiB, ${ms} ms after asking (${linkMs} ms to arrive)`,
    );
  }

  private showQuick(vf: FrameLike, still: QuickStill): void {
    const { options } = this;
    const { t, gen, w, h, bytes, arrivedMs, stats } = still;
    const current = this.quick === still;
    if (current) this.quick = null;
    if (!current || timestampOf(t) !== vf.timestamp || !this.quickConfig(still)) {
      vf.close();
      stats.dropped++;
      return;
    }
    const size = [vf.codedWidth, vf.codedHeight] as const;
    const frame = options.frameAt(t);
    let big: FrameLike | null = null;
    try {
      // The renderer sizes its canvas by the frame's display size, which is the stream's.
      big = w > 0 && h > 0 ? options.resized(vf, w, h) : null;
      const picture: StillPicture = {
        pts: t,
        frame,
        gen,
        quality: 'quick',
        width: w || vf.displayWidth,
        height: h || vf.displayHeight,
      };
      options.present(big ?? vf, picture);
      options.onPicture(picture);
    } catch (error) {
      stats.failed++;
      options.log(`quick picture: draw failed (${messageOf(error)})`);
      return;
    } finally {
      big?.close();
      vf.close();
    }
    const sinceSeekMs = options.sinceSeekMs();
    const shownCount = options.shown()?.count ?? 0;
    const decodeMs = Math.round(options.now() - arrivedMs);
    stats.shown++;
    stats.last = { t, frame, bytes, size, gen, shownCount, sinceSeekMs, decodeMs };
    options.log(
      `quick picture shown at ${options.rel(t).toFixed(3)} s: ${kib(bytes)} KiB, ${sinceSeekMs} ms after the seek`,
    );
  }
}
