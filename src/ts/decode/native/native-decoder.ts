// Speaks media/decoder-worker.js's messages (open, config, more, seek): the webview engine treats both alike.
import * as ffmpeg from '../../ffmpeg';
import * as backLead from '../../back-lead';
import type * as frameserver from '../../frameserver';
import * as stamps from '../../nativepts';
import { systemClock } from '../../platform/clock';
import type { HostClock, TimerHandle } from '../../platform/clock';
import { nodeMediaProcessHost, stillRunning } from '../../platform/process/media-process-host';
import type { MediaProcessHost } from '../../platform/process/media-process-host';
import type {
  DecoderDebugState,
  DecoderFail,
  DecoderInput,
  DecoderLog,
  DecoderPost,
  DecoderRequest,
  DecoderSink,
  DecoderTools,
  HostDecoder,
  NativeDecoderOptions,
  ProbeResult,
} from '../contracts';
import { AUDIO_RATE, takeAudio } from './audio-pump';
import { STAMP_SKEW, endStampWait, pairStamps, queuePicture } from './frame-assembler';
import type { BackLead, FrameEntry, FrameParts, SeekRetry } from './frame-assembler';
import { accountStats, sendFrames } from './frame-sender';
import type { DecodeStats } from './frame-sender';
import { canAdopt, gpuFilterKey, launchCommand, toolMemory } from './native-args';
import { runEnded } from './native-exit';
import { closeLink, openLink } from './native-link';
import type { LinkOffer } from './native-link';
import { armStandby, readAudio, readPictures, readStamps, spawnRun } from './native-run';
import type { DecodeRun } from './native-run';
import {
  decodableProbe,
  frameBytesOf,
  isHdr,
  isLossy,
  saneRate,
  streamsInfo,
  videoSize,
  viewCap,
  viewOf,
} from './native-size';
import type { FrameLink } from './native-size';
import type { FrameSize, ViewSize } from '../../geometry';
import { fpsOr } from '../../frame-rate';

const MAX_QUEUED_FRAMES = 12; // on a 32 GB machine; less on smaller ones (opts.maxQueued)
// Mirrors media/compare-grid.js nativeCredits (an IIFE the host cannot import); test/vitest/native-decode.test.ts holds them equal.
export const nativeCredits = (large: boolean): { readonly batch: number; readonly cap: number } =>
  large ? { batch: 2, cap: 4 } : { batch: 8, cap: 16 };

export class NativeDecoder implements HostDecoder<DecoderRequest, DecoderDebugState> {
  transport: string;
  onMessages: (() => void) | null | undefined;
  origin: string | null | undefined;
  maxQueued: number;
  largeGrid: boolean;
  credit: { readonly batch: number; readonly cap: number };
  messageMaxHeight: number;
  link: FrameLink = 'message';
  tools: DecoderTools;
  file: string | null | undefined;
  input: DecoderInput;
  post: DecoderPost;
  postRaw: DecoderPost;
  log: DecoderLog;
  maxHeight: number;
  fitView: boolean;
  view: ViewSize | null;
  method: string;
  methodGuessed: boolean;
  onFail: DecoderFail;
  pr: ProbeResult | null;
  stats: boolean;
  proc: DecodeRun | null = null;
  standby: DecodeRun | null = null;
  gen = 0;
  frames: FrameEntry[] = [];
  credits = 0;
  early: { w: number; h: number } | null = null;
  lossAt = -Infinity;
  lead: BackLead | null = null;
  disposed = false;
  failed = false;
  hidden = false;
  deep = false;
  fps = 0;
  w = 0;
  h = 0;
  frameBytes = 0;
  base = 0;
  frameIndex = 0;
  samples = 0;
  rate = 0;
  nextRate = 0;
  audioChunks: Buffer[] = [];
  audioBytes = 0;
  audioFrom = -Infinity;
  pending = Buffer.alloc(0);
  ended = false;
  eofSent = false;
  gotOutput = false;
  draining = false;
  recovering = false;
  resizePending = false;
  noStamps = false;
  spawnedAt = 0;
  sentAt = 0;
  lastBackpressureAt = 0;
  seekBackoff = 0;
  stampOrigin = NaN;
  stampSilenceMs: number | undefined;
  channel: frameserver.Channel | null = null;
  frameServerTransport: string | undefined;
  settle: (() => void) | null = null;
  connectTimer: TimerHandle | null = null;
  messagesTimer: TimerHandle | null = null;
  connectFrom = 0;
  st: DecodeStats | null = null;
  readonly processHost: MediaProcessHost;
  readonly clock: HostClock;

  constructor(o: NativeDecoderOptions) {
    this.transport = o.transport || 'message';
    this.onMessages = o.onMessages;
    this.origin = o.origin;
    this.maxQueued = o.maxQueued && o.maxQueued > 0 ? o.maxQueued : MAX_QUEUED_FRAMES;
    this.largeGrid = !!o.largeGrid;
    this.credit = nativeCredits(this.largeGrid);
    this.messageMaxHeight = o.messageMaxHeight || o.maxHeight || 1080;
    this.tools = o.tools;
    this.file = o.file;
    this.input = o.input || o.file || '';
    this.post = o.post;
    this.postRaw = o.postRaw;
    this.log = o.log;
    this.maxHeight = o.maxHeight || 1080;
    this.fitView = !!o.fitView;
    this.view = viewOf(o.view);
    this.method = o.method || 'none';
    this.methodGuessed = !!o.methodGuessed && this.method !== 'auto' && this.method !== 'none';
    const v = o.probed?.video;
    if (this.methodGuessed && v && toolMemory.methodFailed(o.tools, gpuFilterKey(this.method, v))) {
      this.method = 'auto';
      this.methodGuessed = false;
    }
    this.onFail = o.onFail || (() => {});
    this.pr = o.probed || null;
    this.stats = !!o.stats;
    this.processHost = o.processHost ?? nodeMediaProcessHost;
    this.clock = o.clock ?? systemClock;
  }

  // Spawn and first decode (300-450 ms for 4K) overlap the page load; nothing reaches the webview before attach().
  prestart(): void {
    const v = this.pr?.video;
    if (v) {
      this.sizeVideo(this.transport === 'message' ? 'message' : 'stream');
      this.fps = fpsOr(v.fps);
    }
    this.startAt(0);
    this.early = { w: this.w, h: this.h };
    this.log(
      `native: ffmpeg started before the page (${v ? `${this.w}x${this.h}` : 'sound only'}, pid ${this.proc?.pid})`,
    );
  }

  attach({ post, postRaw, onFail, origin }: DecoderSink): void {
    this.post = post;
    this.postRaw = postRaw;
    this.onFail = onFail;
    this.origin = origin;
  }

  lossy(): boolean {
    return isLossy(this.pr?.video, this.w, this.h);
  }

  async handle(m: DecoderRequest): Promise<unknown> {
    if (this.disposed) return undefined;
    switch (m.type) {
      case 'open':
        return this.open(m);
      case 'config':
        return this.post({
          type: 'configured',
          video: this.pr?.video ? 'soft' : 'none',
          audio: this.pr?.audio ? 'soft' : 'none',
        });
      case 'more':
        return this.more(m);
      case 'seek':
        return this.seek(m);
      case 'transport':
        return this.toMessages(`webview: ${String(m.failed || 'failed').slice(0, 200)}`);
      case 'view':
        return this.setView(m);
      case 'hidden':
        return this.setHidden(!!m.on);
      case 'audioRate': {
        const r = saneRate(m.rate);
        if (r) {
          if (r !== (this.nextRate || this.rate)) this.takeStandby(NaN);
          this.nextRate = r;
        }
        return undefined;
      }
      default:
        return undefined;
    }
  }

  // A blocked ffmpeg holds its GPU decoder and up to maxQueued frames; showing the tab re-seeks (media/engine.js).
  setHidden(on: boolean): void {
    this.hidden = on;
    if (!on || !this.fps || this.disposed) return;
    const had = !!this.proc || !!this.standby;
    this.dropRun();
    if (had) this.log('native: tab hidden, ffmpeg stopped until it is shown');
  }

  /** Stops the run and the prepared one and forgets every picture and sample waiting. */
  private dropRun(): void {
    this.kill();
    this.takeStandby(NaN);
    this.frames = [];
    this.audioChunks = [];
    this.audioBytes = this.credits = 0;
    this.draining = false;
  }

  async open(m: { readonly hdr?: boolean | undefined; readonly view?: unknown } = {}): Promise<void> {
    const pr = this.pr || decodableProbe(await ffmpeg.probe(this.tools, this.input));
    this.pr = pr;
    this.deep = !!m.hdr && isHdr(pr.video);
    const view = viewOf(m.view);
    if (view) this.view = view;
    if (pr.video) {
      // The frame size depends on the transport, so the webview connects first (~15 ms).
      const link = await this.openChannel();
      if (link) {
        const settled = new Promise<void>((r) => {
          this.settle = r;
        });
        this.post({ type: 'link', ...link });
        await settled;
      }
      if (this.disposed) return;
      this.sizeVideo();
      this.fps = fpsOr(pr.video.fps);
      if (this.fitView && this.view)
        this.log(`native: picture ${this.view.w}x${this.view.h}: frames at ${this.w}x${this.h}`);
    }
    if (this.disposed || this.failed) return;
    const early = this.early;
    this.early = null;
    if (early && this.proc && this.w === early.w && this.h === early.h && !this.deep) {
      this.log(
        `native: keeping the ffmpeg started before the page (${this.clock.now() - this.spawnedAt} ms ago, ${this.frames.length} frames waiting)`,
      );
    } else {
      if (early) {
        this.log(
          `native: restarting ffmpeg at ${this.w}x${this.h}${this.deep ? ' 10-bit for HDR output' : ''} (started before the page at ${early.w}x${early.h})`,
        );
        this.takeStandby(NaN);
      }
      this.startAt(0);
    }
    this.post({
      type: 'streams',
      info: streamsInfo(pr, {
        width: this.w,
        height: this.h,
        fps: this.fps,
        deep: this.deep,
        rate: this.rate || this.nextRate || AUDIO_RATE,
        method: this.method,
      }),
    });
  }

  videoSize(link: FrameLink = this.link): FrameSize {
    const v = this.pr?.video;
    if (!v) return { width: 0, height: 0 };
    return videoSize(v, link, {
      maxHeight: this.maxHeight,
      messageMaxHeight: this.messageMaxHeight,
      deep: this.deep,
      viewCap: this.viewCap(),
    });
  }

  viewCap(): number {
    return this.fitView ? viewCap(this.pr?.video, this.view) : Infinity;
  }

  setView(m: unknown): void {
    const view = viewOf(m);
    if (!view) return;
    this.view = view;
    if (this.fitView) this.reSize(`picture ${view.w}x${view.h}`);
  }

  setFit(on: boolean): void {
    if (this.fitView === !!on) return;
    this.fitView = !!on;
    this.reSize(`frames sized to the picture ${on ? 'on' : 'off'}`);
  }

  reSize(why: string): void {
    if (!this.fps || !this.w) return;
    const { width, height } = this.videoSize();
    if (width === this.w && height === this.h) return;
    // Smaller frames wait for the next seek or loop: a picture resized across a step must not restart ffmpeg each time.
    this.resizePending = true;
    const grow = height > this.h;
    this.log(`native: ${why}: frames ${this.w}x${this.h} -> ${width}x${height}${grow ? '' : ' at the next seek'}`);
    if (grow && !this.recovering) this.post({ type: 'refresh' });
  }

  sizeVideo(link: FrameLink = this.link): void {
    const { width, height } = this.videoSize(link);
    this.w = width;
    this.h = height;
  }

  // Returns true when compare must seek this tile to apply the caps.
  resize(maxHeight: number, messageMaxHeight: number): boolean | undefined {
    this.maxHeight = maxHeight;
    this.messageMaxHeight = messageMaxHeight;
    if (!this.fps || this.resizePending) return undefined;
    const { width, height } = this.videoSize();
    if (width === this.w && height === this.h) return undefined;
    this.resizePending = true;
    return !this.recovering;
  }

  openChannel(): Promise<LinkOffer | null> {
    return openLink(this);
  }

  settled(): void {
    const r = this.settle;
    this.settle = null;
    if (r) r();
  }

  toMessages(why: string): void {
    if (this.link === 'message') return;
    if (!closeLink(this, why)) {
      if (this.fps && this.w) this.resizePending = true;
      return;
    }
    // Socket writes may have consumed credits or sent EOF unseen: wait for the page's recovery seek.
    this.recovering = true;
    this.dropRun();
    this.sizeVideo();
    this.post({ type: 'transport', width: this.w, height: this.h });
  }

  startAt(t: number, credits = 0, retry: SeekRetry | null = null): void {
    this.kill();
    this.base = t;
    this.frameIndex = this.samples = this.audioBytes = 0;
    this.rate = this.nextRate || AUDIO_RATE;
    this.frames = [];
    this.pending = Buffer.alloc(0);
    this.audioChunks = [];
    this.ended = this.eofSent = this.gotOutput = false;
    this.credits = credits;
    const seekAt = retry ? retry.seekAt : t > 0 && this.seekBackoff > 0 ? Math.max(0, t - this.seekBackoff) : t;
    // A back lead's pictures fill the page's step-back memory; its sound starts at the target, as without one.
    const lead = this.lead && this.lead.start === t ? this.lead : null;
    this.audioFrom = Math.max(seekAt < t ? t : -Infinity, lead ? lead.target : -Infinity);
    const v = this.pr?.video;
    const proc = (seekAt === t ? this.takeStandby(t) : null) || this.launch(t, seekAt);
    proc.lead = lead;
    proc.backoff = retry ? retry.backoff : seekAt < t ? this.seekBackoff : 0;
    proc.overshotSrc = retry ? retry.overshotSrc : NaN;
    proc.awaitingTarget = !!(proc.stamped && t > 0 && Number.isFinite(this.stampOrigin));
    this.proc = proc;
    this.spawnedAt = proc.startedAt;
    this.frameBytes = v ? frameBytesOf(this.w, this.h, this.deep) : 0;
    if (v) readPictures(this, proc);
    if (proc.stamped) readStamps(this, proc, lead);
    if (this.pr?.audio) readAudio(this, proc);
    let completed = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null, error: Error | null = null): void => {
      if (completed || proc !== this.proc) return;
      completed = true;
      runEnded(this, proc, t, { code, signal, error }, ffmpeg.redactErrorUrls);
    };
    proc.on('error', (error) => finish(null, null, error));
    proc.on('close', (code, signal) => finish(code, signal));
    this.log(
      `native decode from ${t.toFixed(3)} s: ${this.w}x${this.h}${this.deep ? ' 10-bit (HDR output)' : ''} (${this.method === 'none' ? 'software' : this.method})${proc.gpuFilter ? `, ${proc.gpuFilter}` : ''}${proc.adopted ? ', ffmpeg prepared at the end' : ''}`,
    );
  }

  launch(t: number, seekAt = t): DecodeRun {
    const rate = this.nextRate || this.rate || AUDIO_RATE;
    return spawnRun(
      this.processHost,
      this.clock,
      this.tools.ffmpeg,
      launchCommand({
        tools: this.tools,
        input: this.input,
        video: this.pr?.video,
        audio: this.pr?.audio,
        method: this.method,
        width: this.w,
        height: this.h,
        fps: this.fps,
        rate,
        deep: this.deep,
        seekAt,
        noStamps: this.noStamps,
      }),
      { t, seekAt, method: this.method, deep: this.deep, w: this.w, h: this.h, rate },
    );
  }

  picture(proc: DecodeRun, parts: FrameParts): void {
    queuePicture(this, proc, parts);
  }

  endStampWait(proc: DecodeRun): void {
    endStampWait(this, proc);
  }

  dropStamps(proc: DecodeRun): void {
    proc.untrusted = true;
    this.noStamps = true;
    this.takeStandby(NaN);
    this.log(`native: ${proc.raw.length} pictures without timestamps; continuing without source times`);
    this.endStampWait(proc);
    if (proc.lead && this.frameIndex < proc.lead.slots) this.restartAtLead(proc.lead.target);
  }

  private restartAtLead(target: number): void {
    this.lead = null;
    this.startAt(target, this.credits);
  }

  pair(proc: DecodeRun, flush = false): void {
    if (proc !== this.proc) return;
    const restart = pairStamps(proc, this, flush);
    if (restart?.kind === 'lead') return this.restartAtLead(restart.target);
    if (restart?.kind === 'overshoot') {
      this.log(
        `native: seek to ${proc.t.toFixed(3)} s landed at ${restart.src.toFixed(3)} s; retrying from ${restart.retry.seekAt.toFixed(3)} s`,
      );
      return this.startAt(proc.t, this.credits, restart.retry);
    }
    if (proc.stampWait && proc.raw.length < STAMP_SKEW / 2) this.endStampWait(proc);
    if (this.frames.length >= this.maxQueued && proc.stdout && !proc.stdout.isPaused()) {
      this.lastBackpressureAt = this.clock.now();
      proc.stdout.pause();
    }
  }

  // A looping clip restarts without ffmpeg's start-up (0.4-1.4 s for 4K with a GPU method on a Core Ultra laptop).
  prepareLoop(): void {
    if (this.standby || this.disposed) return;
    armStandby(this, this.launch(0));
  }

  takeStandby(t: number): DecodeRun | null {
    const sb = this.standby;
    this.standby = null;
    if (!sb) return null;
    this.clock.clear(sb.timer);
    if (
      canAdopt(sb, {
        t,
        method: this.method,
        w: this.w,
        h: this.h,
        deep: !!this.deep,
        rate: this.rate,
        tools: this.tools,
      })
    ) {
      sb.adopted = true;
      return sb;
    }
    sb.kill('SIGKILL');
    return null;
  }

  hostKeepsUp(now = this.clock.now()): boolean {
    if (this.frames.length >= 2 || this.draining) return true;
    if (this.proc?.stdout?.isPaused()) return true;
    return !!(this.lastBackpressureAt && now - this.lastBackpressureAt < 3500);
  }

  more(m: { readonly gen: number }): void {
    if (this.recovering || m.gen !== this.gen) return;
    this.credits = Math.min(this.credit.cap, (this.credits || 0) + this.credit.batch);
    this.flushWaiting();
  }

  flushWaiting(): void {
    this.account();
    if (!this.credits) return;
    const gen = this.gen;
    this.sendAudio(gen);
    if (this.link === 'pending') return;
    const ch = this.channel;
    const stop = sendFrames(this, gen, () => {
      if (this.channel === ch) {
        this.draining = false;
        this.flushWaiting();
      }
    });
    if (stop === 'gone') return this.toMessages('connection gone');
    const stdout = this.proc?.stdout;
    if (stdout && stdout.isPaused() && !this.proc?.stampWait && this.frames.length < this.maxQueued / 2)
      stdout.resume();
    if (this.ended && this.frames.length === 0 && !this.eofSent) {
      this.sendAudio(gen);
      this.eofSent = true;
      // The end goes the way the frames went, so it can't overtake them.
      if (this.link === 'stream') {
        if (!this.channel?.sendEnd(gen)) this.toMessages('connection gone');
      } else this.post({ type: 'batch', gen, eof: true, video: [], audio: [] });
    }
  }

  now(): number {
    return this.clock.now();
  }

  debugState(): DecoderDebugState {
    return {
      transport: this.link === 'stream' ? this.frameServerTransport : this.link,
      size: [this.w, this.h],
      pendingRestart: !!this.resizePending,
      ffmpegProcesses: [this.proc, this.standby].filter((p) => p?.pid && stillRunning(p)).length,
    };
  }

  busy(): boolean {
    return !!this.proc && this.clock.now() - Math.max(this.sentAt || 0, (this.spawnedAt || 0) + 3000) < 1500;
  }

  account(): void {
    accountStats(this);
  }

  sendAudio(gen: number): void {
    // Hold audio until the first picture so a decoder or overshoot retry cannot send duplicate/wrong audio.
    if (((this.proc?.gpuFilter && !this.gotOutput) || this.proc?.awaitingTarget) && !this.ended) return;
    const start = this.proc && Number.isFinite(this.proc.seekAt) ? this.proc.seekAt : this.base;
    const packet = takeAudio(this, start);
    if (!packet) return;
    this.postRaw({ type: 'nda', gen, t: packet.t, rate: packet.rate, n: packet.n, data: packet.data });
    if (!this.pr?.video) this.credits--;
  }

  seek(m: {
    readonly gen: number;
    readonly t: number;
    readonly back?: unknown;
    readonly recoverTransport?: boolean | undefined;
  }): void {
    if (this.recovering) {
      if (!m.recoverTransport || m.gen <= this.gen) return;
      this.recovering = false;
    } else if (m.recoverTransport) return;
    this.gen = m.gen;
    if (this.resizePending) {
      this.resizePending = false;
      const size = this.videoSize();
      if (size.width !== this.w || size.height !== this.h) {
        this.takeStandby(NaN);
        this.w = size.width;
        this.h = size.height;
        this.post({ type: 'size', ...size });
      }
    }
    this.lossAt = -Infinity;
    // Start exactly on a frame: ffmpeg drops frames before -ss, and output frame i is base + i/fps.
    const fps = fpsOr(this.fps);
    const idx = Math.max(0, Math.floor(m.t * fps + 1e-6));
    // back: n (a paused step back, media/engine/back-lead.ts): decode from n frames before, for the page's memory.
    // Only when source timestamps are active and anchored; unstamped runs count pictures and would shift VFR targets.
    const v = this.pr?.video;
    const canLead = !!(
      v &&
      stamps.parseTimeBase(v.timeBase) &&
      !this.tools?.legacy &&
      !this.noStamps &&
      !toolMemory.stampsFailed(this.tools) &&
      Number.isFinite(this.stampOrigin)
    );
    const start = backLead.leadStart(idx, canLead ? backLead.backFrames(m.back) : 0, fps);
    this.lead = start.index < idx ? { start: start.t, target: idx / fps, slots: idx - start.index } : null;
    this.startAt(start.t);
    this.post({ type: 'seeked', gen: m.gen });
  }

  kill(): void {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    proc.clearPartialFrame?.();
    this.clock.clear(proc.silence);
    proc.silence = null;
    if (proc.raw) proc.raw.length = 0;
    if (proc.stampQ) proc.stampQ.length = 0;
    // A paused stdout can otherwise keep unread pictures after the process exits.
    proc.stdout?.destroy?.();
    if (stillRunning(proc)) proc.kill('SIGKILL');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clock.clear(this.connectTimer);
    this.clock.clear(this.messagesTimer);
    this.connectTimer = null;
    this.messagesTimer = null;
    const channel = this.channel;
    this.channel = null;
    if (channel) channel.close();
    this.settled();
    this.dropRun();
    this.pending = Buffer.alloc(0);
    this.early = null;
  }
}
