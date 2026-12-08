'use strict';

/** Sound less than this far ahead (s, times the rate) is running low. */
export const AUDIO_LOW_S = 0.5;
/** Decoded pictures a read for sound may bring past the picture budget: a quarter of it. */
export const AUDIO_OVERSHOOT = 0.25;
/** Bytes of packets per read for sound alone: small, so each brings few pictures along. */
export const AUDIO_READ_LIMIT = 64 * 1024;

export interface AudioDemandFacts {
  readonly needAudio: boolean;
  readonly soundAheadS: number;
  readonly rate: number;
  readonly playing: boolean;
  /** Decoded picture bytes held now, and the budget for them. */
  readonly bytes: number;
  readonly budget: number;
}

/**
 * Whether playing sound that runs low reads on although the decoded-picture budget is full. Sound and pictures come
 * from one interleaved read, so a full picture budget (4K, a slow sink) used to stop the sound's reads too and the
 * sound ran dry while the pictures were seconds ahead. The overshoot is bounded and the reads are small.
 */
export function audioDemand(o: AudioDemandFacts): { read: boolean; limit: number } {
  const low = o.playing && o.needAudio && o.soundAheadS < AUDIO_LOW_S * Math.max(1, o.rate);
  return { read: low && o.budget > 0 && o.bytes < o.budget * (1 + AUDIO_OVERSHOOT), limit: AUDIO_READ_LIMIT };
}
