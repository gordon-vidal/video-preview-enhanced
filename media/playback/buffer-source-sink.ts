'use strict';

import {
  renderAheadOf,
  type AudioBufferLike,
  type AudioLease,
  type AudioSink,
  type FadeRamp,
  type ResetAck,
  type SinkVoice,
} from './audio-sink';
import { bestEffort } from './best-effort';
import type { PcmBuffer } from './pcm-queue';

const isAudioBuffer = (buf: PcmBuffer): buf is AudioBufferLike =>
  typeof (buf as Partial<AudioBufferLike>).copyToChannel === 'function';

/** The fallback sink (no AudioWorklet): an AudioBufferSourceNode per voice, each with its own fader. */
export class BufferSourceSink implements AudioSink {
  readonly kind = 'buffer-source';
  readonly declicks = false;
  private readonly live = new Set<SinkVoice>();
  /** A chunk is scheduled again after every stop (pause, rate, hold): its AudioBuffer is made once. */
  private readonly buffers = new WeakMap<PcmBuffer, AudioBufferLike>();
  private released = false;

  constructor(private readonly lease: AudioLease) {}

  get renderAhead(): number {
    return renderAheadOf(this.lease.context);
  }

  start(buf: PcmBuffer, when: number, offset: number, ended: () => void, ramp: FadeRamp | null = null): SinkVoice {
    const ac = this.lease.context;
    const source = ac.createBufferSource();
    source.buffer = this.audioBuffer(buf);
    // Its own gain: a ramp on the volume node would race setGain's direct writes (and could stick at 0).
    const fader = ac.createGain();
    source.connect(fader);
    fader.connect(this.lease.output);
    if (ramp && ramp.to > when) {
      const g0 = Math.min(1, Math.max(0, (when - ramp.from) / (ramp.to - ramp.from)));
      // Set before the ramp too: a start rounded to the frame before `when` would play one frame at full gain.
      fader.gain.value = g0;
      fader.gain.setValueAtTime(g0, when);
      fader.gain.linearRampToValueAtTime(1, ramp.to);
    }
    source.start(when, offset);
    let armedAt: number | null = null;
    const voice: SinkVoice = {
      stop: () => {
        this.live.delete(voice);
        source.stop();
      },
      fadeOut: (seconds, at = ac.currentTime) => {
        armedAt = null;
        fader.gain.cancelScheduledValues(at);
        fader.gain.setValueAtTime(fader.gain.value, at);
        fader.gain.linearRampToValueAtTime(0, at + seconds);
        source.stop(at + seconds);
      },
      fadeOutAt: (at, seconds) => {
        armedAt = at;
        fader.gain.setValueAtTime(1, at);
        fader.gain.linearRampToValueAtTime(0, at + seconds);
      },
      cancelFade: () => {
        if (armedAt === null) return;
        fader.gain.cancelScheduledValues(armedAt);
        // A fade-in ending exactly at armedAt was cancelled with it: without its end the gain stays at 0.
        fader.gain.linearRampToValueAtTime(1, armedAt);
        armedAt = null;
      },
    };
    source.onended = () => {
      bestEffort(() => fader.disconnect());
      this.live.delete(voice);
      ended();
    };
    this.live.add(voice);
    return voice;
  }

  reset(): Promise<ResetAck> {
    this.stopAll();
    return Promise.resolve({ frame: Math.round(this.lease.context.currentTime * this.lease.context.sampleRate) });
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.stopAll();
  }

  private stopAll(): void {
    for (const voice of this.live) bestEffort(() => voice.stop());
    this.live.clear();
  }

  private audioBuffer(buf: PcmBuffer): AudioBufferLike {
    if (isAudioBuffer(buf)) return buf;
    const kept = this.buffers.get(buf);
    if (kept) return kept;
    const out = this.lease.context.createBuffer(buf.numberOfChannels, buf.length, buf.sampleRate);
    for (let c = 0; c < buf.numberOfChannels; c++) out.copyToChannel(buf.getChannelData(c), c);
    this.buffers.set(buf, out);
    return out;
  }
}
