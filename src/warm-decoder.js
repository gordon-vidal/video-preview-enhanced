'use strict';

const { EventEmitter } = require('events');

const TS = 188;
const WARM_IDLE_MS = 60000;
// Only codecs that copy into MPEG-TS untouched and whose decoders honour an end-of-sequence NAL.
const WARM_CODECS = ['h264', 'hevc'];
// Only encoders verified to force an IDR with SPS/PPS when asked; others keep ffmpeg per seek.
const WARM_ENCODERS = ['libx264', 'h264_nvenc'];
// Containers whose packets carry their own presentation times (not AVI, not raw streams).
const WARM_CONTAINERS = /(^|,)(mov|mp4|m4a|3gp|3g2|mj2|matroska|webm|mpegts)(,|$)/;
// Room for a long source GOP before the first segment; a new process starts before MPEG-TS's 33-bit clock wraps.
const FIRST_S = 600;
const GAP_S = 2;
const WRAP_S = 2 ** 33 / 90000 - 600;
// The slowest first start measured is under 1 s.
const STALL_MS = 5000;
const GRID_TOLERANCE = 0.15;

/** @param {any} probed */
function warmSourceRefusal(probed) {
  const v = probed && probed.video;
  if (!v) return 'no video';
  if (!WARM_CODECS.includes(v.codec)) return `codec ${v.codec}`;
  if (!WARM_CONTAINERS.test(String(probed.formatName || ''))) return `container ${probed.formatName || '?'}`;
  if (v.cfr !== true) return 'variable frame rate';
  if (/^(tt|bb|tb|bt)$/.test(v.fieldOrder || '')) return 'interlaced';
  if (!(v.fps > 0) || !Number.isFinite(v.fileStart)) return 'no start time';
  // Must match src/stream.js args, which seek to the file's start + t.
  const off = (Number(v.startTime) - v.fileStart) * v.fps;
  if (!Number.isFinite(off) || Math.abs(off - Math.round(off)) > 0.01) return 'frames off the file\'s time grid';
  return '';
}

/** @param {number} fps */
const firstS = (fps) => Math.ceil(FIRST_S * fps - 1e-6) / fps;

function warmSelect(fps) {
  return `select='lt(abs(t*${fps}-round(t*${fps}))\\,0.25)'`;
}

// NVENC makes forced keyframes IDRs only when asked.
/** @param {string} encoder @param {number} gopS @param {number} fps */
function warmKeyArgs(encoder, gopS, fps) {
  const every = Math.max(0.05, gopS - 0.5 / fps);
  return ['-force_key_frames', `expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+${every.toFixed(4)}))`,
    ...(encoder === 'h264_nvenc' ? ['-forced-idr', '1'] : [])];
}

const WARM_INPUT = ['-probesize', '1048576', '-analyzeduration', '0', '-copyts', '-f', 'mpegts', '-i', 'pipe:0'];
// With the PES length written, small frames complete at once.
const WARM_OUTPUT = ['-muxdelay', '0', '-muxpreload', '0', '-omit_video_pes_length', '0', '-f', 'mpegts'];

/** @param {{ file: string, streamIndex: number, t: number, fps: number, fileStart: number, S: number }} o */
function remuxArgs({ file, streamIndex, t, fps, fileStart, S }) {
  const tgt = (fileStart + t).toFixed(6);
  const k = (/** @type {string} */ v) => `((${v}*TB-${tgt})*${fps})`;
  // Frames before the target sit half a frame off the grid so warmSelect drops them.
  const map = (/** @type {string} */ v) => `(${S.toFixed(6)}+if(lt(round(${k(v)})\\,0)\\,round(${k(v)})-0.5\\,${k(v)})/${fps})/TB`;
  // A quarter frame past the target: a target on a keyframe starts there, not a GOP early.
  return ['-hide_banner', '-nostdin', '-v', 'error', '-ss', Math.max(0, t + 0.25 / fps).toFixed(4), '-copyts',
    '-noautorotate', '-protocol_whitelist', 'file', '-i', file, '-map', `0:${streamIndex}`, '-c', 'copy',
    '-bsf:v', `setts=pts=${map('PTS')}:dts=${map('DTS')}`, '-muxdelay', '0', '-muxpreload', '0', '-f', 'mpegts', 'pipe:1'];
}

/** @param {Buffer} b @param {number} q */
function readPts(b, q) {
  const hi = (b[q] >> 1) & 7;
  const lo = ((b[q + 1] << 22) | ((b[q + 2] >> 1) << 15) | (b[q + 3] << 7) | (b[q + 4] >> 1)) >>> 0;
  return (hi * 2 ** 30 + lo) / 90000;
}

/** @param {Buffer} b */
function videoPesAt(b) {
  if (!(b[1] & 0x40)) return -1;
  const afc = (b[3] >> 4) & 3;
  if (!(afc & 1)) return -1;
  const q = afc & 2 ? 5 + b[4] : 4;
  if (q + 14 > TS || b[q] !== 0 || b[q + 1] !== 0 || b[q + 2] !== 1 || (b[q + 3] & 0xf0) !== 0xe0) return -1;
  return q;
}

/** @param {Buffer} b */
const pidOf = (b) => ((b[1] & 31) << 8) | b[2];

/** @param {number} pid @param {string} codec @param {Buffer} ptsBytes */
function eosPacket(pid, codec, ptsBytes) {
  const nal = codec === 'hevc' ? [0, 0, 0, 1, 0x48, 0x01] : [0, 0, 0, 1, 0x0a];
  const pts = Buffer.from(ptsBytes);
  pts[0] = (pts[0] & 0x0f) | 0x20;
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
class TsFeed {
  /** @param {{ cc: Map<number, number>, codec: string, eos: boolean, S: number, fps: number }} o */
  constructor({ cc, codec, eos, S, fps }) {
    this.cc = cc;
    this.codec = codec;
    this.eos = eos;
    this.S = S;
    this.fps = fps;
    this.rest = Buffer.alloc(0);
    /** @type {Buffer[]} */
    this.hold = [];
    this.vpid = -1;
    this.maxPts = -Infinity;
    this.firstPts = NaN;
    this.post = 0;
  }

  /** @param {Buffer} chunk @returns {Buffer} */
  push(chunk) {
    const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    /** @type {Buffer[]} */
    const out = [];
    let o = 0;
    for (; o + TS <= buf.length; o += TS) {
      if (buf[o] !== 0x47) {
        const next = buf.indexOf(0x47, o + 1);
        if (next < 0) { o = buf.length; break; }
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
        if (b[q + 7] & 0x80) {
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

  /** @returns {Buffer} */
  end() {
    const out = this.hold;
    this.hold = [];
    this.rest = Buffer.alloc(0);
    return this.stamp(out);
  }

  /** @param {Buffer[]} packets */
  stamp(packets) {
    for (const b of packets) {
      if (!((b[3] >> 4) & 1)) continue; // no payload: the counter stays
      const pid = pidOf(b);
      const c = ((this.cc.get(pid) ?? -1) + 1) & 15;
      this.cc.set(pid, c);
      b[3] = (b[3] & 0xf0) | c;
    }
    return packets.length === 1 ? packets[0] : Buffer.concat(packets);
  }
}

class TsFrames {
  constructor() {
    this.rest = Buffer.alloc(0);
    this.vpid = -1;
    /** @type {{ pts: number, chunks: Buffer[], size: number, need: number } | null} */
    this.cur = null;
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    const buf = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    /** @type {{ pts: number, data: Buffer }[]} */
    const done = [];
    let o = 0;
    for (; o + TS <= buf.length; o += TS) {
      if (buf[o] !== 0x47) continue;
      const b = buf.subarray(o, o + TS);
      const pid = pidOf(b);
      const q = videoPesAt(b);
      if (q >= 0 && (this.vpid < 0 || pid === this.vpid)) {
        this.vpid = pid;
        this.finish(done);
        const len = (b[q + 4] << 8) | b[q + 5];
        const hlen = b[q + 8];
        const pts = b[q + 7] & 0x80 ? readPts(b, q + 9) : NaN;
        const body = Buffer.from(b.subarray(q + 9 + hlen));
        // PES_packet_length counts from after the length field: 3 header bytes + hlen + payload.
        this.cur = { pts, chunks: [body], size: body.length, need: len ? len - 3 - hlen : 0 };
      } else if (pid === this.vpid && this.cur) {
        const afc = (b[3] >> 4) & 3;
        if (!(afc & 1)) continue;
        const p = afc & 2 ? 5 + b[4] : 4;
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

  end() {
    /** @type {{ pts: number, data: Buffer }[]} */
    const done = [];
    this.finish(done);
    return done;
  }

  /** @param {{ pts: number, data: Buffer }[]} done */
  finish(done) {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    const data = c.chunks.length === 1 ? c.chunks[0] : Buffer.concat(c.chunks);
    done.push({ pts: c.pts, data: c.need > 0 ? data.subarray(0, c.need) : data });
  }
}

/** @param {Buffer} data */
function startsDecoder(data) {
  let sps = false;
  let pps = false;
  const prefix = Buffer.from([0, 0, 1]);
  for (let i = data.indexOf(prefix); i >= 0 && i + 3 < data.length; i = data.indexOf(prefix, i + 3)) {
    const type = data[i + 3] & 31;
    if (type === 7) sps = true;
    if (type === 8) pps = true;
    if (type === 5) return sps && pps;
  }
  return false;
}

// Must look like a video ffmpeg process to src/stream.js: stdout, 'exit' then 'close', kill().
class WarmSegment extends EventEmitter {
  /** @param {WarmDecoder} dec @param {number} t @param {number} S */
  constructor(dec, t, S) {
    super();
    this.dec = dec;
    this.t = t;
    this.S = S;
    this.warm = true;
    this.directStream = false;
    this.firstKeyBits = 0;
    this.pid = dec.proc ? dec.proc.pid : undefined;
    /** @type {number | null} */
    this.exitCode = null;
    /** @type {string | null} */
    this.signalCode = null;
    this.err = { text: '' };
    this.n = 0;
    this.t0 = Date.now();
    this.firstMs = -1;
    /** @type {any} */
    this.remux = null;
    /** @type {any} */
    this.stallTimer = null;
    this.stalled = false;
    this.postStall = false;
    /** @type {TsFeed | null} */
    this.feed = null;
    const seg = this;
    /** @type {Buffer[]} */
    const queued = [];
    let paused = false;
    const out = new EventEmitter();
    Object.assign(out, {
      destroyed: false,
      isPaused: () => paused,
      pause() { if (!paused) { paused = true; seg.dec.pauseFeed(seg); } return out; },
      resume() {
        if (!paused) return out;
        paused = false;
        while (queued.length && !paused && !out.destroyed) out.emit('data', queued.shift());
        if (!paused) seg.dec.resumeFeed(seg);
        return out;
      },
      destroy() { /** @type {any} */ (out).destroyed = true; queued.length = 0; return out; },
      /** @param {Buffer} data */
      deliver(data) {
        if (/** @type {any} */ (out).destroyed) return;
        if (paused) queued.push(data);
        else out.emit('data', data);
      },
    });
    /** @type {any} */
    this.stdout = out;
    /** @type {any} */
    this.stderr = new EventEmitter();
  }

  get closed() { return this.exitCode !== null || this.signalCode !== null; }

  kill(signal = 'SIGKILL') {
    if (this.closed) return true;
    this.signalCode = signal;
    this.dec.endSegment(this);
    this.emitEnd(null, signal);
    return true;
  }

  /** @param {number} code @param {string} [why] */
  finish(code, why = '') {
    if (this.closed) return;
    this.exitCode = code;
    if (why) this.err.text = why;
    this.dec.endSegment(this);
    this.emitEnd(code, null);
  }

  /** @param {number | null} code @param {string | null} signal */
  emitEnd(code, signal) {
    setImmediate(() => {
      this.emit('exit', code, signal);
      this.emit('close', code, signal);
    });
  }

  /** @param {number} pts @param {Buffer} data */
  frame(pts, data) {
    if (this.closed) return;
    const fps = this.dec.fps;
    const pos = (pts - this.S) * fps;
    const n = Math.round(pos);
    if (!(Math.abs(pos - n) <= GRID_TOLERANCE) || n !== this.n) {
      this.finish(1, `frame ${this.n === 0 ? 'at the target' : this.n} came out as ${pos.toFixed(2)} (frames off a constant rate?)`);
      return;
    }
    if (this.n === 0) {
      if (!startsDecoder(data)) { this.finish(1, 'the first frame is not an IDR with SPS/PPS'); return; }
      clearTimeout(this.stallTimer);
      this.stallTimer = null;
      this.firstMs = Date.now() - this.t0;
    }
    this.n++;
    this.stdout.deliver(data);
  }
}

class WarmDecoder {
  /**
   * @param {{ ffmpeg: string, argv: string[], key: string, file: string, streamIndex: number, fps: number,
   *   fileStart: number, duration: number, codec: string, spawn: (cmd: string, argv: string[]) => any,
   *   log?: (msg: string) => void, release?: () => void, onEnd?: (why: string) => void, idleMs?: number, stallMs?: number }} o
   */
  constructor(o) {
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
    /** @type {Map<number, number>} */
    this.cc = new Map();
    this.fedUntil = -Infinity;
    this.segments = 0;
    /** @type {WarmSegment | null} */
    this.seg = null;
    this.ended = false;
    this.dead = false;
    this.err = '';
    /** @type {any} */
    this.idleTimer = null;
    this.frames = new TsFrames();
    this.proc = this.spawnFn(this.ffmpeg, o.argv);
    const proc = this.proc;
    proc.on('error', (/** @type {any} */ e) => { this.err += String(e && e.message || e); });
    if (proc.stdin) proc.stdin.on('error', () => {});
    if (proc.stderr) proc.stderr.on('data', (/** @type {any} */ d) => { this.err = (this.err + d).slice(-2000); });
    proc.stdout.on('data', (/** @type {Buffer} */ d) => { for (const f of this.frames.push(d)) this.route(f); });
    proc.on('close', (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
      for (const f of this.frames.end()) this.route(f);
      const seg = this.seg;
      const why = this.err.trim().split(/\r?\n/).slice(-2).join(' | ');
      if (seg && !seg.closed) {
        if (this.ended && code === 0) seg.finish(0);
        else seg.finish(code || 1, `kept-running decoder ${signal ? `signal ${signal}` : `exit ${code}`}${why ? `: ${why}` : ''}`);
      }
      this.finishAll(this.ended && code === 0 ? 'the source ended' : `exit ${signal || code}${why ? `: ${why}` : ''}`);
    });
  }

  get usable() { return !this.dead && !this.ended; }

  // null when this process cannot take t (ended, or its clock would wrap): the caller makes a new one.
  /** @param {number} t */
  segment(t) {
    if (!this.usable) return null;
    if (this.seg) this.seg.kill();
    const S = this.segments === 0 ? firstS(this.fps) : Math.ceil((Math.max(this.fedUntil, FIRST_S) + GAP_S) * this.fps) / this.fps;
    if (S + Math.max(0, this.duration - t) + GAP_S > WRAP_S) return null;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const seg = new WarmSegment(this, t, S);
    seg.feed = new TsFeed({ cc: this.cc, codec: this.codec, eos: this.segments > 0, S, fps: this.fps });
    this.segments++;
    this.seg = seg;
    let remux;
    try {
      remux = this.spawnFn(this.ffmpeg, remuxArgs({ file: this.file, streamIndex: this.streamIndex, t, fps: this.fps, fileStart: this.fileStart, S }));
    } catch (e) {
      seg.finish(1, `remux: ${e && /** @type {any} */ (e).message || e}`);
      return seg;
    }
    seg.remux = remux;
    this.armStall(seg, `no progress ${this.stallMs} ms before the target was fed`);
    let rerr = '';
    remux.on('error', (/** @type {any} */ e) => { rerr += String(e && e.message || e); });
    if (remux.stderr) remux.stderr.on('data', (/** @type {any} */ d) => { rerr = (rerr + d).slice(-1000); });
    remux.stdout.on('data', (/** @type {Buffer} */ d) => {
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
    remux.on('close', (/** @type {number | null} */ code, /** @type {string | null} */ signal) => {
      if (this.seg !== seg || seg.closed || !seg.feed) return;
      if (code !== 0 || signal) {
        seg.finish(1, `remux ${signal ? `signal ${signal}` : `exit ${code}`}${rerr.trim() ? `: ${rerr.trim().split(/\r?\n/).pop()}` : ''}`);
        return;
      }
      // Its last frames come out only when the process sees the end of its input.
      this.write(seg, seg.feed.end());
      this.ended = true;
      if (this.proc.stdin) this.proc.stdin.end();
    });
    return seg;
  }

  /** @param {WarmSegment} seg @param {string} why */
  armStall(seg, why) {
    clearTimeout(seg.stallTimer);
    seg.stallTimer = null;
    if (seg.closed || seg.n !== 0) return;
    seg.stallTimer = setTimeout(() => {
      if (seg.closed || seg.n !== 0) return;
      seg.stalled = true;
      seg.finish(1, why);
    }, this.stallMs);
  }

  /** @param {WarmSegment} seg @param {Buffer} bytes @returns {boolean} */
  write(seg, bytes) {
    if (seg.feed && seg.feed.maxPts > this.fedUntil) this.fedUntil = seg.feed.maxPts;
    if (!bytes.length || !this.proc.stdin || this.proc.stdin.destroyed) return false;
    if (!this.proc.stdin.write(bytes)) {
      if (seg.remux) {
        seg.remux.stdout.pause();
        this.proc.stdin.once('drain', () => {
          if (this.seg === seg && !seg.closed) {
            if (!seg.postStall && seg.n === 0) this.armStall(seg, `no progress ${this.stallMs} ms before the target was fed`);
            if (seg.remux && !seg.stdout.isPaused()) seg.remux.stdout.resume();
          }
        });
      }
      return false;
    }
    return true;
  }

  /** @param {WarmSegment} seg */
  pauseFeed(seg) { if (this.seg === seg && seg.remux) seg.remux.stdout.pause(); }

  /** @param {WarmSegment} seg */
  resumeFeed(seg) {
    if (this.seg !== seg || !seg.remux || seg.closed) return;
    if (this.proc.stdin && this.proc.stdin.writableNeedDrain) return; // 'drain' resumes it
    seg.remux.stdout.resume();
  }

  /** @param {{ pts: number, data: Buffer }} f */
  route(f) {
    const seg = this.seg;
    if (!seg || seg.closed || !(f.pts >= seg.S - 0.5 / this.fps)) return;
    seg.frame(f.pts, f.data);
  }

  /** @param {WarmSegment} seg */
  endSegment(seg) {
    if (seg.remux) {
      const r = seg.remux;
      seg.remux = null;
      if (r.stdout) r.stdout.destroy();
      if (r.exitCode === null && !r.signalCode) { try { r.kill('SIGKILL'); } catch {} }
    }
    seg.feed = null;
    clearTimeout(seg.stallTimer);
    if (this.seg !== seg) return;
    this.seg = null;
    if (this.dead || this.ended) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.dispose(`unused for ${Math.round(this.idleMs / 1000)} s`), this.idleMs);
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  /** @param {string} [why] */
  dispose(why = 'stopped') {
    if (this.dead) return;
    if (this.seg && !this.seg.closed) this.seg.kill();
    const proc = this.proc;
    if (proc.stdout) proc.stdout.destroy();
    if (proc.exitCode === null && !proc.signalCode) { try { proc.kill('SIGKILL'); } catch {} }
    this.finishAll(why);
  }

  /** @param {string} why */
  finishAll(why) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
    this.release();
    this.onEnd(why);
  }
}

module.exports = {
  WarmDecoder, WarmSegment, TsFeed, TsFrames,
  warmSourceRefusal, firstS, warmSelect, warmKeyArgs, remuxArgs, eosPacket, startsDecoder, readPts,
  WARM_INPUT, WARM_OUTPUT, WARM_ENCODERS, WARM_CODECS, WARM_IDLE_MS, FIRST_S, GAP_S, WRAP_S, STALL_MS,
};
