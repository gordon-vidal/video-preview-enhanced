import { fireAndLog } from './best-effort';

// One gesture's opens arrive within a few ms (measured: 5-8 videos, under 15 ms); a longer window only delays compare.
export const BURST_WINDOW_MS = 120;

const ignoreLine = (): void => undefined;

export interface BurstPanel {
  readonly viewColumn?: number;
}

export interface BurstTab {
  readonly group?: { readonly viewColumn?: number };
}

export interface BurstEntry<U = unknown, P extends BurstPanel = BurstPanel, T extends BurstTab = BurstTab> {
  key: string;
  uri: U;
  panels: P[];
  tabs: T[];
  changed: boolean;
  resume: ((taken: boolean) => void)[];
}

export interface Burst<U = unknown, P extends BurstPanel = BurstPanel, T extends BurstTab = BurstTab> {
  items: BurstEntry<U, P, T>[];
  extra: BurstEntry<U, P, T>[];
  viewColumn?: number | undefined;
}

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface BurstOptions<U, P extends BurstPanel, T extends BurstTab> {
  readonly windowMs?: number;
  readonly max: () => number;
  readonly onBurst: (burst: Burst<U, P, T>) => Promise<boolean> | boolean | void;
  readonly setTimer?: (callback: () => void, delay: number) => TimerHandle;
  readonly clearTimer?: (handle: TimerHandle) => void;
  readonly log?: (line: string) => void;
}

export interface BurstSource<P, T> {
  readonly panel?: P | undefined;
  readonly tab?: T | undefined;
  readonly changed?: boolean;
}

export interface BurstCollector<U, P extends BurstPanel, T extends BurstTab> {
  add(key: string, uri: U, source?: BurstSource<P, T>): void;
  wait(key: string): Promise<boolean> | false;
  cancel(): void;
  readonly waiting: number;
}

function burstColumn({
  tabs,
  panels,
}: {
  readonly tabs?: readonly (BurstTab | undefined)[];
  readonly panels?: readonly (BurstPanel | undefined)[];
}): number | undefined {
  return tabs?.[0]?.group?.viewColumn ?? panels?.[0]?.viewColumn;
}

export function createBurst<U = unknown, P extends BurstPanel = BurstPanel, T extends BurstTab = BurstTab>(
  options: BurstOptions<U, P, T>,
): BurstCollector<U, P, T> {
  const {
    windowMs = BURST_WINDOW_MS,
    max,
    onBurst,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
    log = ignoreLine,
  } = options;
  type Entry = BurstEntry<U, P, T>;
  let pending = new Map<string, Entry>();
  const closing = new Map<string, Entry>();
  let timer: TimerHandle | null = null;
  const resume = (items: Iterable<Entry>, taken: boolean): void => {
    for (const item of items) for (const done of item.resume) done(taken);
  };
  const fire = async (): Promise<void> => {
    timer = null;
    const candidates = [...pending.values()];
    pending = new Map();
    const opened = candidates.find((item) => !item.changed);
    if (!opened) {
      resume(candidates, false);
      return;
    }
    const viewColumn = burstColumn(opened);
    const all = candidates.filter((item) => {
      const col = burstColumn(item);
      if (!item.changed || viewColumn === undefined || col === undefined || col === viewColumn) return true;
      resume([item], false);
      return false;
    });
    if (all.length < 2) {
      resume(all, false);
      return;
    }
    const n = Math.max(2, max());
    const items = all.slice(0, n);
    const extra = all.slice(n);
    resume(extra, false);
    for (const item of items) closing.set(item.key, item);
    let taken = false;
    try {
      taken = !!(await onBurst({ items, extra, viewColumn: viewColumn ?? (items[0] && burstColumn(items[0])) }));
    } catch {
      taken = false;
    } finally {
      for (const item of items) closing.delete(item.key);
      resume(items, taken);
    }
  };
  return {
    add(key, uri, { panel, tab, changed = false } = {}) {
      let e = pending.get(key) || closing.get(key);
      if (!e) {
        e = { key, uri, panels: [], tabs: [], resume: [], changed };
        pending.set(key, e);
        if (timer !== null) clearTimer(timer);
        timer = setTimer(() => fireAndLog(fire(), 'open together', log), windowMs);
      }
      if (e.changed !== changed) {
        // Opening the same URI in another group must leave the reused tab in its own group.
        const col = burstColumn(e);
        const incomingCol = burstColumn({ tabs: [tab], panels: [panel] });
        if (col !== undefined && incomingCol !== undefined && col !== incomingCol) {
          if (changed) return;
          e.tabs.length = 0;
        }
        e.changed = false;
      }
      if (panel && !e.panels.includes(panel)) e.panels.push(panel);
      if (tab && !e.tabs.includes(tab)) e.tabs.push(tab);
    },
    wait(key) {
      const entry = closing.get(key) || (pending.size > 1 && pending.get(key));
      return entry ? new Promise<boolean>((done) => entry.resume.push(done)) : false;
    },
    cancel() {
      if (timer !== null) clearTimer(timer);
      timer = null;
      resume(pending.values(), false);
      pending = new Map();
    },
    get waiting() {
      return pending.size;
    },
  };
}

export interface LeftoverTab {
  /** vscode.Tab['input']: a custom editor's carries its uri and viewType. */
  readonly input?: unknown;
}

type LeftoverInput = { readonly uri?: { toString(): string }; readonly viewType?: unknown };

export interface LeftoverGroup<T extends LeftoverTab> {
  readonly viewColumn?: number;
  readonly tabs?: readonly T[] | null;
}

export function leftoverTabs<T extends LeftoverTab>(
  groups: Iterable<LeftoverGroup<T>> | null | undefined,
  uris: Iterable<string>,
  viewColumn: number | undefined,
): T[] {
  const want = new Set(uris);
  const out: T[] = [];
  for (const g of groups || []) {
    if (viewColumn !== undefined && g.viewColumn !== undefined && g.viewColumn !== viewColumn) continue;
    for (const tab of g.tabs || []) {
      const inp = (tab.input || {}) as LeftoverInput;
      if (!inp.uri || typeof inp.viewType !== 'string' || !inp.viewType.startsWith('videoPreviewEnhanced.')) continue;
      if (want.has(inp.uri.toString())) out.push(tab);
    }
  }
  return out;
}
