import { decoderFor, type HostToPageRead } from '../wire/hostToPage';
import type { FolderColumn, FolderEntry, FolderEntryKind, FolderMeta } from './FolderRailFormat';

export type FolderRailLayout = 'dock' | 'overlay';
export type FolderDirection = 1 | -1;

/** What the page carries to the next video of the folder, and gets back with it. */
export interface FolderRailCarry {
  readonly open: boolean;
  readonly width: number;
  readonly filter: string;
  readonly onEnd: string;
}

export interface FolderRailPrefs {
  readonly width: number;
  readonly column: FolderColumn;
  readonly playable: boolean;
}

export interface FolderMetaPatch extends FolderMeta {
  readonly id: string;
}

/** The host's listing and its updates; `gen` names the listing a later message belongs to. */
export type FolderRailEvent =
  | {
      readonly type: 'list';
      readonly gen: number;
      readonly crumb: string;
      readonly entries: readonly FolderEntry[];
      readonly current: string | null;
      readonly error: string | null;
      /** The folder just left: the cursor goes to its row. */
      readonly from: string | null;
      readonly members: readonly string[];
      readonly count: number;
    }
  | { readonly type: 'meta'; readonly gen: number; readonly patches: readonly FolderMetaPatch[] }
  | { readonly type: 'pos'; readonly index: number; readonly count: number }
  | { readonly type: 'members'; readonly gen: number; readonly ids: readonly string[]; readonly count: number }
  | { readonly type: 'layout'; readonly layout: FolderRailLayout }
  | { readonly type: 'show'; readonly open: boolean };

/** What the rail asks of the host. Ids are only ever ones of the listing `gen`. */
export interface IFolderRailPort {
  opened(): void;
  closed(): void;
  prefs(prefs: FolderRailPrefs): void;
  browse(gen: number, id: string): void;
  activate(gen: number, id: string, carry: FolderRailCarry): void;
  compare(gen: number, id: string, seconds: number): void;
  compareFolder(gen: number, id: string): void;
  hover(gen: number, id: string | null): void;
  visible(gen: number, ids: readonly string[]): void;
  filter(text: string): void;
  neighbour(direction: FolderDirection, auto: boolean, carry: FolderRailCarry): void;
}

type Rec = { readonly [key: string]: unknown };
type Outbound = { readonly type: string; readonly [key: string]: unknown };
type RailMessage = HostToPageRead<'rail'>;

const KINDS: readonly FolderEntryKind[] = ['up', 'dir', 'video', 'file'];
const orNull = (v: string | null | undefined): string | null => v || null;

/** NaN unless a finite number or a numeric string: converting a host object runs its toString, which may throw. */
function numOf(v: number | string | undefined): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string' || !v.trim()) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
const countOf = (v: number | string | undefined): number => numOf(v) || 0;

function entriesOf(m: RailMessage): FolderEntry[] {
  return (m.entries ?? []).flatMap((e) => {
    const kind = KINDS.find((k) => k === e.kind);
    return kind ? [{ id: e.id, name: e.name, kind }] : [];
  });
}

function eventOf(m: RailMessage): FolderRailEvent | null {
  const gen = m.gen ?? 0;
  switch (m.op ?? '') {
    case 'list':
      return {
        type: 'list',
        gen,
        crumb: m.crumb ?? '',
        entries: entriesOf(m),
        current: orNull(m.current),
        error: orNull(m.error),
        from: orNull(m.from),
        members: m.members ?? [],
        count: countOf(m.count),
      };
    case 'meta':
      return m.patches ? { type: 'meta', gen, patches: m.patches } : null;
    case 'pos': {
      const at = numOf(m.index);
      return { type: 'pos', index: Number.isNaN(at) ? -1 : at, count: countOf(m.count) };
    }
    case 'members':
      return m.ids ? { type: 'members', gen, ids: m.ids, count: countOf(m.count) } : null;
    case 'layout':
      return { type: 'layout', layout: m.layout === 'overlay' ? 'overlay' : 'dock' };
    case 'show':
      return { type: 'show', open: m.open === true };
    default:
      return null;
  }
}

/** A `{ type: 'rail' }` host message (src/folder-rail.js), as the rail's event; null for anything else. */
export const folderRailEventOf: (message: unknown) => FolderRailEvent | null = decoderFor('rail', eventOf);

/** The rail's requests as src/folder-rail.js and src/unified-viewer.js read them. */
export class FolderRailWire implements IFolderRailPort {
  constructor(private readonly post: (message: Outbound) => void) {}

  opened(): void {
    this.rail({ op: 'open' });
  }
  closed(): void {
    this.rail({ op: 'close' });
  }
  prefs(p: FolderRailPrefs): void {
    this.rail({ op: 'prefs', width: p.width, column: p.column, playable: p.playable });
  }
  browse(gen: number, id: string): void {
    this.rail({ op: 'browse', gen, id });
  }
  activate(gen: number, id: string, carry: FolderRailCarry): void {
    this.rail({ op: 'activate', gen, id, rail: { ...carry } });
  }
  compare(gen: number, id: string, seconds: number): void {
    this.rail({ op: 'compare', gen, id, t: seconds });
  }
  compareFolder(gen: number, id: string): void {
    this.rail({ op: 'compareFolder', gen, id });
  }
  hover(gen: number, id: string | null): void {
    this.rail({ op: 'hover', gen, id });
  }
  visible(gen: number, ids: readonly string[]): void {
    this.rail({ op: 'visible', gen, ids: [...ids] });
  }
  filter(text: string): void {
    this.rail({ op: 'filter', filter: text });
  }

  neighbour(direction: FolderDirection, auto: boolean, carry: FolderRailCarry): void {
    this.post({ type: 'neighbour', d: direction, ...(auto ? { auto: true } : {}), rail: { ...carry } });
  }

  private rail(fields: Rec): void {
    this.post({ type: 'rail', ...fields });
  }
}
