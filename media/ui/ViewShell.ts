import type { ISessionController } from '../session/contracts';
import { Lifetime } from '../session/lifetime';
import { releaseAll } from '../session/release';
import type { IInputAdapter } from './DesktopInputAdapter';

export interface Disposable {
  dispose(): void;
}

export type ShellSession = Pick<ISessionController, 'transport' | 'layout' | 'chrome' | 'execute' | 'capabilities'>;

export interface MountTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface MountScope {
  /** Aborted at unmount: pass it as `addEventListener`'s `signal` to listeners not added through `listen`. */
  readonly signal: AbortSignal;
  readonly active: boolean;
  listen(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions): void;
  setTimeout(callback: () => void, ms: number): () => void;
  /** Runs at unmount, newest first. Runs at once on a scope that already ended. */
  onDispose(cleanup: () => void): void;
}

export interface ShellContext<Session extends ShellSession = ShellSession> {
  readonly scope: MountScope;
  /** `dispose()` must be idempotent. */
  readonly input: IInputAdapter;
  /** Lent by the composition root, which disposes it after the last unmount. */
  readonly session: Session;
}

export interface ShellMount<Api> {
  readonly api: Api;
}

export interface ViewShell<Api, Session extends ShellSession = ShellSession> {
  mount(root: HTMLElement, context: ShellContext<Session>): ShellMount<Api>;
}

export interface ShellHostOptions<Session extends ShellSession = ShellSession> {
  readonly timers: MountTimers;
  readonly session: Session;
  createInput(): IInputAdapter;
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

export class ShellHost<Api, Session extends ShellSession = ShellSession> implements Disposable {
  private current: { readonly view: ShellMount<Api>; readonly lifetime: MountLifetime; readonly input: IInputAdapter } | null = null;
  private disposed = false;

  constructor(private readonly shell: ViewShell<Api, Session>, private readonly options: ShellHostOptions<Session>) {}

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
      view = this.shell.mount(root, { scope: lifetime, input, session: this.options.session });
    } catch (error) {
      ShellHost.release(lifetime, input);
      throw error;
    }
    this.current = { view, lifetime, input };
    return view;
  }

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
    releaseAll([() => lifetime.dispose(), () => input.dispose()]);
  }
}
