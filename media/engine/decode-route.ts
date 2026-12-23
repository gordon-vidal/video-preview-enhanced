import type { RenditionRoute } from './decode-pipeline';
import type { FrameLink } from './native-link';
import type { FillBatch } from './paused-fill';
import type { QuickFrame, SharpFrame } from './paused-stills';
import type { SoundRoute } from './sound-intake';

/** What sets one route apart for the player around it: facts it plans by, so it never asks which route it has. */
export interface RouteTraits {
  /** Named by the route; null: by the decoder the page chose (WebCodecs or WebAssembly). */
  readonly rendition: RenditionRoute | null;
  /** Who reads the sound again when a step back left it behind. */
  readonly sound: SoundRoute;
  /**
   * The decoder runs in the extension host: it has one sound track and no embedded subtitles, reads nothing a second
   * time for the page, is told which tile is heard, and starts over when a hidden tab is shown again.
   */
  readonly hosted: boolean;
  /** The host converts the sound to the page's sample rate. */
  readonly resamples: boolean;
  /**
   * The pictures come over a link: when they run out the clock waits for a short run of them, and late ones say
   * something about the link, not about slow decoding.
   */
  readonly rebuffers: boolean;
  /** How far playing reads ahead (seconds) while the decoder's pictures can leave the GPU. */
  readonly playAheadS: number;
  /** What a Compare waits for on each tile before it starts by itself (seconds queued); undefined: the next picture. */
  readonly startAheadS?: number;
  /**
   * How far a paused player may read ahead (seconds), so the host's short seek history still reaches back: the pictures
   * kept on the page are the steps back. Undefined: no such limit.
   */
  readonly pausedAheadS: number | undefined;
  /** A paused seek to a time lands on the picture covering it; else the producer says where it lands. */
  readonly coversTime: boolean;
  /** The size of the pictures changes on the way and is only known from each one. */
  readonly sizeVaries: boolean;
  /** The producer wants to know with each new view whether the player plays. */
  readonly viewTellsPlaying: boolean;
  /** Names the route in the decode speed report. */
  readonly report: { readonly native?: true; readonly remoteStream?: true };
}

/** A message of the producer about its pictures and sound; each route takes the ones its producer sends. */
export type RouteMessage<Batch> =
  | (Batch & { readonly type: 'batch' })
  | (FrameLink & { readonly type: 'link' })
  | { readonly type: 'transport' }
  | { readonly type: 'transcodeInfo'; readonly transcode?: TranscodeInfo | null }
  | (FillBatch & { readonly type: 'fillBatch' })
  | (SharpFrame & { readonly type: 'sharpFrame' })
  | (QuickFrame & { readonly type: 'quickFrame' });

/** How the host encodes again what it sends; `lossy` false: it copies the source's packets or keeps every detail. */
export interface TranscodeInfo {
  readonly lossy?: boolean;
}

export interface RouteSeek {
  readonly t: number;
  readonly playing: boolean;
  /** The producer lost its connection: it has to start over whatever the page holds. */
  readonly recover: boolean;
  /** A paused step's landing rule: only held packets that decide it can serve the seek. */
  readonly decided?: ((t: number) => boolean) | undefined;
}

export interface SeekReply {
  readonly gen: number;
  /** Where the producer landed; undefined: at the target. */
  readonly t?: number;
  /** It takes the packets the seek offered and sends what follows them. */
  readonly have?: boolean;
}

/**
 * What the player does, for a route that plans ahead by it. `read`: a request for more goes out. `shown`: a picture is
 * on screen, drawn just now or left there by a pause. `landed`: a paused seek or step reached its picture.
 */
export type RouteEvent = 'read' | 'play' | 'pause' | 'shown' | 'landed' | 'scrub' | 'hide';

/** What showing a picture needs: a seek of the decoder, one that starts it over, or only packets the page holds. */
export type RouteCost = 'packets' | 'decode' | 'restart';

/** Where the player's pictures and sound come from, between its transport and one kind of producer. */
export interface DecodeRoute<Batch> {
  readonly traits: RouteTraits;
  receive(message: RouteMessage<Batch>): void;
  /** What the producer's 'seek' command says besides the target; null: the page has the pictures, nothing is asked. */
  seek(seek: RouteSeek): object | null;
  /** The producer's answer to the seek of the shown presentation; more is asked for right after. */
  seeked(reply: SeekReply): void;
  cost(t: number): RouteCost;
  notify(event: RouteEvent): void;
  /** Every tick of the player, with its clock (`now`, seconds). */
  tick(nowMs: number, now: number): void;
  dispose(): void;
}

/** The usual read-ahead of a playing clip. */
export const PLAY_AHEAD_S = 1;

const PAGE: RouteTraits = Object.freeze({
  rendition: null,
  sound: 'worker',
  hosted: false,
  resamples: false,
  rebuffers: false,
  playAheadS: PLAY_AHEAD_S,
  pausedAheadS: undefined,
  coversTime: true,
  sizeVaries: false,
  viewTellsPlaying: false,
  report: Object.freeze({}),
});

/** The page's own demuxer and decoders, over the file's bytes: the player's plain case, nothing to translate. */
export class PageRoute<Batch> implements DecodeRoute<Batch> {
  readonly traits = PAGE;

  constructor(private readonly options: { readonly deliver: (batch: Batch) => void }) {}

  receive(message: RouteMessage<Batch>): void {
    if (message.type === 'batch') this.options.deliver(message);
  }

  seek(): object {
    return {};
  }

  seeked(): void {}

  cost(): RouteCost {
    return 'decode';
  }

  notify(): void {}

  tick(): void {}

  dispose(): void {}
}
