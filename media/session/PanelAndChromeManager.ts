import { signal, type ReadonlySignal } from '@preact/signals-core';
import type {
  IScheduler, NoticePriority, NoticeSpec, NoticeView, OverlayId, PanelId, TimerHandle, ToastView,
} from './contracts';

/** How long a toast stays unless told otherwise. */
export const TOAST_MS = 1500;
const RANK: Readonly<Record<NoticePriority, number>> = { error: 0, warning: 1, info: 2 };

interface QueuedNotice {
  readonly spec: NoticeSpec;
  readonly seq: number;
}

/** Notices by priority, then age: one shows, the rest wait. The same id replaces its notice in place. */
export class NoticeQueue {
  private readonly items = signal<readonly QueuedNotice[]>([]);
  private seq = 0;

  ordered(): NoticeView[] {
    return [...this.items.value]
      .sort((x, y) => RANK[x.spec.priority] - RANK[y.spec.priority] || x.seq - y.seq)
      .map((q) => q.spec);
  }

  /** Keeps a frozen copy: the sender's object can change afterwards without touching the queue. */
  push(input: NoticeSpec): void {
    const spec: NoticeSpec = Object.freeze({
      id: input.id, priority: RANK[input.priority] === undefined ? 'info' : input.priority, text: input.text,
      actions: Object.freeze(input.actions.map((a) => Object.freeze({ id: a.id, label: a.label }))),
      dismissible: input.dismissible,
    });
    const list = this.items.peek();
    const old = list.find((q) => q.spec.id === spec.id);
    const entry = { spec, seq: old ? old.seq : this.seq++ };
    this.items.value = old ? list.map((q) => (q === old ? entry : q)) : [...list, entry];
  }

  /** The user's ×: only a dismissible notice goes. */
  dismiss(id: string): boolean {
    const q = this.items.peek().find((n) => n.spec.id === id);
    return !!q && q.spec.dismissible && this.remove(id);
  }

  has(id: string): boolean {
    return this.items.peek().some((q) => q.spec.id === id);
  }

  remove(id: string): boolean {
    const list = this.items.peek();
    const next = list.filter((q) => q.spec.id !== id);
    if (next.length === list.length) return false;
    this.items.value = next;
    return true;
  }
}

/** One short message at a time; a new one replaces the old and restarts the timer. */
export class ToastPresenter {
  private readonly current = signal<ToastView | null>(null);
  private timer: TimerHandle | null = null;
  private nextId = 1;

  constructor(private readonly scheduler: IScheduler) {}

  get toast(): ReadonlySignal<ToastView | null> { return this.current; }

  show(text: string, ms = TOAST_MS): void {
    if (!text) return;
    this.clearTimer();
    this.current.value = Object.freeze({ id: this.nextId++, text, ms });
    this.timer = this.scheduler.setTimeout(() => { this.timer = null; this.current.value = null; }, ms);
  }

  dismiss(): boolean {
    this.clearTimer();
    if (!this.current.peek()) return false;
    this.current.value = null;
    return true;
  }

  dispose(): void {
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer) this.scheduler.clearTimeout(this.timer);
    this.timer = null;
  }
}

interface PanelState {
  readonly id: PanelId;
  readonly subpage: string | null;
}

/**
 * The chrome around the picture: which panel or overlay is open, notices and toasts, the folder rail's open state,
 * capture ("new videos join this view") and focus mode. Rail sizes are preferences (PreferencesStore).
 */
export class PanelAndChromeManager {
  readonly notices = new NoticeQueue();
  readonly toasts: ToastPresenter;
  private readonly panelState = signal<PanelState | null>(null);
  private readonly overlayState = signal<OverlayId | null>(null);
  private readonly railOpenState = signal(false);
  private readonly captureState = signal(false);
  private readonly fullscreenState = signal(false);

  constructor(scheduler: IScheduler) {
    this.toasts = new ToastPresenter(scheduler);
  }

  get panel(): ReadonlySignal<PanelState | null> { return this.panelState; }
  get overlay(): ReadonlySignal<OverlayId | null> { return this.overlayState; }
  get railOpen(): ReadonlySignal<boolean> { return this.railOpenState; }
  get capture(): ReadonlySignal<boolean> { return this.captureState; }
  get fullscreen(): ReadonlySignal<boolean> { return this.fullscreenState; }

  openPanel(id: PanelId, subpage: string | null = null): void {
    this.overlayState.value = null;
    this.panelState.value = Object.freeze({ id, subpage });
  }

  togglePanel(id: PanelId): void {
    if (this.panelState.peek()?.id === id) this.closePanel();
    else this.openPanel(id);
  }

  closePanel(): boolean {
    if (!this.panelState.peek()) return false;
    this.panelState.value = null;
    return true;
  }

  toggleShortcuts(): void {
    if (this.overlayState.peek() === 'shortcuts') {
      this.overlayState.value = null;
      return;
    }
    this.panelState.value = null;
    this.overlayState.value = 'shortcuts';
  }

  closeOverlay(): boolean {
    if (!this.overlayState.peek()) return false;
    this.overlayState.value = null;
    return true;
  }

  /** Escape closes the innermost layer: the overlay, then a panel subpage, then the panel. */
  escape(): boolean {
    if (this.closeOverlay()) return true;
    const p = this.panelState.peek();
    if (p && p.subpage) {
      this.panelState.value = Object.freeze({ id: p.id, subpage: null });
      return true;
    }
    return this.closePanel();
  }

  setRailOpen(open: boolean): void {
    this.railOpenState.value = open;
  }

  setCapture(on: boolean): boolean {
    if (this.captureState.peek() === on) return false;
    this.captureState.value = on;
    return true;
  }

  setFullscreen(on: boolean): boolean {
    if (this.fullscreenState.peek() === on) return false;
    this.fullscreenState.value = on;
    return true;
  }

  dispose(): void {
    this.toasts.dispose();
  }
}
