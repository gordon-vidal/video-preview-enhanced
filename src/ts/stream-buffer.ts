import { Buffer } from 'node:buffer';
import { OggOpus } from './remoteopus';

export const AUDIO_RATE = 48000;
const AUD = Buffer.from([0, 0, 1, 9]); // access unit delimiter (h264_metadata=aud=insert)
const AUD_PREFIX = AUD.subarray(0, 3);
const REUSE_AHEAD_S = 0.5;
export const HISTORY_S = 8;
export const REMOTE_HISTORY_S = 15;
export const SEEK_KEEP_S = 3;
export const HISTORY_MAX_S = 20;
const HISTORY_MAX_BYTES = 64 * 1024 ** 2;
export const MAX_QUEUED_AUDIO = 4 * AUDIO_RATE * 4; // four seconds of unsent stereo s16le
const MAX_REGIONS = 4;

export interface VideoPacket {
  readonly kind: 'packet';
  readonly t: number;
  readonly key: boolean;
  readonly idr: boolean;
  readonly data: Uint8Array;
  readonly enc: number;
}

/** Stored audio from sample `s`: s16le stereo bytes, or one Opus packet of `n` samples from segment `seg`. */
export interface StoredAudio {
  readonly s: number;
  readonly b: Buffer;
  readonly n?: number;
  readonly seg?: number;
  readonly head?: Uint8Array | undefined;
}

/** An archived stretch of a stopped stream that a later seek can play from again. */
export interface Region {
  readonly base: number;
  readonly vBase: number;
  readonly frameIndex: number;
  readonly vAll: VideoPacket[];
  readonly aStore: StoredAudio[];
  readonly aEnd: number;
  readonly head: Uint8Array | undefined;
  readonly videoEnded: boolean;
  readonly audioEnded: boolean;
  readonly bytes: number;
  readonly audio: boolean;
}

export interface SeekHistoryOptions {
  readonly fps?: number;
  readonly hasAudio: boolean;
  readonly audioEncoder?: string | null;
  readonly remote?: boolean;
  readonly cacheBytes?: number;
}

export interface RestoredRegion {
  readonly at: number;
  readonly videoEnded: boolean;
  readonly audioEnded: boolean;
}

export interface ReuseState {
  readonly hasProc: boolean;
  readonly running: boolean;
  readonly videoEnded: boolean;
  readonly detached?: boolean;
  readonly restored?: boolean;
}

export interface OpusAudioOut {
  readonly kind: 'opus';
  readonly t: number;
  readonly sampleRate: number;
  readonly head: Uint8Array | undefined;
  readonly packets: Uint8Array[];
  readonly skip: number;
  readonly samples: number;
}

export interface PcmAudioOut {
  readonly kind: 's16';
  readonly t: number;
  readonly sampleRate: number;
  readonly data: Uint8Array;
}

export type AudioOut = OpusAudioOut | PcmAudioOut;

const audioEnd = (p: StoredAudio): number => p.s + (p.n ?? p.b.length / 4);

export function historyKeepTime(lastT: number, seekT: number, remote = false): number {
  const hist = remote ? REMOTE_HISTORY_S : HISTORY_S;
  return Math.max(lastT - HISTORY_MAX_S, Math.min(lastT - hist, seekT - SEEK_KEEP_S));
}

export class SeekHistoryBuffer {
  remote: boolean;
  fps: number;
  hasAudio: boolean;
  wantsAudio = true;
  audioEncoder: string | null;
  cacheBytes: number;
  regions: Region[] = [];
  regionBytes = 0;
  configuration = '';
  seekT = 0;
  enc = 0;
  base = 0;
  vBase = 0;
  frameIndex = 0;
  vAll: VideoPacket[] = [];
  vNext = 0;
  aNext = 0;
  aSeg = 0;
  aStore: StoredAudio[] = [];
  aEnd = 0;
  ogg: OggOpus | null = null;
  aRest: Buffer = Buffer.alloc(0);
  pending: Buffer = Buffer.alloc(0);
  tsVideoPid = -1;
  tsPts = NaN;
  tsInUnit = false;
  tsChunks: Buffer[] = [];

  constructor({
    fps = 0,
    hasAudio,
    audioEncoder = null,
    remote = false,
    cacheBytes = (remote ? 32 : 12) * 1024 ** 2,
  }: SeekHistoryOptions) {
    this.remote = remote;
    this.fps = fps;
    this.hasAudio = hasAudio;
    this.audioEncoder = audioEncoder;
    this.cacheBytes = cacheBytes;
    this.reset(0);
  }

  reset(t: number): void {
    this.base = t;
    this.vBase = t;
    this.frameIndex = 0;
    this.vAll = [];
    this.vNext = 0;
    this.aNext = 0;
    this.aSeg = 0;
    this.resetAudio(0);
    this.pending = Buffer.alloc(0);
    this.resetTs();
  }

  resetAudio(offset: number): void {
    this.aStore = [];
    this.aEnd = offset;
    this.resumeAudio(offset);
  }

  resumeAudio(offset: number): void {
    const seg = ++this.aSeg;
    this.aEnd = Math.max(this.aEnd || 0, offset);
    if (this.audioEncoder) {
      const ogg = new OggOpus((p) => {
        const s = p.s + offset;
        this.aStore.push({ s, n: p.n, b: p.b, seg, head: ogg.head });
        this.aEnd = Math.max(this.aEnd, s + p.n);
      });
      this.ogg = ogg;
    } else {
      this.ogg = null;
    }
    this.aRest = Buffer.alloc(0);
  }

  setConfiguration(configuration: string): void {
    if (configuration === this.configuration) return;
    this.invalidateRegions();
    this.configuration = configuration;
  }

  invalidateRegions(): void {
    this.regions.length = 0;
    this.regionBytes = 0;
  }

  archive(videoEnded: boolean, audioEnded: boolean): void {
    const audio = this.hasAudio && this.wantsAudio;
    if (!this.configuration || !this.vAll.some((p) => p.key) || (audio && !this.aStore.length)) return;
    const head = this.ogg?.head;
    const bytes =
      this.vAll.reduce((n, p) => n + p.data.byteLength, head?.byteLength ?? 0) +
      this.aStore.reduce((n, p) => n + p.b.byteLength, 0);
    if (bytes > this.cacheBytes) return;
    const { base, vBase, frameIndex, vAll, aStore, aEnd } = this;
    this.regions.push({ base, vBase, frameIndex, vAll, aStore, aEnd, head, videoEnded, audioEnded, bytes, audio });
    this.regionBytes += bytes;
    while (this.regions.length > MAX_REGIONS || this.regionBytes > this.cacheBytes) {
      const oldest = this.regions.shift();
      if (!oldest) break;
      this.regionBytes -= oldest.bytes;
    }
  }

  // Parser fragments belong to the stopped processes.
  restore(t: number, videoEnded: boolean, audioEnded: boolean): RestoredRegion | null {
    for (let i = this.regions.length - 1; i >= 0; i--) {
      const region = this.regions[i];
      if (!region) continue;
      const { base, vBase, frameIndex, vAll, aStore, aEnd, head } = region;
      const k = this.seekIndex(vAll, t, false, true);
      const packet = vAll[k];
      const sample = Math.round((t - base) * AUDIO_RATE);
      const firstSample = aStore[0]?.s ?? Infinity;
      // A region kept while the tile was muted has no sound to play from.
      if (
        !packet ||
        (this.hasAudio && this.wantsAudio && (!region.audio || sample < 0 || sample < firstSample || sample >= aEnd))
      )
        continue;
      this.regions.splice(i, 1);
      this.regionBytes -= region.bytes;
      this.archive(videoEnded, audioEnded);
      this.reset(base);
      this.vBase = vBase;
      this.frameIndex = frameIndex;
      this.vAll = vAll;
      this.vNext = k;
      this.aStore = aStore;
      this.aEnd = aEnd;
      this.aNext = Math.max(0, sample);
      if (this.ogg) this.ogg.head = head;
      return { at: packet.t, videoEnded: region.videoEnded, audioEnded: region.audioEnded };
    }
    return null;
  }

  resetTs(): void {
    this.tsVideoPid = -1;
    this.tsPts = NaN;
    this.tsInUnit = false;
    this.tsChunks = [];
  }

  split(final?: boolean): void {
    const buf = this.pending;
    let start = buf.indexOf(AUD);
    if (start < 0) {
      if (final) this.pending = Buffer.alloc(0);
      return;
    }
    start = start > 0 && buf[start - 1] === 0 ? start - 1 : start;
    for (;;) {
      let next = buf.indexOf(AUD, start + 4);
      if (next < 0) {
        if (final && start < buf.length) this.pushPacket(buf.subarray(start));
        this.pending = final ? Buffer.alloc(0) : Buffer.from(buf.subarray(start));
        return;
      }
      if (buf[next - 1] === 0) next--;
      this.pushPacket(buf.subarray(start, next));
      start = next;
    }
  }

  splitMpegTs(final?: boolean): void {
    const buf = this.pending;
    const at = (i: number): number => buf[i] ?? 0;
    let off = 0;
    while (off + 188 <= buf.length) {
      if (at(off) !== 0x47) {
        off++;
        continue;
      }
      const pusi = (at(off + 1) & 0x40) !== 0;
      const pid = ((at(off + 1) & 0x1f) << 8) | at(off + 2);
      const afc = (at(off + 3) >> 4) & 3;
      if ((afc & 1) !== 0) {
        let p = off + 4;
        if ((afc & 2) !== 0) p += 1 + at(p);
        if (p < off + 188) {
          if (
            pusi &&
            p + 9 <= off + 188 &&
            at(p) === 0 &&
            at(p + 1) === 0 &&
            at(p + 2) === 1 &&
            (at(p + 3) & 0xf0) === 0xe0
          ) {
            if (this.tsVideoPid < 0) this.tsVideoPid = pid;
            if (pid === this.tsVideoPid) {
              this.flushTsUnit();
              const flags = (at(p + 7) >> 6) & 3;
              const hlen = at(p + 8);
              let pts = NaN;
              if (flags >= 2 && p + 14 <= off + 188) {
                const hi = (at(p + 9) >> 1) & 7;
                const lo =
                  ((at(p + 10) << 22) | ((at(p + 11) >> 1) << 15) | (at(p + 12) << 7) | (at(p + 13) >> 1)) >>> 0;
                pts = (hi * 2 ** 30 + lo) / 90000;
              }
              this.tsPts = pts;
              this.tsInUnit = true;
              p += 9 + hlen;
              if (p < off + 188) this.tsChunks.push(Buffer.from(buf.subarray(p, off + 188)));
            }
          } else if (pid === this.tsVideoPid && this.tsInUnit) {
            this.tsChunks.push(Buffer.from(buf.subarray(p, off + 188)));
          }
        }
      }
      off += 188;
    }
    this.pending = final ? Buffer.alloc(0) : Buffer.from(buf.subarray(off));
    if (final) this.flushTsUnit();
  }

  flushTsUnit(): void {
    if (!this.tsInUnit) return;
    this.tsInUnit = false;
    const chunks = this.tsChunks;
    const pts = this.tsPts;
    this.tsChunks = [];
    this.tsPts = NaN;
    const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    if (!chunks.length || !data) return;
    this.pushPacket(data, pts);
  }

  pushPacket(data: Buffer, pts?: number): void {
    let key = false;
    for (let i = data.indexOf(AUD_PREFIX); i >= 0 && i + 3 < data.length; i = data.indexOf(AUD_PREFIX, i + 3)) {
      if (((data[i + 3] ?? 0) & 0x1f) === 5) {
        key = true;
        break;
      }
    }
    const t = pts !== undefined && Number.isFinite(pts) ? pts : this.vBase + this.frameIndex / this.fps;
    this.frameIndex++;
    this.vAll.push({
      kind: 'packet',
      t,
      key,
      idr: key,
      data: new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length)),
      enc: this.enc,
    });
  }

  /** @returns whether enough audio is queued to pause the reader. */
  addAudio(d: Buffer): boolean {
    if (this.audioEncoder) {
      if (!this.ogg) throw new Error('Opus audio arrived after the buffer was cleared');
      this.ogg.push(d);
      return this.aEnd - this.aNext >= 4 * AUDIO_RATE;
    }
    const all = this.aRest.length ? Buffer.concat([this.aRest, d]) : Buffer.from(d);
    const n = Math.floor(all.length / 4);
    this.aRest = Buffer.from(all.subarray(n * 4));
    if (!n) return false;
    this.aStore.push({ s: this.aEnd, b: all.subarray(0, n * 4) });
    this.aEnd += n;
    return (this.aEnd - this.aNext) * 4 >= MAX_QUEUED_AUDIO;
  }

  audioDue(hi: number, audioEnded: boolean): boolean {
    const n = hi - this.aNext;
    if (n < 1) return false;
    return !this.audioEncoder || n >= AUDIO_RATE / 2 || (audioEnded && hi >= this.aEnd);
  }

  takeAudio(hi: number, audioEnded: boolean): AudioOut[] {
    const from = this.aNext;
    const n = hi - from;
    if (!this.audioDue(hi, audioEnded)) return [];
    if (this.audioEncoder) {
      const first = this.aStore.find((p) => audioEnd(p) > from && p.s < hi);
      if (!first) return [];
      const seg = first.seg;
      const segEnd = this.aStore.reduce((m, p) => (p.seg === seg ? Math.max(m, audioEnd(p)) : m), from);
      const batchHi = Math.min(hi, segEnd);
      const batchN = batchHi - from;
      if (batchN < 1) return [];
      const packets = this.aStore.filter((p) => p.seg === seg && audioEnd(p) > from - 3840 && p.s < batchHi);
      const firstPacket = packets[0];
      if (!firstPacket) return [];
      this.aNext = batchHi;
      return [
        {
          kind: 'opus',
          t: this.base + from / AUDIO_RATE,
          sampleRate: AUDIO_RATE,
          head: first.head || this.ogg?.head,
          packets: packets.map((p) => new Uint8Array(p.b)),
          skip: from - firstPacket.s,
          samples: batchN,
        },
      ];
    }
    const data = new Uint8Array(n * 4);
    for (const c of this.aStore) {
      const lo = Math.max(from, c.s);
      const top = Math.min(hi, c.s + c.b.length / 4);
      if (top > lo) data.set(c.b.subarray((lo - c.s) * 4, (top - c.s) * 4), (lo - from) * 4);
    }
    this.aNext = hi;
    return [{ kind: 's16', t: this.base + from / AUDIO_RATE, sampleRate: AUDIO_RATE, data }];
  }

  // The first kept packet must be a keyframe: it must decode.
  trim(): void {
    const lastSent = this.vAll[this.vNext - 1];
    if (!this.vNext || !lastSent) return;
    const keepT = historyKeepTime(lastSent.t, this.seekT, this.remote);
    let k = 0;
    let bytes = 0;
    let firstKey = this.vNext;
    for (let i = this.vNext - 1; i >= 0; i--) {
      const packet = this.vAll[i];
      if (!packet) continue;
      bytes += packet.data.byteLength;
      if (bytes > HISTORY_MAX_BYTES) {
        // A GOP may itself exceed the budget. Drop its sent packets and let older seeks restart.
        k = firstKey;
        break;
      }
      if (!packet.key) continue;
      firstKey = i;
      if (packet.t <= keepT) {
        k = i;
        break;
      }
    }
    if (k > 0) {
      this.vAll.splice(0, k);
      this.vNext -= k;
    }
    const oldest = this.vAll[0];
    const keepFrom = oldest ? Math.round((oldest.t - this.base) * AUDIO_RATE) : this.aNext;
    const sMin =
      Math.max(Math.min(keepFrom, this.aNext), this.aNext - HISTORY_MAX_S * AUDIO_RATE) -
      (this.audioEncoder ? 4800 : 0);
    while (this.aStore[0] && audioEnd(this.aStore[0]) <= sMin) this.aStore.shift();
  }

  reuse(t: number, { hasProc, running, videoEnded, detached, restored }: ReuseState): number | null {
    if (!this.vAll.length || (!hasProc && !videoEnded && !restored)) return null;
    const k = this.seekIndex(this.vAll, t, running, !!restored && !hasProc);
    const packet = this.vAll[k];
    if (!packet) return null;
    const s = Math.max(0, Math.round((t - this.base) * AUDIO_RATE));
    const have = this.aStore[0]?.s ?? this.aEnd;
    if (this.hasAudio && this.wantsAudio && (s < have || (detached && (t < this.base || s >= this.aEnd)))) return null;
    this.vNext = k;
    this.aNext = s;
    return packet.t;
  }

  seekIndex(packets: readonly VideoPacket[], t: number, running: boolean, archived = false): number {
    const lastPacket = packets[packets.length - 1];
    if (!lastPacket) return -1;
    const eps = archived ? 1e-9 : 0.25 / this.fps;
    const last = archived ? packets.reduce((max, p) => Math.max(max, p.t), -Infinity) : lastPacket.t;
    if (t > last + eps && !(running && t <= last + REUSE_AHEAD_S)) return -1;
    for (let i = packets.length - 1; i >= 0; i--) {
      const p = packets[i];
      if (p && p.key && p.t <= t + eps) return i;
    }
    return -1;
  }

  clear(): void {
    this.setConfiguration('');
    this.vAll = [];
    this.aStore = [];
    this.pending = Buffer.alloc(0);
    this.aRest = Buffer.alloc(0);
    this.ogg = null;
    this.resetTs();
  }
}
