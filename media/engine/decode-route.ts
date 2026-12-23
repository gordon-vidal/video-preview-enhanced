import type { RenditionRoute } from './decode-pipeline';
import type { FrameLink } from './native-link';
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
  /** What a seek costs when the page holds nothing of its target. */
  readonly seekCost: 'decode' | 'restart';
  /** Names the route in the decode speed report. */
  readonly report: { readonly native?: true };
}

/** A message of the producer about its pictures and sound; each route takes the ones its producer sends. */
export type RouteMessage<Batch> =
  | (Batch & { readonly type: 'batch' })
  | (FrameLink & { readonly type: 'link' })
  | { readonly type: 'transport' };

export interface RouteSeek {
  readonly t: number;
  readonly playing: boolean;
  /** The producer lost its connection: it has to start over whatever the page holds. */
  readonly recover: boolean;
}

/** What the player does to its decode: starts, or takes the clock in hand while the viewer scrubs. */
export type RouteEvent = 'play' | 'scrub';

/** Where the player's pictures and sound come from, between its transport and one kind of producer. */
export interface DecodeRoute<Batch> {
  readonly traits: RouteTraits;
  receive(message: RouteMessage<Batch>): void;
  /** What the producer's 'seek' command says besides the target. */
  seek(seek: RouteSeek): object;
  notify(event: RouteEvent): void;
  dispose(): void;
}

const PAGE: RouteTraits = Object.freeze({
  rendition: null,
  sound: 'worker',
  hosted: false,
  resamples: false,
  seekCost: 'decode',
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

  notify(): void {}

  dispose(): void {}
}
