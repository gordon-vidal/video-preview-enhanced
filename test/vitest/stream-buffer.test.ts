import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  AUDIO_RATE,
  HISTORY_MAX_S,
  HISTORY_S,
  MAX_QUEUED_AUDIO,
  REMOTE_HISTORY_S,
  SEEK_KEEP_S,
  SeekHistoryBuffer,
  historyKeepTime,
} from '../../src/ts/stream-buffer';
import type { OpusAudioOut, PcmAudioOut, SeekHistoryOptions } from '../../src/ts/stream-buffer';

const FPS = 10;
/** One access unit: AUD, then an IDR (nal type 5) or non-IDR (1) slice, `fill` marking it. */
const unit = (key: boolean, fill: number) => Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 1, key ? 0x65 : 0x41, fill, fill]);
const fresh = (opts: Partial<SeekHistoryOptions> = {}) => new SeekHistoryBuffer({ fps: FPS, hasAudio: false, ...opts });
const feed = (b: SeekHistoryBuffer, bytes: Buffer) => {
  b.pending = b.pending.length ? Buffer.concat([b.pending, bytes]) : bytes;
  b.split(false);
};

/** `seconds` of video at FPS with an IDR every `gop` frames, all marked sent. */
function filled(seconds: number, gop: number, opts: Partial<SeekHistoryOptions> = {}) {
  const b = fresh(opts);
  const units: Buffer[] = [];
  for (let i = 0; i < seconds * FPS; i++) units.push(unit(i % gop === 0, i & 0xff));
  feed(b, Buffer.concat(units));
  b.split(true);
  b.vNext = b.vAll.length;
  return b;
}

/** A 188-byte transport packet whose adaptation field stuffs it to exactly `payload`. */
function tsPacket(pid: number, pusi: boolean, payload: Buffer): Buffer {
  const stuffing = 188 - 4 - 1 - payload.length;
  const adaptation = stuffing > 0 ? [stuffing, 0, ...new Array<number>(stuffing - 1).fill(0xff)] : [0];
  return Buffer.from([0x47, (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f), pid & 0xff, 0x30, ...adaptation, ...payload]);
}

/** A video PES header carrying `pts` (90 kHz ticks), then `es`. */
function pes(pts: number, es: Buffer, streamId = 0xe0): Buffer {
  const hi = Math.floor(pts / 2 ** 30) & 7;
  const lo = pts % 2 ** 30;
  return Buffer.concat([
    Buffer.from([
      0,
      0,
      1,
      streamId,
      0,
      0,
      0x80,
      0x80,
      5,
      0x21 | (hi << 1),
      (lo >> 22) & 0xff,
      (((lo >> 15) & 0x7f) << 1) | 1,
      (lo >> 7) & 0xff,
      ((lo & 0x7f) << 1) | 1,
    ]),
    es,
  ]);
}

/** One Ogg page holding whole `packets` (each under 255 bytes). */
function oggPage(packets: readonly Buffer[], granule = 0n, flags = 0): Buffer {
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'ascii');
  header[5] = flags;
  header.writeBigUInt64LE(granule, 6);
  header[26] = packets.length;
  return Buffer.concat([header, Buffer.from(packets.map((p) => p.length)), ...packets]);
}

const PRE_SKIP = 312;
const opusHead = () => {
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'ascii');
  head[8] = 1;
  head[9] = 2;
  head.writeUInt16LE(PRE_SKIP, 10);
  head.writeUInt32LE(48000, 12);
  return head;
};
/** A 20 ms CELT packet (config 31, one frame): 960 samples. */
const opusPacket = (fill: number) => Buffer.from([31 << 3, fill, fill]);
const opusStream = (count: number) =>
  Buffer.concat([
    oggPage([opusHead()], 0n, 2),
    oggPage([Buffer.from('OpusTags\0\0\0\0\0\0\0\0', 'ascii')]),
    oggPage(Array.from({ length: count }, (_, i) => opusPacket(i & 0xff))),
  ]);

describe('historyKeepTime', () => {
  it('keeps the recent history or back to just before the seek, within the cap', () => {
    expect(historyKeepTime(30, 0)).toBe(30 - HISTORY_MAX_S);
    expect(historyKeepTime(30, 25)).toBe(30 - HISTORY_S);
    expect(historyKeepTime(30, 15)).toBe(15 - SEEK_KEEP_S);
    expect(historyKeepTime(30, 25, true)).toBe(30 - REMOTE_HISTORY_S);
  });
});

describe('split (Annex B)', () => {
  it('cuts at access unit delimiters, keeping the unfinished last unit', () => {
    const b = fresh();
    feed(b, Buffer.concat([Buffer.from([7, 7]), unit(true, 1), unit(false, 2), unit(false, 3)]));
    expect(b.vAll.map((p) => p.key)).toEqual([true, false]);
    expect(b.vAll.map((p) => p.t)).toEqual([0, 0.1]);
    expect(Buffer.from(b.vAll[0]?.data ?? [])).toEqual(unit(true, 1));
    expect(b.pending).toEqual(unit(false, 3));
    b.split(true);
    expect(b.vAll).toHaveLength(3);
    expect(b.pending).toHaveLength(0);
  });

  it('starts a unit at a three-byte delimiter', () => {
    const b = fresh();
    const three = Buffer.from([0, 0, 1, 9, 0xf0, 0, 0, 1, 0x65, 4]);
    feed(b, Buffer.concat([three, unit(false, 5)]));
    b.split(true);
    expect(b.vAll.map((p) => Buffer.from(p.data))).toEqual([three, unit(false, 5)]);
  });

  it('times packets from vBase at the frame rate and stamps the encoder generation', () => {
    const b = fresh();
    b.vBase = 3;
    b.enc = 2;
    feed(b, Buffer.concat([unit(true, 1), unit(false, 2), unit(false, 3)]));
    b.split(true);
    expect(b.vAll.map((p) => +p.t.toFixed(6))).toEqual([3, 3.1, 3.2]);
    expect(b.vAll.every((p) => p.enc === 2 && p.kind === 'packet' && p.idr === p.key)).toBe(true);
    expect(b.frameIndex).toBe(3);
  });

  it('copies packet bytes out of the shared chunk', () => {
    const b = fresh();
    const bytes = Buffer.concat([unit(true, 1), unit(false, 2)]);
    feed(b, bytes);
    b.split(true);
    bytes.fill(0xaa);
    expect(b.vAll[0]?.data[10]).toBe(1);
  });

  it('keeps or drops bytes without any delimiter', () => {
    const b = fresh();
    feed(b, Buffer.from([1, 2, 3]));
    expect(b.pending).toHaveLength(3);
    b.split(true);
    expect(b.pending).toHaveLength(0);
    expect(b.vAll).toHaveLength(0);
  });
});

describe('splitMpegTs', () => {
  const idr = Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 0x65, 1, 2]);
  const slice = Buffer.from([0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 0x41, 3]);

  it('takes each video PES as one packet with its PTS', () => {
    const b = fresh();
    b.pending = Buffer.concat([
      tsPacket(0x100, true, pes(135000, idr)),
      tsPacket(0x101, true, pes(90000, Buffer.from([9, 9]), 0xc0)),
      tsPacket(0x100, true, pes(144000, slice.subarray(0, 6))),
      tsPacket(0x100, false, slice.subarray(6)),
    ]);
    b.splitMpegTs(false);
    expect(b.vAll).toHaveLength(1);
    expect(b.vAll[0]).toMatchObject({ t: 1.5, key: true });
    expect(Buffer.from(b.vAll[0]?.data ?? [])).toEqual(idr);
    expect(b.tsVideoPid).toBe(0x100);
    b.splitMpegTs(true);
    expect(b.vAll).toHaveLength(2);
    expect(b.vAll[1]).toMatchObject({ t: 1.6, key: false });
    expect(Buffer.from(b.vAll[1]?.data ?? [])).toEqual(slice);
    expect(b.tsInUnit).toBe(false);
  });

  it('reads PTS beyond 2^30 ticks', () => {
    const b = fresh();
    const pts = 2 ** 32 + 9000;
    b.pending = tsPacket(0x41, true, pes(pts, idr));
    b.splitMpegTs(true);
    expect(b.vAll[0]?.t).toBeCloseTo(pts / 90000, 9);
  });

  it('resynchronises on 0x47 and keeps a partial transport packet', () => {
    const b = fresh();
    const packet = tsPacket(0x100, true, pes(9000, idr));
    b.pending = Buffer.concat([Buffer.from([1, 2, 3]), packet, packet.subarray(0, 100)]);
    b.splitMpegTs(false);
    expect(b.pending).toHaveLength(100);
    expect(b.tsInUnit).toBe(true);
    b.splitMpegTs(true);
    expect(b.vAll.map((p) => p.t)).toEqual([0.1]);
    expect(b.pending).toHaveLength(0);
  });

  it('falls back to the frame clock without a PTS, and resetTs forgets the stream', () => {
    const b = fresh();
    const noPts = Buffer.concat([Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0, 0]), idr]);
    b.pending = tsPacket(0x100, true, noPts);
    b.splitMpegTs(true);
    expect(b.vAll[0]?.t).toBe(0);
    b.resetTs();
    expect(b.tsVideoPid).toBe(-1);
    expect(b.tsChunks).toEqual([]);
  });
});

describe('reuse and seekIndex', () => {
  it('starts from the keyframe at or before t', () => {
    const b = filled(3, 10);
    expect(b.reuse(1.55, { hasProc: true, running: false, videoEnded: false })).toBe(1);
    expect(b.vNext).toBe(10);
    expect(b.aNext).toBe(Math.round(1.55 * AUDIO_RATE));
  });

  it('misses beyond the end unless the running process will soon get there', () => {
    const b = filled(3, 10);
    expect(b.reuse(3.5, { hasProc: true, running: false, videoEnded: false })).toBeNull();
    expect(b.reuse(3.2, { hasProc: true, running: true, videoEnded: false })).toBe(2);
    expect(b.reuse(3.5, { hasProc: true, running: true, videoEnded: false })).toBeNull();
  });

  it('needs a process, an ended stream or a restored region', () => {
    const b = filled(3, 10);
    expect(b.reuse(1, { hasProc: false, running: false, videoEnded: false })).toBeNull();
    expect(b.reuse(1, { hasProc: false, running: false, videoEnded: true })).toBe(1);
    expect(b.reuse(1, { hasProc: false, running: false, videoEnded: false, restored: true })).toBe(1);
    expect(fresh().reuse(0, { hasProc: true, running: true, videoEnded: false })).toBeNull();
  });

  it('needs the sound too when the tile plays it', () => {
    const b = filled(3, 10, { hasAudio: true });
    b.aStore = [{ s: 2 * AUDIO_RATE, b: Buffer.alloc(4) }];
    b.aEnd = 2.2 * AUDIO_RATE;
    const live = { hasProc: true, running: false, videoEnded: false };
    expect(b.reuse(1, live)).toBeNull();
    expect(b.reuse(2.5, live)).toBe(2);
    expect(b.reuse(2.1, { ...live, detached: true })).toBe(2);
    expect(b.reuse(2.5, { ...live, detached: true })).toBeNull();
    b.wantsAudio = false;
    expect(b.reuse(1, live)).toBe(1);
  });

  it('matches archived packets exactly and live ones within a quarter frame', () => {
    const b = fresh();
    const packets = [{ kind: 'packet' as const, t: 1, key: true, idr: true, data: new Uint8Array(1), enc: 0 }];
    expect(b.seekIndex(packets, 0.98, false)).toBe(0);
    expect(b.seekIndex(packets, 0.98, false, true)).toBe(-1);
    expect(b.seekIndex(packets, 1.02, false)).toBe(0);
    expect(b.seekIndex(packets, 1.03, false)).toBe(-1);
    expect(b.seekIndex([], 1, true)).toBe(-1);
  });
});

describe('trim', () => {
  it('keeps the sent history from a keyframe', () => {
    const b = filled(30, 20);
    b.trim();
    const first = b.vAll[0];
    expect(first?.key).toBe(true);
    expect(first?.t).toBeCloseTo(8, 9);
    expect(b.vNext).toBe(b.vAll.length);
  });

  it('does nothing before anything was sent', () => {
    const b = filled(30, 20);
    b.vNext = 0;
    b.trim();
    expect(b.vAll).toHaveLength(300);
  });

  it('drops the sound before the oldest kept picture, at most 20 s back', () => {
    const b = filled(30, 20, { hasAudio: true });
    for (let s = 0; s < 30; s++) b.addAudio(Buffer.alloc(AUDIO_RATE * 4));
    b.aNext = 20 * AUDIO_RATE;
    b.trim();
    expect(b.aStore[0]?.s).toBe(8 * AUDIO_RATE);
    b.aNext = b.aEnd;
    b.trim();
    expect(b.aStore[0]?.s).toBe((30 - HISTORY_MAX_S) * AUDIO_RATE);
  });
});

describe('PCM audio', () => {
  it('stores whole stereo s16 samples and carries the rest', () => {
    const b = fresh({ hasAudio: true });
    expect(b.addAudio(Buffer.alloc(6))).toBe(false);
    expect(b.aEnd).toBe(1);
    expect(b.aRest).toHaveLength(2);
    expect(b.addAudio(Buffer.alloc(2))).toBe(false);
    expect(b.aEnd).toBe(2);
    expect(b.addAudio(Buffer.alloc(1))).toBe(false);
    expect(b.aEnd).toBe(2);
  });

  it('asks to pause once four seconds are queued', () => {
    const b = fresh({ hasAudio: true });
    expect(b.addAudio(Buffer.alloc(MAX_QUEUED_AUDIO - 4))).toBe(false);
    expect(b.addAudio(Buffer.alloc(4))).toBe(true);
  });

  it('hands out the samples between aNext and hi across chunks', () => {
    const b = fresh({ hasAudio: true });
    b.base = 2;
    b.addAudio(Buffer.from([1, 0, 1, 0, 2, 0, 2, 0]));
    b.addAudio(Buffer.from([3, 0, 3, 0]));
    b.aNext = 1;
    const [out] = b.takeAudio(3, false) as PcmAudioOut[];
    expect(out).toEqual({
      kind: 's16',
      t: 2 + 1 / AUDIO_RATE,
      sampleRate: AUDIO_RATE,
      data: new Uint8Array([2, 0, 2, 0, 3, 0, 3, 0]),
    });
    expect(b.aNext).toBe(3);
    expect(b.takeAudio(3, false)).toEqual([]);
  });
});

describe('Opus audio', () => {
  const opus = () => fresh({ hasAudio: true, audioEncoder: 'libopus' });

  it('stores Ogg packets on the sample clock after pre-skip', () => {
    const b = opus();
    expect(b.addAudio(opusStream(10))).toBe(false);
    expect(b.aStore).toHaveLength(10);
    expect(b.aStore[0]).toMatchObject({ s: -PRE_SKIP, n: 960, seg: 1 });
    expect(b.aEnd).toBe(10 * 960 - PRE_SKIP);
    expect(Array.from(b.ogg?.head?.subarray(10, 12) ?? [])).toEqual([0, 0]);
  });

  it('waits for half a second unless it is the final remainder of ended sound', () => {
    const b = opus();
    b.addAudio(opusStream(10));
    const all = 10 * 960 - PRE_SKIP;
    expect(b.audioDue(all, false)).toBe(false);
    expect(b.takeAudio(all, false)).toEqual([]);
    expect(b.audioDue(all - 1, true)).toBe(false);
    expect(b.takeAudio(all - 1, true)).toEqual([]);
    expect(b.aNext).toBe(0);
    expect(b.audioDue(all, true)).toBe(true);
  });

  it('sends the final remainder of ended sound in one item', () => {
    const b = opus();
    b.addAudio(opusStream(10));
    const all = 10 * 960 - PRE_SKIP;
    const [out] = b.takeAudio(all, true) as OpusAudioOut[];
    expect(out).toMatchObject({ kind: 'opus', t: 0, sampleRate: AUDIO_RATE, skip: PRE_SKIP, samples: all });
    expect(out?.packets).toHaveLength(10);
    expect(out?.head).toBe(b.aStore[0]?.head);
  });

  it('includes the packets of the decoder warm-up before aNext', () => {
    const b = opus();
    expect(b.addAudio(opusStream(60))).toBe(false);
    b.aNext = 9600;
    const [out] = b.takeAudio(48000, false) as OpusAudioOut[];
    const firstS = -PRE_SKIP + 960 * 6;
    expect(out?.skip).toBe(9600 - firstS);
    expect(out?.samples).toBe(48000 - 9600);
    expect(b.aNext).toBe(48000);
  });

  it('asks to pause after four seconds of packets', () => {
    const b = opus();
    expect(b.addAudio(opusStream(201))).toBe(true);
  });

  it('starts a new segment at the resume offset and batches one segment at a time', () => {
    const b = opus();
    b.addAudio(opusStream(30));
    b.resumeAudio(48000);
    b.addAudio(opusStream(30));
    expect(b.aStore.at(-1)).toMatchObject({ seg: 2 });
    expect(b.aStore.find((p) => p.seg === 2)?.s).toBe(48000 - PRE_SKIP);
    const [out] = b.takeAudio(80000, true) as OpusAudioOut[];
    expect(out?.samples).toBe(30 * 960 - PRE_SKIP);
  });

  it('sends a short end of a segment once half a second is due across it, then the next segment', () => {
    const b = opus();
    b.addAudio(opusStream(15));
    const segEnd = 15 * 960 - PRE_SKIP;
    b.resumeAudio(segEnd);
    b.addAudio(opusStream(30));
    expect(b.takeAudio(segEnd + 1000, false)).toEqual([]);
    const [end] = b.takeAudio(AUDIO_RATE / 2, false) as OpusAudioOut[];
    expect(end).toMatchObject({ t: 0, samples: segEnd });
    expect(b.audioDue(AUDIO_RATE / 2, false)).toBe(false);
    const [next] = b.takeAudio(segEnd + AUDIO_RATE / 2, false) as OpusAudioOut[];
    expect(next).toMatchObject({ t: segEnd / AUDIO_RATE, samples: AUDIO_RATE / 2 });
    expect(next?.skip).toBe(PRE_SKIP);
  });

  it('refuses sound after clear()', () => {
    const b = opus();
    b.clear();
    expect(b.ogg).toBeNull();
    expect(() => b.addAudio(opusStream(1))).toThrow();
  });
});

describe('regions', () => {
  it('archives a stopped stream and restores it for a seek into it', () => {
    const b = filled(3, 10);
    b.setConfiguration('cfg');
    b.archive(true, false);
    expect(b.regions).toHaveLength(1);
    b.reset(10);
    const at = b.restore(1.5, false, false);
    expect(at).toEqual({ at: 1, videoEnded: true, audioEnded: false });
    expect(b.regions).toHaveLength(0);
    expect(b.vAll).toHaveLength(30);
    expect(b.vNext).toBe(10);
    expect(b.base).toBe(0);
  });

  it('archives nothing without a configuration, a keyframe or the needed sound', () => {
    const b = filled(3, 10);
    b.archive(false, false);
    expect(b.regions).toHaveLength(0);
    const sound = filled(3, 10, { hasAudio: true });
    sound.setConfiguration('cfg');
    sound.archive(false, false);
    expect(sound.regions).toHaveLength(0);
  });

  it('skips regions too big for the cache and evicts the oldest beyond four', () => {
    const big = filled(3, 10, { cacheBytes: 100 });
    big.setConfiguration('cfg');
    big.archive(false, false);
    expect(big.regions).toHaveLength(0);
    const b = filled(1, 10);
    b.setConfiguration('cfg');
    for (let i = 0; i < 6; i++) b.archive(false, false);
    expect(b.regions).toHaveLength(4);
    expect(b.regionBytes).toBe(4 * 10 * 12);
  });

  it('drops every region when the configuration changes', () => {
    const b = filled(1, 10);
    b.setConfiguration('cfg');
    b.archive(false, false);
    b.setConfiguration('cfg');
    expect(b.regions).toHaveLength(1);
    b.setConfiguration('other');
    expect(b.regions).toHaveLength(0);
    expect(b.regionBytes).toBe(0);
  });

  it('does not restore a muted region for a tile that plays sound', () => {
    const b = filled(3, 10, { hasAudio: true });
    b.setConfiguration('cfg');
    b.wantsAudio = false;
    b.archive(false, false);
    b.wantsAudio = true;
    expect(b.restore(1, false, false)).toBeNull();
    b.wantsAudio = false;
    expect(b.restore(1, false, false)).toMatchObject({ at: 1 });
  });

  it('archives the current history before restoring another region', () => {
    const b = filled(2, 10);
    b.setConfiguration('cfg');
    b.archive(false, false);
    b.reset(5);
    b.vBase = 5;
    feed(b, Buffer.concat([unit(true, 1), unit(false, 2), unit(false, 3)]));
    b.split(true);
    expect(b.restore(1.2, false, false)).toMatchObject({ at: 1 });
    expect(b.regions).toHaveLength(1);
    expect(b.regions[0]?.base).toBe(5);
  });

  it('clear() forgets packets, sound and regions', () => {
    const b = filled(1, 10, { hasAudio: true });
    b.setConfiguration('cfg');
    b.addAudio(Buffer.alloc(8));
    b.archive(false, false);
    b.pending = Buffer.from([1]);
    b.clear();
    expect(b.configuration).toBe('');
    expect(b.regions).toHaveLength(0);
    expect(b.vAll).toHaveLength(0);
    expect(b.aStore).toHaveLength(0);
    expect(b.pending).toHaveLength(0);
  });
});

describe('stream history scenarios', () => {
  const AUD_TO_AUD = Buffer.concat([unit(true, 1), unit(false, 2), unit(false, 3)]);
  const running = { hasProc: true, running: true, videoEnded: false };

  /** `seconds` of video with an IDR every `gop` frames, none sent yet. */
  const unsent = (seconds: number, gop: number, opts: Partial<SeekHistoryOptions> = {}) => {
    const b = filled(seconds, gop, opts);
    b.vNext = 0;
    return b;
  };

  it('gives the same packets for every way of cutting the stream in two', () => {
    for (let cut = 1; cut < AUD_TO_AUD.length; cut++) {
      const b = fresh();
      feed(b, AUD_TO_AUD.subarray(0, cut));
      feed(b, AUD_TO_AUD.subarray(cut));
      expect(b.vAll, `cut ${cut}: the last unit waits for its end`).toHaveLength(2);
      b.split(true);
      expect(b.vAll).toHaveLength(3);
      expect(b.pending).toHaveLength(0);
      expect(b.vAll.map((p) => p.key)).toEqual([true, false, false]);
      expect(Buffer.concat(b.vAll.map((p) => Buffer.from(p.data))).equals(AUD_TO_AUD)).toBe(true);
      expect(b.vAll.map((p) => p.t)).toEqual([0, 0.1, 0.2]);
    }
  });

  it('starts at the first unit when stray bytes come before it', () => {
    const b = fresh();
    feed(b, Buffer.concat([Buffer.from([7, 7, 7]), AUD_TO_AUD]));
    expect(b.vAll[0]?.data[0]).toBe(0);
  });

  it('times packets from a later base', () => {
    const b = fresh();
    b.vBase = 2;
    feed(b, AUD_TO_AUD);
    b.split(true);
    expect(b.vAll.map((p) => +p.t.toFixed(3))).toEqual([2, 2.1, 2.2]);
    expect(b.frameIndex).toBe(3);
  });

  it('splits MPEG-TS fed in odd-sized chunks, with B-frame PTS and a PTS far into the stream', () => {
    const idr = Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x99]);
    const bframe = Buffer.from([0, 0, 0, 1, 0x41, 0xaa, 0xbb]);
    const stream = Buffer.concat([
      tsPacket(0x100, true, pes(Math.round(0.12 * 90000), idr)),
      tsPacket(0x100, true, pes(Math.round(0.04 * 90000), bframe)),
      tsPacket(0x100, true, pes(Math.round(12000.25 * 90000), idr)),
    ]);
    const b = fresh();
    for (let i = 0; i < stream.length; i += 73) {
      const chunk = stream.subarray(i, i + 73);
      b.pending = b.pending.length ? Buffer.concat([b.pending, chunk]) : chunk;
      b.splitMpegTs(false);
    }
    b.splitMpegTs(true);
    expect(b.vAll).toHaveLength(3);
    expect(b.vAll[2]?.t).toBe(12000.25);
    expect(b.vAll[0]?.key).toBe(true);
    expect(b.vAll[0]?.t).toBeCloseTo(0.12, 4);
    expect(b.vAll[1]?.key).toBe(false);
    expect(b.vAll[1]?.t).toBeCloseTo(0.04, 4);
  });

  it('retains the oldest complete GOP inside the byte budget and never drops unsent packets', () => {
    const b = fresh({ remote: true });
    const data = new Uint8Array(1024 ** 2);
    for (let i = 0; i < 120; i++)
      b.vAll.push({ kind: 'packet', t: i / FPS, key: i % 10 === 0, idr: i % 10 === 0, data, enc: 0 });
    const queued = b.vAll.slice(110);
    b.vNext = 110;
    b.trim();
    expect(b.vAll[0]?.key).toBe(true);
    expect(b.vAll[0]?.t).toBe(5);
    expect(b.vAll.slice(0, b.vNext).reduce((n, p) => n + p.data.byteLength, 0)).toBeLessThanOrEqual(64 * 1024 ** 2);
    expect(b.vAll.slice(b.vNext)).toEqual(queued);

    b.vAll = b.vAll.map((p) => ({ ...p, key: false, idr: false }));
    b.vNext = b.vAll.length;
    b.trim();
    expect(b.vNext).toBe(0);
  });

  it('trims behind the last sent packet by history, seek target and link kind', () => {
    const sent = (opts: Partial<SeekHistoryOptions>, seekT: number) => {
      const b = filled(40, 10, opts);
      b.seekT = seekT;
      b.trim();
      return b;
    };
    const a = sent({}, 39);
    expect(a.vAll[0]?.t).toBe(31);
    expect(a.vAll[0]?.key).toBe(true);
    expect(a.vNext).toBe(a.vAll.length);
    expect(sent({}, 30).vAll[0]?.t).toBe(27);
    expect(sent({}, 0).vAll[0]?.t).toBe(19);
    expect(sent({ remote: true }, 39).vAll[0]?.t).toBe(24);
    const none = unsent(40, 10);
    none.trim();
    expect(none.vAll).toHaveLength(400);
  });

  it('drops sound before the kept video when trimming', () => {
    const b = filled(40, 10);
    b.seekT = 39;
    b.addAudio(Buffer.alloc(40 * AUDIO_RATE * 4));
    b.aNext = Math.round(39.9 * AUDIO_RATE);
    b.trim();
    const first = b.aStore[0] as { s: number; b: Buffer } | undefined;
    expect(first === undefined || first.s + first.b.length / 4 > Math.round(34 * AUDIO_RATE)).toBe(true);
  });

  it('takes PCM out of memory and pauses the pipe at four seconds queued', () => {
    const b = fresh({ hasAudio: true });
    expect(b.addAudio(Buffer.alloc(6))).toBe(false);
    b.addAudio(Buffer.alloc(2));
    expect(b.aEnd).toBe(2);
    expect(b.addAudio(Buffer.alloc(4 * AUDIO_RATE * 4))).toBe(true);
    const out = b.takeAudio(AUDIO_RATE, true) as PcmAudioOut[];
    expect(out).toHaveLength(1);
    expect(out[0]?.kind).toBe('s16');
    expect(out[0]?.data.length).toBe(AUDIO_RATE * 4);
    expect(b.aNext).toBe(AUDIO_RATE);
    expect(b.takeAudio(AUDIO_RATE, true)).toEqual([]);
  });

  it('reuses memory for a seek back, just past what was read while ffmpeg runs, and for an ended stream', () => {
    const b = unsent(10, 10);
    b.vNext = 60;
    expect(b.reuse(3.4, running)).toBe(3);
    expect(b.vNext).toBe(30);
    expect(b.aNext).toBe(Math.round(3.4 * AUDIO_RATE));
    expect(b.reuse(9.9 + 0.4, running)).toBe(9);
    expect(b.reuse(9.9 + 0.6, running)).toBeNull();
    expect(b.reuse(12, { hasProc: true, running: false, videoEnded: false })).toBeNull();
    expect(b.reuse(3, { hasProc: false, running: false, videoEnded: false })).toBeNull();
    expect(b.reuse(3, { hasProc: false, running: false, videoEnded: true })).toBe(3);
  });

  it('misses a seek to history that was trimmed away, and to sound that is gone', () => {
    const c = filled(40, 10);
    c.seekT = 39;
    c.trim();
    expect(c.reuse(5, running)).toBeNull();
    const d = unsent(10, 10, { hasAudio: true });
    d.vNext = 60;
    d.aStore = [{ s: 3 * AUDIO_RATE, b: Buffer.alloc(4) }];
    expect(d.reuse(1, running)).toBeNull();
    expect(d.reuse(4, running)).toBe(4);
  });

  it('resets to a base and clear() drops the Ogg reader and every buffer', () => {
    const b = filled(2, 10, { audioEncoder: 'libopus', hasAudio: true });
    expect(b.ogg).toBeTruthy();
    b.reset(5);
    expect([b.base, b.vBase, b.vAll.length, b.vNext, b.aNext, b.aEnd, b.frameIndex]).toEqual([5, 5, 0, 0, 0, 0, 0]);
    b.clear();
    expect(b.ogg).toBeNull();
    expect(b.pending.length + b.aRest.length).toBe(0);
  });

  describe('regions', () => {
    const addRegion = (
      b: SeekHistoryBuffer,
      t: number,
      { videoEnded = false, audioEnded = !b.hasAudio, audioSeconds = 0 } = {},
    ) => {
      b.reset(t);
      feed(b, AUD_TO_AUD);
      b.split(true);
      if (audioSeconds) b.addAudio(Buffer.alloc(audioSeconds * AUDIO_RATE * 4));
      b.archive(videoEnded, audioEnded);
      b.reset(0);
    };

    it('bounces between archived regions and resumes an unfinished picture at the first missing frame', () => {
      const b = fresh();
      b.setConfiguration('cpu');
      addRegion(b, 10);
      addRegion(b, 30, { videoEnded: true });
      expect(b.restore(20, false, true)).toBeNull();
      expect(b.restore(30.201, false, true)).toBeNull();
      for (let i = 0; i < 3; i++) {
        expect(b.restore(10.1, true, true)).toEqual({ at: 10, videoEnded: false, audioEnded: true });
        expect(b.vAll[b.vNext]?.key).toBe(true);
        expect(b.vBase + b.frameIndex / FPS).toBe(10.3);
        expect(b.restore(30.2, false, true)).toEqual({ at: 30, videoEnded: true, audioEnded: true });
      }
    });

    it('evicts the least recently used region by bytes, and keeps at most four', () => {
      const b = fresh({ cacheBytes: 2 * AUD_TO_AUD.length });
      b.setConfiguration('cpu');
      addRegion(b, 10);
      addRegion(b, 20);
      expect(b.restore(10, false, true)).toBeTruthy();
      b.archive(false, true);
      addRegion(b, 30);
      expect(b.restore(20, false, true)).toBeNull();
      expect(b.restore(10, false, true)).toBeTruthy();
      b.clear();
      expect(b.restore(30, false, true)).toBeNull();
      expect(b.regionBytes).toBe(0);

      const c = fresh();
      c.setConfiguration('cpu');
      for (let i = 1; i <= 5; i++) addRegion(c, i);
      expect(c.restore(1, false, true)).toBeNull();
      expect(c.restore(2, false, true)).toBeTruthy();
    });

    it.each<[number, number | string | null]>([
      [0, 1280],
      [1, 720],
      [2, 2100],
      [3, 1],
      [4, 'gpu-full'],
      [5, 'libopus'],
    ])('drops its regions when configuration field %i changes', (field, changed) => {
      const configuration: Array<number | string | null> = [1920, 1080, 5000, 0, 'cpu', null];
      const b = fresh();
      b.setConfiguration(JSON.stringify(configuration));
      addRegion(b, 10);
      const next = configuration.slice();
      next[field] = changed;
      b.setConfiguration(JSON.stringify(next));
      expect(b.restore(10, false, true)).toBeNull();
      expect(b.regionBytes).toBe(0);
    });

    it('restores only where the archived sound covers the target and counts sound toward the byte budget', () => {
      const b = fresh({ hasAudio: true });
      b.setConfiguration('cpu');
      addRegion(b, 10, { audioSeconds: 0.2 });
      expect(b.restore(10.2, false, false)).toBeNull();
      expect(b.restore(10.1, false, false)).toEqual({ at: 10, videoEnded: false, audioEnded: false });
      expect(b.aNext).toBe(AUDIO_RATE / 10);
      const [audio] = b.takeAudio(b.aEnd, true) as PcmAudioOut[];
      expect(audio?.t).toBe(10.1);
      expect(audio?.data.length).toBe((AUDIO_RATE * 4) / 10);
      b.resetAudio(b.aNext);
      b.addAudio(Buffer.alloc(4));
      expect((b.takeAudio(b.aEnd, false) as PcmAudioOut[])[0]?.t).toBe(10.2);

      const small = fresh({ hasAudio: true, cacheBytes: AUD_TO_AUD.length });
      small.setConfiguration('cpu');
      addRegion(small, 10, { audioSeconds: 0.2 });
      expect(small.restore(10, false, false)).toBeNull();

      const trimmed = fresh({ hasAudio: true });
      trimmed.setConfiguration('cpu');
      trimmed.reset(10);
      feed(trimmed, AUD_TO_AUD);
      trimmed.split(true);
      trimmed.resetAudio(AUDIO_RATE / 10);
      trimmed.addAudio(Buffer.alloc(AUDIO_RATE * 4));
      trimmed.archive(false, false);
      trimmed.reset(0);
      expect(trimmed.restore(10, false, false)).toBeNull();
      expect(trimmed.restore(10.1, false, false)).toBeTruthy();
    });

    it('keeps earlier sound for backward seeks after the audio resumes', () => {
      const b = fresh({ hasAudio: true });
      b.setConfiguration('cpu');
      addRegion(b, 10, { audioSeconds: 0.2 });
      expect(b.restore(10.1, false, false)).toEqual({ at: 10, videoEnded: false, audioEnded: false });
      const [first] = b.takeAudio(b.aEnd, true) as PcmAudioOut[];
      expect(first?.t).toBe(10.1);
      b.resumeAudio(b.aNext);
      b.addAudio(Buffer.alloc((AUDIO_RATE * 4) / 10));
      const [continued] = b.takeAudio(b.aEnd, false) as PcmAudioOut[];
      expect(continued?.t).toBe(10.2);
      expect(b.reuse(10.05, running)).toBe(10);
      expect((b.takeAudio(AUDIO_RATE / 10, false) as PcmAudioOut[])[0]?.t).toBe(10.05);
    });
  });
});
