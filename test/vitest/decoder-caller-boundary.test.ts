/// <reference lib="dom" />
// The playback core and the page see a decoder as `Decoder` (media/playback/decoder-port.ts): it has no move. A direct
// play, pause, seek, step or setting from controller or page code does not compile; the moves belong to the decoder's
// own contract, DecoderPort, which its EnginePortAdapter drives from the standing Want.
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { PageDecoder } from '../../media/page/types';
import type { Decoder, DecoderPort, FollowerClock, Want } from '../../media/playback/decoder-port';
import type { TilePlayback } from '../../media/playback/tile-playback';

type Move =
  | 'play'
  | 'pause'
  | 'seekFrame'
  | 'seekTime'
  | 'stepFrame'
  | 'setRate'
  | 'setLoop'
  | 'setHidden'
  | 'setFollowerMode';

const WANT: Want = { gen: 1, pos: null, playing: false, rate: 1, loop: false, follow: null, hidden: false };

/** Controller code: what a caller holding the playback core's view of a decoder may write. */
function controller(p: Decoder, clock: FollowerClock): void {
  p.setWant(WANT, clock);
  // @ts-expect-error a caller never plays a decoder: it sends a Want
  p.play();
  // @ts-expect-error pause is a move of the decoder, not of its callers
  p.pause();
  // @ts-expect-error seekFrame is a move of the decoder, not of its callers
  p.seekFrame(0);
  // @ts-expect-error seekTime is a move of the decoder, not of its callers
  p.seekTime(0);
  // @ts-expect-error stepFrame is a move of the decoder, not of its callers
  p.stepFrame(1);
  // @ts-expect-error setRate is a move of the decoder, not of its callers
  p.setRate(2);
  // @ts-expect-error setLoop is a move of the decoder, not of its callers
  p.setLoop(true);
  // @ts-expect-error setHidden is a move of the decoder, not of its callers
  p.setHidden(true);
  // @ts-expect-error setFollowerMode is a move of the decoder, not of its callers
  p.setFollowerMode(clock);
}

/** Page code: a decoder the page made is no wider. */
function page(p: PageDecoder): void {
  // @ts-expect-error setHidden is a move of the decoder, not of its callers
  p.setHidden(true);
  // @ts-expect-error pause is a move of the decoder, not of its callers
  p.pause();
  // @ts-expect-error seekFrame is a move of the decoder, not of its callers
  p.seekFrame(0);
}

describe('the callers of a decoder', () => {
  it('see no move: the playback core, its tiles and the page hold a Decoder', () => {
    expectTypeOf<Extract<keyof Decoder, Move>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof PageDecoder, Move>>().toEqualTypeOf<never>();
    expectTypeOf<Extract<keyof NonNullable<TilePlayback['port']>, Move>>().toEqualTypeOf<never>();
    expect([controller, page].map((caller) => typeof caller)).toEqual(['function', 'function']);
  });

  it('a decoder still implements every move (ADR 0007): its whole contract is DecoderPort', () => {
    expectTypeOf<Extract<keyof DecoderPort, Move>>().toEqualTypeOf<Move>();
    expectTypeOf<DecoderPort>().toMatchTypeOf<Decoder>();
  });
});
