/// <reference lib="dom" />
import { createSystemClock } from './clock';
import { createPortEvents, nextSinkLifetime } from './decoder-port';
import type {
  CanServeResult,
  DecoderEvents,
  DecoderFacts,
  DecoderInfo,
  DecoderLoopRange,
  DecoderPhase,
  DecoderPort,
  FollowerClock,
  PortReceipt,
  ServeTarget,
  Want,
} from './decoder-port';
import { EnginePortAdapter } from './engine-port-adapter';
import type { TileSync } from './sync';
import * as timeline from './timeline';
import * as transport from './transport';

interface FrameMeta {
  frames: number;
  fps: number;
  width?: number;
  height?: number;
}
interface FramePlayerDeps {
  canvas: HTMLCanvasElement;
  vscode: { postMessage(message: { type: 'frames'; indices: number[]; req: number }): void };
  clock?: { now(): number };
  log(message: string): void;
  showMessage(text: string): void;
  onAudioBlocked?(blocked: boolean): void;
  getRate(): number;
  getLoop?(): boolean;
  getMuted(): boolean;
  getVolume(): number;
  onEnded?(player: DecoderPort, info: transport.EndReport): void;
}

export function createFramePlayer(deps: FramePlayerDeps) {
  const { canvas, vscode, log, showMessage, getRate, getMuted, getVolume } = deps;
  const onEnded = deps.onEnded || (() => {});
  const clock = deps.clock || createSystemClock();

  class FramePlayer implements DecoderPort {
    private readonly n: number;
    private readonly fps: number;
    private readonly duration: number;
    private readonly ctx: CanvasRenderingContext2D;
    private readonly events = createPortEvents({
      onListenerError: (e, event) => log(`DecoderPort ${event} listener failed: ${e}`),
    });
    private readonly presented = new Set<(receipt: PortReceipt) => void>();
    private revision = 0;
    private readonly sink = nextSinkLifetime();
    private committed: (PortReceipt & { readonly width: number; readonly height: number }) | null = null;
    private readonly wantPort = new EnginePortAdapter(this, (ack) => this.events.emit('ack', ack));
    private readonly bitmaps = new Map<number, ImageBitmap>();
    private readonly inflight = new Set<number>();
    private readonly asked = new Map<number, number>();
    private audio: HTMLAudioElement | null = null;
    private audioPending = false;
    private audioBlocked = false;
    private playing = false;
    private disposed = false;
    private hidden = false;
    private scrubbing = false;
    private redraw = false;
    private loopSet: boolean | null = null;
    private rate: number | null = null;
    private followerClock: FollowerClock | null = null;
    private seekTo: { gen: number; frame: number } | null = null;
    private t = 0;
    private runFrom = 0;
    private gen = 0;
    private last = 0;
    private reqSeq = 0;
    private shown = -1;
    private shownCount = 0;
    private op = 0;
    private epoch = 0;

    constructor(
      private readonly meta: FrameMeta,
      wav?: BlobPart | (BlobPart | null | undefined)[] | null,
    ) {
      this.n = meta.frames;
      this.fps = meta.fps;
      this.duration = this.n / this.fps;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Frame playback requires a 2D canvas');
      this.ctx = ctx;
      if (meta.width) {
        canvas.width = meta.width;
        canvas.height = meta.height ?? canvas.height;
      }
      canvas.hidden = false;
      this.audio = null;
      const wavParts = Array.isArray(wav) ? wav : wav == null ? [] : [wav];
      const parts = wavParts.filter(
        (part): part is BlobPart =>
          part != null &&
          (typeof part === 'string' ? part.length > 0 : part instanceof Blob ? part.size > 0 : part.byteLength > 0),
      );
      if (parts.length) {
        this.audio = new Audio(URL.createObjectURL(new Blob(parts, { type: 'audio/wav' })));
        this.audio.preload = 'auto';
      }
      this.request(0);
    }

    private loopOn() {
      return !this.followerClock && (this.loopSet ?? deps.getLoop?.() ?? false);
    }
    private speed() {
      return this.rate ?? getRate();
    }

    frameAt(t: number) {
      return timeline.frameAt(t, { fps: this.fps, frames: this.n }, { rounding: 'plain' });
    }
    frameSeekTime(frame: number) {
      return timeline.timeOfFrame(frame, { fps: this.fps });
    }
    currentFrame() {
      return this.frameAt(this.t);
    }
    currentTime() {
      return this.t;
    }
    now() {
      return this.t;
    }
    rel(pts: number) {
      return pts;
    }
    holdAt(pts: number) {
      this.t = Math.max(0, Math.min(this.duration, pts));
      this.last = clock.now();
    }
    syncState(): TileSync {
      const shownT = this.shown >= 0 ? this.shown / this.fps : null;
      const nextIdx = this.shown >= 0 ? this.shown + 1 : 0;
      const nextQueuedT = nextIdx < this.n && this.bitmaps.has(nextIdx) ? nextIdx / this.fps : null;
      const seekTarget = this.seekTo ? this.seekTo.frame / this.fps : null;
      const eof = this.shown >= this.n - 1 && !this.loopOn();
      return Object.freeze({
        startT: 0,
        shownT,
        pauseT: this.t,
        seekTarget,
        nextQueuedT,
        eof,
        gen: this.gen,
        fps: this.fps,
        shownCount: this.shownCount,
        current: shownT !== null && !this.redraw && this.seekTo === null,
      });
    }
    isPlaying() {
      return this.playing;
    }

    play() {
      const restart = transport.playFrom({ atEnd: this.frameAt(this.t) >= this.n - 1, pending: false, start: 0 });
      if (restart !== null) {
        this.gen++;
        this.t = restart;
      }
      this.playing = true;
      this.runFrom = this.t;
      this.last = clock.now();
      this.syncAudio(true, true);
    }
    pause() {
      this.playing = false;
      if (this.audio) this.audio.pause();
    }
    beginScrub() {
      this.scrubbing = true;
      this.audio?.pause();
    }
    endScrub() {
      this.scrubbing = false;
      this.last = clock.now();
    }
    /** A picture's own time (target / fps) seeks that picture: floor(t * fps) alone can fall one short. */
    seekTime(t: number) {
      this.seekFrame(this.frameAt(t));
    }
    seekFrame(i: number) {
      i = Math.max(0, Math.min(this.n - 1, i));
      this.op++;
      this.gen++;
      this.seekTo = { gen: this.gen, frame: i };
      this.t = (i + 0.5) / this.fps;
      this.runFrom = this.t;
      this.syncAudio(true);
    }
    /** By exact picture index from the one shown. */
    stepFrame(steps: number) {
      this.pause();
      const from = this.seekTo?.frame ?? Math.max(0, this.shown);
      const to = Math.max(0, Math.min(this.n - 1, from + steps));
      if (to !== from) this.seekFrame(to);
      return to !== from;
    }
    setRate(rate?: number) {
      this.rate = rate ?? null;
      this.syncAudio(true);
    }
    setFollowerMode(clock: FollowerClock | null) {
      this.followerClock = clock;
    }
    setWant(want: Want, clock?: FollowerClock) {
      this.wantPort.setWant(want, clock);
    }
    portHave() {
      return this.wantPort.have();
    }
    setVolume() {
      if (!this.audio) return;
      this.audio.muted = getMuted();
      this.audio.volume = getVolume();
      if (this.playing) this.syncAudio(false);
    }
    setLoop(loop: boolean) {
      this.loopSet = !!loop;
    }

    unlockAudio() {
      if (this.audioBlocked) this.syncAudio(true, true);
    }

    private syncAudio(force: boolean, retryBlocked = false) {
      const a = this.audio;
      if (!a) return;
      a.playbackRate = this.speed();
      a.muted = getMuted();
      a.volume = getVolume();
      if (this.scrubbing || this.hidden || !this.playing || this.t >= a.duration) {
        if (!a.paused) a.pause();
        return;
      }
      if (force || Math.abs(a.currentTime - this.t) > 0.12) a.currentTime = this.t;
      if (!a.paused || this.audioPending || (this.audioBlocked && !retryBlocked)) return;
      this.audioPending = true;
      const report = (blocked: boolean) => {
        this.audioPending = false;
        if (this.disposed || this.audioBlocked === blocked) return;
        this.audioBlocked = blocked;
        deps.onAudioBlocked?.(blocked);
      };
      void a.play().then(
        () => report(false),
        (error: unknown) => {
          const denied = (error instanceof DOMException || error instanceof Error) && error.name === 'NotAllowedError';
          report(this.audioBlocked || denied);
        },
      );
    }

    /** What playing repeats: the A–B range through B's whole frame, else the clip with Loop on. */
    private loopSpan(range: DecoderLoopRange | null | undefined): DecoderLoopRange | null {
      if (range && !this.followerClock)
        return { start: range.start, end: Math.min(this.duration, range.end + 1 / this.fps) };
      return this.loopOn() ? { start: 0, end: this.duration } : null;
    }

    /** Moves playing time on to `now`: false when the end's listener closed or hid it. */
    private advance(now: number, range: DecoderLoopRange | null | undefined): boolean {
      const prev = this.t;
      this.t = this.followerClock?.() ?? this.t + (Math.min(250, now - this.last) / 1000) * this.speed();
      const span = this.loopSpan(range);
      if (span && this.t >= span.end) {
        this.gen++;
        this.t = prev >= span.end ? span.start : transport.loopTime(this.t, span.start, span.end);
        this.syncAudio(true);
      } else if (this.t >= this.duration) {
        const report = transport.endReport('natural', this.duration, this.runFrom, true, false);
        this.t = (this.n - 0.5) / this.fps;
        this.pause();
        this.events.emit('end', { gen: this.gen, reason: report.reason, terminal: true, lastPts: this.duration });
        onEnded(this, report);
        if (this.disposed || this.hidden) return false;
      }
      this.syncAudio(false);
      return true;
    }

    tick(now: number, range?: DecoderLoopRange | null) {
      this.wantPort.reconcile(true);
      if (this.scrubbing || this.disposed) return;
      if (this.hidden) {
        this.last = now;
        return;
      }
      // Land the asked frame before playback moves on.
      this.landSeek(false);
      // A listener may have closed or hidden it.
      if (this.disposed || this.hidden) return;
      if (this.playing && !this.advance(now, range)) return;
      this.last = now;
      const target = this.frameAt(this.t);
      this.request(target);
      let drew = false;
      if (target !== this.shown || this.redraw) {
        const bmp = this.bitmaps.get(target);
        if (bmp) {
          if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
            canvas.width = bmp.width;
            canvas.height = bmp.height;
            if (!this.meta.width) {
              this.meta.width = bmp.width;
              this.meta.height = bmp.height;
            }
          }
          this.ctx.drawImage(bmp, 0, 0);
          this.shown = target;
          this.shownCount++;
          this.redraw = false;
          drew = true;
          const receipt: PortReceipt = {
            pts: target / this.fps,
            frame: target,
            quality: 'full',
            gen: this.gen,
            sink: this.sink,
            revision: ++this.revision,
          };
          this.committed = { ...receipt, width: bmp.width, height: bmp.height };
          for (const listener of [...this.presented]) listener(receipt);
          this.events.emit('picture', {
            pts: target / this.fps,
            frame: target,
            gen: this.gen,
            quality: 'full',
            width: bmp.width,
            height: bmp.height,
          });
        }
      }
      this.landSeek(drew);
    }

    private landSeek(drew: boolean) {
      const s = this.seekTo;
      if (!s) return;
      if (s.gen !== this.gen) {
        this.seekTo = null;
        return;
      }
      if (this.redraw || !(drew || this.shown === s.frame)) return;
      this.seekTo = null;
      this.events.emit('seeked', { gen: s.gen, pts: this.shown / this.fps, frame: this.shown });
    }

    private request(target: number) {
      const loop = this.loopOn();
      const ahead = Math.max(6, Math.min(120, Math.ceil(this.fps * this.speed() * 0.75) + 4));
      const want = [];
      for (let k = 0; k <= ahead; k++) {
        let i = target + k;
        if (i >= this.n) {
          if (!loop) break;
          i -= this.n;
        }
        if (!this.bitmaps.has(i) && !this.inflight.has(i)) want.push(i);
      }
      for (let k = 1; k <= 4; k++) {
        const i = target - k;
        if (i >= 0 && !this.bitmaps.has(i) && !this.inflight.has(i)) want.push(i);
      }
      if (!want.length || this.inflight.size > ahead * 2) return;
      const req = ++this.reqSeq;
      for (const i of want) {
        this.inflight.add(i);
        this.asked.set(i, req);
      }
      vscode.postMessage({ type: 'frames', indices: want, req });
      this.evict(target, ahead);
    }

    private evict(target: number, ahead: number) {
      if (this.bitmaps.size < ahead * 3 + 30) return;
      const loop = this.loopOn();
      for (const [i, bmp] of this.bitmaps) {
        let d = i - target;
        if (loop && d < -this.n / 2) d += this.n;
        if (d < -20 || d > ahead * 2) {
          bmp.close();
          this.bitmaps.delete(i);
        }
      }
    }

    onFrame(index: number, data: BlobPart, req?: number) {
      const current = () => req === undefined || this.asked.get(index) === req;
      if (this.disposed || this.hidden || !current()) return;
      const epoch = this.epoch;
      createImageBitmap(new Blob([data])).then(
        (bmp) => {
          if (this.disposed || epoch !== this.epoch || !current()) {
            bmp.close();
            return;
          }
          this.inflight.delete(index);
          this.asked.delete(index);
          const old = this.bitmaps.get(index);
          if (old) old.close();
          this.bitmaps.set(index, bmp);
          if (this.shown < 0) showMessage('');
        },
        (e) => {
          if (this.disposed || epoch !== this.epoch || !current()) return;
          this.inflight.delete(index);
          this.asked.delete(index);
          log(`frame ${index} failed to decode: ${e}`);
          if (this.shown < 0) showMessage(`Frame ${index + 1} could not be decoded.`);
        },
      );
    }

    portFacts(): DecoderFacts {
      const frame = this.currentFrame();
      const presented = this.shown >= 0;
      const phase: DecoderPhase = this.disposed
        ? 'stopped'
        : this.seekTo !== null
          ? 'seeking'
          : !presented
            ? 'loading'
            : this.playing
              ? 'playing'
              : 'paused';
      // It draws its target once that picture has arrived and decoded: until then each tick looks again.
      const busy = !this.disposed && !this.hidden && (this.playing || this.redraw || this.shown !== frame);
      const waitingPicture = this.playing && !this.bitmaps.has(frame) && this.shown !== frame;
      return {
        gen: this.gen,
        ready: !this.disposed,
        presented,
        shown: presented ? this.shown : null,
        shownCount: this.shownCount,
        op: this.op,
        frame,
        frames: this.n,
        playing: this.playing,
        phase,
        pendingSeek: this.seekTo !== null,
        stale: false,
        owesFrame: busy,
        busy,
        waitingPicture,
        previewReady: false,
        loop: this.loopOn(),
      };
    }
    portInfo(): DecoderInfo {
      return {
        kind: 'frames',
        startT: 0,
        duration: this.duration,
        fps: this.fps,
        frames: this.n,
        width: this.meta.width || 0,
        height: this.meta.height || 0,
        hasAudio: !!this.audio,
        lossy: false,
        stepAdjacency: 'exact',
      };
    }
    /** Every picture drawn, as a receipt (the frame player draws on its own canvas, without a VideoSink). */
    onPresented(listener: (receipt: PortReceipt) => void) {
      this.presented.add(listener);
      return () => {
        this.presented.delete(listener);
      };
    }
    onPort<K extends keyof DecoderEvents>(event: K, cb: (e: DecoderEvents[K]) => void) {
      return this.events.on(event, cb);
    }
    canServe(target: ServeTarget): CanServeResult {
      const i = 'frame' in target ? target.frame : this.frameAt(target.pts);
      return this.bitmaps.has(i) || i === this.shown ? { cost: 'cached', ms: 0 } : { cost: 'decode' };
    }
    setOutputSize() {
      return false;
    }
    setHidden(h: boolean) {
      if (this.hidden === !!h) return;
      this.hidden = !!h;
      this.epoch++;
      if (h) {
        this.audio?.pause();
        for (const bmp of this.bitmaps.values()) bmp.close();
        this.bitmaps.clear();
        this.inflight.clear();
        this.asked.clear();
      } else {
        this.last = clock.now();
        this.redraw = true;
        this.syncAudio(true);
        this.request(this.frameAt(this.t));
      }
    }
    close() {
      this.dispose();
    }

    dispose() {
      if (this.disposed) return;
      this.wantPort.dispose();
      this.committed = null;
      this.presented.clear();
      this.events.clear();
      this.disposed = true;
      this.pause();
      const audio = this.audio;
      this.audio = null;
      if (audio) {
        URL.revokeObjectURL(audio.src);
        audio.removeAttribute('src');
        audio.load();
      }
      for (const bmp of this.bitmaps.values()) bmp.close();
      this.bitmaps.clear();
      this.inflight.clear();
      this.asked.clear();
    }

    snapshotSource() {
      return canvas;
    }
    /** The picture on the canvas now, as its receipt: drawn at the source's own size. */
    committedPicture() {
      return this.committed;
    }
    bufferedRanges() {
      return [];
    }
  }

  return FramePlayer;
}
