'use strict';

import type { AudioContextLike, AudioLease, AudioSink, GainNodeLike } from './audio-sink';
import { bestEffort, callListener, reportToConsole, type ListenerError } from './best-effort';
import { createWorkletSink, type WorkletGlobals } from './worklet-sink';

export interface SharedAudioOptions {
  /** Makes the context on the first lease (an AudioContext needs a page, so not before a tile has sound). */
  readonly create: () => AudioContextLike;
  /** Blob, URL and AudioWorkletNode of the page; null: buffer-source sinks only. */
  readonly worklet?: WorkletGlobals | null;
  /** A context owned by one tile: closes with its last lease. The page's context closes only on dispose(). */
  readonly closeWhenEmpty?: boolean;
  readonly onListenerError?: ListenerError;
}

/**
 * One AudioContext for every tile of a page (Chromium caps live contexts, and a context per tile let closing one
 * Compare tile suspend or close the others' sound). Each tile takes a lease: its own volume node and a vote on
 * suspending. The context suspends once every lease rests, and is closed only by its owner.
 */
export class SharedAudioContext {
  private ctx: AudioContextLike | null = null;
  private readonly leases = new Set<Lease>();
  private disposed = false;
  private ran = false;

  readonly reportListenerError: ListenerError;

  constructor(private readonly options: SharedAudioOptions) {
    this.reportListenerError = options.onListenerError ?? reportToConsole('SharedAudioContext');
  }

  get context(): AudioContextLike | null {
    return this.ctx;
  }

  get size(): number {
    return this.leases.size;
  }

  /** The context has run at least once: its autoplay unlock outlives a suspend. */
  get unlocked(): boolean {
    return this.ran;
  }

  lease(): AudioLease {
    if (this.disposed) throw new Error('SharedAudioContext: disposed');
    const ctx = this.ctx ?? this.open();
    const lease = new Lease(this, ctx, this.options.worklet ?? null);
    this.leases.add(lease);
    return lease;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const lease of [...this.leases]) lease.release();
    this.close();
  }

  /** @internal A lease asks to rest: the context suspends only when no lease wants sound. */
  vote(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'closed') return Promise.resolve();
    if ([...this.leases].some((l) => !l.resting)) return Promise.resolve();
    return ctx.suspend();
  }

  /** @internal */
  drop(lease: Lease): void {
    if (!this.leases.delete(lease)) return;
    if (this.leases.size === 0 && this.options.closeWhenEmpty) this.close();
    else void this.vote().catch(() => {});
  }

  /** @internal */
  stateChanged(): void {
    if (this.ctx?.state === 'running') this.ran = true;
    for (const lease of [...this.leases]) lease.notify();
  }

  private open(): AudioContextLike {
    const ctx = this.options.create();
    this.ctx = ctx;
    if (ctx.state === 'running') this.ran = true;
    ctx.onstatechange = () => this.stateChanged();
    return ctx;
  }

  private close(): void {
    const ctx = this.ctx;
    this.ctx = null;
    if (!ctx) return;
    ctx.onstatechange = null;
    void ctx.close().catch(() => {});
  }
}

class Lease implements AudioLease {
  readonly output: GainNodeLike;
  resting = false;
  private released = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly owner: SharedAudioContext,
    readonly context: AudioContextLike,
    private readonly worklet: WorkletGlobals | null,
  ) {
    this.output = context.createGain();
    this.output.connect(context.destination);
  }

  get unlocked(): boolean {
    return this.owner.unlocked || this.context.state === 'running';
  }

  resume(): Promise<void> {
    this.resting = false;
    return this.released ? Promise.resolve() : this.context.resume();
  }

  suspend(): Promise<void> {
    this.resting = true;
    return this.released ? Promise.resolve() : this.owner.vote();
  }

  onStateChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  notify(): void {
    for (const cb of [...this.listeners]) callListener(cb, this.owner.reportListenerError);
  }

  workletSink(): Promise<AudioSink | null> {
    if (this.released) return Promise.resolve(null);
    return createWorkletSink(this, this.worklet, () => !this.released, this.owner.reportListenerError);
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.listeners.clear();
    bestEffort(() => this.output.disconnect());
    this.owner.drop(this);
  }
}
