import type {
  DecodeRoute,
  RouteCost,
  RouteEvent,
  RouteMessage,
  RouteSeek,
  RouteTraits,
  SeekReply,
  TranscodeInfo,
} from './decode-route';
import type { EpochTracker } from './epoch';
import {
  type IncomingPacket,
  PacketCache,
  type PacketOrder,
  type ReplayPlan,
  type Sound,
  type SoundRun,
} from './packet-cache';
import { type FillCommand, PausedFill } from './paused-fill';
import {
  PausedStills,
  type StillChunk,
  type StillCommand,
  type StillDecoder,
  type StillDecoderCallbacks,
  type StillDecoderConfig,
  type StillPicture,
} from './paused-stills';
import { type LinkPace, type LinkReport, RemoteLinkMeter } from './remote-link';
import { RemoteOpusDecoder, type RemoteOpusOptions } from './remote-opus';
import type { FrameLike } from './types';
import { decodedTime, type WebCodecsStage } from './webcodecs-stage';

const DEFAULT_CACHE_MB = 64;
/** Sound to offer past the last held picture. */
const SOUND_PAST_S = 1;

export interface RemotePacket extends IncomingPacket {
  readonly kind?: 'packet';
  readonly data: Uint8Array;
}

/** One reply to a read. A picture larger than one message comes in pieces (`fragment`), each a reply of its own. */
export interface RemoteBatch {
  readonly gen: number;
  readonly eof?: boolean;
  /** No picture follows; sound still can. */
  readonly videoEnd?: boolean;
  readonly hostWaitMs?: number;
  readonly fragment?: { readonly offset: number; readonly total: number };
  readonly video: readonly RemotePacket[];
  readonly audio: readonly Sound[];
}

/** What the player decodes; `local`: from the page's own packets, no answer to a read. */
export interface RemoteDelivery {
  readonly gen: number;
  readonly eof?: boolean;
  readonly videoEnd?: boolean;
  readonly local?: true;
  readonly video: readonly RemotePacket[];
  readonly audio: readonly unknown[];
}

/** The stream as the host describes it. */
export interface RemoteStream {
  readonly fps: number;
  readonly sourceCodec: string;
  readonly sourcePixFmt: string;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** The host changes the stream's size with the link. */
  readonly linkAdaptive?: boolean;
}

export interface RemoteStreams {
  readonly remoteStream: RemoteStream;
  readonly transcode?: TranscodeInfo | null;
}

/** The player as the route plans by it, read anew on every use. */
export interface RemotePlayer {
  readonly gen: number;
  readonly playing: boolean;
  /** Hidden or disposed: nothing is drawn. */
  readonly hidden: boolean;
  readonly rate: number;
  readonly fps: number;
  /** The clip's first picture (seconds). */
  readonly startT: number;
  readonly shownT: number | null;
  /** Rises with every picture of the decode run shown. */
  readonly shownCount: number;
  readonly seekTarget: number | null;
  /** The picture on screen is the one the player rests on: no seek or step is on its way. */
  readonly settled: boolean;
  /** Paused only until its Compare starts by itself. */
  readonly aboutToPlay: boolean;
  readonly sinceSeekMs: number | null;
  /** The newest decoded picture still queued (seconds). */
  readonly queuedTo: number | null;
  readonly videoEnd: boolean;
  readonly hasSound: boolean;
  /** WebCodecs decodes the packets; only then can the page replay them. */
  readonly takesPackets: boolean;
  readonly videoConfig: StillDecoderConfig | null;
  readonly lossy: boolean;
}

/** The debug probe's and the tests' switches; undefined: off. */
export interface RemoteHooks {
  /** Bytes per second of a simulated slow link. */
  readonly bytesPerSecond?: number;
  readonly soundCacheOff?: boolean;
  readonly warm?: boolean;
  readonly fastFirst?: boolean;
  readonly quick?: boolean;
}

/** The WebCodecs globals the stills use, read on every use; a browser can lack any of them. */
export interface StillGlobals {
  readonly VideoDecoder?: new (callbacks: StillDecoderCallbacks) => StillDecoder;
  readonly EncodedVideoChunk?: new (init: StillChunk) => object;
  readonly VideoFrame?: new (
    vf: FrameLike,
    init: { readonly displayWidth: number; readonly displayHeight: number },
  ) => FrameLike;
}

export type RemoteCommand =
  | FillCommand
  | StillCommand
  | { readonly type: 'playback'; readonly playing: boolean }
  | { readonly type: 'remoteAudioFailed'; readonly message: string }
  | ({ readonly type: 'remoteLink'; readonly gen: number; readonly debugRate: boolean } & LinkReport);

export interface RemoteRouteOptions {
  readonly epochs: Pick<EpochTracker, 'request' | 'mark' | 'timer' | 'sequence' | 'timeout'>;
  readonly player: () => RemotePlayer;
  readonly stream: () => RemoteStream | undefined;
  /** The decoders the packets go to; undefined before the first one is opened. */
  readonly stage: () => Pick<WebCodecsStage, 'videoReady' | 'flushVideo'> | undefined;
  readonly codecs: StillGlobals;
  readonly bootOpus: RemoteOpusOptions['boot'];
  readonly hooks: () => RemoteHooks;
  /** The tile keeps the time of its group; the tile the viewer works with. */
  readonly tile: () => { readonly clock: boolean; readonly priority: boolean };
  readonly pace: (nowMs: number) => LinkPace;
  readonly post: (command: RemoteCommand) => void;
  readonly deliver: (delivery: RemoteDelivery) => void;
  /** The read in flight has its answer, or none is needed any more. */
  readonly onAnswered: () => void;
  /** Asks for more, as far as the player needs any. */
  readonly pump: () => void;
  /** The seek on its way goes to exactly this picture. */
  readonly landOn: (t: number) => void;
  /** Sound before `t` is queued already: what the host sends of it is cut. */
  readonly keepSoundUntil: (t: number) => void;
  readonly frameAt: (t: number) => number;
  readonly present: (vf: FrameLike, picture: StillPicture) => void;
  /** The sharp still of the picture at `t` is on screen. */
  readonly onSharpShown: (t: number) => void;
  readonly onPicture: (picture: StillPicture) => void;
  readonly thumbnail: (vf: FrameLike, t: number) => object | null;
  readonly wake: () => void;
  readonly now: () => number;
  /** Seconds from the clip's first picture, for the log. */
  readonly rel: (t: number) => number;
  readonly log: (message: string) => void;
}

/** Packets of one GOP from its keyframe on, the ones after the target's picture included. */
interface HeldPackets {
  readonly keyT: number;
  readonly lastT: number;
  readonly enc: number | undefined;
  readonly packets: readonly RemotePacket[];
}

interface Offer {
  readonly gen: number;
  readonly packets: readonly RemotePacket[];
  readonly sound: SoundRun | null;
}

const REMOTE: RouteTraits = Object.freeze({
  rendition: 'remote',
  sound: 'remote',
  hosted: true,
  resamples: false,
  rebuffers: true,
  playAheadS: 1,
  pausedAheadS: 10,
  coversTime: false,
  sizeVaries: true,
  viewTellsPlaying: true,
  report: Object.freeze({ native: true, remoteStream: true }),
});
const LINK_ADAPTIVE: RouteTraits = Object.freeze({ ...REMOTE, playAheadS: 3.25, startAheadS: 0.8 });

/** Live transcode encodes without B-frames; Direct Stream (`lossy` false) copies the source's. */
const orderOf = (transcode: TranscodeInfo | null | undefined): PacketOrder =>
  transcode?.lossy === true ? 'monotonic' : 'unknown';
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const bytesOf = (packets: readonly { readonly byteLength: number }[]): number =>
  packets.reduce((n, p) => n + p.byteLength, 0);
const packetBytes = (packets: readonly RemotePacket[]): number => bytesOf(packets.map((p) => p.data));
const packetsOf = ({ continuation, prefix }: ReplayPlan): RemotePacket[] =>
  [...prefix, ...continuation].map((p) => ({ kind: 'packet', ...p }));
const soundBytes = (it: Sound): number =>
  it.kind === 'opus' ? bytesOf(it.packets) + (it.head?.byteLength ?? 0) : it.data.byteLength;
const kib = (bytes: number): string => `${(bytes / 1024).toFixed(0)} KiB`;

function required<T>(global: T | undefined, name: string): T {
  if (!global) throw new Error(`${name} is not available`);
  return global;
}

/**
 * A stream the host encodes (Live transcode, Direct Stream): H.264 packets and sound over a link, decoded by the
 * player's own WebCodecs stage. The packets stay on the page a while, so a seek into them needs no answer; a paused
 * picture gets the packets before it and a sharp still.
 */
export class RemoteRoute implements DecodeRoute<RemoteBatch> {
  /** The debug probe replaces it; null: nothing is kept. */
  cache: PacketCache | null = null;
  readonly fill: PausedFill;
  readonly stills: PausedStills;
  private readonly opus: RemoteOpusDecoder;
  private readonly meter = new RemoteLinkMeter();
  /** The pieces so far of a picture that comes in several. */
  private fragment: Uint8Array | null = null;
  /** What the last play seek offered the host, until it answers. */
  private offer: Offer | null = null;
  /** Held Opus being decoded: it plays before what the host sends. */
  private heldSound: Promise<void> | null = null;
  private disposed = false;

  constructor(private readonly options: RemoteRouteOptions) {
    const { bootOpus, codecs, epochs, frameAt, log, now, onPicture, onSharpShown, player, post, present } = options;
    const { rel, thumbnail, wake } = options;
    this.opus = new RemoteOpusDecoder({ boot: bootOpus, log });
    this.fill = new PausedFill({
      epochs,
      cache: () => this.cache,
      playing: () => player().playing,
      paused: () => {
        const { hidden, playing, seekTarget, shownT, startT, takesPackets } = player();
        return hidden || playing || !takesPackets || seekTarget !== null || shownT === null ? null : { shownT, startT };
      },
      fps: () => player().fps,
      post,
      now,
      rel,
      log,
    });
    this.stills = new PausedStills({
      epochs,
      stream: () => {
        const { hidden, lossy, playing, takesPackets, videoConfig: config } = player();
        return hidden || playing || !takesPackets || !config || !codecs.VideoDecoder ? null : { config, lossy };
      },
      shown: () => {
        const { gen, shownCount: count, shownT: t } = player();
        return t === null ? null : { t, gen, count };
      },
      settled: () => player().settled,
      aboutToPlay: () => player().aboutToPlay,
      gen: () => player().gen,
      seekTarget: () => player().seekTarget,
      sinceSeekMs: () => player().sinceSeekMs,
      fps: () => player().fps,
      frameAt,
      createDecoder: (callbacks) => new (required(codecs.VideoDecoder, 'VideoDecoder'))(callbacks),
      createChunk: (init) => new (required(codecs.EncodedVideoChunk, 'EncodedVideoChunk'))(init),
      resized: (vf, displayWidth, displayHeight) =>
        new (required(codecs.VideoFrame, 'VideoFrame'))(vf, { displayWidth, displayHeight }),
      present,
      onSharpShown,
      onPicture,
      thumbnail,
      post,
      linkRate: () => options.hooks().bytesPerSecond || 0,
      wake,
      now,
      rel,
      log,
    });
  }

  get traits(): RouteTraits {
    return this.options.stream()?.linkAdaptive ? LINK_ADAPTIVE : REMOTE;
  }

  /** Takes up the stream; what the player says about it. `cacheMB` 0: keep no packets. */
  adopt(
    { remoteStream: s, transcode }: RemoteStreams,
    cacheMB: number | undefined,
  ): { readonly label: string; readonly lossy: boolean } {
    if (cacheMB !== 0) {
      this.cache = new PacketCache({ cap: (cacheMB || DEFAULT_CACHE_MB) * 1e6, order: orderOf(transcode) });
    }
    if (this.options.player().playing) this.options.post({ type: 'playback', playing: true });
    return {
      label: `${s.sourceCodec} ${s.sourcePixFmt} ${s.sourceWidth}×${s.sourceHeight} · streamed from the remote host as H.264, decoded by WebCodecs`,
      lossy: transcode?.lossy !== false,
    };
  }

  receive(message: RouteMessage<RemoteBatch>): void {
    switch (message.type) {
      case 'batch':
        this.overLink(message);
        break;
      case 'fillBatch':
        this.fill.onBatch(message);
        break;
      case 'sharpFrame':
        this.stills.onSharpFrame(message);
        break;
      case 'quickFrame':
        this.stills.onQuickFrame(message);
        break;
      case 'transcodeInfo':
        if (message.transcode?.lossy !== undefined) this.cache?.setOrder(orderOf(message.transcode));
        break;
      case 'link':
      case 'transport':
        break;
    }
  }

  seek({ t, playing, recover, decided }: RouteSeek): object | null {
    this.meter.reset();
    this.fragment = null;
    if (!playing && !recover && this.replay(t, decided)) return null;
    const held = playing && !recover ? this.held(t) : null;
    const { gen, hasSound } = this.options.player();
    const { fastFirst, quick, soundCacheOff, warm } = this.options.hooks();
    const sound =
      held && hasSound && !soundCacheOff ? (this.cache?.soundFrom(t, held.lastT + SOUND_PAST_S) ?? null) : null;
    this.offer = held ? { gen, packets: held.packets, sound } : null;
    this.fill.reset();
    const { clock, priority } = this.options.tile();
    const have = held && { keyT: held.keyT, lastT: held.lastT, enc: held.enc };
    return {
      ...(have ? { have: { ...have, ...(sound ? { audioUntil: sound.end } : {}) } } : {}),
      playing,
      clock,
      priority,
      warm: warm ?? clock,
      ...(fastFirst === undefined ? {} : { fastFirst }),
      ...(quick === undefined ? {} : { quick }),
    };
  }

  /** The host lands on a picture's own time, which picture and sound share. */
  seeked({ gen, t, have }: SeekReply): void {
    if (this.options.player().seekTarget !== null && t !== undefined && Number.isFinite(t)) this.options.landOn(t);
    const { offer } = this;
    this.offer = null;
    if (offer && have && offer.gen === gen) this.takeHeld(offer, t ?? 0);
  }

  cost(t: number): RouteCost {
    return this.held(t) ? 'packets' : 'decode';
  }

  notify(event: RouteEvent): void {
    const { player, post } = this.options;
    switch (event) {
      case 'read':
        this.meter.asked(this.options.now());
        break;
      case 'play':
        this.rest();
        post({ type: 'playback', playing: true });
        break;
      case 'pause':
        post({ type: 'playback', playing: false });
        break;
      case 'shown':
        if (player().playing) this.stills.cancel();
        else this.stills.schedule();
        break;
      case 'landed':
        this.fill.schedule();
        break;
      case 'hide':
        this.rest();
        break;
      case 'scrub':
        break;
    }
  }

  tick(nowMs: number, now: number): void {
    const { pace, player, post, stream } = this.options;
    const { gen, hidden, playing, queuedTo, rate, seekTarget, videoEnd } = player();
    if (!stream() || !playing || rate !== 1 || hidden || seekTarget !== null || videoEnd) {
      this.meter.reset();
      return;
    }
    const aheadS = queuedTo === null ? 0 : Math.max(0, queuedTo - now);
    const report = this.meter.sample(nowMs, aheadS, () => pace(nowMs));
    if (report) {
      post({ type: 'remoteLink', gen, debugRate: this.options.hooks().bytesPerSecond !== undefined, ...report });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.fragment = null;
    this.stills.dispose();
    this.opus.dispose();
  }

  /** Playing or out of sight: nothing is prepared behind or over the picture. */
  private rest(): void {
    this.fill.cancel();
    this.stills.cancel();
  }

  private stale(gen: number): boolean {
    return this.disposed || gen !== this.options.player().gen;
  }

  private overLink(m: RemoteBatch): void {
    const videoBytes = packetBytes(m.video);
    const bytes = videoBytes + m.audio.reduce((n, it) => n + soundBytes(it), 0);
    const { bytesPerSecond } = this.options.hooks();
    const take = (): void => void this.take(m, videoBytes, bytes);
    if (bytesPerSecond && bytesPerSecond > 0) this.options.epochs.timeout(take, (bytes * 1000) / bytesPerSecond);
    else take();
  }

  private async take(m: RemoteBatch, videoBytes: number, bytes: number): Promise<void> {
    if (this.stale(m.gen)) return;
    const { deliver, log, now, onAnswered, post, pump } = this.options;
    const partial = !!m.fragment && m.fragment.offset + videoBytes < m.fragment.total;
    const frames = partial ? 0 : m.video.length;
    this.meter.received({ videoBytes, bytes, frames, hostWaitMs: m.hostWaitMs || 0 }, now());
    const video = this.whole(m, partial);
    if (!video) {
      onAnswered();
      pump();
      return;
    }
    for (const it of m.audio) this.cache?.addSound(it);
    try {
      if (this.heldSound) {
        await this.heldSound;
        if (this.stale(m.gen)) return;
      }
      const audio = m.audio.some((it) => it.kind === 'opus') ? await this.opus.decode(m.audio) : m.audio;
      if (this.stale(m.gen)) return;
      deliver({ ...m, video, audio });
    } catch (error) {
      if (this.stale(m.gen)) return;
      log(`remote sound decode failed: ${messageOf(error)}`);
      post({ type: 'remoteAudioFailed', message: messageOf(error) });
    }
  }

  /** The batch's packets, a picture that came in pieces put together; null while pieces are missing. */
  private whole({ fragment, video }: RemoteBatch, partial: boolean): readonly RemotePacket[] | null {
    const piece = video[0];
    if (!fragment || !piece) {
      this.fragment = null;
      return video;
    }
    if (fragment.offset === 0) this.fragment = new Uint8Array(fragment.total);
    const { fragment: data } = this;
    if (!data) return null;
    data.set(piece.data, fragment.offset);
    if (partial) return null;
    this.fragment = null;
    return [{ ...piece, data }];
  }

  private held(t: number): HeldPackets | null {
    const plan = this.options.player().takesPackets ? this.cache?.find(t) : null;
    if (!plan) return null;
    const packets = packetsOf(plan);
    return { keyT: plan.keyT, lastT: packets.at(-1)?.t ?? plan.frameT, enc: plan.enc, packets };
  }

  /** Serves a paused seek from the page's packets; false: they do not reach its target. */
  private replay(t: number, decided?: (at: number) => boolean): boolean {
    const { deliver, epochs, landOn, log, onAnswered, player, rel, stage } = this.options;
    const plan =
      player().takesPackets && stage()?.videoReady
        ? this.cache?.find(t, undefined, decided && ((at) => decided(decodedTime(at))))
        : null;
    if (!plan) return false;
    const epoch = epochs.request;
    epochs.mark('local');
    onAnswered();
    landOn(plan.frameT);
    const video = packetsOf(plan);
    log(
      `seek to ${rel(plan.frameT).toFixed(3)} s from the page's packets: ${plan.prefix.length} to the target + ` +
        `${plan.continuation.length} after, ${kib(packetBytes(video))}, keyframe ${rel(plan.keyT).toFixed(3)} s, ` +
        'nothing sent over the link',
    );
    void Promise.resolve().then(() => {
      if (!epoch.current) return;
      deliver({ gen: epoch.gen, video, audio: [], local: true });
      // A hardware decoder can hold its last frames until more input comes, and none will.
      stage()?.flushVideo();
    });
    return true;
  }

  /** The host took the offer: the page decodes what it holds, the host sends what follows. */
  private takeHeld({ gen, packets, sound }: Offer, t: number): void {
    const { deliver, epochs, keepSoundUntil, log, rel } = this.options;
    log(
      `seek to ${rel(t).toFixed(3)} s: ${packets.length} packets (${kib(packetBytes(packets))}) from the page` +
        `${sound ? ` and sound to ${rel(sound.end).toFixed(3)} s` : ''}, the host sends what follows`,
    );
    const epoch = epochs.request;
    const items = sound?.items ?? [];
    const opus = items.filter((it) => it.kind === 'opus');
    const keep = (): void => {
      if (sound && epoch.current) keepSoundUntil(sound.end);
    };
    deliver({ gen, video: packets, audio: items.filter((it) => it.kind !== 'opus'), local: true });
    if (!opus.length) {
      keep();
      return;
    }
    // Opus takes a moment, and the host's next batches wait for it; sound sent twice is cut at keepSoundUntil.
    const decoding = this.opus
      .decode(opus)
      .then(
        (audio) => {
          if (!epoch.current) return;
          deliver({ gen, video: [], audio, local: true });
          keep();
        },
        (error) => log(`held sound decode failed: ${messageOf(error)}`),
      )
      .finally(() => {
        if (this.heldSound === decoding) this.heldSound = null;
      });
    this.heldSound = decoding;
  }
}
