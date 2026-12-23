// One alignment search on a mono downmix for all channels, so stereo images do not drift apart.
// Rate exactly 1 skips the search (output equals input bit for bit); how the input is chunked never changes the output.
// push(planes, t): only the first t after construction or reset() is used; call reset() on seek or gaps.
// Output sample i maps to media time `time + i * rate / sampleRate`, frames at most ±seekMs off.

export interface TimeStretchOptions {
  readonly channels?: number;
  readonly sampleRate?: number;
  readonly frameMs?: number;
  readonly seekMs?: number;
}

export interface StretchedAudio {
  readonly planes: Float32Array[];
  /** Media time of the first sample; null when nothing was emitted. */
  readonly time: number | null;
}

interface Lag {
  readonly at: number;
  readonly score: number;
  readonly dist: number;
}

/** Ties keep the lag nearest the nominal start, which keeps the time mapping tight. */
const better = (a: Lag, b: Lag): boolean => a.score > b.score || (a.score === b.score && a.dist < b.dist);
const WORST: Lag = { at: 0, score: -Infinity, dist: Infinity };

export class TimeStretch {
  readonly channels: number;
  readonly sampleRate: number;
  rate = 1;
  private readonly step: number;
  private readonly hop: number;
  private readonly frame: number;
  private readonly seek: number;
  private readonly win: Float32Array;
  private readonly natDec: Float32Array;
  private readonly candDec: Float32Array;
  private readonly acc: Float32Array[] = [];
  private buf: Float32Array[] = [];
  private mono = new Float32Array(0);
  /** Absolute input index of buf[*][0]. */
  private bufStart = 0;
  private bufLen = 0;
  private totalIn = 0;
  private k = 0;
  /** Nominal start of the next frame (float, absolute input index). */
  private P = 0;
  private prevP = 0;
  /** Actual start of the previous frame. */
  private A = 0;
  /** Media time of absolute input index 0. */
  private t0: number | null = null;
  /** Input index (float) the next output sample maps to. */
  private nextOutIn = 0;

  constructor({ channels = 2, sampleRate = 48000, frameMs = 32, seekMs = 7.5 }: TimeStretchOptions = {}) {
    if (!(channels >= 1 && channels <= 32)) throw new Error('TimeStretch: channels must be 1..32');
    this.channels = channels | 0;
    this.sampleRate = sampleRate;
    // Coarse search on a box-filtered copy decimated to ~6 kHz.
    const step = Math.max(1, Math.round(sampleRate / 6000));
    this.step = step;
    this.hop = Math.max(8 * step, Math.round((sampleRate * frameMs) / 2000 / step) * step);
    this.frame = 2 * this.hop;
    this.seek = Math.max(step, Math.round((sampleRate * seekMs) / 1000 / step) * step);
    const N = this.frame;
    this.win = new Float32Array(N);
    for (let i = 0; i < N; i++) this.win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    const Ld = Math.floor(this.hop / step);
    this.natDec = new Float32Array(Ld);
    this.candDec = new Float32Array(Ld + Math.floor((2 * this.seek) / step) + 2);
    for (let c = 0; c < this.channels; c++) this.acc.push(new Float32Array(N));
    this.reset();
  }

  /** The next push() sets the time base. */
  reset(): void {
    const pad = this.hop + this.seek; // virtual zeros before input sample 0
    const cap = Math.max(1 << 14, 4 * (this.frame + 2 * this.seek));
    this.buf = this.acc.map(() => new Float32Array(cap));
    this.mono = new Float32Array(cap);
    this.bufStart = -pad;
    this.bufLen = pad;
    this.totalIn = 0;
    for (const a of this.acc) a.fill(0);
    this.k = 0;
    this.P = -this.hop;
    this.prevP = 0;
    this.A = 0;
    this.t0 = null;
    this.nextOutIn = 0;
  }

  setRate(r: number): void {
    const rate = Number(r);
    if (!(rate > 0)) return;
    this.rate = Math.min(8, Math.max(0.1, rate));
  }

  get latencySeconds(): number {
    return (this.hop + this.seek + this.rate * this.hop) / this.sampleRate;
  }

  get inputTime(): number {
    return (this.t0 || 0) + this.totalIn / this.sampleRate;
  }

  get outputTime(): number {
    return (this.t0 || 0) + this.nextOutIn / this.sampleRate;
  }

  push(planes: readonly Float32Array[] | null | undefined, t?: number): StretchedAudio {
    if (this.t0 === null) this.t0 = typeof t === 'number' && Number.isFinite(t) ? t : 0;
    const n = planes?.[0]?.length ?? 0;
    if (planes && n) this.append(planes, n);
    return this.run(false);
  }

  flush(): StretchedAudio {
    if (this.t0 === null) return { planes: this.acc.map(() => new Float32Array(0)), time: null };
    return this.run(true);
  }

  private ensure(extra: number): void {
    const need = this.bufLen + extra;
    if (need <= this.mono.length) return;
    let cap = this.mono.length;
    while (cap < need) cap *= 2;
    const grow = (a: Float32Array) => {
      const b = new Float32Array(cap);
      b.set(a.subarray(0, this.bufLen));
      return b;
    };
    this.buf = this.buf.map(grow);
    this.mono = grow(this.mono);
  }

  /** Drop what no future frame can read: below min(natural continuation, P - D). */
  private compact(): void {
    const keepFrom = Math.min(this.k === 0 ? this.bufStart : this.A + this.hop, Math.round(this.P) - this.seek);
    const drop = Math.min(this.bufLen, Math.max(0, keepFrom - this.bufStart));
    if (!(drop > 0 && drop > this.mono.length / 4)) return;
    for (const b of this.buf) b.copyWithin(0, drop, this.bufLen);
    this.mono.copyWithin(0, drop, this.bufLen);
    this.bufStart += drop;
    this.bufLen -= drop;
  }

  private append(planes: readonly Float32Array[], n: number): void {
    this.compact();
    this.ensure(n);
    const C = this.channels;
    const o = this.bufLen;
    const m = this.mono;
    const pc = Math.min(C, planes.length);
    this.buf.forEach((b, c) => {
      const src = planes[c < pc ? c : pc - 1]!;
      b.set(src.length === n ? src : src.subarray(0, n), o);
    });
    m.fill(0, o, o + n);
    for (const b of this.buf) for (let i = 0; i < n; i++) m[o + i]! += b[o + i]!;
    const inv = 1 / C;
    if (C > 1) for (let i = 0; i < n; i++) m[o + i]! *= inv;
    this.bufLen += n;
    this.totalIn += n;
  }

  private appendZeros(n: number): void {
    this.ensure(n);
    const o = this.bufLen;
    for (const b of this.buf) b.fill(0, o, o + n);
    this.mono.fill(0, o, o + n);
    this.bufLen += n;
  }

  private countFrames(): number {
    const end = this.bufStart + this.bufLen;
    let P = this.P;
    let count = 0;
    for (let k = this.k; ; k++) {
      // Frame k reads [A, A + N) with A within Pk ± D.
      const Pk = Math.round(P);
      if ((k === 0 ? Pk + this.frame : Pk + this.seek + this.frame) > end) return count;
      count++;
      P += this.rate * this.hop;
    }
  }

  /** Pads the input with silence and returns how many frames still carry input. */
  private finalFrames(): number {
    const { hop, totalIn: endIn } = this;
    const blocks = Math.ceil(Math.max(0, endIn - this.nextOutIn) / (this.rate * hop)) + 2;
    this.appendZeros(Math.ceil(blocks * this.rate * hop) + this.frame + 2 * this.seek + hop);
    const frames = this.countFrames();
    let { P, prevP, k } = this;
    let f = 0;
    for (; f < frames; f++, k++) {
      if (k >= 1 && prevP + hop >= endIn) break;
      prevP = P;
      P += this.rate * hop;
    }
    return f;
  }

  private run(final: boolean): StretchedAudio {
    const hop = this.hop;
    const endIn = this.totalIn;
    const t0 = this.t0 ?? 0;
    const frames = final ? this.finalFrames() : this.countFrames();
    const emitting = Math.max(0, frames - (this.k === 0 ? 1 : 0));
    const out = this.acc.map(() => new Float32Array(emitting * hop));
    let o = 0;
    let time: number | null = null;
    for (let f = 0; f < frames; f++) {
      const blockIn = this.addFrame();
      if (blockIn === null) continue;
      time ??= t0 + blockIn / this.sampleRate;
      out.forEach((plane, c) => {
        plane.set(this.acc[c]!.subarray(0, hop), o);
      });
      o += hop;
      this.shiftAcc();
    }
    if (this.k >= 1) this.nextOutIn = this.prevP + hop;
    if (!final || time === null) return { planes: out, time };
    const startIn = (time - t0) * this.sampleRate;
    const keep = Math.max(0, Math.min(o, Math.ceil((endIn - startIn) / this.rate - 1e-9)));
    this.nextOutIn = endIn;
    return { planes: out.map((p) => p.subarray(0, keep)), time };
  }

  private shiftAcc(): void {
    for (const a of this.acc) {
      a.copyWithin(0, this.hop);
      a.fill(0, this.hop);
    }
  }

  private nextStart(Pk: number): number {
    if (this.k === 0) return Pk;
    const natural = this.A + this.hop;
    if (this.rate === 1 && Math.abs(natural - Pk) <= this.seek) return natural;
    return this.search(natural, Pk);
  }

  /** Overlap-adds the next frame; returns the input index the emitted block maps to, or null. */
  private addFrame(): number | null {
    const A = this.nextStart(Math.round(this.P));
    const off = A - this.bufStart;
    const w = this.win;
    this.acc.forEach((a, c) => {
      const b = this.buf[c]!;
      for (let i = 0; i < this.frame; i++) a[i]! += b[off + i]! * w[i]!;
    });
    const blockIn = this.k >= 1 ? this.prevP + this.hop : null;
    if (this.k === 0) this.shiftAcc(); // first half maps before input 0: discard
    this.A = A;
    this.prevP = this.P;
    this.P += this.rate * this.hop;
    this.k++;
    return blockIn;
  }

  private decimate(out: Float32Array, from: number, count: number): void {
    const m = this.mono;
    const s = this.step;
    for (let i = 0, o = from; i < count; i++, o += s) {
      let v = 0;
      for (let q = 0; q < s; q++) v += m[o + q]!;
      out[i] = v;
    }
  }

  private search(natural: number, Pk: number): number {
    const base = this.bufStart;
    const lo = Math.max(Pk - this.seek, base);
    const coarse = this.coarseSearch(natural - base, Pk, lo);
    return this.step === 1 ? coarse : this.fineSearch(natural - base, Pk, coarse);
  }

  private coarseSearch(nat: number, Pk: number, lo: number): number {
    const s = this.step;
    const g0 = Pk - Math.floor((Pk - lo) / s) * s; // first grid lag (Pk is on the grid)
    const J = Math.floor((Pk + this.seek - g0) / s) + 1;
    const jP = (Pk - g0) / s;
    const Ld = Math.floor(this.hop / s);
    const nd = this.natDec;
    const cd = this.candDec;
    this.decimate(nd, nat, Ld);
    this.decimate(cd, g0 - this.bufStart, J - 1 + Ld);
    let yy = 0;
    for (let i = 0; i < Ld; i++) yy += cd[i]! * cd[i]!;
    let best: Lag = { ...WORST, at: jP };
    for (let j = 0; j < J; j++) {
      if (j > 0) yy += cd[j + Ld - 1]! * cd[j + Ld - 1]! - cd[j - 1]! * cd[j - 1]!;
      let xy = 0;
      for (let i = 0; i < Ld; i++) xy += nd[i]! * cd[j + i]!;
      const lag = { at: j, score: xy / Math.sqrt(Math.max(yy, 1e-12)), dist: Math.abs(j - jP) };
      if (better(lag, best)) best = lag;
    }
    return g0 + best.at * s;
  }

  private fineSearch(nat: number, Pk: number, c0: number): number {
    const m = this.mono;
    const base = this.bufStart;
    const L = this.hop;
    const f0 = Math.max(Math.max(Pk - this.seek, base), c0 - this.step + 1);
    const f1 = Math.min(Pk + this.seek, c0 + this.step - 1);
    let e = 0;
    for (let i = 0, o = f0 - base; i < L; i++) e += m[o + i]! * m[o + i]!;
    let best: Lag = { ...WORST, at: c0 };
    for (let c = f0; c <= f1; c++) {
      const co = c - base;
      if (c > f0) e += m[co + L - 1]! * m[co + L - 1]! - m[co - 1]! * m[co - 1]!;
      let xy = 0;
      for (let i = 0; i < L; i++) xy += m[nat + i]! * m[co + i]!;
      const lag = { at: c, score: xy / Math.sqrt(Math.max(e, 1e-12)), dist: Math.abs(c - Pk) };
      if (better(lag, best)) best = lag;
    }
    return best.at;
  }
}
