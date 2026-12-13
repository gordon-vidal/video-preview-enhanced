import { type PcmSound, trimSound } from './packet-cache';

/** One sound item of a decoder batch: a packet for WebCodecs, or samples the decoder already decoded. */
export type BatchSound =
  | { readonly kind: 'packet'; readonly t: number | null; readonly aid?: number; readonly data: Uint8Array }
  | (PcmSound & { readonly aid?: number })
  | {
      readonly kind: 'pcm';
      readonly t: number | null;
      readonly aid?: number;
      readonly sampleRate: number;
      readonly planes: readonly Float32Array[];
      readonly mask?: number;
    };

export interface DecodedSound {
  readonly t: number;
  readonly sampleRate: number;
  readonly planes: readonly Float32Array[];
  readonly mask: number;
}

/** Who reads the sound: the built-in decoder's worker, native ffmpeg, or a remote stream's host (not read again yet). */
export type SoundRoute = 'worker' | 'native' | 'remote';

export type SoundRefill = 'none' | 'reread' | 'restart';

export interface SoundAt {
  readonly sound: boolean;
  /** The tile is heard; ffmpeg reads only a heard tile's sound, the worker every tile's (one may be chosen while playing). */
  readonly heard: boolean;
  readonly heldEnd: number;
  readonly route: SoundRoute;
}

const READ_PAST_S = 1e-3;
const KEEP_EPS_S = 1e-4;

/** A tile's sound from the decoder, read again where a step back from memory brought back only its pictures. */
export class SoundIntake {
  private readTo = Number.NEGATIVE_INFINITY;
  private reread: { readonly gen: number; pending: number; rewound: boolean } | null = null;

  reset(): void {
    this.readTo = Number.NEGATIVE_INFINITY;
    this.reread = null;
  }

  rereading(gen: number): boolean {
    return this.reread?.gen === gen;
  }

  /** The items of track `audioId` to queue; none of them while a re-read is pending (they were read before it). */
  take<T extends { readonly t?: number | null; readonly aid?: number }>(
    gen: number,
    audio: readonly T[],
    audioId: number | undefined,
  ): T[] {
    const drop = this.rereading(gen);
    const out: T[] = [];
    for (const it of audio) {
      if (it.aid !== undefined && it.aid !== audioId) continue;
      if (typeof it.t === 'number' && it.t > this.readTo) this.readTo = it.t;
      if (!drop) out.push(it);
    }
    return out;
  }

  /** What playing from `t` in presentation `gen` needs; a 'reread' counts as asked for until answer(). */
  plan(t: number, gen: number, at: SoundAt): SoundRefill {
    if (!at.sound || !(this.readTo > t + READ_PAST_S) || at.heldEnd > t) return 'none';
    if (at.route === 'native') return at.heard ? 'restart' : 'none';
    if (at.route !== 'worker') return 'none';
    if (this.reread?.gen === gen) this.reread.pending++;
    else this.reread = { gen, pending: 1, rewound: false };
    return 'reread';
  }

  /** Replies come in order: null until the last pending in the shown presentation, then whether any rewound. */
  answer(gen: number, current: number, rewound: boolean): { readonly rewound: boolean } | null {
    const r = this.reread;
    if (!r || r.gen !== gen || gen !== current) return null;
    r.rewound ||= rewound;
    if (--r.pending > 0) return null;
    this.reread = null;
    return { rewound: r.rewound };
  }

  /** Samples to queue from a decoded item, without what comes before `keepUntil`; null for none (or a packet). */
  static decoded(it: BatchSound, keepUntil: number | undefined): DecodedSound | null {
    if (it.kind === 's16') {
      const cut = keepUntil !== undefined && it.t < keepUntil - KEEP_EPS_S ? trimSound(it, keepUntil) : it;
      if (!cut || cut.kind !== 's16') return null;
      const samples = new DataView(cut.data.buffer, cut.data.byteOffset, cut.data.byteLength);
      const n = cut.data.byteLength / 4;
      const planes = [new Float32Array(n), new Float32Array(n)] as const;
      for (let i = 0; i < n; i++) {
        planes[0][i] = samples.getInt16(i * 4, true) / 32768;
        planes[1][i] = samples.getInt16(i * 4 + 2, true) / 32768;
      }
      return { t: cut.t, sampleRate: cut.sampleRate, planes, mask: 0 };
    }
    if (it.kind !== 'pcm' || it.t === null) return null;
    let { t, planes } = it;
    if (keepUntil !== undefined && t < keepUntil - KEEP_EPS_S) {
      const skip = Math.round((keepUntil - t) * it.sampleRate);
      const first = planes[0];
      if (!first || skip >= first.length) return null;
      planes = planes.map((p) => p.subarray(skip));
      t = keepUntil;
    }
    return { t, sampleRate: it.sampleRate, planes, mask: it.mask ?? 0 };
  }
}
