'use strict';

import {
  renderAheadOf,
  type AudioContextLike,
  type AudioLease,
  type AudioSink,
  type FadeRamp,
  type ResetAck,
  type SinkVoice,
  type WorkletNodeLike,
} from './audio-sink';
import { PCM_SINK_NAME, pcmSinkSource, type PcmSinkMessage, type PcmSinkReply } from './pcm-sink.worklet';
import { bestEffort, callListener, reportToConsole, type ListenerError } from './best-effort';
import type { PcmBuffer } from './pcm-queue';

/** The page globals that load a worklet from text (injected: Node tests bring their own). */
export interface WorkletGlobals {
  readonly Blob: new (parts: string[], options?: { type: string }) => unknown;
  readonly URL: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };
  readonly AudioWorkletNode: new (context: AudioContextLike, name: string, options?: unknown) => WorkletNodeLike;
}

const loaded = new WeakMap<AudioContextLike, Promise<boolean>>();

/**
 * Adds the PCM sink module to `context` once, from a Blob URL (the webview's CSP allows blob: scripts locally and over
 * Remote-SSH; a served file would need its own CORS and CSP entry). false where it cannot load.
 */
export function loadPcmSink(context: AudioContextLike, g: WorkletGlobals | null): Promise<boolean> {
  const worklet = context.audioWorklet;
  if (!worklet || !g) return Promise.resolve(false);
  const known = loaded.get(context);
  if (known) return known;
  let url: string;
  try {
    url = g.URL.createObjectURL(new g.Blob([pcmSinkSource()], { type: 'text/javascript' }));
  } catch {
    return Promise.resolve(false);
  }
  const done = worklet
    .addModule(url)
    .then(
      () => true,
      () => false,
    )
    .finally(() => bestEffort(() => g.URL.revokeObjectURL(url)));
  loaded.set(context, done);
  return done;
}

/** A node of the loaded module on `lease`, or null (the module did not load, or the node could not be made). */
export async function createWorkletSink(
  lease: AudioLease,
  g: WorkletGlobals | null,
  live: () => boolean = () => true,
  onListenerError: ListenerError = reportToConsole('WorkletSink'),
): Promise<WorkletSink | null> {
  if (!(await loadPcmSink(lease.context, g)) || !g || !live()) return null;
  let node: WorkletNodeLike;
  try {
    node = new g.AudioWorkletNode(lease.context, PCM_SINK_NAME, {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
  } catch {
    return null;
  }
  return new WorkletSink(lease, node, onListenerError);
}

/** The AudioWorklet sink: voices are scheduled and faded on the audio thread (media/playback/pcm-sink.worklet.ts). */
export class WorkletSink implements AudioSink {
  readonly kind = 'worklet';
  readonly declicks = true;
  private epoch = 0;
  private seq = 0;
  private nextId = 1;
  private readonly ended = new Map<number, () => void>();
  private readonly acks = new Map<number, (ack: ResetAck) => void>();
  private released = false;
  private readonly offState: () => void;

  constructor(
    private readonly lease: AudioLease,
    private readonly node: WorkletNodeLike,
    private readonly onListenerError: ListenerError = reportToConsole('WorkletSink'),
  ) {
    node.port.onmessage = (e) => this.receive(e.data as PcmSinkReply);
    node.connect(lease.output);
    // A suspend freezes a fade (process() stops): the processor drops it and answers from its port handler.
    this.offState = lease.onStateChange(() => {
      if (this.acks.size && lease.context.state !== 'running') this.post({ type: 'settle' });
    });
  }

  get renderAhead(): number {
    return renderAheadOf(this.lease.context);
  }

  get pendingResets(): number {
    return this.acks.size;
  }

  start(buf: PcmBuffer, when: number, offset: number, ended: () => void, ramp: FadeRamp | null = null): SinkVoice {
    const id = this.nextId++;
    const epoch = this.epoch;
    // Copies: the queue keeps its chunks (a loop replays them, a stop schedules them again); the copies are moved.
    const planes = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c).slice());
    this.post(
      {
        type: 'voice',
        epoch,
        id,
        planes,
        rate: buf.sampleRate,
        when,
        offset,
        ramp: ramp ? [ramp.from, ramp.to] : null,
      },
      planes.map((p) => p.buffer),
    );
    this.ended.set(id, ended);
    return {
      stop: () => this.post({ type: 'stop', epoch, id }),
      fadeOut: (seconds, at) => this.post({ type: 'fade', epoch, id, at: at ?? null, seconds }),
    };
  }

  reset(fade = 0): Promise<ResetAck> {
    const seq = ++this.seq;
    this.epoch++;
    // The old epoch's voices never report again: they count as ended now.
    const ended = [...this.ended.values()];
    this.ended.clear();
    const ack = this.released
      ? Promise.resolve(this.frameNow())
      : new Promise<ResetAck>((resolve) => {
          this.acks.set(seq, resolve);
        });
    // Only a running context renders a fade (and so ever answers after it).
    this.post({ type: 'reset', epoch: this.epoch, seq, fade: this.lease.context.state === 'running' ? fade : 0 });
    for (const cb of ended) callListener(cb, this.onListenerError);
    return ack;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.offState();
    bestEffort(() => this.node.port.postMessage({ type: 'dispose' } satisfies PcmSinkMessage));
    this.node.port.onmessage = null;
    bestEffort(() => this.node.disconnect());
    this.ended.clear();
    // Nothing will answer any more: a reset waiting for its ack settles now.
    const frame = this.frameNow();
    for (const resolve of this.acks.values()) resolve(frame);
    this.acks.clear();
  }

  private frameNow(): ResetAck {
    return { frame: Math.round(this.lease.context.currentTime * this.lease.context.sampleRate) };
  }

  private post(m: PcmSinkMessage, transfer?: unknown[]): void {
    if (this.released) return;
    bestEffort(() => this.node.port.postMessage(m, transfer));
  }

  private receive(m: PcmSinkReply): void {
    if (m.type === 'ended') {
      if (m.epoch !== this.epoch) return;
      const cb = this.ended.get(m.id);
      this.ended.delete(m.id);
      cb?.();
    } else if (m.type === 'reset-ack') {
      const resolve = this.acks.get(m.seq);
      this.acks.delete(m.seq);
      resolve?.({ frame: m.frame });
    }
  }
}
