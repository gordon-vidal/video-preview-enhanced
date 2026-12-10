import { fireAndLog } from '../best-effort';
import type { Disposable } from '../disposable';

/**
 * VS Code 1.148 NotificationsToasts hides a toast after PURGE_TIMEOUT of focused window (info 10 s, warning 12 s); one
 * that runs out unfocused starts over once focused, so a toast stays up for at most twice that.
 */
export const SHOWING_BUDGET_MS = 24_000;

export type NoticePriority = 'problem' | 'setup' | 'tip';
const RANK: Readonly<Record<NoticePriority, number>> = { problem: 0, setup: 1, tip: 2 };

export interface NoticeAction<Id extends string> {
  readonly id: Id;
  readonly label: string;
}

export interface RenderedNotice<Id extends string> {
  readonly severity: 'info' | 'warning';
  readonly text: string;
  readonly actions: readonly NoticeAction<Id>[];
}

export type NoticeAnswer<Id extends string> = Id | 'closed';

export type Verdict = true | string;

export interface AnswerContext {
  /** `eligible()` asked again when the answer arrived: false means store the answer but do not act on it. */
  readonly stillApplies: boolean;
  alive(): boolean;
}

export interface Notice<Id extends string = string> {
  readonly name: string;
  readonly kind: string;
  /** Requests with the same key are one notice: queued twice, it is queued once. */
  readonly key: string;
  readonly priority: NoticePriority;
  /** 'replace': asked again while it shows, it shows again (VS Code closes the identical earlier one); 'once': not. */
  readonly reask: 'replace' | 'once';
  /** Checked when requested and again right before it shows. */
  eligible(): Verdict;
  /** Right before it shows, after `eligible()`; may look things up. `eligible()` is asked again afterwards. */
  prepare?(): Promise<Verdict>;
  render(): RenderedNotice<Id>;
  shown(): void;
  /** The newest answer for its key: store it, then act only while it still applies. */
  answered(answer: NoticeAnswer<Id>, context: AnswerContext): Promise<unknown>;
}

export type NoticeOutcome =
  | { readonly state: 'dropped'; readonly why: string }
  | { readonly state: 'expired'; readonly why: string }
  | { readonly state: 'replaced' }
  | { readonly state: 'late' }
  | { readonly state: 'disposed' }
  | { readonly state: 'answered'; readonly answer: string; readonly result: unknown };

export interface WindowFocus {
  readonly focused: boolean;
  onDidChangeFocus(listener: (focused: boolean) => void): Disposable;
}

export interface NotificationPort extends WindowFocus {
  /** Settles with the chosen action's id, or undefined when closed with × (or replaced by an identical one). */
  show<Id extends string>(notice: RenderedNotice<Id>): PromiseLike<Id | undefined>;
}

export interface NoticeTimers {
  now(): number;
  after(ms: number, run: () => void): Disposable;
}

export const realTimers: NoticeTimers = {
  now: () => Date.now(),
  after: (ms, run) => {
    const handle = setTimeout(run, ms);
    return { dispose: () => clearTimeout(handle) };
  },
};

export function scaledTimers(speed: number): NoticeTimers {
  if (!(speed > 0) || speed === 1) return realTimers;
  return { now: () => Date.now() * speed, after: (ms, run) => realTimers.after(ms / speed, run) };
}

interface VsCodeWindow {
  showInformationMessage(text: string, ...items: string[]): PromiseLike<string | undefined>;
  showWarningMessage(text: string, ...items: string[]): PromiseLike<string | undefined>;
  readonly state?: { readonly focused: boolean };
  onDidChangeWindowState?(listener: (state: { readonly focused: boolean }) => unknown): Disposable;
}

export class VsCodeNotificationPort implements NotificationPort {
  constructor(private readonly window: VsCodeWindow) {}

  show<Id extends string>(notice: RenderedNotice<Id>): PromiseLike<Id | undefined> {
    const labels = notice.actions.map((a) => a.label);
    const shown =
      notice.severity === 'warning'
        ? this.window.showWarningMessage(notice.text, ...labels)
        : this.window.showInformationMessage(notice.text, ...labels);
    return shown.then((label) => notice.actions.find((a) => a.label === label)?.id);
  }

  get focused(): boolean {
    return this.window.state?.focused ?? true;
  }

  onDidChangeFocus(listener: (focused: boolean) => void): Disposable {
    if (!this.window.onDidChangeWindowState) return { dispose: () => {} };
    return this.window.onDidChangeWindowState((state) => listener(state.focused));
  }
}

export class FocusClock implements Disposable {
  private total = 0;
  private since: number | undefined;
  private readonly subscription: Disposable;

  constructor(
    focus: WindowFocus,
    private readonly now: () => number,
  ) {
    this.since = focus.focused ? now() : undefined;
    this.subscription = focus.onDidChangeFocus((focused) => {
      if (focused && this.since === undefined) this.since = this.now();
      else if (!focused && this.since !== undefined) {
        this.total += this.now() - this.since;
        this.since = undefined;
      }
    });
  }

  elapsed(): number {
    return this.total + (this.since === undefined ? 0 : this.now() - this.since);
  }

  dispose(): void {
    this.subscription.dispose();
  }
}

export interface NoticeHold extends Disposable {
  readonly label: string;
  /** A toast the user may hide into the notification centre: while it is up, the hold ends after the budget. */
  whileToast<T>(toast: PromiseLike<T>): Promise<T>;
}

export function awaitToast<T>(hold: NoticeHold | null, toast: PromiseLike<T>): Promise<T> {
  return hold ? hold.whileToast(toast) : Promise.resolve(toast);
}

export interface KindCounts {
  readonly requested: number;
  readonly decided: number;
  readonly shown: number;
}

export interface NoticeSnapshot {
  /** The notice holding the slot (its kind), or a hold's label. */
  readonly showing: string | null;
  readonly queued: readonly string[];
  readonly kinds: Readonly<Record<string, KindCounts>>;
}

class Entry {
  ticket = 0;
  shownAt = 0;
  private done = false;
  private resolveOutcome!: (outcome: NoticeOutcome) => void;
  private rejectOutcome!: (error: unknown) => void;
  readonly outcome = new Promise<NoticeOutcome>((resolve, reject) => {
    this.resolveOutcome = resolve;
    this.rejectOutcome = reject;
  });

  constructor(
    readonly notice: Notice,
    readonly order: number,
  ) {}

  get settled(): boolean {
    return this.done;
  }

  settle(outcome: NoticeOutcome): void {
    if (this.done) return;
    this.done = true;
    this.resolveOutcome(outcome);
  }

  fail(error: unknown): void {
    if (this.done) return;
    this.done = true;
    this.rejectOutcome(error);
  }
}

interface HoldOwner {
  release(hold: Hold): void;
  restart(hold: Hold): void;
}

class Hold implements NoticeHold {
  shownAt = 0;
  released = false;
  private toasts = 0;

  constructor(
    readonly label: string,
    private readonly unbounded: boolean,
    private readonly owner: HoldOwner,
  ) {}

  get budgeted(): boolean {
    return !this.unbounded || this.toasts > 0;
  }

  async whileToast<T>(toast: PromiseLike<T>): Promise<T> {
    this.toasts++;
    this.owner.restart(this);
    try {
      return await toast;
    } finally {
      this.toasts--;
      this.owner.restart(this);
    }
  }

  dispose(): void {
    if (this.released) return;
    this.released = true;
    this.owner.release(this);
  }
}

const emptyCounts = (): { requested: number; decided: number; shown: number } => ({
  requested: 0,
  decided: 0,
  shown: 0,
});

/** "Showing" ends on an answer or after SHOWING_BUDGET_MS of focused window: VS Code never says it hid a toast. */
export class NoticeCoordinator implements Disposable {
  private readonly queue: Entry[] = [];
  private current: Entry | null = null;
  private readonly holds = new Set<Hold>();
  private readonly bridges = new Set<Hold>();
  private readonly holdOwner: HoldOwner = {
    release: (hold) => {
      this.holds.delete(hold);
      this.bridges.delete(hold);
      this.pump();
    },
    restart: (hold) => {
      if (hold.released || this.disposed) return;
      hold.shownAt = this.clock.elapsed();
      this.holds.add(hold);
      this.pump();
    },
  };
  private readonly outstanding = new Set<Entry>();
  private readonly newestShown = new Map<string, number>();
  private readonly newestAnswered = new Map<string, number>();
  private counts = new Map<string, { requested: number; decided: number; shown: number }>();
  private readonly clock: FocusClock;
  private timer: Disposable | null = null;
  private tickets = 0;
  private orders = 0;
  private pumping = false;
  private pumpAgain = false;
  private disposed = false;

  constructor(
    private readonly port: NotificationPort,
    private readonly log: (line: string) => void,
    private readonly timers: NoticeTimers = realTimers,
  ) {
    this.clock = new FocusClock(port, () => timers.now());
  }

  request(notice: Notice): Promise<NoticeOutcome> {
    const entry = new Entry(notice, ++this.orders);
    this.count(notice.kind).requested++;
    let why: string | null;
    try {
      why = this.disposed
        ? 'disposed'
        : this.queue.some((e) => e.notice.key === notice.key)
          ? 'already queued'
          : (this.blockedAsRepeat(notice) ?? this.verdict(notice.eligible()));
    } catch (e) {
      this.count(notice.kind).decided++;
      entry.fail(e);
      return entry.outcome;
    }
    if (why) {
      this.decide(entry, { state: 'dropped', why });
      return entry.outcome;
    }
    this.queue.push(entry);
    this.pump();
    return entry.outcome;
  }

  /** Something of ours the user is in (the setup list), or a reply that may park (its "Check Again"). */
  hold(label: string, opts: { budgeted: boolean }): NoticeHold {
    const hold = this.take(label, opts.budgeted);
    for (const bridge of [...this.bridges]) bridge.dispose();
    return hold;
  }

  get busy(): boolean {
    return this.occupant() !== null;
  }

  snapshot(): NoticeSnapshot {
    const occupant = this.occupant();
    return {
      showing: occupant instanceof Entry ? occupant.notice.kind : occupant ? occupant.label : null,
      queued: this.queue.map((e) => e.notice.kind),
      kinds: Object.fromEntries([...this.counts].map(([k, v]) => [k, { ...v }])),
    };
  }

  resetSession(): void {
    this.counts = new Map();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.timer?.dispose();
    this.timer = null;
    for (const entry of [...this.queue, ...this.outstanding]) entry.settle({ state: 'disposed' });
    this.queue.length = 0;
    this.outstanding.clear();
    this.current = null;
    this.holds.clear();
    this.bridges.clear();
    this.clock.dispose();
  }

  private take(label: string, budgeted: boolean): Hold {
    const hold = new Hold(label, !budgeted, this.holdOwner);
    hold.shownAt = this.clock.elapsed();
    if (this.disposed) hold.released = true;
    else this.holds.add(hold);
    this.arm();
    return hold;
  }

  private count(kind: string): { requested: number; decided: number; shown: number } {
    let c = this.counts.get(kind);
    if (!c) this.counts.set(kind, (c = emptyCounts()));
    return c;
  }

  private decide(entry: Entry, outcome: NoticeOutcome): void {
    this.count(entry.notice.kind).decided++;
    entry.settle(outcome);
  }

  private verdict(v: Verdict): string | null {
    return v === true ? null : v;
  }

  private blockedAsRepeat(notice: Notice): string | null {
    if (notice.reask === 'replace') return null;
    return [...this.outstanding].some((e) => e.notice.key === notice.key) ? 'already shown' : null;
  }

  private inBudget(shownAt: number): boolean {
    return this.clock.elapsed() - shownAt < SHOWING_BUDGET_MS;
  }

  private occupant(): Entry | Hold | null {
    if (this.current && !this.inBudget(this.current.shownAt)) {
      const seconds = SHOWING_BUDGET_MS / 1000;
      this.log(`${this.current.notice.name}: unanswered for ${seconds} s of focused window, next notice may show`);
      this.current = null;
    }
    if (this.current) return this.current;
    for (const hold of this.holds) {
      if (!hold.budgeted || this.inBudget(hold.shownAt)) return hold;
      this.holds.delete(hold);
    }
    return null;
  }

  /** Wakes up when the slot's budget may have run out; nothing else would say so. */
  private arm(): void {
    this.timer?.dispose();
    this.timer = null;
    if (this.disposed) return;
    const starts = [
      ...(this.current ? [this.current.shownAt] : []),
      ...[...this.holds].filter((h) => h.budgeted).map((h) => h.shownAt),
    ];
    if (!starts.length) return;
    const left = Math.min(...starts.map((s) => SHOWING_BUDGET_MS - (this.clock.elapsed() - s)));
    this.timer = this.timers.after(Math.max(1000, left), () => {
      this.timer = null;
      this.pump();
      this.arm();
    });
  }

  private next(occupant: Entry | Hold | null): Entry | undefined {
    const candidates = this.queue.filter(
      (e) =>
        !occupant ||
        (occupant instanceof Entry && e.notice.reask === 'replace' && e.notice.key === occupant.notice.key),
    );
    return candidates.sort((a, b) => RANK[a.notice.priority] - RANK[b.notice.priority] || a.order - b.order)[0];
  }

  private pump(): void {
    if (this.disposed) return;
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    this.pumpAgain = false;
    fireAndLog(
      this.drain().finally(() => {
        this.pumping = false;
        if (this.pumpAgain) this.pump();
        else this.arm();
      }),
      'notices',
      this.log,
    );
  }

  private async drain(): Promise<void> {
    for (;;) {
      if (this.disposed) return;
      const entry = this.next(this.occupant());
      if (!entry) return;
      let why: string | null;
      try {
        why = await this.check(entry.notice);
      } catch (e) {
        this.remove(entry);
        this.count(entry.notice.kind).decided++;
        entry.fail(e);
        continue;
      }
      if (this.disposed) return;
      if (why) {
        this.remove(entry);
        this.decide(entry, { state: 'expired', why });
        continue;
      }
      if (this.next(this.occupant()) !== entry) continue;
      this.remove(entry);
      this.show(entry);
    }
  }

  private async check(notice: Notice): Promise<string | null> {
    const before = this.verdict(notice.eligible());
    if (before || !notice.prepare) return before;
    return this.verdict(await notice.prepare()) ?? this.verdict(notice.eligible());
  }

  private remove(entry: Entry): void {
    const i = this.queue.indexOf(entry);
    if (i >= 0) this.queue.splice(i, 1);
  }

  private show(entry: Entry): void {
    const { notice } = entry;
    entry.ticket = ++this.tickets;
    entry.shownAt = this.clock.elapsed();
    this.newestShown.set(notice.key, entry.ticket);
    this.current = entry;
    this.outstanding.add(entry);
    const counts = this.count(notice.kind);
    counts.decided++;
    counts.shown++;
    let showing: PromiseLike<string | undefined>;
    try {
      notice.shown();
      showing = this.port.show(notice.render());
    } catch (e) {
      showing = Promise.reject(e);
    }
    void Promise.resolve(showing).then(
      (chosen) => this.settle(entry, chosen),
      (e: unknown) => {
        this.free(entry);
        entry.fail(e);
      },
    );
  }

  private free(entry: Entry): void {
    this.outstanding.delete(entry);
    if (this.current === entry) this.current = null;
    this.pump();
  }

  private async settle(entry: Entry, chosen: string | undefined): Promise<void> {
    if (this.disposed || entry.settled) return;
    const { notice } = entry;
    if (chosen === undefined && (this.newestShown.get(notice.key) ?? 0) > entry.ticket) {
      this.log(`${notice.name}: replaced by a newer one`);
      this.free(entry);
      entry.settle({ state: 'replaced' });
      return;
    }
    const answer = chosen ?? 'closed';
    if ((this.newestAnswered.get(notice.key) ?? 0) > entry.ticket) {
      this.log(`${notice.name}: ${answer} came after a newer answer, ignored`);
      this.free(entry);
      entry.settle({ state: 'late' });
      return;
    }
    this.newestAnswered.set(notice.key, entry.ticket);
    let why: string | null;
    try {
      why = this.verdict(notice.eligible());
    } catch (e) {
      this.free(entry);
      entry.fail(e);
      return;
    }
    if (why) this.log(`${notice.name}: ${answer} after it stopped applying (${why}): stored, not acted on`);
    const bridge = this.take(`${notice.kind} answer`, true);
    this.bridges.add(bridge);
    this.free(entry);
    try {
      const result = await notice.answered(answer, { stillApplies: !why, alive: () => !this.disposed });
      entry.settle(this.disposed ? { state: 'disposed' } : { state: 'answered', answer, result });
    } catch (e) {
      entry.fail(e);
    } finally {
      bridge.dispose();
    }
  }
}
