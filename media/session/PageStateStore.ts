import type { IPageStateStore, IScheduler, SavedPage, StoredValue, TimerHandle } from './contracts';

export interface PageState {
  getState(): unknown;
  setState(state: unknown): void;
}

export type TimerPort = Pick<IScheduler, 'setTimeout' | 'clearTimeout'>;

type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

const SAVE_DEBOUNCE_MS = 300;

/** The saved field the Svelte player keeps its own choices in (ui/src/lib/prefs.ts). */
export const UI_FIELD = 'ui';

/** The page's saved snapshot, written at most every 300 ms; a closing page (throwing state) has nothing to keep. */
export class PageStateStore implements IPageStateStore {
  private lastSaved = '';
  private timer: TimerHandle | null = null;
  private waiting: SavedPage | undefined;
  private disposed = false;

  constructor(
    private readonly state: PageState,
    private readonly timers: TimerPort,
    private readonly sessionField = 'session',
    private readonly debounceMs = SAVE_DEBOUNCE_MS,
  ) {}

  get pending(): boolean { return this.timer !== null; }

  load(): SavedPage {
    try {
      const s = this.state.getState();
      return isRec(s) ? (s as SavedPage) : {};
    } catch { return {}; }
  }

  merge(fields: SavedPage): void {
    if (this.disposed) return;
    this.write({ ...this.load(), ...fields });
  }

  saveSoon(snapshot: SavedPage): void {
    if (this.disposed) return;
    this.waiting = snapshot;
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = this.timers.setTimeout(() => { this.timer = null; this.saveNow(); }, this.debounceMs);
  }

  saveNow(snapshot?: SavedPage): boolean {
    this.cancel();
    const s = snapshot ?? this.waiting;
    this.waiting = undefined;
    if (this.disposed || s === undefined) return false;
    // The session (WebviewStateStorage) and the Svelte player's choices (UI_FIELD) may have written their own fields since the snapshot was taken.
    const saved = this.load();
    const keep: { [key: string]: StoredValue } = {};
    for (const field of [this.sessionField, UI_FIELD]) {
      const v: StoredValue | undefined = saved[field];
      if (v !== undefined) keep[field] = v;
    }
    const next = { ...s, ...keep };
    if (JSON.stringify(next) === this.lastSaved) return false;
    this.write(next);
    return true;
  }

  /** Drops a waiting snapshot: an owner that wants it kept calls saveNow first. */
  dispose(): void {
    this.cancel();
    this.waiting = undefined;
    this.disposed = true;
  }

  private cancel(): void {
    if (this.timer !== null) this.timers.clearTimeout(this.timer);
    this.timer = null;
  }

  private write(next: SavedPage): void {
    this.lastSaved = JSON.stringify(next);
    try { this.state.setState(next); } catch { /* the panel is closing */ }
  }
}
