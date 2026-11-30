// The mount seam between a view shell and its page. Production, the mock-up harness and the page simulator start
// and end the view through ShellHost.
import type { ISessionController } from '../session/contracts';
import type { IInputAdapter } from './DesktopInputAdapter';

export interface Disposable {
  dispose(): void;
}

/** What a shell reads and drives: the session's signals, its commands and the platform's capabilities. */
export type ShellSession = Pick<ISessionController, 'transport' | 'layout' | 'chrome' | 'execute' | 'capabilities'>;

/** The clock a mount schedules on: the page's window, or a virtual clock in tests. */
export interface MountTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Everything a mount holds beyond its DOM. All of it ends when the mount ends. */
export interface MountScope {
  /** Aborted at unmount: pass it as `addEventListener`'s `signal` to listeners not added through `listen`. */
  readonly signal: AbortSignal;
  readonly active: boolean;
  listen(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions): void;
  /** Returns the cancel. */
  setTimeout(callback: () => void, ms: number): () => void;
  /** Runs at unmount, newest first. Runs at once on a scope that already ended. */
  onDispose(cleanup: () => void): void;
}

export interface ShellContext {
  readonly scope: MountScope;
  /** One per mount, made by the host; its `dispose()` must be idempotent. */
  readonly input: IInputAdapter;
}

export interface ShellMount<Api> {
  /** The shell's own surface for its page (the legacy controller until its islands move). */
  readonly api: Api;
  /** Transitional: the legacy island builds the session; from slice 2/3 the shell receives it in its context. */
  readonly session: ShellSession;
}

export interface ViewShell<Api> {
  /** Binds the view under `root`; everything it binds is released through `context.scope`. */
  mount(root: HTMLElement, context: ShellContext): ShellMount<Api>;
}

export interface ShellHostOptions {
  readonly timers: MountTimers;
  createInput(): IInputAdapter;
}

export class MountLifetime implements MountScope, Disposable {
  private readonly controller = new AbortController();
  private readonly cleanups: (() => void)[] = [];
  private readonly timers = new Set<unknown>();

  constructor(private readonly clock: MountTimers) {}

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get active(): boolean {
    return !this.controller.signal.aborted;
  }

  listen(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions): void {
    if (!this.active) return;
    const base = typeof options === 'boolean' ? { capture: options } : options ?? {};
    target.addEventListener(type, listener, { ...base, signal: this.signal });
  }

  setTimeout(callback: () => void, ms: number): () => void {
    if (!this.active) return () => {};
    const handle = this.clock.setTimeout(() => {
      this.timers.delete(handle);
      callback();
    }, ms);
    this.timers.add(handle);
    return () => {
      if (this.timers.delete(handle)) this.clock.clearTimeout(handle);
    };
  }

  onDispose(cleanup: () => void): void {
    if (this.active) this.cleanups.push(cleanup);
    else cleanup();
  }

  /** Cleanups newest first, then listeners and timers; a throwing cleanup does not stop the rest. */
  dispose(): void {
    if (!this.active) return;
    const errors: unknown[] = [];
    // Popped one by one: a cleanup that adds another (a child torn down by its parent) still gets it run.
    for (let cleanup = this.cleanups.pop(); cleanup; cleanup = this.cleanups.pop()) {
      try {
        cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    this.controller.abort();
    for (const handle of this.timers) this.clock.clearTimeout(handle);
    this.timers.clear();
    if (errors.length) throw errors[0];
  }
}

/** One shell at a time on one page: mount, unmount, mount again, dispose. */
export class ShellHost<Api> implements Disposable {
  private current: { readonly view: ShellMount<Api>; readonly lifetime: MountLifetime; readonly input: IInputAdapter } | null = null;
  private disposed = false;

  constructor(private readonly shell: ViewShell<Api>, private readonly options: ShellHostOptions) {}

  get mounted(): ShellMount<Api> | null {
    return this.current?.view ?? null;
  }

  mount(root: HTMLElement): ShellMount<Api> {
    if (this.disposed) throw new Error('ShellHost: disposed');
    if (this.current) throw new Error('ShellHost: already mounted');
    const lifetime = new MountLifetime(this.options.timers);
    const input = this.options.createInput();
    let view: ShellMount<Api>;
    try {
      view = this.shell.mount(root, { scope: lifetime, input });
    } catch (error) {
      ShellHost.release(lifetime, input);
      throw error;
    }
    this.current = { view, lifetime, input };
    return view;
  }

  /** The shell's bindings end first, then its input adapter. */
  unmount(): void {
    const current = this.current;
    if (!current) return;
    this.current = null;
    ShellHost.release(current.lifetime, current.input);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unmount();
  }

  private static release(lifetime: MountLifetime, input: IInputAdapter): void {
    try {
      lifetime.dispose();
    } finally {
      input.dispose();
    }
  }
}
