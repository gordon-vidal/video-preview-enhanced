'use strict';

import { PcmBlock, type PcmBuffer } from './pcm-queue';

const ORDER = 8;
/** Of the output rate: 20.2 kHz at 48 kHz; a 36 kHz tone at 96 kHz is then about 79 dB down. */
const CUTOFF = 0.42;

/** One RBJ low-pass section (transposed direct form II), with its state per channel. */
class Biquad {
  private readonly b0: number;
  private readonly b1: number;
  private readonly a1: number;
  private readonly a2: number;
  private readonly z1: Float64Array;
  private readonly z2: Float64Array;

  constructor(cutoff: number, rate: number, q: number, channels: number) {
    const w = (2 * Math.PI * cutoff) / rate;
    const alpha = Math.sin(w) / (2 * q);
    const a0 = 1 + alpha;
    const cos = Math.cos(w);
    this.b0 = (1 - cos) / 2 / a0;
    this.b1 = (1 - cos) / a0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
    this.z1 = new Float64Array(channels);
    this.z2 = new Float64Array(channels);
  }

  run(x: Float32Array, c: number): void {
    const { b0, b1, a1, a2 } = this;
    let z1 = this.z1[c] as number;
    let z2 = this.z2[c] as number;
    for (let i = 0; i < x.length; i++) {
      const v = x[i] as number;
      const y = b0 * v + z1;
      z1 = b1 * v - a1 * y + z2;
      z2 = b0 * v - a2 * y;
      x[i] = y;
    }
    this.z1[c] = z1;
    this.z2[c] = z2;
  }
}

/**
 * Removes what a lower output rate cannot carry before the sinks resample (both interpolate linearly, the worklet and
 * Chromium's AudioBufferSourceNode, so a 36 kHz tone at 96 kHz would play as a full 12 kHz one at 48 kHz). An
 * 8th-order Butterworth low-pass whose state runs on across back-to-back voices, so chunk joints stay seamless.
 */
export class AntiAlias {
  private stream: { rate: number; channels: number; sections: Biquad[]; end: number } | null = null;

  constructor(private readonly tolerance: number) {}

  /**
   * `buf` low-passed for `outRate` (itself when its rate is not higher), placed at `start` (context s, where its first
   * sample would play): a buffer starting where the previous one ended continues its filter state.
   */
  apply(buf: PcmBuffer, start: number, outRate: number): PcmBuffer {
    const rate = buf.sampleRate;
    const channels = buf.numberOfChannels;
    if (!(rate > outRate)) return buf;
    let s = this.stream;
    if (!s || s.rate !== rate || s.channels !== channels || Math.abs(start - s.end) > this.tolerance) {
      const sections = Array.from(
        { length: ORDER / 2 },
        (_, k) =>
          new Biquad(CUTOFF * outRate, rate, 1 / (2 * Math.sin(((2 * k + 1) * Math.PI) / (2 * ORDER))), channels),
      );
      s = { rate, channels, sections, end: start };
      this.stream = s;
    }
    const planes = Array.from({ length: channels }, (_, c) => {
      const x = buf.getChannelData(c).slice();
      for (const section of s.sections) section.run(x, c);
      return x;
    });
    s.end = start + buf.length / rate;
    return new PcmBlock(planes, rate);
  }
}
