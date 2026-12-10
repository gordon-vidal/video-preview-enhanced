// No DOM lib here: the signal, targets and timers are declared structurally, as in contracts.ts.

export type Cancel = () => void;

export interface LifetimeSignal {
  readonly aborted: boolean;
  // Loosely typed options: a tighter type makes the DOM's AbortSignal unassignable (the check recurses through it).
  addEventListener(
    type: 'abort',
    listener: () => void,
    options?: boolean | { readonly once?: boolean; readonly signal?: unknown },
  ): void;
  removeEventListener(type: 'abort', listener: () => void): void;
}

export interface ListenOptions {
  readonly capture?: boolean;
  readonly once?: boolean;
  readonly passive?: boolean;
  readonly signal?: LifetimeSignal;
}

export interface ListenTarget<Listener> {
  addEventListener(type: string, listener: Listener, options?: boolean | ListenOptions): void;
  removeEventListener(type: string, listener: Listener, options?: { readonly capture?: boolean }): void;
}

/** The window's timers, or a fake: handles are opaque, and 0 is a handle like any other. */
export interface LifetimeScheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval?(callback: () => void, ms: number): unknown;
  clearInterval?(handle: unknown): void;
  requestAnimationFrame?(callback: (now: number) => void): unknown;
  cancelAnimationFrame?(handle: unknown): void;
}

/** What `guard` gives: the value while the lifetime lives, else `DROPPED`, so a late answer has no side effect. */
export type Guarded<T> = { readonly dropped: false; readonly value: T } | { readonly dropped: true };

export const DROPPED: Guarded<never> = Object.freeze({ dropped: true });

export interface ILifetime {
  /** Aborts when the lifetime ends, after `ended` turns true. */
  readonly signal: LifetimeSignal;
  readonly ended: boolean;
  /** Bound until the lifetime ends (or the returned cancel); a `signal` in the options ends it too. */
  listen<Listener>(
    target: ListenTarget<Listener>,
    type: string,
    listener: Listener,
    options?: boolean | ListenOptions,
  ): Cancel;
  timeout(callback: () => void, ms: number): Cancel;
  interval(callback: () => void, ms: number): Cancel;
  raf(callback: (now: number) => void): Cancel;
  guard<T>(promise: PromiseLike<T>): Promise<Guarded<T>>;
  /** Ends with this lifetime, or on its own; never live again once ended. */
  child(): ILifetime;
  /** Runs at the end, newest first; at once on a lifetime that already ended. The cancel unregisters it. */
  onEnd(cleanup: () => void): Cancel;
  /** Idempotent and reentrant: every cleanup runs, also after one throws; then the errors are thrown. */
  end(): void;
  dispose(): void;
}

interface AbortControllerLike {
  readonly signal: LifetimeSignal;
  abort(): void;
}

interface Platform {
  readonly AbortController: new () => AbortControllerLike;
  readonly performance?: { now(): number };
}

const platform = globalThis as unknown as Platform;
const NOOP: Cancel = () => undefined;
const FRAME_MS = 1000 / 60;

class Entry {
  private done = false;

  constructor(
    private readonly owner: Set<Entry>,
    private readonly cleanup: () => void,
  ) {}

  get live(): boolean {
    return !this.done;
  }

  /** Runs the cleanup once. */
  run(): void {
    if (this.done) return;
    this.release();
    this.cleanup();
  }

  /** Drops the cleanup without running it: what it guarded has finished on its own. */
  release(): void {
    this.done = true;
    this.owner.delete(this);
  }
}

/** One owner's lifetime over AbortController: everything registered here ends with it, newest first. */
export class Lifetime implements ILifetime {
  // Made on first use: the session bundle runs in a realm without AbortController (session_controller_test bundles).
  private controller: AbortControllerLike | null = null;
  private readonly entries = new Set<Entry>();
  private isEnded = false;

  // The global's timers are looked up per call: the simulator swaps them after the page loads.
  constructor(private readonly scheduler: LifetimeScheduler = globalThis as unknown as LifetimeScheduler) {}

  /** A lifetime that ends when `signal` aborts, or on its own. */
  static until(signal: LifetimeSignal, scheduler?: LifetimeScheduler): Lifetime {
    const lifetime = new Lifetime(scheduler);
    if (signal.aborted) lifetime.end();
    else signal.addEventListener('abort', () => lifetime.end(), { once: true, signal: lifetime.signal });
    return lifetime;
  }

  get signal(): LifetimeSignal {
    if (!this.controller) {
      this.controller = new platform.AbortController();
      if (this.isEnded) this.controller.abort();
    }
    return this.controller.signal;
  }

  get ended(): boolean {
    return this.isEnded;
  }

  listen<Listener>(
    target: ListenTarget<Listener>,
    type: string,
    listener: Listener,
    options?: boolean | ListenOptions,
  ): Cancel {
    const base: ListenOptions = typeof options === 'boolean' ? { capture: options } : (options ?? {});
    const outer = base.signal;
    if (this.isEnded || outer?.aborted) return NOOP;
    const scope = outer ? this.child() : this;
    if (outer) outer.addEventListener('abort', () => scope.end(), { once: true, signal: scope.signal });
    target.addEventListener(type, listener, { ...base, signal: scope.signal });
    const capture = { capture: !!base.capture };
    return () => {
      target.removeEventListener(type, listener, capture);
      if (scope !== this) scope.end();
    };
  }

  timeout(callback: () => void, ms: number): Cancel {
    const { scheduler } = this;
    return this.schedule(
      (fire) => scheduler.setTimeout(fire, ms),
      (handle) => scheduler.clearTimeout(handle),
      callback,
      true,
    );
  }

  interval(callback: () => void, ms: number): Cancel {
    const { scheduler } = this;
    if (scheduler.setInterval && scheduler.clearInterval) {
      const set = scheduler.setInterval.bind(scheduler);
      const clear = scheduler.clearInterval.bind(scheduler);
      return this.schedule(
        (fire) => set(fire, ms),
        (handle) => clear(handle),
        callback,
        false,
      );
    }
    let cancel: Cancel = NOOP;
    const tick = (): void => {
      cancel = this.timeout(tick, ms);
      callback();
    };
    cancel = this.timeout(tick, ms);
    return () => cancel();
  }

  raf(callback: (now: number) => void): Cancel {
    const { scheduler } = this;
    if (scheduler.requestAnimationFrame && scheduler.cancelAnimationFrame) {
      const request = scheduler.requestAnimationFrame.bind(scheduler);
      const cancel = scheduler.cancelAnimationFrame.bind(scheduler);
      let now = 0;
      return this.schedule(
        (fire) =>
          request((at) => {
            now = at;
            fire();
          }),
        (handle) => cancel(handle),
        () => callback(now),
        true,
      );
    }
    return this.timeout(() => callback(platform.performance ? platform.performance.now() : Date.now()), FRAME_MS);
  }

  guard<T>(promise: PromiseLike<T>): Promise<Guarded<T>> {
    if (this.isEnded) {
      Promise.resolve(promise).catch(NOOP);
      return Promise.resolve(DROPPED);
    }
    return new Promise<Guarded<T>>((resolve, reject) => {
      const off = this.onEnd(() => resolve(DROPPED));
      Promise.resolve(promise).then(
        (value) => {
          off();
          resolve(this.isEnded ? DROPPED : { dropped: false, value });
        },
        (error: unknown) => {
          off();
          if (this.isEnded) resolve(DROPPED);
          else reject(error);
        },
      );
    });
  }

  child(): Lifetime {
    const child = new Lifetime(this.scheduler);
    child.onEnd(this.onEnd(() => child.end()));
    return child;
  }

  onEnd(cleanup: () => void): Cancel {
    if (this.isEnded) {
      cleanup();
      return NOOP;
    }
    const entry = new Entry(this.entries, cleanup);
    this.entries.add(entry);
    return () => entry.release();
  }

  end(): void {
    if (this.isEnded) return;
    this.isEnded = true;
    const errors: unknown[] = [];
    const attempt = (step: () => void): void => {
      try {
        step();
      } catch (error) {
        errors.push(error);
      }
    };
    const { controller } = this;
    if (controller) attempt(() => controller.abort());
    // Nothing registers once ended (it runs at once), and an entry a cleanup cancelled is skipped.
    for (const entry of [...this.entries].reverse()) attempt(() => entry.run());
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, `${errors.length} cleanups failed`);
  }

  dispose(): void {
    this.end();
  }

  private schedule(
    start: (fire: () => void) => unknown,
    stop: (handle: unknown) => void,
    callback: () => void,
    once: boolean,
  ): Cancel {
    if (this.isEnded) return NOOP;
    let handle: unknown = null;
    let started = false;
    const entry = new Entry(this.entries, () => {
      if (started) stop(handle);
    });
    this.entries.add(entry);
    const fire = (): void => {
      if (!entry.live) return;
      if (once) entry.release();
      callback();
    };
    try {
      handle = start(fire);
      started = true;
    } catch (error) {
      entry.release();
      throw error;
    }
    if (!entry.live && once) return NOOP;
    return () => entry.run();
  }
}
