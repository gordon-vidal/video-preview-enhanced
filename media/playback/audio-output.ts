'use strict';

import type { Clock, TimeSource, TimerId } from './clock';

const REST_MS = 3000;
const WAKE_MAX_MS = 400;
const DRY_MS = 500;
// Long enough to hide the step of a cut waveform, short enough not to be heard as a fade.
const FADE_S = 0.006;
const CONTIGUOUS_S = 0.002;

interface PcmBuffer {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly duration: number;
  getChannelData(channel: number): Float32Array;
}

interface Source {
  stop(): void;
  /** Ramps this source alone (never the volume node) to silence over `seconds` from now, then stops it. */
  fadeOut?(seconds: number): void;
}

export interface AudioBackend {
  readonly state: string;
  readonly currentTime: number;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
  setGain(value: number): void;
  makeBuffer(planes: Float32Array[], rate: number): PcmBuffer;
  /** `fadeIn` > 0: this source alone ramps up from silence over that many seconds from `when`. */
  start(buf: PcmBuffer, when: number, offset: number, ended: () => void, fadeIn?: number): Source;
}

interface AudioChunk {
  t: number;
  dur: number;
  buf: PcmBuffer;
  src?: Source | null;
}

interface StretchOutput {
  planes: Float32Array[];
  time: number | null;
}

interface Stretcher {
  setRate(rate: number): void;
  push(planes: Float32Array[], t: number): StretchOutput;
  flush(): StretchOutput;
}

interface StretchSegment {
  channels: number;
  sampleRate: number;
  stream: Stretcher;
  when: number | null;
}

interface ScheduledAnchor {
  mediaT: number;
  audioT: number;
  rate: number;
  ownsClock: boolean;
}

interface AudioHost {
  playing(): boolean;
  hidden(): boolean;
  enabled(): boolean;
  chunks(): AudioChunk[];
  onRunning(): void;
  onAutoplayMute(muted: boolean): void;
  beforeWakeEnds(): () => void;
  stretch(): ((channels: number, sampleRate: number) => Stretcher) | undefined;
}

export interface AudioAnchor {
  mediaT: number;
  at: number;
  rate: number;
}

export class AudioOutput implements TimeSource {
  readonly sources = new Set<Source>();
  private readonly fading = new Set<Source>();
  /** Where the last started source ends (AudioContext time): a start there continues it without a fade. */
  private nextWhen: number | null = null;
  private backend: AudioBackend | null = null;
  private disposed = false;
  private unlocked = false;
  private resting = false;
  private restTimer: TimerId = null;
  private wakeHold: { timer: TimerId; deadline: number } | null = null;
  private liveAt: number | null = null;
  private volume = 1;
  private muted = false;
  private anchor: ScheduledAnchor | null = null;
  private segment: StretchSegment | null = null;
  private stretchCursor = 0;

  constructor(private readonly clock: Clock, private readonly host: AudioHost) {}

  attach(backend: AudioBackend): void {
    if (this.backend || this.disposed) return;
    this.backend = backend;
    this.unlocked = backend.state === 'running';
    this.applyGain();
    if (!this.host.playing()) this.restLater(REST_MS);
  }

  get waking(): boolean { return this.wakeHold !== null; }

  canStretch(rate: number): boolean {
    return rate === 1 || (rate >= 0.25 && rate <= 4 && !!this.host.stretch());
  }

  master(rate: number): boolean {
    return this.backend?.state === 'running' && !this.waking && this.host.enabled()
      && this.liveAt !== null && this.canStretch(rate);
  }

  running(): boolean {
    if (!this.anchor || !this.host.playing()) return false;
    if (!this.master(this.anchor.rate)) this.retireAnchor();
    return this.anchor.ownsClock;
  }

  mediaTime(): number | null {
    return this.running() ? this.anchoredMediaTime() : null;
  }

  // The engine samples the outgoing clock once before switching masters.
  anchoredMediaTime(): number | null {
    if (!this.backend || !this.anchor) return null;
    const { mediaT, audioT, rate } = this.anchor;
    return mediaT + (this.backend.currentTime - audioT) * rate;
  }

  private retireAnchor(): void {
    if (this.anchor) this.anchor.ownsClock = false;
  }

  updateLive(now: number): void {
    if (!this.backend || !this.host.enabled()) {
      this.liveAt = null;
      this.retireAnchor();
      return;
    }
    const at = this.clock.now();
    const covered = this.sources.size > 0 || this.host.chunks().some((a) => a.t <= now + 0.1 && a.t + a.dur > now);
    if (covered) this.liveAt = at;
    else if (this.liveAt !== null && at - this.liveAt > DRY_MS) {
      this.liveAt = null;
      this.retireAnchor();
    }
  }

  onAnchor({ mediaT, at, rate }: AudioAnchor, preserveSources = false): void {
    if (this.disposed) return;
    if (!preserveSources) this.stop();
    const audioT = this.backend ? this.backend.currentTime + (at - this.clock.now()) / 1000 : 0;
    this.anchor = { mediaT, audioT, rate, ownsClock: this.master(rate) };
    this.segment = null;
    this.stretchCursor = mediaT;
  }

  stop(): void { this.stopSources(this.backend?.state === 'running' && !this.disposed); }

  private stopSources(fade: boolean): void {
    for (const source of this.sources) {
      try {
        if (fade && source.fadeOut) {
          source.fadeOut(FADE_S);
          this.fading.add(source);
        } else source.stop();
      } catch { }
    }
    this.sources.clear();
    this.nextWhen = null;
    if (!fade) {
      for (const source of this.fading) { try { source.stop(); } catch { } }
      this.fading.clear();
    }
    for (const chunk of this.host.chunks()) chunk.src = null;
  }

  schedule(now: number, endOfInput = false, onScheduled?: (mediaT: number) => void): void {
    const backend = this.backend;
    const anchor = this.anchor;
    if (!backend || !anchor || !this.running()) return;
    const chunks = this.host.chunks();
    for (let c = chunks[0]; c && c.t + c.dur < now - 0.5; c = chunks[0]) chunks.shift();
    if (anchor.rate !== 1) {
      const stretch = this.host.stretch();
      if (stretch) this.scheduleStretched(backend, anchor, chunks, stretch, endOfInput);
      return;
    }
    for (const chunk of chunks) {
      if (chunk.src || chunk.t + chunk.dur <= now) continue;
      if (chunk.t > now + 1) break;
      chunk.src = this.start(backend, chunk.buf, anchor.audioT + (chunk.t - anchor.mediaT), chunk.dur);
      onScheduled?.(Math.max(chunk.t, now));
    }
  }

  private start(backend: AudioBackend, buf: PcmBuffer, when: number, duration: number): Source {
    const now = backend.currentTime;
    const at = Math.max(now, when);
    const offset = Math.min(duration, Math.max(0, now - when));
    const next = this.nextWhen;
    const cut = offset > 0 || next === null || Math.abs(at - next) > CONTIGUOUS_S;
    const fadeIn = cut && backend.state === 'running' ? FADE_S : 0;
    const source = backend.start(buf, at, offset, () => { this.sources.delete(source); this.fading.delete(source); }, fadeIn);
    this.sources.add(source);
    this.nextWhen = at + duration - offset;
    return source;
  }

  private scheduleStretched(
    backend: AudioBackend, anchor: ScheduledAnchor, chunks: AudioChunk[],
    stretch: (channels: number, sampleRate: number) => Stretcher, endOfInput: boolean,
  ): void {
    for (;;) {
      const segment = this.segment;
      const chunk = chunks.find((a) => a.t + a.dur > this.stretchCursor + 1e-6);
      if (!chunk) {
        if (segment && endOfInput) this.finishSegment(backend, anchor, segment);
        return;
      }
      const horizon = backend.currentTime + 0.5;
      if (segment?.when != null && segment.when > horizon) return;
      const { sampleRate, numberOfChannels: channels } = chunk.buf;
      if (segment && (segment.sampleRate !== sampleRate || segment.channels !== channels
        || chunk.t > this.stretchCursor + 0.005)) {
        this.finishSegment(backend, anchor, segment);
      }
      const skip = Math.max(0, Math.round((this.stretchCursor - chunk.t) * sampleRate));
      const inputT = chunk.t + skip / sampleRate;
      if (!this.segment && anchor.audioT + (inputT - anchor.mediaT) / anchor.rate > horizon) return;
      const active = this.segment ??= { sampleRate, channels, stream: stretch(channels, sampleRate), when: null };
      active.stream.setRate(anchor.rate);
      const planes = Array.from({ length: channels }, (_, c) => chunk.buf.getChannelData(c).subarray(skip));
      const out = active.stream.push(planes, inputT);
      this.stretchCursor = chunk.t + chunk.dur;
      this.scheduleStretchOutput(backend, anchor, active, out);
    }
  }

  private finishSegment(backend: AudioBackend, anchor: ScheduledAnchor, segment: StretchSegment): void {
    this.segment = null;
    this.scheduleStretchOutput(backend, anchor, segment, segment.stream.flush());
  }

  private scheduleStretchOutput(
    backend: AudioBackend, anchor: ScheduledAnchor, segment: StretchSegment, out: StretchOutput,
  ): void {
    if (!out.planes[0]?.length || out.time === null) return;
    const buf = backend.makeBuffer(out.planes, segment.sampleRate);
    const when = segment.when ?? anchor.audioT + (out.time - anchor.mediaT) / anchor.rate;
    this.start(backend, buf, when, buf.duration);
    segment.when = when + buf.duration;
  }

  private autoplayBlocked = false;
  private autoplayResume: Promise<void> | null = null;
  private gestureResume: Promise<void> | null = null;

  private reportAutoplayBlock(blocked: boolean): void {
    if (this.autoplayBlocked === blocked) return;
    this.autoplayBlocked = blocked;
    this.host.onAutoplayMute(blocked);
  }

  audioBlocked(): boolean {
    if (!this.backend || !this.host.enabled() || this.unlocked || this.resting) return false;
    if (this.backend.state === 'running') this.unlocked = true;
    return this.backend.state === 'suspended';
  }

  unlock(): void {
    if (!this.backend || this.unlocked || this.resting) return;
    if (this.backend.state === 'running') this.unlocked = true;
    else this.resume(true);
  }

  stateChanged(): void {
    if (this.backend?.state !== 'running') {
      this.retireAnchor();
      return;
    }
    this.unlocked = true;
    if (!this.host.playing()) this.restLater();
    this.reportAutoplayBlock(false);
    this.host.onRunning();
  }

  play(): void {
    this.cancelRest();
    const backend = this.backend;
    if (!backend) return;
    if (this.resting || (this.unlocked && backend.state === 'suspended')) this.wakeAudio(backend);
    else if (backend.state === 'suspended') {
      this.resume();
      if (backend.state === 'suspended' && !this.muted) this.reportAutoplayBlock(true);
    } else if (backend.state === 'running') this.unlocked = true;
  }

  restLater(ms = this.host.hidden() ? 0 : REST_MS): void {
    this.cancelRest();
    if (this.backend) this.restTimer = this.clock.setTimer(() => this.restAudio(), ms);
  }

  private cancelRest(): void {
    this.clock.clearTimer(this.restTimer);
    this.restTimer = null;
  }

  private restAudio(): void {
    this.restTimer = null;
    const backend = this.backend;
    if (!backend || this.host.playing() || (!this.waking && backend.state !== 'running')) return;
    if (!this.waking) this.unlocked = true;
    this.cancelWake();
    this.resting = true;
    this.retireAnchor();
    void backend.suspend().catch(() => {});
  }

  private cancelWake(): void {
    if (this.wakeHold) this.clock.clearTimer(this.wakeHold.timer);
    this.wakeHold = null;
  }

  private wakeAudio(backend: AudioBackend): void {
    this.cancelWake();
    this.retireAnchor();
    this.resting = false;
    const hold = { timer: null as TimerId, deadline: this.clock.now() + WAKE_MAX_MS };
    this.wakeHold = hold;
    const done = () => {
      if (this.wakeHold !== hold) return;
      const afterWake = this.host.beforeWakeEnds();
      this.cancelWake();
      if (backend.state === 'running') this.unlocked = true;
      afterWake();
    };
    hold.timer = this.clock.setTimer(done, Math.max(0, hold.deadline - this.clock.now()));
    void backend.resume().then(done, done);
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = volume;
    this.muted = muted;
    if (!muted && this.backend?.state === 'suspended' && !this.resting) {
      this.resume();
      if (this.host.playing() && this.audioBlocked()) this.reportAutoplayBlock(true);
    }
    this.applyGain();
  }

  private resume(fromGesture = false): void {
    const backend = this.backend;
    if (!backend || this.gestureResume || (!fromGesture && this.autoplayResume)) return;
    this.retireAnchor();
    // Chromium can leave an autoplay resume pending until resume is called inside user activation.
    const key = fromGesture ? 'gestureResume' : 'autoplayResume';
    const pending = backend.resume();
    this[key] = pending;
    const clear = () => { this[key] = null; };
    void pending.then(() => { clear(); this.stateChanged(); }, clear);
    this.stateChanged();
  }

  private applyGain(): void { this.backend?.setGain(this.muted ? 0 : this.volume); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRest();
    this.cancelWake();
    this.stopSources(false);
    const backend = this.backend;
    this.backend = null;
    void backend?.close().catch(() => {});
  }
}
