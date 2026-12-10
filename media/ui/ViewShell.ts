import { Lifetime } from '../session/lifetime';

export interface Disposable {
  dispose(): void;
}

export interface MountTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface MountScope {
  /** Aborted at unmount: pass it as `addEventListener`'s `signal` to listeners not added through `listen`. */
  readonly signal: AbortSignal;
  readonly active: boolean;
  listen(
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ): void;
  setTimeout(callback: () => void, ms: number): () => void;
  /** Runs at unmount, newest first. Runs at once on a scope that already ended. */
  onDispose(cleanup: () => void): void;
}

/** The mount scope over the shared {@link Lifetime}: the same ending, ordering and late-registration rules. */
export class MountLifetime extends Lifetime implements MountScope, Disposable {
  constructor(clock: MountTimers) {
    super(clock);
  }

  override get signal(): AbortSignal {
    return super.signal as AbortSignal;
  }

  get active(): boolean {
    return !this.ended;
  }

  setTimeout(callback: () => void, ms: number): () => void {
    return this.timeout(callback, ms);
  }

  onDispose(cleanup: () => void): void {
    this.onEnd(cleanup);
  }
}
