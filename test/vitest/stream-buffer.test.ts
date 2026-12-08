import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  AUDIO_RATE, HISTORY_MAX_S, HISTORY_S, MAX_QUEUED_AUDIO, REMOTE_HISTORY_S, SEEK_KEEP_S, SeekHistoryBuffer, historyKeepTime,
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
  return Buffer.concat([Buffer.from([0, 0, 1, streamId, 0, 0, 0x80, 0x80, 5,
    0x21 | (hi << 1), (lo >> 22) & 0xff, (((lo >> 15) & 0x7f) << 1) | 1, (lo >> 7) & 0xff, ((lo & 0x7f) << 1) | 1]), es]);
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
const opusStream = (count: number) => Buffer.concat([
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
    expect(out).toEqual({ kind: 's16', t: 2 + 1 / AUDIO_RATE, sampleRate: AUDIO_RATE, data: new Uint8Array([2, 0, 2, 0, 3, 0, 3, 0]) });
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

  it('waits for half a second unless the sound ended', () => {
    const b = opus();
    b.addAudio(opusStream(10));
    expect(b.takeAudio(9000, false)).toEqual([]);
    const [out] = b.takeAudio(9000, true) as OpusAudioOut[];
    expect(out).toMatchObject({ kind: 'opus', t: 0, sampleRate: AUDIO_RATE, skip: PRE_SKIP, samples: 9000 });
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
