'use strict';

import { AntiAlias } from './anti-alias';
import { bestEffort } from './best-effort';
import { FADE_S, type AudioLease, type AudioSink, type FadeRamp, type SinkKind, type SinkVoice } from './audio-sink';
import { BufferSourceSink } from './buffer-source-sink';
import type { Clock, TimeSource, TimerId } from './clock';
import { PcmBlock, type PcmBuffer, type PcmChunk } from './pcm-queue';
import { bufferStep, watermark } from './transport-fsm';
import { contiguousEnd, UnheldStart } from './unheld-start';

const REST_MS = 3000;
const WAKE_MAX_MS = 400;
const DRY_MS = 500;
const CONTIGUOUS_S = 0.002;
/** A restart after a hold is scheduled this far ahead, so its first piece is not already late when it starts. */
const RESTART_LEAD_S = 0.02;
/** A sink swapped out mid-fade is released once its voices faded, or after this at the latest (a suspended context ends none). */
const RETIRE_MS = 100;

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

export interface AudioHost {
  playing(): boolean;
  hidden(): boolean;
  enabled(): boolean;
  chunks(): PcmChunk[];
  onRunning(): void;
  onAutoplayMute(muted: boolean): void;
  beforeWakeEnds(): () => void;
  stretch(): ((channels: number, sampleRate: number) => Stretcher) | undefined;
  /** This sound drives its own clock (not a Compare follower's): when it runs dry the clock holds for it. */
  holdOnUnderrun?(): boolean;
  /** Where the clip ends (media s; Infinity unknown): a hold never waits for more sound than is left. */
  endT?(): number;
  /** The clock holds for sound (true) or goes on (false). */
  onBuffering?(held: boolean): void;
}

export interface AudioAnchor {
  mediaT: number;
  at: number;
  rate: number;
}

/**
 * A tile's sound: scheduling decoded chunks on its sink at the anchor, the sound clock (TimeSource), and its
 * AudioContext lease's rest / wake / autoplay life.
 *
 * Invariant: no decoded sample is heard twice until forgetHeard() (a seek). Every stop records how far the sound was
 * heard (the planned end of its fade), and later starts begin there at the earliest, whatever the clock says.
 */
export class AudioOutput implements TimeSource {
  readonly sources = new Set<SinkVoice>();
  private readonly fading = new Set<SinkVoice>();
  /** Where the last started voice ends (AudioContext time): a start there continues it without a fade. */
  private nextWhen: number | null = null;
  private ramp: FadeRamp | null = null;
  /** The newest voice and where its armed end fade begins: a successor in time cancels it, a late one fades in. */
  private tail: { voice: SinkVoice; fadeAt: number } | null = null;
  /** No sound from before this (media s) plays again until forgetHeard(). */
  private heard = -Infinity;
  /** The media end of what the sink was given since the last forgetHeard(). */
  private fed = -Infinity;
  /** A slow tile catching up ('mute'): no sound, and the sound does not drive the clock. */
  private silenced = false;
  /** The clock holds here for sound (media time): the scheduled sound ran out, or a start has none yet. */
  private heldAt: number | null = null;
  private heldForStart = false;
  private inputEnded = false;
  /** The queued sound's end when it last changed, and when (clock ms): a hold without new sound ends after DRY_MS. */
  private queuedEnd: number | null = null;
  private progressAt = 0;
  private readonly unheld = new UnheldStart(() => this.stopSources(true));
  private lease: AudioLease | null = null;
  private sink: AudioSink | null = null;
  private nextSink: AudioSink | null = null;
  /** The sink swapped out while its voices still fade, until they end. */
  private retiring: { sink: AudioSink; voices: Set<SinkVoice>; timer: TimerId } | null = null;
  private offState: (() => void) | null = null;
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
  private readonly antiAlias = new AntiAlias(CONTIGUOUS_S);

  constructor(
    private readonly clock: Clock,
    private readonly host: AudioHost,
  ) {}

  /**
   * Plays on `lease`. Without a `sink` it starts on a buffer-source sink and moves to the worklet sink once that has
   * loaded and nothing is playing.
   */
  attach(lease: AudioLease, sink?: AudioSink): void {
    if (this.lease || this.disposed) return;
    this.lease = lease;
    this.sink = sink ?? new BufferSourceSink(lease);
    this.unlocked = lease.unlocked;
    this.offState = lease.onStateChange(() => this.stateChanged());
    this.applyGain();
    if (!this.host.playing()) this.restLater(REST_MS);
    if (!sink)
      void lease.workletSink().then(
        (w) => this.upgrade(w),
        () => {},
      );
  }

  /** A better sink (the worklet): taken now if nothing plays, else at the next stop. */
  upgrade(sink: AudioSink | null): void {
    if (!sink) return;
    if (this.disposed || !this.lease) {
      sink.release();
      return;
    }
    this.nextSink?.release();
    this.nextSink = sink;
    this.swapSink();
  }

  get sinkKind(): SinkKind | null {
    return this.sink?.kind ?? null;
  }

  get waking(): boolean {
    return this.wakeHold !== null;
  }

  private get context() {
    return this.lease?.context ?? null;
  }

  canStretch(rate: number): boolean {
    return rate === 1 || (rate >= 0.25 && rate <= 4 && !!this.host.stretch());
  }

  master(rate: number): boolean {
    return (
      this.context?.state === 'running' &&
      !this.waking &&
      this.host.enabled() &&
      !this.silenced &&
      this.liveAt !== null &&
      this.canStretch(rate)
    );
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
    const ctx = this.context;
    if (!ctx || !this.anchor) return null;
    if (this.heldAt !== null) return this.heldAt;
    const { mediaT, audioT, rate } = this.anchor;
    const t = mediaT + Math.max(0, ctx.currentTime - audioT) * rate;
    if (rate !== 1 || !this.mayHold()) return t;
    // Nothing scheduled since the anchor (a play, a seek): its start. Else where the scheduled sound runs out.
    const start = this.nextWhen === null || this.nextWhen <= audioT;
    const end = Math.max(this.heard, start ? mediaT : mediaT + ((this.nextWhen as number) - audioT));
    // With enough sound queued past it the clock goes on: the schedule plays it (a late piece fades in).
    if (t <= end || contiguousEnd(this.host.chunks(), end) - end >= this.need(start, end)) return t;
    this.heldAt = end;
    this.heldForStart = start;
    this.host.onBuffering?.(true);
    return end;
  }

  private need(start: boolean, at: number): number {
    return watermark({ start, remainingS: (this.host.endT?.() ?? Infinity) - at, endOfInput: this.inputEnded });
  }

  private mayHold(): boolean {
    return (
      !!this.anchor?.ownsClock &&
      !this.inputEnded &&
      this.context?.state === 'running' &&
      this.host.playing() &&
      this.host.holdOnUnderrun?.() === true
    );
  }

  private endHold(): void {
    if (this.heldAt === null) return;
    this.heldAt = null;
    this.host.onBuffering?.(false);
  }

  private retireAnchor(): void {
    if (this.anchor) this.anchor.ownsClock = false;
  }

  updateLive(now: number): void {
    if (!this.lease || !this.host.enabled()) {
      this.liveAt = null;
      this.retireAnchor();
      return;
    }
    const at = this.clock.now();
    if (this.heldAt !== null && at - this.progressAt > DRY_MS) {
      // No new sound: the clock goes on without it, from where it held (the hand-over reads heldAt).
      this.liveAt = null;
      this.retireAnchor();
      return;
    }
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
    const ctx = this.context;
    const audioT = ctx ? ctx.currentTime + (at - this.clock.now()) / 1000 : 0;
    this.anchor = {
      mediaT,
      audioT: this.unheld.reanchor(this.sources.size > 0, this.anchor, mediaT, audioT),
      rate,
      ownsClock: this.master(rate),
    };
    this.segment = null;
    this.stretchCursor = Math.max(mediaT, this.heard);
    this.endHold();
  }

  /** A slow tile catching up: the sound fades out and stops driving the clock (true), or comes back (false). */
  setSilenced(on: boolean): void {
    if (this.silenced === on) return;
    this.silenced = on;
    if (on) {
      this.stop();
      this.retireAnchor();
    }
  }

  get isSilenced(): boolean {
    return this.silenced;
  }

  /** A jump the viewer asked for: sound from before what was heard may play again. */
  forgetHeard(): void {
    this.heard = -Infinity;
    this.fed = -Infinity;
  }

  /** No sound before this media time plays again until forgetHeard(). */
  get heardUntil(): number {
    return this.heard;
  }

  /** Fades out every voice; what was heard up to the end of the fade bounds the next start. */
  stop(): void {
    this.stopSources(
      this.context?.state === 'running' && !this.disposed,
      this.unheld.playsOut({
        playing: this.host.playing(),
        nextWhen: this.nextWhen,
        currentTime: this.context?.currentTime ?? 0,
      }),
    );
  }

  /** `playOut`: the voices end by themselves then (unheld.playsOut) instead of fading now. */
  private stopSources(fade: boolean, playOut: number | null = null): void {
    const ctx = this.context;
    const at =
      fade && playOut !== null ? playOut : ctx ? ctx.currentTime + (fade && this.sink ? this.sink.renderAhead : 0) : 0;
    const anchor = this.anchor;
    if (ctx && anchor && (this.sources.size || this.fading.size)) {
      // The fade is planned past what the audio thread may have rendered already, so its end is what was heard.
      const end = at + (fade ? FADE_S : 0);
      this.heard = Math.max(this.heard, Math.min(this.fed, anchor.mediaT + (end - anchor.audioT) * anchor.rate));
    }
    for (const voice of this.sources) {
      bestEffort(() => {
        if (fade) {
          if (playOut === null) voice.fadeOut(FADE_S, at);
          this.fading.add(voice);
        } else voice.stop();
      });
    }
    this.sources.clear();
    this.nextWhen = null;
    this.tail = null;
    this.endHold();
    if (!fade) {
      for (const voice of this.fading) bestEffort(() => voice.stop());
      this.fading.clear();
    }
    for (const chunk of this.host.chunks()) chunk.src = null;
    this.swapSink();
  }

  private swapSink(): void {
    const next = this.nextSink;
    if (!next || this.sources.size) return;
    const old = this.sink;
    this.sink = next;
    this.nextSink = null;
    this.nextWhen = null;
    this.tail = null;
    if (!old) return;
    if (this.fading.size === 0) {
      old.release();
      return;
    }
    this.releaseRetired();
    const retiring = { sink: old, voices: new Set(this.fading), timer: null as TimerId };
    retiring.timer = this.clock.setTimer(() => {
      if (this.retiring === retiring) this.releaseRetired();
    }, RETIRE_MS);
    this.retiring = retiring;
    this.fading.clear();
  }

  private releaseRetired(): void {
    const retiring = this.retiring;
    if (!retiring) return;
    this.retiring = null;
    this.clock.clearTimer(retiring.timer);
    retiring.sink.release();
  }

  schedule(now: number, endOfInput = false, onScheduled?: (mediaT: number) => void): void {
    const ctx = this.context;
    const anchor = this.anchor;
    if (!ctx || !this.sink || !anchor || !this.running()) return;
    const chunks = this.host.chunks();
    for (let c = chunks[0]; c && c.t + c.dur < now - 0.5; c = chunks[0]) chunks.shift();
    if (anchor.rate !== 1) {
      const stretch = this.host.stretch();
      if (stretch) this.scheduleStretched(anchor, chunks, stretch, endOfInput);
      return;
    }
    this.inputEnded = endOfInput;
    const last = chunks[chunks.length - 1];
    const queuedEnd = last ? last.t + last.dur : null;
    if (queuedEnd !== this.queuedEnd) {
      this.queuedEnd = queuedEnd;
      this.progressAt = this.clock.now();
    }
    let from: number | null = Math.max(now, this.heard);
    if (this.heldAt !== null) {
      const need = this.need(this.heldForStart, this.heldAt);
      const step = bufferStep({
        queuedS: contiguousEnd(chunks, this.heldAt) - this.heldAt,
        need,
        sinceProgressMs: this.clock.now() - this.progressAt,
      });
      if (step === 'hold') return;
      // Resume where the clock held: no sound skipped, the picture waited with it.
      anchor.mediaT = this.heldAt;
      anchor.audioT = ctx.currentTime + RESTART_LEAD_S;
      from = Math.max(this.heldAt, this.heard);
      this.endHold();
      if (step === 'give-up') return;
    }
    if (!this.mayHold()) {
      from = this.unheld.step(
        chunks,
        {
          now,
          heard: this.heard,
          sounding: this.sources.size > 0,
          need: (at) => this.need(this.nextWhen === null, at),
        },
        anchor,
        this.clock.now(),
      );
    }
    if (from === null) return;
    this.swapSink();
    for (const chunk of chunks) {
      if (chunk.src || chunk.t + chunk.dur <= from + 1e-9) continue;
      if (chunk.t > from + 1) break;
      const skip = Math.max(0, from - chunk.t);
      chunk.src = this.start(
        chunk.buf,
        anchor.audioT + (chunk.t - anchor.mediaT),
        chunk.dur,
        skip,
        true,
        chunk.t + chunk.dur,
      );
      this.fed = Math.max(this.fed, chunk.t + chunk.dur);
      onScheduled?.(Math.max(chunk.t, from));
    }
  }

  /** `mediaEnd`: the media time this voice plays up to; once it drains by itself that much was heard. */
  private start(
    buf: PcmBuffer,
    when: number,
    duration: number,
    skip = 0,
    armTail = false,
    mediaEnd = -Infinity,
  ): SinkVoice {
    const ctx = this.context as NonNullable<AudioOutput['context']>;
    const sink = this.sink as AudioSink;
    const now = ctx.currentTime;
    const at = Math.max(now, when + skip);
    const offset = Math.min(duration, at - when);
    const next = this.nextWhen;
    let cut = offset > 0 || next === null || Math.abs(at - next) > CONTIGUOUS_S;
    const tail = this.tail;
    this.tail = null;
    if (!cut && tail) {
      if (now < tail.fadeAt - sink.renderAhead) tail.voice.cancelFade?.();
      else cut = true;
    }
    const running = ctx.state === 'running';
    // A piece shorter than the fade-in hands the rest of the ramp to the next one: it must not end on a step.
    const ramp = cut
      ? running
        ? { from: at, to: at + FADE_S }
        : null
      : this.ramp && this.ramp.to > at
        ? this.ramp
        : null;
    this.ramp = ramp;
    const played = this.antiAlias.apply(buf, at - offset, ctx.sampleRate);
    const voice = sink.start(
      played,
      at,
      offset,
      () => {
        if (this.sources.delete(voice)) this.heard = Math.max(this.heard, Math.min(this.fed, mediaEnd));
        this.fading.delete(voice);
        const retiring = this.retiring;
        if (retiring?.voices.delete(voice) && retiring.voices.size === 0) this.releaseRetired();
      },
      ramp,
    );
    this.sources.add(voice);
    const end = at + duration - offset;
    this.nextWhen = end;
    // Faded at its end unless a successor follows in time: sound running dry stops on silence, never mid-wave. A
    // declicking sink (the worklet) does this on the audio thread by itself.
    const fadeAt = Math.max(ramp ? ramp.to : at, end - FADE_S);
    if (armTail && running && !sink.declicks && voice.fadeOutAt && end - fadeAt > 0) {
      voice.fadeOutAt(fadeAt, end - fadeAt);
      this.tail = { voice, fadeAt };
    }
    return voice;
  }

  private scheduleStretched(
    anchor: ScheduledAnchor,
    chunks: PcmChunk[],
    stretch: (channels: number, sampleRate: number) => Stretcher,
    endOfInput: boolean,
  ): void {
    const ctx = this.context as NonNullable<AudioOutput['context']>;
    for (;;) {
      const segment = this.segment;
      const chunk = chunks.find((a) => a.t + a.dur > this.stretchCursor + 1e-6);
      if (!chunk) {
        if (segment && endOfInput) this.finishSegment(anchor, segment);
        return;
      }
      const horizon = ctx.currentTime + 0.5;
      if (segment?.when != null && segment.when > horizon) return;
      const { sampleRate, numberOfChannels: channels } = chunk.buf;
      if (
        segment &&
        (segment.sampleRate !== sampleRate || segment.channels !== channels || chunk.t > this.stretchCursor + 0.005)
      ) {
        this.finishSegment(anchor, segment);
      }
      const skip = Math.max(0, Math.round((this.stretchCursor - chunk.t) * sampleRate));
      const inputT = chunk.t + skip / sampleRate;
      if (!this.segment && anchor.audioT + (inputT - anchor.mediaT) / anchor.rate > horizon) return;
      const active = (this.segment ??= { sampleRate, channels, stream: stretch(channels, sampleRate), when: null });
      active.stream.setRate(anchor.rate);
      const planes = Array.from({ length: channels }, (_, c) => chunk.buf.getChannelData(c).subarray(skip));
      const out = active.stream.push(planes, inputT);
      this.stretchCursor = chunk.t + chunk.dur;
      this.fed = Math.max(this.fed, this.stretchCursor);
      this.scheduleStretchOutput(anchor, active, out);
    }
  }

  private finishSegment(anchor: ScheduledAnchor, segment: StretchSegment): void {
    this.segment = null;
    this.scheduleStretchOutput(anchor, segment, segment.stream.flush());
  }

  private scheduleStretchOutput(anchor: ScheduledAnchor, segment: StretchSegment, out: StretchOutput): void {
    if (!out.planes[0]?.length || out.time === null) return;
    const buf = new PcmBlock(out.planes, segment.sampleRate);
    const when = segment.when ?? anchor.audioT + (out.time - anchor.mediaT) / anchor.rate;
    this.start(buf, when, buf.duration, 0, false, out.time + buf.duration * anchor.rate);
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
    const ctx = this.context;
    if (!ctx || !this.host.enabled() || this.unlocked || this.resting) return false;
    if (ctx.state === 'running') this.unlocked = true;
    return ctx.state === 'suspended';
  }

  unlock(): void {
    const ctx = this.context;
    if (!ctx || this.unlocked || this.resting) return;
    if (ctx.state === 'running') this.unlocked = true;
    else this.resume(true);
  }

  stateChanged(): void {
    if (this.context?.state !== 'running') {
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
    const lease = this.lease;
    if (!lease) return;
    const state = lease.context.state;
    if (this.resting || (this.unlocked && state === 'suspended')) this.wakeAudio(lease);
    else if (state === 'suspended') {
      this.resume();
      if (lease.context.state === 'suspended' && !this.muted) this.reportAutoplayBlock(true);
    } else if (state === 'running') this.unlocked = true;
  }

  restLater(ms = this.host.hidden() ? 0 : REST_MS): void {
    this.cancelRest();
    if (this.lease) this.restTimer = this.clock.setTimer(() => this.restAudio(), ms);
  }

  private cancelRest(): void {
    this.clock.clearTimer(this.restTimer);
    this.restTimer = null;
  }

  private restAudio(): void {
    this.restTimer = null;
    const lease = this.lease;
    if (!lease || this.host.playing() || (!this.waking && lease.context.state !== 'running')) return;
    if (!this.waking) this.unlocked = true;
    this.cancelWake();
    this.resting = true;
    this.retireAnchor();
    void lease.suspend().catch(() => {});
  }

  private cancelWake(): void {
    if (this.wakeHold) this.clock.clearTimer(this.wakeHold.timer);
    this.wakeHold = null;
  }

  private wakeAudio(lease: AudioLease): void {
    this.cancelWake();
    this.retireAnchor();
    this.resting = false;
    const hold = { timer: null as TimerId, deadline: this.clock.now() + WAKE_MAX_MS };
    this.wakeHold = hold;
    const done = () => {
      if (this.wakeHold !== hold) return;
      const afterWake = this.host.beforeWakeEnds();
      this.cancelWake();
      if (lease.context.state === 'running') this.unlocked = true;
      afterWake();
    };
    hold.timer = this.clock.setTimer(done, Math.max(0, hold.deadline - this.clock.now()));
    void lease.resume().then(done, done);
  }

  setVolume(volume: number, muted: boolean): void {
    this.volume = volume;
    this.muted = muted;
    if (!muted && this.context?.state === 'suspended' && !this.resting) {
      this.resume();
      if (this.host.playing() && this.audioBlocked()) this.reportAutoplayBlock(true);
    }
    this.applyGain();
  }

  private resume(fromGesture = false): void {
    const lease = this.lease;
    if (!lease || this.gestureResume || (!fromGesture && this.autoplayResume)) return;
    this.retireAnchor();
    // Chromium can leave an autoplay resume pending until resume is called inside user activation.
    const key = fromGesture ? 'gestureResume' : 'autoplayResume';
    const pending = lease.resume();
    this[key] = pending;
    const clear = () => {
      this[key] = null;
    };
    void pending.then(() => {
      clear();
      this.stateChanged();
    }, clear);
    this.stateChanged();
  }

  private applyGain(): void {
    if (this.lease) this.lease.output.gain.value = this.muted ? 0 : this.volume;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelRest();
    this.cancelWake();
    this.stopSources(false);
    this.releaseRetired();
    this.offState?.();
    this.offState = null;
    this.sink?.release();
    this.nextSink?.release();
    this.sink = null;
    this.nextSink = null;
    const lease = this.lease;
    this.lease = null;
    lease?.release();
  }
}
