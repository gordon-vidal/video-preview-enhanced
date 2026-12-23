// Drivers allow few GPU encoder sessions (consumer NVIDIA: 8 on a current driver); one opened past the limit fails.
import { bestEffort } from './best-effort';

export type GpuPriority = 'stream-priority' | 'stream' | 'warm' | 'sharp' | 'quick' | 'fill';

const RANK: Readonly<Record<GpuPriority, number>> = {
  'stream-priority': 0,
  stream: 1,
  warm: 2,
  sharp: 3,
  quick: 4,
  fill: 5,
};

export const DEFAULT_GPU_SESSIONS = 8;
export const DEFAULT_ADMISSION_WAIT_MS = 300;
export const DEFAULT_SPAWN_WAIT_MS = 500;
export const DEFAULT_MAX_SPAWNS = 8;

export const isForeground = (kind: GpuPriority): boolean => RANK[kind] <= RANK.stream;

export function limitOf(n: unknown): number {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v >= 1 ? v : DEFAULT_GPU_SESSIONS;
}

export interface ArbiterClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: ArbiterClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface GpuToken {
  readonly id: number;
  readonly kind: GpuPriority;
  readonly released: boolean;
  /** Asked to stop for a higher-priority stream; the session is free only once its process has exited. */
  readonly preempted: boolean;
  readonly spawning: boolean;
  /** The process holding this session has exited. Idempotent. */
  release(): void;
  /** Its encoder produced output: its start no longer counts against the spawn cap. Idempotent. */
  spawned(): void;
  /** Its process is stopping on its own: a waiting stream counts on this session instead of stopping another job. */
  ending(): void;
}

export interface HoldOptions {
  /** Stops the holder's process (it releases the token when that process exits). Preemptible kinds only. */
  readonly preempt?: () => void;
  /** Whether it may be preempted right now (a kept-running decoder serving its own stream may not). */
  readonly canPreempt?: () => boolean;
}

export interface RequestOptions extends HoldOptions {
  readonly signal?: AbortSignal;
  /** A session the caller already holds: only a spawn slot is wanted. */
  readonly token?: GpuToken | null;
}

export type Admission =
  | { readonly state: 'granted'; readonly token: GpuToken; readonly waitedMs: number; readonly preempted: number }
  | {
      readonly state: 'denied';
      readonly reason: 'busy' | 'timeout';
      readonly waitedMs: number;
      readonly preempted: number;
    };

export interface AdmissionTicket {
  /** The outcome, or null while it waits. */
  readonly result: Admission | null;
  /** Called once with the outcome (at once when already settled); never after cancel(). */
  onSettle(cb: (a: Admission) => void): void;
  /** Drops a waiting request: a session taken for it goes back, nothing is called. Idempotent. */
  cancel(): void;
}

export interface ArbiterCounts {
  readonly limit: number;
  readonly active: number;
  readonly waiting: number;
  readonly spawning: number;
  readonly preempting: number;
  readonly preemptions: number;
  readonly byKind: Readonly<Partial<Record<GpuPriority, number>>>;
}

export interface ArbiterOptions {
  readonly limit?: number;
  readonly admissionWaitMs?: number;
  readonly spawnWaitMs?: number;
  readonly maxSpawns?: number;
  readonly clock?: ArbiterClock;
}

class Token implements GpuToken {
  released = false;
  preempted = false;
  spawning = false;

  constructor(
    private readonly owner: GpuSessionArbiter,
    readonly id: number,
    readonly kind: GpuPriority,
    readonly hold: HoldOptions,
  ) {}

  get rank(): number {
    return RANK[this.kind];
  }

  release(): void {
    this.owner.release(this);
  }

  spawned(): void {
    if (!this.spawning || this.released) return;
    this.spawning = false;
    this.owner.pump();
  }

  ending(): void {
    if (this.released || this.preempted) return;
    this.preempted = true;
    this.owner.pump();
  }

  preemptible(): boolean {
    if (this.released || this.preempted || isForeground(this.kind) || !this.hold.preempt) return false;
    try {
      return this.hold.canPreempt ? this.hold.canPreempt() : true;
    } catch {
      return false;
    }
  }
}

class Waiter implements AdmissionTicket {
  result: Admission | null = null;
  cancelled = false;
  token: Token | null;
  timer: unknown = null;
  preempted = 0;
  private callbacks: ((a: Admission) => void)[] = [];
  private onAbort: (() => void) | null = null;

  constructor(
    private readonly owner: GpuSessionArbiter,
    readonly kind: GpuPriority,
    readonly seq: number,
    readonly since: number,
    readonly options: RequestOptions,
    token: Token | null,
  ) {
    this.token = token;
  }

  get rank(): number {
    return RANK[this.kind];
  }
  get stage(): 'session' | 'spawn' {
    return this.token ? 'spawn' : 'session';
  }

  watch(signal: AbortSignal | undefined): void {
    if (!signal) return;
    this.onAbort = () => this.cancel();
    signal.addEventListener('abort', this.onAbort, { once: true });
  }

  onSettle(cb: (a: Admission) => void): void {
    if (this.cancelled) return;
    if (this.result) cb(this.result);
    else this.callbacks.push(cb);
  }

  cancel(): void {
    if (this.result || this.cancelled) return;
    this.cancelled = true;
    this.callbacks = [];
    this.owner.dropWaiter(this);
  }

  settle(a: Admission): void {
    if (this.result || this.cancelled) return;
    this.result = a;
    this.unwatch();
    const callbacks = this.callbacks;
    this.callbacks = [];
    for (const cb of callbacks) cb(a);
  }

  unwatch(): void {
    if (this.onAbort && this.options.signal) this.options.signal.removeEventListener('abort', this.onAbort);
    this.onAbort = null;
  }
}

const byRank = (
  a: { rank: number; seq?: number; id?: number },
  b: { rank: number; seq?: number; id?: number },
): number => a.rank - b.rank || (a.seq ?? a.id ?? 0) - (b.seq ?? b.id ?? 0);

/**
 * The host's GPU encoder sessions, by priority: a foreground stream that finds them all held stops the lowest-priority
 * paused job (fill, quick, sharp, then an idle kept-running decoder) and waits a bounded time for its process to exit;
 * starts of foreground encoders are capped and taken in priority order (the clock tile first).
 */
export class GpuSessionArbiter {
  private max: number;
  private readonly admissionWaitMs: number;
  private readonly spawnWaitMs: number;
  private readonly maxSpawns: number;
  private readonly clock: ArbiterClock;
  private readonly held = new Set<Token>();
  private waiters: Waiter[] = [];
  private nextId = 1;
  private preemptionCount = 0;
  private noticed = false;
  private pumping = false;
  private dirty = false;

  constructor(options: ArbiterOptions = {}) {
    this.max = limitOf(options.limit ?? DEFAULT_GPU_SESSIONS);
    this.admissionWaitMs = Math.max(0, options.admissionWaitMs ?? DEFAULT_ADMISSION_WAIT_MS);
    this.spawnWaitMs = Math.max(0, options.spawnWaitMs ?? DEFAULT_SPAWN_WAIT_MS);
    this.maxSpawns = Math.max(1, Math.floor(options.maxSpawns ?? DEFAULT_MAX_SPAWNS));
    this.clock = options.clock ?? systemClock;
  }

  get limit(): number {
    return this.max;
  }
  get used(): number {
    return this.held.size;
  }
  get active(): number {
    return this.held.size;
  }
  get waiting(): number {
    return this.waiters.length;
  }
  get preemptions(): number {
    return this.preemptionCount;
  }
  get spawning(): number {
    return this.count((t) => t.spawning);
  }

  counts(): Partial<Record<GpuPriority, number>> {
    const out: Partial<Record<GpuPriority, number>> = {};
    for (const t of this.held) out[t.kind] = (out[t.kind] ?? 0) + 1;
    return out;
  }

  stats(): ArbiterCounts {
    return {
      limit: this.max,
      active: this.held.size,
      waiting: this.waiters.length,
      spawning: this.spawning,
      preempting: this.count((t) => t.preempted),
      preemptions: this.preemptionCount,
      byKind: this.counts(),
    };
  }

  setLimit(n: unknown): void {
    this.max = limitOf(n);
    this.pump();
  }

  canAcquire(kind: GpuPriority): boolean {
    if (!isForeground(kind) && this.waiters.some((w) => w.stage === 'session')) return false; // a stream waiting for a session goes first
    return this.held.size < this.max;
  }

  /** A session now or null, never waiting or preempting. A foreground stream's launch outside a seek uses it. */
  acquire(kind: GpuPriority, hold: HoldOptions = {}): GpuToken | null {
    if (!this.canAcquire(kind)) return null;
    const t = this.take(kind, hold);
    t.spawning = isForeground(kind); // only an encoder start counts against the spawn cap, not a paused job
    return t;
  }

  /** As acquire(), leaving the last free session to a live stream. */
  acquireShort(kind: GpuPriority, hold: HoldOptions = {}): GpuToken | null {
    return this.held.size + 1 >= this.max ? null : this.acquire(kind, hold);
  }

  /** The same session under another kind: the old token is done with, whatever still runs on it is on its way out. */
  handOver(from: GpuToken, kind: GpuPriority, hold: HoldOptions): GpuToken | null {
    if (!(from instanceof Token) || from.released) return this.acquire(kind, hold);
    from.released = true;
    from.spawning = false;
    this.held.delete(from);
    const to = this.take(kind, hold);
    this.pump();
    return to;
  }

  /**
   * Admission for a foreground encoder start: a session (preempting a paused job when all are held, then waiting at
   * most admissionWaitMs for it to exit) and a spawn slot (in priority order; after spawnWaitMs it starts anyway).
   */
  request(kind: GpuPriority, options: RequestOptions = {}): AdmissionTicket {
    const own =
      options.token instanceof Token && !options.token.released && this.held.has(options.token) ? options.token : null;
    const w = new Waiter(this, kind, this.nextId++, this.clock.now(), options, own);
    if (options.signal?.aborted) {
      w.cancelled = true;
      return w;
    }
    if (own) {
      own.spawning = false;
      this.enqueue(w);
      return w;
    }
    if (this.held.size < this.max && !this.waiters.some((x) => x.stage === 'session' && x.rank <= w.rank)) {
      w.token = this.take(kind, options);
      this.enqueue(w);
      return w;
    }
    const victim = this.victimFor(w.rank);
    const spare = this.count((t) => t.preempted) > this.waiters.filter((x) => x.stage === 'session').length;
    const outranks = this.waiters.some((x) => x.stage === 'session' && x.rank > w.rank);
    if (!victim && !spare && !outranks) {
      w.settle({ state: 'denied', reason: 'busy', waitedMs: 0, preempted: 0 });
      return w;
    }
    this.enqueue(w);
    return w;
  }

  /** Idempotent: a second release (or null) does nothing. */
  release(token: GpuToken | null | undefined): void {
    if (!(token instanceof Token) || token.released) return;
    token.released = true;
    token.spawning = false;
    this.held.delete(token);
    this.pump();
  }

  firstNotice(): boolean {
    if (this.noticed) return false;
    this.noticed = true;
    return true;
  }

  /**
   * Grants what is free now: sessions to the best waiting requests, a paused job stopped for each one still short of a
   * session, then spawn slots in priority order.
   */
  pump(): void {
    if (this.pumping) {
      this.dirty = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.dirty = false;
        const sessions = this.waiters.filter((x) => x.stage === 'session').sort(byRank);
        while (sessions.length && this.held.size < this.max) {
          const w = sessions.shift() as Waiter;
          w.token = this.take(w.kind, w.options);
          this.arm(w);
        }
        let reclaiming = this.count((t) => t.preempted);
        for (const w of sessions) {
          if (reclaiming > 0) {
            reclaiming--;
            continue;
          }
          const victim = this.victimFor(w.rank);
          if (!victim) break;
          this.preempt(victim, w);
        }
        for (;;) {
          const w = this.waiters.filter((x) => x.stage === 'spawn').sort(byRank)[0];
          if (!w || this.spawning >= this.maxSpawns) break;
          this.grant(w);
        }
      } while (this.dirty);
    } finally {
      this.pumping = false;
    }
  }

  /** @internal */
  dropWaiter(w: Waiter): void {
    this.removeWaiter(w);
    const t = w.token;
    w.token = null;
    if (t && t !== w.options.token)
      this.release(t); // a session taken for it, not one it came with
    else this.pump();
  }

  private enqueue(w: Waiter): void {
    this.waiters.push(w);
    w.watch(w.options.signal);
    this.arm(w);
    this.pump();
  }

  private arm(w: Waiter): void {
    if (w.timer !== null) this.clock.clearTimeout(w.timer);
    w.timer = this.clock.setTimeout(
      () => {
        w.timer = null;
        if (w.result || w.cancelled) return;
        if (w.stage === 'spawn') {
          this.grant(w);
          this.pump();
          return;
        } // bounded: the start goes ahead past the cap
        this.removeWaiter(w);
        w.settle({ state: 'denied', reason: 'timeout', waitedMs: this.clock.now() - w.since, preempted: w.preempted });
        this.pump();
      },
      w.stage === 'session' ? this.admissionWaitMs : this.spawnWaitMs,
    );
  }

  private grant(w: Waiter): void {
    const t = w.token;
    if (!t) return;
    this.removeWaiter(w);
    t.spawning = true;
    w.settle({ state: 'granted', token: t, waitedMs: this.clock.now() - w.since, preempted: w.preempted });
  }

  private removeWaiter(w: Waiter): void {
    this.waiters = this.waiters.filter((x) => x !== w);
    if (w.timer !== null) this.clock.clearTimeout(w.timer);
    w.timer = null;
    w.unwatch();
  }

  private take(kind: GpuPriority, hold: HoldOptions): Token {
    const t = new Token(this, this.nextId++, kind, { preempt: hold.preempt, canPreempt: hold.canPreempt });
    this.held.add(t);
    return t;
  }

  private victimFor(rank: number): Token | null {
    if (rank > RANK.stream) return null; // only a foreground stream preempts
    const candidates = [...this.held].filter((t) => t.rank > rank && t.preemptible());
    candidates.sort((a, b) => b.rank - a.rank || b.id - a.id); // fill first, the newest of a kind first
    return candidates[0] ?? null;
  }

  private preempt(victim: Token, w: Waiter): void {
    victim.preempted = true;
    this.preemptionCount++;
    w.preempted++;
    bestEffort(() => victim.hold.preempt?.());
  }

  private count(pred: (t: Token) => boolean): number {
    let n = 0;
    for (const t of this.held) if (pred(t)) n++;
    return n;
  }
}

export function createGpuSessions(
  limit: number = DEFAULT_GPU_SESSIONS,
  options: Omit<ArbiterOptions, 'limit'> = {},
): GpuSessionArbiter {
  return new GpuSessionArbiter({ ...options, limit });
}

/** The host-wide budget every live stream shares. */
export const sessions = createGpuSessions();
