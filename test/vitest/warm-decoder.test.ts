import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_S,
  GAP_S,
  STALL_MS,
  TsFeed,
  TsFrames,
  WARM_CODECS,
  WARM_ENCODERS,
  WARM_IDLE_MS,
  WARM_INPUT,
  WARM_OUTPUT,
  WRAP_S,
  WarmDecoder,
  eosPacket,
  firstS,
  readPts,
  remuxArgs,
  startsDecoder,
  warmKeyArgs,
  warmSelect,
  warmSourceRefusal,
} from '../../src/ts/warm-decoder';
import type { WarmProbe, WarmSegment } from '../../src/ts/warm-decoder';

const TS = 188;

interface PacketOptions {
  readonly pes?: { readonly pts: number };
  readonly payload?: number;
  readonly cc?: number;
  readonly len?: number;
  readonly noPayload?: boolean;
}

/** One MPEG-TS packet; `pes` starts a video PES with a PTS (and `len` its PES_packet_length). */
function tsPacket(
  pid: number,
  { pes, payload = 0x11, cc = 0, len = 0, noPayload = false }: PacketOptions = {},
): Buffer {
  const b = Buffer.alloc(TS, payload);
  b[0] = 0x47;
  b[1] = (pes ? 0x40 : 0) | ((pid >> 8) & 31);
  b[2] = pid & 255;
  b[3] = (noPayload ? 0x20 : 0x10) | cc;
  if (noPayload) b[4] = TS - 5;
  if (pes) {
    const p = Math.round(pes.pts * 90000);
    const hi = Math.floor(p / 2 ** 30) & 7;
    const lo = p % 2 ** 30;
    Buffer.from([
      0,
      0,
      1,
      0xe0,
      (len >> 8) & 255,
      len & 255,
      0x80,
      0x80,
      5,
      0x21 | (hi << 1),
      (lo >> 22) & 255,
      ((lo >> 14) & 254) | 1,
      (lo >> 7) & 255,
      ((lo << 1) & 254) | 1,
    ]).copy(b, 4);
  }
  return b;
}

const IDR = [0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x68, 1, 0, 0, 1, 0x65, 0x88];
const P_FRAME = [0, 0, 0, 1, 9, 0xf0, 0, 0, 1, 0x41, 1];

/** One encoded frame as the kept-running process writes it: a video PES with its length. */
function outFrame(pts: number, key: boolean): Buffer {
  const au = key ? IDR : P_FRAME;
  const b = tsPacket(0x100, { pes: { pts }, len: 3 + 5 + au.length });
  Buffer.from(au).copy(b, 18);
  return b;
}

const packets = (buf: Buffer): Buffer[] =>
  Array.from({ length: buf.length / TS }, (_, i) => buf.subarray(i * TS, (i + 1) * TS));
const cc = (b: Buffer | undefined): number => (b?.[3] ?? -1) & 15;

class FakeProc extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly pid = undefined;

  constructor(readonly argv: string[]) {
    super();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.exitCode !== null || this.signalCode) return;
    this.signalCode = signal;
    setImmediate(() => this.emit('close', null, signal));
  }

  exit(code: number): void {
    this.exitCode = code;
    setImmediate(() => this.emit('close', code, null));
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface Rig {
  readonly dec: WarmDecoder;
  readonly procs: FakeProc[];
  readonly warm: FakeProc;
  readonly onEnd: ReturnType<typeof vi.fn<(why: string) => void>>;
  readonly release: ReturnType<typeof vi.fn<() => void>>;
}

const decoders: WarmDecoder[] = [];
afterEach(() => {
  for (const dec of decoders.splice(0)) dec.dispose();
});

function rig(over: { codec?: string; fps?: number; duration?: number; idleMs?: number; stallMs?: number } = {}): Rig {
  const procs: FakeProc[] = [];
  const onEnd = vi.fn<(why: string) => void>();
  const release = vi.fn<() => void>();
  const dec = new WarmDecoder({
    ffmpeg: 'ffmpeg',
    argv: ['warm'],
    key: 'k',
    file: 'in.mp4',
    streamIndex: 0,
    fps: over.fps ?? 25,
    fileStart: 0,
    duration: over.duration ?? 60,
    codec: over.codec ?? 'h264',
    idleMs: over.idleMs ?? 60_000,
    stallMs: over.stallMs ?? 60_000,
    spawn: (_cmd, argv) => {
      const p = new FakeProc(argv);
      procs.push(p);
      return p;
    },
    onEnd,
    release,
  });
  decoders.push(dec);
  const warm = procs[0];
  if (!warm) throw new Error('no kept-running process');
  return { dec, procs, warm, onEnd, release };
}

function segmentOf(dec: WarmDecoder, t: number): WarmSegment {
  const seg = dec.segment(t);
  if (!seg) throw new Error(`no segment at ${t}`);
  return seg;
}

const closeCode = (seg: WarmSegment): Promise<unknown> => once(seg, 'close').then(([code]) => code);

describe('warmSourceRefusal', () => {
  const probe = (video: NonNullable<WarmProbe['video']> = {}, formatName = 'mov,mp4,m4a,3gp,3g2,mj2'): WarmProbe => ({
    formatName,
    video: { codec: 'hevc', fps: 25, cfr: true, fileStart: 0, startTime: 0, fieldOrder: 'progressive', ...video },
  });

  it('accepts constant-rate H.264 and HEVC in timed containers', () => {
    expect(warmSourceRefusal(probe())).toBe('');
    expect(warmSourceRefusal(probe({ codec: 'h264' }, 'matroska,webm'))).toBe('');
    expect(warmSourceRefusal(probe({}, 'mpegts'))).toBe('');
  });

  it.each<[string, WarmProbe | null, RegExp]>([
    ['no probe', null, /no video/],
    ['no video stream', { formatName: 'mp4', video: null }, /no video/],
    ['VP9', probe({ codec: 'vp9' }), /codec vp9/],
    ['AVI', probe({}, 'avi'), /container avi/],
    ['an unknown container', probe({}, ''), /container \?/],
    ['VFR', probe({ cfr: false }), /variable frame rate/],
    ['an older probe without cfr', probe({ cfr: undefined }), /variable frame rate/],
    ['interlaced', probe({ fieldOrder: 'bt' }), /interlaced/],
    ['interlaced top first', probe({ fieldOrder: 'tt' }), /interlaced/],
    ['no fps', probe({ fps: 0 }), /no start time/],
    ['no file start', probe({ fileStart: null }), /no start time/],
    ['half a frame off the grid', probe({ startTime: 0.02 }), /time grid/],
    ['a start time that is not a number', probe({ startTime: 'n/a' }), /time grid/],
  ])('refuses %s', (_what, probed, why) => {
    expect(warmSourceRefusal(probed)).toMatch(why);
  });

  it('accepts a stream start whole frames after the file start', () => {
    expect(warmSourceRefusal(probe({ fileStart: 1.4, startTime: 1.48 }))).toBe('');
  });
});

describe('arguments', () => {
  it('starts the first segment on the frame grid at or after 600 s', () => {
    expect(firstS(25)).toBe(FIRST_S);
    for (const fps of [24000 / 1001, 30000 / 1001, 60]) {
      const s = firstS(fps);
      expect(s).toBeGreaterThanOrEqual(FIRST_S - 1e-9);
      expect(Math.abs(s * fps - Math.round(s * fps))).toBeLessThan(1e-6);
    }
  });

  it('selects frames on the grid and forces keyframes per GOP', () => {
    expect(warmSelect(25)).toBe(String.raw`select='lt(abs(t*25-round(t*25))\,0.25)'`);
    expect(warmKeyArgs('libx264', 1, 25)).toEqual([
      '-force_key_frames',
      'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+0.9800))',
    ]);
    expect(warmKeyArgs('h264_nvenc', 0.01, 25).slice(1)).toEqual([
      'expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+0.0500))',
      '-forced-idr',
      '1',
    ]);
  });

  it('remuxes from a quarter frame past the target onto the warm clock', () => {
    const a = remuxArgs({ file: 'in.mp4', streamIndex: 2, t: 12, fps: 25, fileStart: 0.5, S: 600 });
    expect(a[a.indexOf('-ss') + 1]).toBe('12.0100');
    expect(a[a.indexOf('-map') + 1]).toBe('0:2');
    expect(a[a.indexOf('-i') + 1]).toBe('in.mp4');
    expect(a.slice(-2)).toEqual(['mpegts', 'pipe:1']);
    const bsf = a[a.indexOf('-bsf:v') + 1] ?? '';
    expect(bsf).toMatch(/^setts=pts=\(600\.000000\+.*:dts=\(600\.000000\+/);
    expect(bsf).toContain('12.500000');
    expect(bsf.replace(/^setts=/, '')).not.toMatch(/[^\\],/);
    expect(remuxArgs({ file: 'f', streamIndex: 0, t: 0, fps: 25, fileStart: 0, S: 600 })).toContain('0.0100');
  });

  it('copies the stream and keeps its times in the remux', () => {
    const a = remuxArgs({ file: 'in.mp4', streamIndex: 0, t: 1, fps: 25, fileStart: 0, S: 600 });
    expect(a).toContain('-copyts');
    expect(a[a.indexOf('-c') + 1]).toBe('copy');
  });

  it('exports the constants the stream builds on', () => {
    expect(WARM_CODECS).toEqual(['h264', 'hevc']);
    expect(WARM_ENCODERS).toEqual(['libx264', 'h264_nvenc']);
    expect(WARM_INPUT.at(-1)).toBe('pipe:0');
    expect(WARM_OUTPUT).toContain('-omit_video_pes_length');
    expect(WARM_IDLE_MS).toBe(60_000);
    expect(STALL_MS).toBe(5000);
    expect(WRAP_S).toBeCloseTo(2 ** 33 / 90000 - 600, 9);
  });
});

describe('MPEG-TS helpers', () => {
  it('reads 33-bit PTS values', () => {
    for (const pts of [0, 600, 699.04, 30000, (2 ** 33 - 1) / 90000]) {
      expect(readPts(tsPacket(0x100, { pes: { pts } }), 13)).toBeCloseTo(pts, 4);
    }
  });

  it('builds end-of-sequence packets for H.264 and HEVC', () => {
    const h = eosPacket(0x101, 'h264', Buffer.from([0x31, 0, 1, 0, 1]));
    expect(h.length).toBe(TS);
    expect([h[0], (((h[1] ?? 0) & 31) << 8) | (h[2] ?? 0)]).toEqual([0x47, 0x101]);
    expect([...h.subarray(TS - 5)]).toEqual([0, 0, 0, 1, 0x0a]);
    expect(h[TS - 19 + 9]).toBe(0x21);
    const e = eosPacket(0x100, 'hevc', Buffer.from([0x31, 0, 1, 0, 1]));
    expect([...e.subarray(TS - 6)]).toEqual([0, 0, 0, 1, 0x48, 0x01]);
    expect(e[5]).toBe(0);
  });

  it('recognises an IDR only after SPS and PPS', () => {
    expect(startsDecoder(Buffer.from(IDR))).toBe(true);
    expect(startsDecoder(Buffer.from([0, 0, 0, 1, 0x65, 0x88]))).toBe(false);
    expect(startsDecoder(Buffer.from(P_FRAME))).toBe(false);
    expect(startsDecoder(Buffer.from([0, 0, 0, 1, 0x67, 1, 0, 0, 1, 0x68, 1, 0, 0, 1, 0x41, 1]))).toBe(false);
    expect(startsDecoder(Buffer.alloc(0))).toBe(false);
  });

  it('feeds whole frames only, with counters running on across segments', () => {
    const counters = new Map<number, number>();
    const f1 = new TsFeed({ cc: counters, codec: 'h264', eos: false, S: 600, fps: 25 });
    expect(f1.push(Buffer.concat([tsPacket(0), tsPacket(0x100, { pes: { pts: 599.92 } })])).length).toBe(TS);
    expect(f1.push(tsPacket(0x100, { pes: { pts: 600 } })).length).toBe(TS);
    expect(f1.post).toBe(1);
    expect(f1.firstPts).toBeCloseTo(599.92, 4);
    expect(f1.end().length).toBe(TS);
    const f2 = new TsFeed({ cc: counters, codec: 'h264', eos: true, S: 700, fps: 25 });
    const ps = packets(
      f2.push(
        Buffer.concat([tsPacket(0), tsPacket(0x100, { pes: { pts: 700 } }), tsPacket(0x100, { pes: { pts: 700.04 } })]),
      ),
    );
    expect(ps.length).toBe(3);
    expect(cc(ps[0])).toBe(1);
    expect(cc(ps[1])).toBe(2);
    expect(ps[1]?.subarray(TS - 5)).toEqual(Buffer.from([0, 0, 0, 1, 0x0a]));
    expect(cc(ps[2])).toBe(3);
    expect(f2.maxPts).toBeCloseTo(700.04, 4);
  });

  it('holds a half packet and a multi-packet frame until the next frame begins', () => {
    const f1 = new TsFeed({ cc: new Map(), codec: 'hevc', eos: false, S: 600, fps: 25 });
    f1.push(Buffer.concat([tsPacket(0), tsPacket(0x100, { pes: { pts: 599.92 } }), tsPacket(0x100)]));
    expect(f1.push(tsPacket(0x100, { pes: { pts: 600 } }).subarray(0, 100)).length).toBe(0);
    expect(f1.push(tsPacket(0x100, { pes: { pts: 600 } }).subarray(100)).length).toBe(2 * TS);
    expect(f1.maxPts).toBeCloseTo(600, 6);
  });

  it('sends the HEVC end of sequence on the video PID, timed like the frame it precedes', () => {
    const counters = new Map<number, number>();
    const f1 = new TsFeed({ cc: counters, codec: 'hevc', eos: false, S: 600, fps: 25 });
    f1.push(Buffer.concat([tsPacket(0), tsPacket(0x100, { pes: { pts: 599.92 } }), tsPacket(0x100)]));
    f1.push(tsPacket(0x100, { pes: { pts: 600 } }));
    f1.end();
    const f2 = new TsFeed({ cc: counters, codec: 'hevc', eos: true, S: 700, fps: 25 });
    const ps = packets(
      f2.push(
        Buffer.concat([tsPacket(0), tsPacket(0x100, { pes: { pts: 699 } }), tsPacket(0x100, { pes: { pts: 699.04 } })]),
      ),
    );
    expect(ps.length).toBe(3);
    const eos = ps[1] ?? Buffer.alloc(TS);
    expect((((eos[1] ?? 0) & 31) << 8) | (eos[2] ?? 0)).toBe(0x100);
    const q = 5 + (eos[4] ?? 0);
    expect([...eos.subarray(q, q + 4)]).toEqual([0, 0, 1, 0xe0]);
    expect(eos[q + 7]).toBe(0x80);
    expect(readPts(eos, q + 9)).toBeCloseTo(699, 4);
    expect([...eos.subarray(q + 14, q + 20)]).toEqual([0, 0, 0, 1, 0x48, 0x01]);
    expect([cc(eos), cc(ps[2])]).toEqual([3, 4]);
  });

  it('keeps the counter on packets without payload and resynchronises on stray bytes', () => {
    const f = new TsFeed({ cc: new Map([[0x1000, 5]]), codec: 'hevc', eos: false, S: 600, fps: 25 });
    const out = packets(
      f.push(Buffer.concat([Buffer.from([1, 2, 3]), tsPacket(0x1000, { noPayload: true, cc: 9 }), tsPacket(0x1000)])),
    );
    expect(out.length).toBe(2);
    expect(cc(out[0])).toBe(9);
    expect(cc(out[1])).toBe(6);
    expect(f.rest.length).toBe(0);
  });

  it('splits the output into frames by PES', () => {
    const r = new TsFrames();
    expect(r.push(tsPacket(0x100, { pes: { pts: 600 }, len: 3 + 5 + 20 })).map((f) => f.data.length)).toEqual([20]);
    expect(
      r.push(Buffer.concat([tsPacket(0x100, { pes: { pts: 600.04 } }), tsPacket(0x100), tsPacket(0x1000)])),
    ).toEqual([]);
    const done = r.push(tsPacket(0x100, { pes: { pts: 600.08 } }).subarray(0, 100));
    expect(done).toEqual([]);
    const next = r.push(tsPacket(0x100, { pes: { pts: 600.08 } }).subarray(100));
    expect(next.length).toBe(1);
    expect(next[0]?.pts).toBeCloseTo(600.04, 4);
    expect(next[0]?.data.length).toBe(TS - 4 - 14 + TS - 4);
    const last = r.end();
    expect(last.length).toBe(1);
    expect(r.end()).toEqual([]);
  });

  it('follows only the first video PID it sees', () => {
    const r = new TsFrames();
    r.push(tsPacket(0x100, { pes: { pts: 1 } }));
    expect(r.push(tsPacket(0x200, { pes: { pts: 2 } }))).toEqual([]);
    expect(r.end().map((f) => f.pts)).toEqual([1]);
  });
});

describe('WarmDecoder', () => {
  it("delivers a segment's frames in order, pausing the remux while its reader is paused", async () => {
    const { dec, procs, warm } = rig({ codec: 'hevc' });
    const seg = segmentOf(dec, 10);
    expect(seg.S).toBe(FIRST_S);
    expect(seg.warm).toBe(true);
    const remux = procs[1];
    expect(remux?.argv[remux.argv.indexOf('-ss') + 1]).toBe('10.0100');
    const got: Buffer[] = [];
    seg.stdout.on('data', (d: Buffer) => got.push(d));
    warm.stdout.write(Buffer.concat([outFrame(600, true), outFrame(600.04, false)]));
    await tick();
    expect(got.length).toBe(2);
    expect(seg.n).toBe(2);
    expect(seg.firstMs).toBeGreaterThanOrEqual(0);
    seg.stdout.pause();
    expect(remux?.stdout.isPaused()).toBe(true);
    warm.stdout.write(outFrame(600.08, false));
    await tick();
    expect(got.length).toBe(2);
    seg.stdout.resume();
    expect(got.length).toBe(3);
    expect(remux?.stdout.isPaused()).toBe(false);
  });

  it('starts each new segment past everything fed, killing the old remux', async () => {
    const { dec, procs, warm } = rig();
    const s1 = segmentOf(dec, 10);
    procs[1]?.stdout.write(
      Buffer.concat([tsPacket(0x100, { pes: { pts: 600 } }), tsPacket(0x100, { pes: { pts: 601 } })]),
    );
    await tick();
    expect(dec.fedUntil).toBeCloseTo(601, 4);
    const s2 = segmentOf(dec, 30);
    expect(s1.closed).toBe(true);
    expect(s1.signalCode).toBe('SIGKILL');
    expect(procs[1]?.signalCode).toBe('SIGKILL');
    expect(s2.S).toBeGreaterThanOrEqual(601 + GAP_S);
    expect(Math.abs(s2.S * 25 - Math.round(s2.S * 25))).toBeLessThan(1e-6);
    const got: Buffer[] = [];
    s2.stdout.on('data', (d: Buffer) => got.push(d));
    warm.stdout.write(Buffer.concat([outFrame(600.12, false), outFrame(s2.S, true)]));
    await tick();
    expect(got.length).toBe(1);
  });

  it('fails a segment whose frames leave the sequence', async () => {
    const { dec, warm } = rig();
    const seg = segmentOf(dec, 1);
    const code = closeCode(seg);
    warm.stdout.write(Buffer.concat([outFrame(600, true), outFrame(600 + 2 / 25, false)]));
    expect(await code).toBe(1);
    expect(seg.err.text).toMatch(/frame 1 came out as 2\.00/);
    expect(dec.segment(5)).not.toBeNull();
  });

  it('fails a segment that does not start on an IDR with SPS/PPS', async () => {
    const { dec, warm } = rig();
    const seg = segmentOf(dec, 1);
    const code = closeCode(seg);
    warm.stdout.write(outFrame(600, false));
    expect(await code).toBe(1);
    expect(seg.err.text).toMatch(/not an IDR/);
    expect(dec.segment(59)).not.toBeNull();
  });

  it('ends a segment that gets no picture after the target was fed', async () => {
    const { dec, procs } = rig({ stallMs: 20 });
    procs[0]?.stdin.resume();
    const seg = segmentOf(dec, 1);
    const code = closeCode(seg);
    for (let i = 0; i <= 3; i++) procs[1]?.stdout.write(tsPacket(0x100, { pes: { pts: 600 + i / 25 } }));
    expect(await code).toBe(1);
    expect(seg.stalled).toBe(true);
    expect(seg.err.text).toMatch(/no picture 20 ms after the target was fed/);
  });

  it('ends a segment whose remux makes no progress before the target', async () => {
    const { dec } = rig({ stallMs: 20 });
    const seg = segmentOf(dec, 1);
    expect(await closeCode(seg)).toBe(1);
    expect(seg.err.text).toMatch(/no progress 20 ms before the target was fed/);
  });

  it('closes stdin when the source ends, then ends the segment with code 0', async () => {
    const { dec, procs, warm } = rig();
    const seg = segmentOf(dec, 59);
    warm.stdin.resume();
    const finished = once(warm.stdin, 'finish');
    procs[1]?.exit(0);
    await finished;
    expect(dec.ended).toBe(true);
    expect(dec.usable).toBe(false);
    expect(dec.segment(10)).toBeNull();
    const code = closeCode(seg);
    warm.stdout.end(outFrame(seg.S, true));
    warm.exit(0);
    expect(await code).toBe(0);
  });

  it('fails the segment when its remux fails', async () => {
    const { dec, procs } = rig();
    const seg = segmentOf(dec, 5);
    const code = closeCode(seg);
    procs[1]?.stderr.write('first\nInvalid data found\n');
    await tick();
    procs[1]?.exit(1);
    expect(await code).toBe(1);
    expect(seg.err.text).toBe('remux exit 1: Invalid data found');
    expect(dec.usable).toBe(true);
  });

  it('fails the segment when the remux cannot start', () => {
    const procs: FakeProc[] = [];
    const dec = new WarmDecoder({
      ffmpeg: 'ffmpeg',
      argv: [],
      key: 'k',
      file: 'in.mp4',
      streamIndex: 0,
      fps: 25,
      fileStart: 0,
      duration: 60,
      codec: 'h264',
      spawn: (_cmd, argv) => {
        if (procs.length) throw new Error('ENOENT');
        const p = new FakeProc(argv);
        procs.push(p);
        return p;
      },
    });
    decoders.push(dec);
    const seg = segmentOf(dec, 5);
    expect(seg.exitCode).toBe(1);
    expect(seg.err.text).toBe('remux: ENOENT');
  });

  it('ends the segment and the decoder when the kept-running process dies', async () => {
    const { dec, warm, onEnd, release } = rig();
    const seg = segmentOf(dec, 5);
    const code = closeCode(seg);
    warm.stderr.write('boom\n');
    await tick();
    warm.exit(3);
    expect(await code).toBe(3);
    expect(seg.err.text).toBe('kept-running decoder exit 3: boom');
    expect(dec.dead).toBe(true);
    expect(onEnd).toHaveBeenCalledWith('exit 3: boom');
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('refuses a segment that would run past the MPEG-TS clock wrap', () => {
    const { dec, procs } = rig({ duration: WRAP_S });
    expect(dec.segment(0)).toBeNull();
    expect(procs.length).toBe(1);
    expect(dec.usable).toBe(true);
  });

  it('ends itself after its idle time, releasing once', async () => {
    const { dec, warm, onEnd, release } = rig({ idleMs: 20 });
    segmentOf(dec, 1).kill();
    await vi.waitFor(() => expect(dec.dead).toBe(true), { timeout: 5000 });
    expect(onEnd).toHaveBeenCalledWith('unused for 0 s');
    expect(warm.signalCode).toBe('SIGKILL');
    dec.dispose();
    expect(release).toHaveBeenCalledTimes(1);
    expect(dec.segment(5)).toBeNull();
  });

  it('ends itself after its idle time when the last segment failed', async () => {
    const { dec, warm, onEnd } = rig({ idleMs: 20 });
    segmentOf(dec, 1);
    warm.stdout.write(outFrame(600, false));
    await vi.waitFor(() => expect(dec.dead).toBe(true), { timeout: 5000 });
    expect(onEnd).toHaveBeenCalledWith('unused for 0 s');
  });

  it("kills a killed segment's remux", () => {
    const { dec, procs } = rig();
    segmentOf(dec, 1).kill();
    expect(procs[1]?.signalCode).toBe('SIGKILL');
  });

  it.each([24000 / 1001, 30000 / 1001, 48000 / 1001])('starts every segment on the frame grid at %d fps', (fps) => {
    const { dec } = rig({ fps });
    for (const t of [1, 30]) {
      const seg = segmentOf(dec, t);
      expect(Math.abs(seg.S * fps - Math.round(seg.S * fps))).toBeLessThan(1e-6);
      seg.kill();
    }
  });

  it('keeps running while a new segment replaces an idle one', async () => {
    const { dec } = rig({ idleMs: 30 });
    segmentOf(dec, 1).kill();
    const seg = segmentOf(dec, 2);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(dec.dead).toBe(false);
    expect(seg.closed).toBe(false);
  });

  it('dispose kills the running segment and the process', async () => {
    const { dec, procs, warm, onEnd } = rig();
    const seg = segmentOf(dec, 3);
    const code = closeCode(seg);
    dec.dispose('closed by test');
    expect(await code).toBeNull();
    expect(seg.signalCode).toBe('SIGKILL');
    expect(procs[1]?.signalCode).toBe('SIGKILL');
    expect(warm.signalCode).toBe('SIGKILL');
    expect(onEnd).toHaveBeenCalledWith('closed by test');
  });
});
