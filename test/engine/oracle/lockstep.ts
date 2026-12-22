import type { Worker as Thread } from 'node:worker_threads';
import { createVirtualClock } from '../../lib/virtual-clock';

/** test/tracks/driver.js's browser Worker over a worker thread `w`. */
interface ThreadedWorker {
  readonly w: Thread;
  postMessage(message: unknown, transfer?: unknown[]): void;
  terminate(): void;
}
type WorkerClass = new (url: string) => ThreadedWorker;

const FENCE = 'oracle-fence';
/** Not 0: the engine reads some times for truth. */
const START_MS = 1000;
const realImmediate = setImmediate;
const immediate = (): Promise<void> => new Promise((resolve) => realImmediate(resolve));

/**
 * One virtual time for the page and its decoder threads. Every timer and clock the engine reads is virtual, and time
 * moves on only once the threads have answered everything asked of them, so a trace replays event for event on any
 * machine at any load.
 */
export class Lockstep {
  private readonly clock = createVirtualClock(START_MS);
  private readonly threads = new Set<Thread>();
  private readonly saved: (() => void)[] = [];
  /** Counts whatever can cause more work: a message either way, a timer that fired. */
  private activity = 0;
  private settledAt = -1;

  now(): number {
    return this.clock.now() - START_MS;
  }
  get pendingTimers(): number {
    return this.clock.pending();
  }
  get liveThreads(): number {
    return this.threads.size;
  }

  /** Before the harness loads: its AudioContext and tick interval start on this clock. */
  install(): void {
    const { clock } = this;
    const timers = new Map<number, number>();
    let next = 0;
    const set = (fn: (...args: unknown[]) => void, ms: number, args: unknown[], every: boolean): number => {
      const id = ++next;
      const arm = () => {
        const timer: number = clock.setTimeout(() => {
          this.activity++;
          if (every) arm();
          else timers.delete(id);
          fn(...args);
        }, ms);
        timers.set(id, timer);
      };
      arm();
      return id;
    };
    const clear = (id: number) => {
      clock.clearTimeout(timers.get(id));
      timers.delete(id);
    };
    this.replace(globalThis, 'setTimeout', (fn: () => void, ms = 0, ...args: unknown[]) => set(fn, ms, args, false));
    this.replace(globalThis, 'setInterval', (fn: () => void, ms = 0, ...args: unknown[]) => set(fn, ms, args, true));
    this.replace(globalThis, 'clearTimeout', clear);
    this.replace(globalThis, 'clearInterval', clear);
    this.replace(performance, 'now', clock.now);
    this.replace(Date, 'now', clock.now);
  }

  /** After the harness loads: it defines the Worker the engine starts its decoder threads with. */
  watchThreads(onAsk: (message: { readonly type: string }) => void): void {
    const lockstep = this;
    const Base = Reflect.get(globalThis, 'Worker') as unknown as WorkerClass;
    class WatchedWorker extends Base {
      constructor(url: string) {
        super(url);
        lockstep.threads.add(this.w);
        this.w.on('message', () => lockstep.activity++);
        this.w.on('exit', () => lockstep.threads.delete(this.w));
      }
      override postMessage(message: { readonly type: string }, transfer?: unknown[]): void {
        lockstep.activity++;
        onAsk(message);
        super.postMessage(message, transfer);
      }
      override terminate(): void {
        lockstep.threads.delete(this.w);
        super.terminate();
      }
    }
    this.replace(globalThis, 'Worker', WatchedWorker);
  }

  /** A reply from outside the threads (a scripted host): time waits for it too. */
  later(reply: () => void): void {
    this.activity++;
    realImmediate(() => {
      this.activity++;
      reply();
    });
  }

  /** Moves time until `work` settles. */
  async run<T>(work: Promise<T>): Promise<T> {
    let settled = false;
    const done = work.finally(() => {
      settled = true;
    });
    done.catch(() => {});
    for (;;) {
      await this.quiet();
      if (settled) return done;
      this.clock.advance(1);
    }
  }

  async advance(ms: number): Promise<void> {
    for (let i = 0; i < ms; i++) {
      this.clock.advance(1);
      await this.quiet();
    }
  }

  /** Between traces: one that ran longer than its baseline must not shift the clock of the next. */
  skipToNext(slotMs: number): void {
    this.clock.advance(slotMs - (this.now() % slotMs));
  }

  restore(): void {
    for (const undo of this.saved.splice(0).reverse()) undo();
  }

  /** Resolves once no thread has work left and nothing on the page is waiting for an answer. */
  private async quiet(): Promise<void> {
    while (this.settledAt !== this.activity) {
      const before = this.activity;
      await immediate();
      await Promise.all([...this.threads].map((thread) => this.fence(thread)));
      await immediate();
      if (before === this.activity) this.settledAt = before;
    }
  }

  /** media/decoder-worker.js runs its commands in one queue and logs an unknown one in its turn: all before it is done. */
  private fence(thread: Thread): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        thread.off('message', answer);
        thread.off('exit', done);
        resolve();
      };
      const answer = (m: { readonly type?: string; readonly msg?: string }) => {
        if (m.type !== 'log' || !m.msg?.includes(FENCE)) return;
        // The thread's own listener counted this answer as activity.
        this.activity--;
        done();
      };
      thread.on('message', answer);
      thread.on('exit', done);
      thread.postMessage({ type: FENCE });
    });
  }

  private replace(target: object, key: string, value: unknown): void {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { value, configurable: true, writable: true });
    this.saved.push(() => {
      if (previous) Object.defineProperty(target, key, previous);
      else Reflect.deleteProperty(target, key);
    });
  }
}
