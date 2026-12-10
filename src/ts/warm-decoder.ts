import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { bestEffort } from './best-effort';
import { stillRunning } from './platform/process/media-process-host';
import { messageOf } from './activation/errors';

const TS = 188;
export const WARM_IDLE_MS = 60000;
// Only codecs that copy into MPEG-TS untouched and whose decoders honour an end-of-sequence NAL.
export const WARM_CODECS: readonly string[] = ['h264', 'hevc'];
// Only encoders verified to force an IDR with SPS/PPS when asked; others keep ffmpeg per seek.
export const WARM_ENCODERS: readonly string[] = ['libx264', 'h264_nvenc'];
// Containers whose packets carry their own presentation times (not AVI, not raw streams).
const WARM_CONTAINERS = /(^|,)(mov|mp4|m4a|3gp|3g2|mj2|matroska|webm|mpegts)(,|$)/;
// Room for a long source GOP before the first segment; a new process starts before MPEG-TS's 33-bit clock wraps.
export const FIRST_S = 600;
export const GAP_S = 2;
export const WRAP_S = 2 ** 33 / 90000 - 600;
// The slowest first start measured is under 1 s.
export const STALL_MS = 5000;
const GRID_TOLERANCE = 0.15;

/** The probed source, as far as the warm decoder decides on it. */
export interface WarmProbe {
  readonly formatName?: string | null | undefined;
  readonly video?:
    | {
        readonly codec?: string | undefined;
        readonly cfr?: boolean | undefined;
        readonly fieldOrder?: string | null | undefined;
        readonly fps?: number | undefined;
        readonly fileStart?: number | null | undefined;
        readonly startTime?: number | string | null | undefined;
      }
    | null
    | undefined;
}

export interface RemuxOptions {
  readonly file: string;
  readonly streamIndex: number;
  readonly t: number;
  readonly fps: number;
  readonly fileStart: number;
  readonly S: number;
}

export interface TsFeedOptions {
  readonly cc: Map<number, number>;
  readonly codec: string;
  readonly eos: boolean;
  readonly S: number;
  readonly fps: number;
}

/** One encoded frame the kept-running process wrote, by its PES. */
export interface TsFrame {
  readonly pts: number;
  readonly data: Buffer;
}

interface PendingFrame {
  readonly pts: number;
  readonly chunks: Buffer[];
  size: number;
  readonly need: number;
}

interface WarmStdin {
  readonly destroyed: boolean;
  readonly writableNeedDrain: boolean;
  write(chunk: Buffer): boolean;
  end(): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'drain', listener: () => void): unknown;
}

interface WarmStdout {
  on(event: 'data', listener: (chunk: Buffer) => void): unknown;
  pause(): unknown;
  resume(): unknown;
  destroy(): unknown;
}

/** The part of an ffmpeg child process (the kept-running decoder or a remux) the warm decoder uses. */
export interface WarmProcess {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode?: string | null | undefined;
  readonly stdin?: WarmStdin | null | undefined;
  readonly stdout: WarmStdout;
  readonly stderr?: { on(event: 'data', listener: (chunk: Buffer | string) => void): unknown } | null | undefined;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type WarmSpawn = (cmd: string, argv: string[]) => WarmProcess;

export interface WarmDecoderOptions {
  readonly ffmpeg: string;
  readonly argv: string[];
  readonly key: string;
  readonly file: string;
  readonly streamIndex: number;
  readonly fps: number;
  readonly fileStart: number;
  readonly duration: number;
  readonly codec: string;
  readonly spawn: WarmSpawn;
  readonly log?: ((msg: string) => void) | undefined;
  readonly release?: (() => void) | undefined;
  readonly onEnd?: ((why: string) => void) | undefined;
  readonly idleMs?: number | undefined;
  readonly stallMs?: number | undefined;
}

const u8 = (b: Uint8Array, i: number): number => b[i] ?? 0;

export function warmSourceRefusal(probed: WarmProbe | null | undefined): string {
  const v = probed?.video;
  if (!probed || !v) return 'no video';
  if (!WARM_CODECS.includes(v.codec ?? '')) return `codec ${v.codec}`;
  if (!WARM_CONTAINERS.test(String(probed.formatName || ''))) return `container ${probed.formatName || '?'}`;
  if (v.cfr !== true) return 'variable frame rate';
  if (/^(tt|bb|tb|bt)$/.test(v.fieldOrder || '')) return 'interlaced';
  const fps = v.fps ?? NaN;
  const fileStart = v.fileStart;
  if (!(fps > 0) || typeof fileStart !== 'number' || !Number.isFinite(fileStart)) return 'no start time';
  // Must match src/ts/decode/stream/encode-args.ts, which seek to the file's start + t.
  const off = (Number(v.startTime) - fileStart) * fps;
  if (!Number.isFinite(off) || Math.abs(off - Math.round(off)) > 0.01) return "frames off the file's time grid";
  return '';
}

export const firstS = (fps: number): number => Math.ceil(FIRST_S * fps - 1e-6) / fps;

export function warmSelect(fps: number): string {
  return `select='lt(abs(t*${fps}-round(t*${fps}))\\,0.25)'`;
}

// NVENC makes forced keyframes IDRs only when asked.
export function warmKeyArgs(encoder: string, gopS: number, fps: number): string[] {
  const every = Math.max(0.05, gopS - 0.5 / fps);
  return [
    '-force_key_frames',
    `expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+${every.toFixed(4)}))`,
    ...(encoder === 'h264_nvenc' ? ['-forced-idr', '1'] : []),
  ];
}

export const WARM_INPUT: readonly string[] = [
  '-probesize',
  '1048576',
  '-analyzeduration',
  '0',
  '-copyts',
  '-f',
  'mpegts',
  '-i',
  'pipe:0',
];
// With the PES length written, small frames complete at once.
export const WARM_OUTPUT: readonly string[] = [
  '-muxdelay',
  '0',
  '-muxpreload',
  '0',
  '-omit_video_pes_length',
  '0',
  '-f',
  'mpegts',
];

export function remuxArgs({ file, streamIndex, t, fps, fileStart, S }: RemuxOptions): string[] {
  const tgt = (fileStart + t).toFixed(6);
  const k = (v: string): string => `((${v}*TB-${tgt})*${fps})`;
  // Frames before the target sit half a frame off the grid so warmSelect drops them.
  const map = (v: string): string =>
    `(${S.toFixed(6)}+if(lt(round(${k(v)})\\,0)\\,round(${k(v)})-0.5\\,${k(v)})/${fps})/TB`;
  // A quarter frame past the target: a target on a keyframe starts there, not a GOP early.
  return [
    '-hide_banner',
    '-nostdin',
    '-v',
    'error',
    '-ss',
    Math.max(0, t + 0.25 / fps).toFixed(4),
    '-copyts',
    '-noautorotate',
    '-protocol_whitelist',
    'file',
    '-i',
    file,
    '-map',
    `0:${streamIndex}`,
    '-c',
    'copy',
    '-bsf:v',
    `setts=pts=${map('PTS')}:dts=${map('DTS')}`,
    '-muxdelay',
    '0',
    '-muxpreload',
    '0',
    '-f',
    'mpegts',
    'pipe:1',
  ];
}

export function readPts(b: Uint8Array, q: number): number {
  const hi = (u8(b, q) >> 1) & 7;
  const lo = ((u8(b, q + 1) << 22) | ((u8(b, q + 2) >> 1) << 15) | (u8(b, q + 3) << 7) | (u8(b, q + 4) >> 1)) >>> 0;
  return (hi * 2 ** 30 + lo) / 90000;
}

function videoPesAt(b: Uint8Array): number {
  if (!(u8(b, 1) & 0x40)) return -1;
  const afc = (u8(b, 3) >> 4) & 3;
  if (!(afc & 1)) return -1;
  const q = afc & 2 ? 5 + u8(b, 4) : 4;
  if (q + 14 > TS || u8(b, q) !== 0 || u8(b, q + 1) !== 0 || u8(b, q + 2) !== 1 || (u8(b, q + 3) & 0xf0) !== 0xe0)
    return -1;
  return q;
}

const pidOf = (b: Uint8Array): number => ((u8(b, 1) & 31) << 8) | u8(b, 2);

export function eosPacket(pid: number, codec: string, ptsBytes: Uint8Array): Buffer {
  const nal = codec === 'hevc' ? [0, 0, 0, 1, 0x48, 0x01] : [0, 0, 0, 1, 0x0a];
  const pts = Buffer.from(ptsBytes);
  pts[0] = (u8(pts, 0) & 0x0f) | 0x20;
  const pes = Buffer.from([0, 0, 1, 0xe0, 0, 0, 0x80, 0x80, 5, ...pts, ...nal]);
  const b = Buffer.alloc(TS, 0xff);
  b[0] = 0x47;
  b[1] = 0x40 | ((pid >> 8) & 31);
  b[2] = pid & 255;
  b[3] = 0x30; // the continuity counter is set when it is sent
  const af = TS - 5 - pes.length;
  b[4] = af;
  if (af > 0) b[5] = 0;
  pes.copy(b, 5 + af);
  return b;
}

// Holds each video PES until the next begins, so a segment cut off mid-frame leaves no half frame in the pipe.
export class TsFeed {
  readonly cc: Map<number, number>;
  readonly codec: string;
  readonly eos: boolean;
  readonly S: number;
  readonly fps: number;
  rest: Buffer = Buffer.alloc(0);
  hold: Buffer[] = [];
  vpid = -1;
  maxPts = -Infinity;
  firstPts = NaN;
  post = 0;

  constructor({ cc, codec, eos, S, fps }: TsFeedOptions) {
    this.cc = cc;
    this.codec = codec;
    this.eos = eos;
    this.S = S;
    this.fps = fps;
  }

  push(chunk: Buffer): Buffer {
    const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const out: Buffer[] = [];
    let o = 0;
    for (; o + TS <= buf.length; o += TS) {
      if (u8(buf, o) !== 0x47) {
        const next = buf.indexOf(0x47, o + 1);
        if (next < 0) {
          o = buf.length;
          break;
        }
        o = next - TS;
        continue;
      }
      const b = Buffer.from(buf.subarray(o, o + TS));
      const pid = pidOf(b);
      const q = videoPesAt(b);
      if (q >= 0) {
        this.vpid = pid;
        out.push(...this.hold);
        this.hold = [];
        if (u8(b, q + 7) & 0x80) {
          const pts = readPts(b, q + 9);
          if (!Number.isFinite(this.firstPts)) {
            this.firstPts = pts;
            if (this.eos) out.push(eosPacket(pid, this.codec, b.subarray(q + 9, q + 14)));
          }
          if (pts > this.maxPts) this.maxPts = pts;
          if (pts >= this.S - 0.5 / this.fps) this.post++;
        }
      }
      if (pid === this.vpid) this.hold.push(b);
      else out.push(b);
    }
    this.rest = Buffer.from(buf.subarray(Math.min(o, buf.length)));
    return this.stamp(out);
  }

  end(): Buffer {
    const out = this.hold;
    this.hold = [];
    this.rest = Buffer.alloc(0);
    return this.stamp(out);
  }

  stamp(packets: Buffer[]): Buffer {
    for (const b of packets) {
      if (!((u8(b, 3) >> 4) & 1)) continue; // no payload: the counter stays
      const pid = pidOf(b);
      const c = ((this.cc.get(pid) ?? -1) + 1) & 15;
      this.cc.set(pid, c);
      b[3] = (u8(b, 3) & 0xf0) | c;
    }
    return packets.length === 1 && packets[0] ? packets[0] : Buffer.concat(packets);
  }
}

export class TsFrames {
  rest: Buffer = Buffer.alloc(0);
  vpid = -1;
  cur: PendingFrame | null = null;

  push(chunk: Buffer): TsFrame[] {
    const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const done: TsFrame[] = [];
    let o = 0;
    for (; o + TS <= buf.length; o += TS) {
      if (u8(buf, o) !== 0x47) continue;
      const b = buf.subarray(o, o + TS);
      const pid = pidOf(b);
      const q = videoPesAt(b);
      if (q >= 0 && (this.vpid < 0 || pid === this.vpid)) {
        this.vpid = pid;
        this.finish(done);
        const len = (u8(b, q + 4) << 8) | u8(b, q + 5);
        const hlen = u8(b, q + 8);
        const pts = u8(b, q + 7) & 0x80 ? readPts(b, q + 9) : NaN;
        const body = Buffer.from(b.subarray(q + 9 + hlen));
        // PES_packet_length counts from after the length field: 3 header bytes + hlen + payload.
        this.cur = { pts, chunks: [body], size: body.length, need: len ? len - 3 - hlen : 0 };
      } else if (pid === this.vpid && this.cur) {
        const afc = (u8(b, 3) >> 4) & 3;
        if (!(afc & 1)) continue;
        const p = afc & 2 ? 5 + u8(b, 4) : 4;
        if (p >= TS) continue;
        const body = Buffer.from(b.subarray(p));
        this.cur.chunks.push(body);
        this.cur.size += body.length;
      } else continue;
      if (this.cur && this.cur.need > 0 && this.cur.size >= this.cur.need) this.finish(done);
    }
    this.rest = Buffer.from(buf.subarray(o));
    return done;
  }

  end(): TsFrame[] {
    const done: TsFrame[] = [];
    this.finish(done);
    return done;
  }

  finish(done: TsFrame[]): void {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    const data = c.chunks.length === 1 && c.chunks[0] ? c.chunks[0] : Buffer.concat(c.chunks);
    done.push({ pts: c.pts, data: c.need > 0 ? data.subarray(0, c.need) : data });
  }
}

export function startsDecoder(data: Buffer): boolean {
  let sps = false;
  let pps = false;
  const prefix = Buffer.from([0, 0, 1]);
  for (let i = data.indexOf(prefix); i >= 0 && i + 3 < data.length; i = data.indexOf(prefix, i + 3)) {
    const type = u8(data, i + 3) & 31;
    if (type === 7) sps = true;
    if (type === 8) pps = true;
    if (type === 5) return sps && pps;
  }
  return false;
}

/** A segment's stdout: frames as 'data', paused and resumed like a stream, backpressure onto the remux. */
export class SegmentOutput extends EventEmitter {
  destroyed = false;
  private paused = false;
  private readonly queued: Buffer[] = [];

  constructor(private readonly seg: WarmSegment) {
    super();
  }

  isPaused(): boolean {
    return this.paused;
  }

  pause(): this {
    if (!this.paused) {
      this.paused = true;
      this.seg.dec.pauseFeed(this.seg);
    }
    return this;
  }

  resume(): this {
    if (!this.paused) return this;
    this.paused = false;
    while (this.queued.length && !this.paused && !this.destroyed) this.emit('data', this.queued.shift());
    if (!this.paused) this.seg.dec.resumeFeed(this.seg);
    return this;
  }

  destroy(): this {
    this.destroyed = true;
    this.queued.length = 0;
    return this;
  }

  deliver(data: Buffer): void {
    if (this.destroyed) return;
    if (this.paused) this.queued.push(data);
    else this.emit('data', data);
  }
}

// Must look like a video ffmpeg process to src/ts/decode/stream/video-pump.ts: stdout, 'exit' then 'close', kill().
export class WarmSegment extends EventEmitter {
  readonly dec: WarmDecoder;
  readonly t: number;
  readonly S: number;
  readonly warm = true;
  directStream = false;
  firstKeyBits = 0;
  readonly pid: number | undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly err = { text: '' };
  n = 0;
  readonly t0 = Date.now();
  firstMs = -1;
  remux: WarmProcess | null = null;
  /** Aborted when the stall check is re-armed or no longer needed. */
  stall: AbortController | null = null;
  stalled = false;
  postStall = false;
  feed: TsFeed | null = null;
  readonly stdout: SegmentOutput;
  readonly stderr = new EventEmitter();

  constructor(dec: WarmDecoder, t: number, S: number) {
    super();
    this.dec = dec;
    this.t = t;
    this.S = S;
    this.pid = dec.proc ? dec.proc.pid : undefined;
    this.stdout = new SegmentOutput(this);
  }

  get closed(): boolean {
    return this.exitCode !== null || this.signalCode !== null;
  }

  kill(signal = 'SIGKILL'): boolean {
    if (this.closed) return true;
    this.signalCode = signal;
    this.dec.endSegment(this);
    this.emitEnd(null, signal);
    return true;
  }

  finish(code: number, why = ''): void {
    if (this.closed) return;
    this.exitCode = code;
    if (why) this.err.text = why;
    this.dec.endSegment(this);
    this.emitEnd(code, null);
  }

  clearStall(): void {
    this.stall?.abort();
    this.stall = null;
  }

  private emitEnd(code: number | null, signal: string | null): void {
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }

  frame(pts: number, data: Buffer): void {
    if (this.closed) return;
    const fps = this.dec.fps;
    const pos = (pts - this.S) * fps;
    const n = Math.round(pos);
    if (!(Math.abs(pos - n) <= GRID_TOLERANCE) || n !== this.n) {
      this.finish(
        1,
        `frame ${this.n === 0 ? 'at the target' : this.n} came out as ${pos.toFixed(2)} (frames off a constant rate?)`,
      );
      return;
    }
    if (this.n === 0) {
      if (!startsDecoder(data)) {
        this.finish(1, 'the first frame is not an IDR with SPS/PPS');
        return;
      }
      this.clearStall();
      this.firstMs = Date.now() - this.t0;
    }
    this.n++;
    this.stdout.deliver(data);
  }
}

export class WarmDecoder {
  readonly ffmpeg: string;
  readonly key: string;
  readonly file: string;
  readonly streamIndex: number;
  readonly fps: number;
  readonly fileStart: number;
  readonly duration: number;
  readonly codec: string;
  readonly spawnFn: WarmSpawn;
  readonly log: (msg: string) => void;
  readonly release: () => void;
  readonly onEnd: (why: string) => void;
  readonly idleMs: number;
  readonly stallMs: number;
  readonly cc = new Map<number, number>();
  fedUntil = -Infinity;
  segments = 0;
  seg: WarmSegment | null = null;
  ended = false;
  dead = false;
  err = '';
  /** Aborted when a segment starts or the decoder ends; otherwise it ends the idle decoder. */
  idle: AbortController | null = null;
  readonly frames = new TsFrames();
  readonly proc: WarmProcess;

  constructor(o: WarmDecoderOptions) {
    this.ffmpeg = o.ffmpeg;
    this.key = o.key;
    this.file = o.file;
    this.streamIndex = o.streamIndex;
    this.fps = o.fps;
    this.fileStart = o.fileStart;
    this.duration = o.duration || 0;
    this.codec = o.codec;
    this.spawnFn = o.spawn;
    this.log = o.log || (() => {});
    this.release = o.release || (() => {});
    this.onEnd = o.onEnd || (() => {});
    this.idleMs = o.idleMs ?? WARM_IDLE_MS;
    this.stallMs = o.stallMs ?? STALL_MS;
    this.proc = this.spawnFn(this.ffmpeg, o.argv);
    const proc = this.proc;
    proc.on('error', (e) => {
      this.err += messageOf(e);
    });
    if (proc.stdin) proc.stdin.on('error', () => {});
    if (proc.stderr)
      proc.stderr.on('data', (d) => {
        this.err = (this.err + String(d)).slice(-2000);
      });
    proc.stdout.on('data', (d) => {
      for (const f of this.frames.push(d)) this.route(f);
    });
    proc.on('close', (code, signal) => {
      for (const f of this.frames.end()) this.route(f);
      const seg = this.seg;
      const why = this.err.trim().split(/\r?\n/).slice(-2).join(' | ');
      if (seg && !seg.closed) {
        if (this.ended && code === 0) seg.finish(0);
        else
          seg.finish(
            code || 1,
            `kept-running decoder ${signal ? `signal ${signal}` : `exit ${code}`}${why ? `: ${why}` : ''}`,
          );
      }
      this.finishAll(this.ended && code === 0 ? 'the source ended' : `exit ${signal || code}${why ? `: ${why}` : ''}`);
    });
  }

  get usable(): boolean {
    return !this.dead && !this.ended;
  }

  // null when this process cannot take t (ended, or its clock would wrap): the caller makes a new one.
  segment(t: number): WarmSegment | null {
    if (!this.usable) return null;
    if (this.seg) this.seg.kill();
    const S =
      this.segments === 0
        ? firstS(this.fps)
        : Math.ceil((Math.max(this.fedUntil, FIRST_S) + GAP_S) * this.fps) / this.fps;
    if (S + Math.max(0, this.duration - t) + GAP_S > WRAP_S) return null;
    this.clearIdle();
    const seg = new WarmSegment(this, t, S);
    const feed = new TsFeed({ cc: this.cc, codec: this.codec, eos: this.segments > 0, S, fps: this.fps });
    seg.feed = feed;
    this.segments++;
    this.seg = seg;
    let remux: WarmProcess;
    try {
      remux = this.spawnFn(
        this.ffmpeg,
        remuxArgs({ file: this.file, streamIndex: this.streamIndex, t, fps: this.fps, fileStart: this.fileStart, S }),
      );
    } catch (e) {
      seg.finish(1, `remux: ${messageOf(e)}`);
      return seg;
    }
    seg.remux = remux;
    this.armStall(seg, `no progress ${this.stallMs} ms before the target was fed`);
    let rerr = '';
    remux.on('error', (e) => {
      rerr += messageOf(e);
    });
    if (remux.stderr)
      remux.stderr.on('data', (d) => {
        rerr = (rerr + String(d)).slice(-1000);
      });
    remux.stdout.on('data', (d) => {
      if (this.seg !== seg || seg.closed || !seg.feed) return;
      const accepted = this.write(seg, seg.feed.push(d));
      if (seg.feed && seg.feed.post > 0) {
        if (seg.n === 0 && !seg.postStall) {
          seg.postStall = true;
          this.armStall(seg, `no picture ${this.stallMs} ms after the target was fed`);
        }
      } else if (accepted && !seg.postStall) {
        this.armStall(seg, `no progress ${this.stallMs} ms before the target was fed`);
      }
    });
    remux.on('close', (code, signal) => {
      if (this.seg !== seg || seg.closed || !seg.feed) return;
      if (code !== 0 || signal) {
        seg.finish(
          1,
          `remux ${signal ? `signal ${signal}` : `exit ${code}`}${rerr.trim() ? `: ${rerr.trim().split(/\r?\n/).pop()}` : ''}`,
        );
        return;
      }
      // Its last frames come out only when the process sees the end of its input.
      this.write(seg, seg.feed.end());
      this.ended = true;
      if (this.proc.stdin) this.proc.stdin.end();
    });
    return seg;
  }

  armStall(seg: WarmSegment, why: string): void {
    seg.clearStall();
    if (seg.closed || seg.n !== 0) return;
    const stall = new AbortController();
    seg.stall = stall;
    delay(this.stallMs, undefined, { signal: stall.signal }).then(
      () => {
        if (stall.signal.aborted || seg.closed || seg.n !== 0) return;
        seg.stalled = true;
        seg.finish(1, why);
      },
      () => {},
    );
  }

  write(seg: WarmSegment, bytes: Buffer): boolean {
    if (seg.feed && seg.feed.maxPts > this.fedUntil) this.fedUntil = seg.feed.maxPts;
    const stdin = this.proc.stdin;
    if (!bytes.length || !stdin || stdin.destroyed) return false;
    if (!stdin.write(bytes)) {
      if (seg.remux) {
        seg.remux.stdout.pause();
        stdin.once('drain', () => {
          if (this.seg === seg && !seg.closed) {
            if (!seg.postStall && seg.n === 0)
              this.armStall(seg, `no progress ${this.stallMs} ms before the target was fed`);
            if (seg.remux && !seg.stdout.isPaused()) seg.remux.stdout.resume();
          }
        });
      }
      return false;
    }
    return true;
  }

  pauseFeed(seg: WarmSegment): void {
    if (this.seg === seg && seg.remux) seg.remux.stdout.pause();
  }

  resumeFeed(seg: WarmSegment): void {
    if (this.seg !== seg || !seg.remux || seg.closed) return;
    if (this.proc.stdin && this.proc.stdin.writableNeedDrain) return; // 'drain' resumes it
    seg.remux.stdout.resume();
  }

  route(f: TsFrame): void {
    const seg = this.seg;
    if (!seg || seg.closed || !(f.pts >= seg.S - 0.5 / this.fps)) return;
    seg.frame(f.pts, f.data);
  }

  endSegment(seg: WarmSegment): void {
    if (seg.remux) {
      const r = seg.remux;
      seg.remux = null;
      if (r.stdout) r.stdout.destroy();
      if (stillRunning(r)) bestEffort(() => r.kill('SIGKILL'));
    }
    seg.feed = null;
    seg.clearStall();
    if (this.seg !== seg) return;
    this.seg = null;
    if (this.dead || this.ended) return;
    this.clearIdle();
    const idle = new AbortController();
    this.idle = idle;
    delay(this.idleMs, undefined, { signal: idle.signal, ref: false }).then(
      () => {
        if (!idle.signal.aborted) this.dispose(`unused for ${Math.round(this.idleMs / 1000)} s`);
      },
      () => {},
    );
  }

  dispose(why = 'stopped'): void {
    if (this.dead) return;
    if (this.seg && !this.seg.closed) this.seg.kill();
    const proc = this.proc;
    if (proc.stdout) proc.stdout.destroy();
    if (stillRunning(proc)) bestEffort(() => proc.kill('SIGKILL'));
    this.finishAll(why);
  }

  private clearIdle(): void {
    this.idle?.abort();
    this.idle = null;
  }

  private finishAll(why: string): void {
    if (this.dead) return;
    this.dead = true;
    this.clearIdle();
    this.release();
    this.onEnd(why);
  }
}
