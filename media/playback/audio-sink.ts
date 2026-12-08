'use strict';

import type { PcmBuffer } from './pcm-queue';

/** Long enough to hide the step of a cut waveform, short enough not to be heard as a fade. */
export const FADE_S = 0.006;

/** The parts of the Web Audio API the sinks use (this bundle builds without the DOM lib). */
export interface AudioParamLike {
  value: number;
  setValueAtTime(value: number, at: number): unknown;
  linearRampToValueAtTime(value: number, at: number): unknown;
  cancelScheduledValues(from: number): unknown;
}

export interface AudioNodeLike {
  connect(target: AudioNodeLike): unknown;
  disconnect(): void;
}

export interface GainNodeLike extends AudioNodeLike {
  readonly gain: AudioParamLike;
}

export interface AudioBufferLike extends PcmBuffer {
  copyToChannel(source: Float32Array, channel: number): void;
}

export interface BufferSourceLike extends AudioNodeLike {
  buffer: AudioBufferLike | null;
  onended: (() => void) | null;
  start(when: number, offset: number): void;
  stop(when?: number): void;
}

export interface MessagePortLike {
  onmessage: ((e: { data: unknown }) => void) | null;
  postMessage(message: unknown, transfer?: unknown[]): void;
}

export interface WorkletNodeLike extends AudioNodeLike {
  readonly port: MessagePortLike;
}

export interface AudioContextLike {
  readonly state: string;
  readonly currentTime: number;
  readonly sampleRate: number;
  /** Seconds the context renders ahead of what the page reads as currentTime (absent before Chrome 61). */
  readonly baseLatency?: number;
  readonly destination: AudioNodeLike;
  onstatechange: (() => void) | null;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
  createGain(): GainNodeLike;
  createBuffer(channels: number, length: number, rate: number): AudioBufferLike;
  createBufferSource(): BufferSourceLike;
  readonly audioWorklet?: { addModule(url: string): Promise<void> };
}

/**
 * One tile's share of an AudioContext: its volume node into the destination, and its vote on suspending.
 * A shared context suspends only when every lease rests, and closes only with its owner (never with one tile).
 */
export interface AudioLease {
  readonly context: AudioContextLike;
  /** This tile's volume node, connected to the destination. */
  readonly output: GainNodeLike;
  /** The context has run before (a user gesture unlocked it): resuming it needs none. */
  readonly unlocked: boolean;
  /** This tile wants sound: the context runs. */
  resume(): Promise<void>;
  /** This tile rests: the context suspends once no lease wants sound. */
  suspend(): Promise<void>;
  onStateChange(cb: () => void): () => void;
  /** A worklet sink on this lease, or null where AudioWorklet cannot load (then the buffer-source sink stays). */
  workletSink(): Promise<AudioSink | null>;
  release(): void;
}

export interface SinkVoice {
  stop(): void;
  /** Ramps this voice alone (never the volume node) to silence over `seconds` from `at` (default: now), then stops it. */
  fadeOut(seconds: number, at?: number): void;
  /** Arms a ramp to silence over [at, at + seconds] on the audio clock (sample-accurate, however late the page is). */
  fadeOutAt?(at: number, seconds: number): void;
  /** Disarms fadeOutAt: a successor follows back to back. */
  cancelFade?(): void;
}

export type SinkKind = 'worklet' | 'buffer-source';

export interface ResetAck {
  /** The context frame the audio thread was at when it dropped every voice. */
  readonly frame: number;
}

/** A fade-in as a line on the context clock: silent at `from`, full at `to`. A voice that continues a fading-in one carries the same line on. */
export interface FadeRamp {
  readonly from: number;
  readonly to: number;
}

/** Where a tile's sound goes: voices on its lease's AudioContext clock, faded per voice, into the lease's volume node. */
export interface AudioSink {
  readonly kind: SinkKind;
  /** How far the audio thread may be ahead of currentTime as the page reads it: a stop planned sooner is late. */
  readonly renderAhead: number;
  /** The audio thread fades a voice in or out itself when no voice follows it back to back. */
  readonly declicks: boolean;
  /** With `ramp` the voice's gain follows it until `ramp.to`. */
  start(buf: PcmBuffer, when: number, offset: number, ended: () => void, ramp?: FadeRamp | null): SinkVoice;
  /** Drops every voice (faded over `fade` s) and resolves once the audio thread confirms it. */
  reset(fade?: number): Promise<ResetAck>;
  /** Disconnects this sink; its lease decides about the context. */
  release(): void;
}

/** Two render quanta: the least the audio thread is ahead of the page's currentTime. */
export function renderAheadOf(context: AudioContextLike): number {
  return Math.max((2 * 128) / context.sampleRate, context.baseLatency ?? 0);
}
