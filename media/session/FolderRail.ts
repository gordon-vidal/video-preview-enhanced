import { batch, computed, signal, type ReadonlySignal } from '@preact/signals-core';
import {
  COLUMN_LABEL,
  FOLDER_COLUMNS,
  capsuleShown,
  clampWidth,
  colText,
  filterEntries,
  hoverLines,
  posText,
  type FolderColumn,
  type FolderEntry,
  type FolderEntryKind,
  type FolderMeta,
} from './FolderRailFormat';
import {
  folderRailEventOf,
  type FolderDirection,
  type FolderMetaPatch,
  type FolderRailCarry,
  type FolderRailEvent,
  type FolderRailLayout,
  type IFolderRailPort,
} from './FolderRailWire';

export interface FolderRailConfig {
  readonly layout?: unknown;
  readonly width?: unknown;
  readonly column?: unknown;
  readonly playable?: unknown;
}

export interface FolderRailDeps {
  readonly port: IFolderRailPort;
  readonly toast: (text: string) => void;
  readonly onEnd: () => string;
  /** The clock's time in seconds, where a video added to Compare lines up. */
  readonly time: () => number;
  readonly config?: FolderRailConfig | null;
  readonly compare?: boolean;
}

export interface FolderRailRow {
  readonly id: string;
  readonly name: string;
  readonly kind: FolderEntryKind;
  readonly active: boolean;
  readonly inCompare: boolean;
  readonly cursor: boolean;
  /** null: no column cell. */
  readonly col: string | null;
  readonly canCompare: boolean;
  readonly compareTitle: string;
  readonly compareLabel: string;
}

export interface FolderHoverCard {
  readonly id: string;
  readonly name: string;
  readonly line1: string;
  readonly line2: string;
}

export interface FolderRailState {
  readonly open: boolean;
  readonly layout: FolderRailLayout;
  readonly width: number;
  readonly column: FolderColumn;
  readonly columnLabel: string;
  readonly playable: boolean;
  readonly filter: string;
  readonly gen: number;
  readonly crumb: string;
  readonly rows: readonly FolderRailRow[];
  /** null: rows to show. */
  readonly empty: string | null;
  readonly cursor: string | null;
  readonly compare: boolean;
  readonly footer: string;
  readonly capsule: { readonly shown: boolean; readonly text: string; readonly label: string };
  readonly hover: FolderHoverCard | null;
}

interface Listing {
  readonly gen: number;
  readonly crumb: string;
  readonly entries: readonly FolderEntry[];
  readonly current: string | null;
  readonly error: string | null;
}

const ROW_PX = 25; // must match folder-rail.css: 24 px rows + 1 px gap
const EMPTY_LISTING: Listing = { gen: 0, crumb: '', entries: [], current: null, error: null };
const NO_MEMBERS: ReadonlySet<string> = new Set();

export class FolderRail {
  private readonly port: IFolderRailPort;
  private readonly deps: FolderRailDeps;
  private readonly isOpen = signal(false);
  private readonly layoutMode = signal<FolderRailLayout>('dock');
  private readonly widthPx = signal<number>(clampWidth(undefined));
  private readonly columnKind = signal<FolderColumn>('duration');
  private readonly playableOnly = signal(true);
  private readonly filterText = signal('');
  private readonly listing = signal<Listing>(EMPTY_LISTING);
  private readonly metas = signal<ReadonlyMap<string, FolderMeta>>(new Map());
  private readonly members = signal<ReadonlySet<string>>(NO_MEMBERS);
  private readonly memberCount = signal(0);
  private readonly place = signal({ index: -1, count: 0 });
  private readonly inCompare = signal(false);
  private readonly cursorId = signal<string | null>(null);
  private readonly hoverId = signal<string | null>(null);
  /** The footer shows the last of the place or the Compare count to change. */
  private readonly footerText = signal('');
  private readonly shown: ReadonlySignal<readonly FolderEntry[]>;
  readonly view: ReadonlySignal<FolderRailState>;

  constructor(deps: FolderRailDeps) {
    this.deps = deps;
    this.port = deps.port;
    const cfg = deps.config ?? {};
    this.widthPx.value = clampWidth(cfg.width);
    this.columnKind.value = FOLDER_COLUMNS.find((c) => c === cfg.column) ?? 'duration';
    this.playableOnly.value = cfg.playable !== false;
    this.layoutMode.value = cfg.layout === 'overlay' ? 'overlay' : 'dock';
    this.inCompare.value = deps.compare === true;
    this.shown = computed(() =>
      filterEntries(this.listing.value.entries, { q: this.filterText.value, playable: this.playableOnly.value }),
    );
    this.view = computed(() => this.project());
  }

  get isOpenNow(): boolean {
    return this.isOpen.peek();
  }
  /** Whether the rail is open, however it opened: the session, the host's `show` or a folder handoff (`adopt`). */
  get openState(): ReadonlySignal<boolean> {
    return this.isOpen;
  }
  get cursor(): string | null {
    return this.cursorId.peek();
  }
  get current(): string | null {
    return this.listing.peek().current;
  }
  rowIds(): readonly string[] {
    return this.shown.peek().map((e) => e.id);
  }

  /** A `{ type: 'rail' }` host message; null when it is none of the rail's. */
  receiveMessage(message: unknown): FolderRailEvent | null {
    const event = folderRailEventOf(message);
    if (event) this.receive(event);
    return event;
  }

  receive(event: FolderRailEvent): void {
    batch(() => {
      switch (event.type) {
        case 'list':
          this.onList(event);
          return;
        case 'meta':
          this.onMeta(event.gen, event.patches);
          return;
        case 'pos':
          this.setPlace(event.index, event.count);
          return;
        case 'members':
          if (event.gen !== this.listing.peek().gen) return;
          this.members.value = new Set(event.ids);
          this.memberCount.value = event.count;
          this.showCount();
          return;
        case 'layout':
          this.layoutMode.value = event.layout;
          return;
        case 'show':
          if (event.open) this.setOpen(true);
          return;
      }
    });
  }

  /** False when it already was. */
  setOpen(open: boolean): boolean {
    if (open === this.isOpen.peek()) return false;
    batch(() => {
      this.isOpen.value = open;
      this.hoverId.value = null;
    });
    if (open) this.port.opened();
    else this.port.closed();
    return true;
  }

  setCompare(on: boolean): void {
    if (on === this.inCompare.peek()) return;
    batch(() => {
      this.inCompare.value = on;
      this.hoverId.value = null;
      if (on) this.showCount();
      else {
        this.members.value = NO_MEMBERS;
        this.memberCount.value = 0;
        const p = this.place.peek();
        this.setPlace(p.index, p.count);
      }
    });
  }

  setFilter(text: string): void {
    this.changeRows(() => {
      this.filterText.value = text;
    });
    if (this.inCompare.peek()) this.port.filter(text);
  }

  togglePlayable(): void {
    this.changeRows(() => {
      this.playableOnly.value = !this.playableOnly.peek();
    });
    this.sendPrefs();
  }

  /** An unknown name changes nothing. */
  setColumn(name: string): void {
    const column = FOLDER_COLUMNS.find((c) => c === name);
    if (!column) return;
    this.changeRows(() => {
      this.columnKind.value = column;
    });
    this.sendPrefs();
  }

  /** While a drag resizes the rail; `commitWidth` tells the host when it ends. */
  previewWidth(width: number): void {
    this.widthPx.value = clampWidth(width);
  }
  commitWidth(): void {
    this.sendPrefs();
  }

  carry(): FolderRailCarry {
    return {
      open: this.isOpen.peek(),
      width: this.widthPx.peek(),
      filter: this.filterText.peek(),
      onEnd: this.deps.onEnd(),
    };
  }

  adopt(carry: { readonly [key: string]: unknown } | null | undefined): void {
    if (!carry) return;
    batch(() => {
      if (carry['width']) this.widthPx.value = clampWidth(carry['width']);
      const q = typeof carry['filter'] === 'string' ? carry['filter'] : '';
      if (this.filterText.peek() !== q)
        this.changeRows(() => {
          this.filterText.value = q;
        });
    });
    this.setOpen(!!carry['open']);
  }

  go(direction: FolderDirection, auto = false): void {
    this.port.neighbour(direction, auto, this.carry());
  }

  activate(id: string): void {
    const e = this.entryShown(id);
    if (!e) return;
    const gen = this.listing.peek().gen;
    if (e.kind === 'file') {
      this.deps.toast('Not a video file');
      return;
    }
    if (e.id === this.listing.peek().current) return;
    if (e.kind === 'up' || e.kind === 'dir') {
      this.port.browse(gen, id);
      return;
    }
    this.port.activate(gen, id, this.carry());
  }

  compareRow(id: string): void {
    const e = this.entryShown(id);
    if (!e) return;
    if (e.kind === 'dir') this.port.compareFolder(this.listing.peek().gen, id);
    else this.port.compare(this.listing.peek().gen, id, this.deps.time());
  }

  /** False when D means nothing on the cursor row. */
  compareCursor(): boolean {
    const id = this.cursorId.peek();
    const e = id ? this.entryShown(id) : null;
    if (!e) return false;
    if (e.kind === 'dir') {
      this.port.compareFolder(this.listing.peek().gen, e.id);
      return true;
    }
    if (e.kind === 'video' && e.id !== this.listing.peek().current) {
      this.port.compare(this.listing.peek().gen, e.id, this.deps.time());
      return true;
    }
    return false;
  }

  /** The parent folder, also when the filter hides its row. */
  browseUp(): void {
    const l = this.listing.peek();
    const up = l.entries.find((x) => x.kind === 'up');
    if (up) this.port.browse(l.gen, up.id);
  }

  setCursor(id: string | null): void {
    this.cursorId.value = id !== null && this.entryShown(id) ? id : null;
  }

  /** `absolute`: `d` is an index, negative from the end. */
  moveCursor(d: number, absolute = false): void {
    const ids = this.rowIds();
    if (!ids.length) return;
    const cur = this.cursorId.peek();
    let i = absolute ? d : ids.indexOf(cur ?? '') + d;
    if (!absolute && cur === null) i = d > 0 ? 0 : ids.length - 1;
    if (i < 0) i = absolute ? ids.length - 1 : 0;
    this.cursorId.value = ids[Math.max(0, Math.min(ids.length - 1, i))] ?? null;
  }

  focusCursor(): void {
    if (this.cursorId.peek()) return;
    const current = this.listing.peek().current;
    if (current && this.entryShown(current)) this.cursorId.value = current;
    else this.moveCursor(0, true);
  }

  hoverEnter(id: string): void {
    this.port.hover(this.listing.peek().gen, id);
    const e = this.entryShown(id);
    this.hoverId.value = e && (e.kind === 'video' || e.kind === 'file') ? id : null;
  }

  hoverLeave(): void {
    this.port.hover(this.listing.peek().gen, null);
    this.hoverId.value = null;
  }

  /** The rows a list scrolled to `top` and `height` px tall shows, two either side. */
  reportVisible(top: number, height: number): void {
    const gen = this.listing.peek().gen;
    if (!this.isOpen.peek() || !gen) return;
    const ids = this.rowIds();
    const h = height || 400;
    const first = Math.max(0, Math.floor(top / ROW_PX) - 2);
    const last = Math.min(ids.length, Math.ceil((top + h) / ROW_PX) + 2);
    this.port.visible(gen, ids.slice(first, last));
  }

  private onList(e: Extract<FolderRailEvent, { type: 'list' }>): void {
    const keep = this.listing.peek().crumb === e.crumb ? this.cursorId.peek() : null;
    this.listing.value = { gen: e.gen, crumb: e.crumb, entries: e.entries, current: e.current, error: e.error };
    if (this.inCompare.peek()) {
      this.members.value = new Set(e.members);
      this.memberCount.value = e.count;
      this.showCount();
    }
    this.metas.value = new Map();
    this.hoverId.value = null;
    this.cursorId.value = e.from ?? keep;
    this.settleCursor();
  }

  private onMeta(gen: number, patches: readonly FolderMetaPatch[]): void {
    if (gen !== this.listing.peek().gen) return;
    const next = new Map(this.metas.peek());
    for (const { id, ...rest } of patches) next.set(id, { ...(next.get(id) ?? {}), ...rest });
    this.metas.value = next;
  }

  private setPlace(index: number, count: number): void {
    const p = { index: Number.isFinite(index) ? index : -1, count: Number.isFinite(count) ? count : 0 };
    this.place.value = p;
    this.footerText.value = posText(p.index, p.count);
  }

  private showCount(): void {
    if (!this.inCompare.peek()) return;
    const n = this.memberCount.peek();
    this.footerText.value = n ? `${n} in Compare` : '';
  }

  private changeRows(change: () => void): void {
    batch(() => {
      change();
      this.hoverId.value = null;
      this.settleCursor();
    });
  }

  private settleCursor(): void {
    const cur = this.cursorId.peek();
    if (cur !== null && !this.entryShown(cur)) this.cursorId.value = null;
  }

  private entryShown(id: string): FolderEntry | undefined {
    return this.shown.peek().find((e) => e.id === id);
  }

  private sendPrefs(): void {
    this.port.prefs({ width: this.widthPx.peek(), column: this.columnKind.peek(), playable: this.playableOnly.peek() });
  }

  private project(): FolderRailState {
    const l = this.listing.value;
    const shown = this.shown.value;
    const column = this.columnKind.value;
    const metas = this.metas.value;
    const members = this.members.value;
    const compare = this.inCompare.value;
    const cursor = this.cursorId.value;
    const rows = shown.map((e): FolderRailRow => {
      const active = e.id === l.current;
      const folder = e.kind === 'dir';
      return {
        id: e.id,
        name: e.name,
        kind: e.kind,
        active,
        inCompare: members.has(e.id),
        cursor: e.id === cursor,
        col: column !== 'none' && e.kind !== 'up' ? colText(e, metas.get(e.id), column) : null,
        canCompare: (e.kind === 'video' && !active && !compare) || folder,
        compareTitle: folder ? 'Compare all videos in folder' : 'Compare with the playing video',
        compareLabel: folder ? `Compare all videos in folder ${e.name}` : `Compare with ${e.name}`,
      };
    });
    const empty =
      l.error || !shown.length
        ? l.error || (l.entries.length ? 'No matching files' : l.gen ? 'Empty folder' : 'Loading…')
        : null;
    const p = this.place.value;
    const capText = posText(p.index, p.count);
    const hid = this.hoverId.value;
    const he = hid ? shown.find((e) => e.id === hid) : undefined;
    const hover = he
      ? (() => {
          const [line1, line2] = hoverLines(he.kind, metas.get(he.id) ?? {});
          return { id: he.id, name: he.name, line1, line2 };
        })()
      : null;
    return {
      open: this.isOpen.value,
      layout: this.layoutMode.value,
      width: this.widthPx.value,
      column,
      columnLabel: column === 'none' ? 'Column' : COLUMN_LABEL[column],
      playable: this.playableOnly.value,
      filter: this.filterText.value,
      gen: l.gen,
      crumb: l.crumb,
      rows,
      empty,
      cursor,
      compare,
      footer: this.footerText.value,
      capsule: {
        shown: !compare && capsuleShown(p.index, p.count),
        text: capText,
        label: capText ? `Folder rail, video ${p.index + 1} of ${p.count}` : 'Folder rail',
      },
      hover,
    };
  }
}
