import type { WorkerEvent } from './worker-protocol';

/** The worker's answers to a track change. */
export type TrackReplyType = 'audioSelected' | 'subSelected';
export type TrackReply<T extends TrackReplyType> = Extract<WorkerEvent, { readonly type: T }>;

interface Waiter {
  readonly type: TrackReplyType;
  readonly where: string;
  readonly settle: (m: WorkerEvent) => void;
  readonly reject: (error: Error) => void;
}

const isReply = <T extends TrackReplyType>(m: WorkerEvent, type: T): m is TrackReply<T> => m.type === type;

const disposedError = (): Error => Object.assign(new Error('player disposed'), { disposed: true });

/** The player's track changes: one at a time, each waiting for the worker's answer; all rejected once disposed. */
export class WorkerWaits {
  private readonly waiters: Waiter[] = [];
  private tail: Promise<unknown> = Promise.resolve();

  /** @param disposed whether the player is: read on every call, so an operation begun before its end stops too */
  constructor(private readonly disposed: () => boolean) {}

  /** Requests still without an answer. */
  get pending(): number {
    return this.waiters.length;
  }

  /** Throws the error a disposed player's operations end with (`disposed: true` tells it from a failure). */
  assertLive(): void {
    if (this.disposed()) throw disposedError();
  }

  /** Runs `op` after every earlier one, whether that one worked or not. */
  run<T>(op: () => Promise<T>): Promise<T> {
    const next = this.tail
      .catch(() => {})
      .then(() => {
        this.assertLive();
        return op();
      });
    this.tail = next;
    return next;
  }

  /** The next `type` message of the worker; rejects on its error for the command `where`. */
  wait<T extends TrackReplyType>(type: T, where: string): Promise<TrackReply<T>> {
    if (this.disposed()) return Promise.reject(disposedError());
    return new Promise((resolve, reject) => {
      const settle = (m: WorkerEvent): void => {
        if (m.type === 'error') reject(new Error(m.message));
        else if (isReply(m, type)) resolve(m);
      };
      this.waiters.push({ type, where, settle, reject });
    });
  }

  /** Every worker message passes here; the oldest request it answers ends. */
  settle(m: WorkerEvent): void {
    const i = this.waiters.findIndex((w) => w.type === m.type || (m.type === 'error' && m.where === w.where));
    if (i >= 0) for (const w of this.waiters.splice(i, 1)) w.settle(m);
  }

  dispose(): void {
    const error = disposedError();
    for (const w of this.waiters.splice(0)) w.reject(error);
  }
}
