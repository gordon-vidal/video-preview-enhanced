// Sends waiting pictures as the page's credits allow, over the frame server or as messages; and the decode's stats.
import * as backLead from '../../back-lead';
import type { Channel } from '../../frameserver';
import type { DecoderPost } from '../contracts';
import type { FrameEntry } from './frame-assembler';
import type { FrameLink } from './native-size';

/** Per-span counters of a decode (`stats`), logged every two seconds. */
export class DecodeStats {
  t0: number;
  last: number;
  read = 0;
  sent = 0;
  /** Milliseconds the webview waited for ffmpeg, and frames waited for the webview. */
  ff = 0;
  wv = 0;
  readMs = 0;
  postMs = 0;

  constructor(now: number) {
    this.t0 = now;
    this.last = now;
  }

  /** The stats line once a span of two seconds is full (the caller starts a new span), else null. */
  tick(now: number, waiting: number, credits: number, ended: boolean, tail: string): string | null {
    const dt = now - this.last;
    this.last = now;
    if (waiting && !credits) this.wv += dt;
    else if (!waiting && credits && !ended) this.ff += dt;
    const span = now - this.t0;
    if (span < 2000) return null;
    const pct = (x: number): number => Math.round((x / span) * 100);
    return `native stats: read ${((this.read * 1000) / span).toFixed(1)} fps, sent ${((this.sent * 1000) / span).toFixed(1)} fps, webview waited for ffmpeg ${pct(this.ff)}%, frames waited for the webview ${pct(this.wv)}%, host thread: reading ${pct(this.readMs)}%, sending ${pct(this.postMs)}% ${tail}`;
  }
}

/** The decoder fields stats accounting reads. */
export interface StatsView {
  readonly stats: boolean;
  readonly frames: readonly unknown[];
  readonly credits: number;
  readonly ended: boolean;
  readonly link: FrameLink;
  readonly w: number;
  readonly h: number;
  readonly method: string;
  st: DecodeStats | null;
  log(line: string): void;
  now(): number;
}

export function accountStats(view: StatsView): void {
  if (!view.stats) return;
  const now = view.now();
  const st = view.st || (view.st = new DecodeStats(now));
  const line = st.tick(
    now,
    view.frames.length,
    view.credits,
    view.ended,
    `(${view.link}), ${view.w}x${view.h} ${view.method}`,
  );
  if (line === null) return;
  view.log(line);
  view.st = new DecodeStats(now);
}

export const elapsedMs = (from: bigint): number => Number(process.hrtime.bigint() - from) / 1e6;

/** The decoder fields sending reads and moves. */
export interface SendView {
  readonly link: FrameLink;
  readonly channel: Channel | null;
  readonly frames: FrameEntry[];
  readonly frameBytes: number;
  readonly w: number;
  readonly h: number;
  readonly deep: boolean;
  readonly base: number;
  readonly fps: number;
  readonly stats: boolean;
  readonly st: DecodeStats | null;
  readonly postRaw: DecoderPost;
  credits: number;
  frameIndex: number;
  draining: boolean;
  lastBackpressureAt: number;
  sentAt: number;
  log(line: string): void;
  now(): number;
}

/** 'drain': the socket holds two frames, `onDrain` resumes; 'gone': the connection is lost; 'idle': out of credits or frames. */
export type SendStop = 'idle' | 'drain' | 'gone';

export function sendFrames(view: SendView, gen: number, onDrain: () => void): SendStop {
  const ys = view.w * view.h * (view.deep ? 2 : 1);
  while (view.credits > 0) {
    const entry = view.frames[0];
    if (!entry) break;
    const channel = view.link === 'stream' ? view.channel : null;
    // The socket never blocks: hold back while two frames wait in it, or a slow webview queues seconds of 4K here.
    if (channel && channel.buffered > 2 * view.frameBytes) {
      view.lastBackpressureAt = view.now();
      if (!view.draining) {
        view.draining = true;
        channel.onDrain(onDrain);
      }
      return 'drain';
    }
    if (--entry.left <= 0) view.frames.shift();
    const f = entry.parts;
    const t = backLead.slotTime(view.base, view.frameIndex, view.fps);
    view.frameIndex++;
    view.credits--;
    if (view.st) view.st.sent++;
    view.sentAt = view.now();
    const p0 = view.stats ? process.hrtime.bigint() : 0n;
    if (view.stats && gen === 0 && view.frameIndex === 1) view.log('native: first frame sent');
    if (channel && !channel.sendFrame(gen, t, view.w, view.h, ys, f, entry.src)) return 'gone';
    // Binary data at the top level of the message: VS Code transfers it efficiently there.
    if (view.link === 'message') {
      const b = f.length === 1 && f[0] ? f[0] : Buffer.concat(f, view.frameBytes);
      view.postRaw({
        type: 'ndv',
        gen,
        t,
        ...(Number.isFinite(entry.src) ? { src: entry.src } : {}),
        w: view.w,
        h: view.h,
        ys,
        data: new Uint8Array(b.buffer, b.byteOffset, b.length),
      });
    }
    if (view.st) view.st.postMs += elapsedMs(p0);
  }
  return 'idle';
}
