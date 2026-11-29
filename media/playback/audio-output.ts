'use strict';

import type { Clock, TimeSource, TimerId } from './clock';

const REST_MS = 3000;
const WAKE_MAX_MS = 400;
const DRY_MS = 500;

interface PcmBuffer {
  readonly sampleRate: number;
  readonly numberOfChannels: number;
  readonly duration: number;
  getChannelData(channel: number): Float32Array;
}

interface Source {
  stop(): void;
}

export interface AudioBackend {
  readonly state: string;
  readonly currentTime: number;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
  setGain(value: number): void;
  makeBuffer(planes: Float32Array[], rate: number): PcmBuffer;
  start(buf: PcmBuffer, when: number, offset: number, ended: () => void): Source;
}

interface AudioChunk {
  t: number;
  dur: number;
  buf: PcmBuffer;
  src?: Source | null;
}

interface Stretcher {
  reset(): void;
  setRate(rate: number): void;
  push(planes: Float32Array[], t: number): { planes: Float32Array[]; time: number | null };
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
  private backend: AudioBackend | null = null;
  private disposed = false;
  private unlocked = false;
  private resting = false;
  private restTimer: TimerId = null;
  private wakeHold: { timer: TimerId; deadline: number } | null = null;
  private liveAt: number | null = null;
  private volume = 1;
  private muted = false;
  private anchor: { mediaT: number; audioT: number; rate: number } | null = null;
  private stretcher: { channels: number; sampleRate: number; stream: Stretcher } | null = null;
  private stretchWhen: number | null = null;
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
    return !!this.anchor && this.host.playing() && this.master(this.anchor.rate);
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

  updateLive(now: number): void {
    if (!this.backend || !this.host.enabled()) { this.liveAt = null; return; }
    const at = this.clock.now();
    const covered = this.sources.size > 0 || this.host.chunks().some((a) => a.t <= now + 0.1 && a.t + a.dur > now);
    if (covered) this.liveAt = at;
    else if (this.liveAt !== null && at - this.liveAt > DRY_MS) this.liveAt = null;
  }

  onAnchor({ mediaT, at, rate }: AudioAnchor, preserveSources = false): void {
    if (this.disposed) return;
    if (!preserveSources) this.stop();
    const audioT = this.backend ? this.backend.currentTime + (at - this.clock.now()) / 1000 : 0;
    this.anchor = { mediaT, audioT, rate };
    this.stretcher?.stream.reset();
    this.stretchWhen = null;
    this.stretchCursor = mediaT;
  }

  stop(): void {
    for (const source of this.sources) { try { source.stop(); } catch { /* already stopped */ } }
    this.sources.clear();
    for (const chunk of this.host.chunks()) chunk.src = null;
  }

  schedule(now: number, onScheduled?: (mediaT: number) => void): void {
    const backend = this.backend;
    const anchor = this.anchor;
    if (!backend || !anchor || !this.master(anchor.rate)) return;
    const chunks = this.host.chunks();
    while (chunks.length && chunks[0].t + chunks[0].dur < now - 0.5) chunks.shift();
    if (anchor.rate !== 1) {
      const stretch = this.host.stretch();
      if (stretch) this.scheduleStretched(backend, anchor, chunks, stretch);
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
    const source = backend.start(buf, Math.max(now, when), Math.min(duration, Math.max(0, now - when)),
      () => this.sources.delete(source));
    this.sources.add(source);
    return source;
  }

  private scheduleStretched(
    backend: AudioBackend, anchor: { mediaT: number; audioT: number; rate: number },
    chunks: AudioChunk[], stretch: (channels: number, sampleRate: number) => Stretcher,
  ): void {
    while (this.stretchWhen === null || this.stretchWhen <= backend.currentTime + 0.5) {
      const chunk = chunks.find((a) => a.t + a.dur > this.stretchCursor + 1e-6);
      if (!chunk) break;
      const { sampleRate, numberOfChannels: channels } = chunk.buf;
      if (!this.stretcher || this.stretcher.sampleRate !== sampleRate || this.stretcher.channels !== channels) {
        this.stretcher = { sampleRate, channels, stream: stretch(channels, sampleRate) };
        this.stretchWhen = null;
      }
      const { stream } = this.stretcher;
      // A gap needs a new stretch origin so the output follows the media timestamps.
      if (chunk.t > this.stretchCursor + 0.005 && this.stretchWhen !== null) {
        stream.reset();
        this.stretchWhen = null;
      }
      stream.setRate(anchor.rate);
      const skip = Math.max(0, Math.round((this.stretchCursor - chunk.t) * sampleRate));
      const planes = Array.from({ length: channels }, (_, c) => chunk.buf.getChannelData(c).subarray(skip));
      const out = stream.push(planes, chunk.t + skip / sampleRate);
      this.stretchCursor = chunk.t + chunk.dur;
      if (!out.planes[0]?.length || out.time === null) continue;
      const buf = backend.makeBuffer(out.planes, sampleRate);
      const when = this.stretchWhen ?? anchor.audioT + (out.time - anchor.mediaT) / anchor.rate;
      this.start(backend, buf, when, buf.duration);
      this.stretchWhen = when + buf.duration;
    }
  }

  audioBlocked(): boolean {
    if (!this.backend || !this.host.enabled() || this.unlocked || this.resting) return false;
    if (this.backend.state === 'running') this.unlocked = true;
    return this.backend.state === 'suspended';
  }

  unlock(): void {
    if (!this.backend || this.unlocked || this.resting) return;
    if (this.backend.state === 'running') this.unlocked = true;
    else this.resume();
  }

  stateChanged(): void {
    if (this.backend?.state !== 'running') return;
    this.unlocked = true;
    if (!this.host.playing()) this.restLater();
    if (!this.muted) this.host.onAutoplayMute(false);
    this.host.onRunning();
  }

  play(): void {
    this.cancelRest();
    const backend = this.backend;
    if (!backend) return;
    if (this.resting || (this.unlocked && backend.state === 'suspended')) this.wakeAudio(backend);
    else if (backend.state === 'suspended') {
      this.resume();
      if (backend.state === 'suspended' && !this.muted) this.host.onAutoplayMute(true);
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
    void backend.suspend().catch(() => {});
  }

  private cancelWake(): void {
    if (this.wakeHold) this.clock.clearTimer(this.wakeHold.timer);
    this.wakeHold = null;
  }

  private wakeAudio(backend: AudioBackend): void {
    this.cancelWake();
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
    if (!muted && this.backend?.state === 'suspended' && !this.resting) this.resume();
    this.applyGain();
  }

  private resume(): void {
    void this.backend?.resume().then(() => this.stateChanged(), () => {});
    this.stateChanged();
  }

  private applyGain(): void { this.backend?.setGain(this.muted ? 0 : this.volume); }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRest();
    this.cancelWake();
    this.stop();
    const backend = this.backend;
    this.backend = null;
    void backend?.close().catch(() => {});
  }
}
