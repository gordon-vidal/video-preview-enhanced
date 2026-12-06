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
    readonly type: 'list'; readonly gen: number; readonly crumb: string; readonly entries: readonly FolderEntry[];
    readonly current: string | null; readonly error: string | null;
    /** The folder just left: the cursor goes to its row. */
    readonly from: string | null;
    readonly members: readonly string[]; readonly count: number;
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

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const KINDS: readonly FolderEntryKind[] = ['up', 'dir', 'video', 'file'];
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const genOf = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const textOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** NaN unless a finite number or a numeric string: converting a host object runs its toString, which may throw. */
function numOf(v: unknown): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v !== 'string' || !v.trim()) return NaN;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}
const countOf = (v: unknown): number => numOf(v) || 0;

function entryOf(v: unknown): FolderEntry | null {
  if (!isRec(v) || typeof v['id'] !== 'string' || typeof v['name'] !== 'string') return null;
  const kind = KINDS.find((k) => k === v['kind']);
  return kind ? { id: v['id'], name: v['name'], kind } : null;
}

function patchOf(v: unknown): FolderMetaPatch | null {
  if (!isRec(v) || typeof v['id'] !== 'string') return null;
  const out: { -readonly [K in keyof FolderMetaPatch]: FolderMetaPatch[K] } = { id: v['id'] };
  for (const k of ['duration', 'size', 'mtime', 'width', 'height'] as const) {
    const x = v[k];
    if (typeof x === 'number' || x === null) out[k] = x;
  }
  const codec = v['codec'];
  if (typeof codec === 'string' || codec === null) out.codec = codec;
  return out;
}

/** A `{ type: 'rail' }` host message (src/folder-rail.js), as the rail's event; null for anything else. */
export function folderRailEventOf(message: unknown): FolderRailEvent | null {
  if (!isRec(message) || message['type'] !== 'rail') return null;
  const m = message;
  switch (m['op']) {
    case 'list':
      return {
        type: 'list', gen: genOf(m['gen']), crumb: text(m['crumb']),
        entries: (Array.isArray(m['entries']) ? m['entries'] : []).map(entryOf).filter((e): e is FolderEntry => e !== null),
        current: textOrNull(m['current']), error: textOrNull(m['error']), from: textOrNull(m['from']),
        members: strs(m['members']), count: countOf(m['count']),
      };
    case 'meta':
      if (!Array.isArray(m['patches'])) return null;
      return { type: 'meta', gen: genOf(m['gen']), patches: m['patches'].map(patchOf).filter((p): p is FolderMetaPatch => p !== null) };
    case 'pos': {
      const index = numOf(m['index']);
      return { type: 'pos', index: Number.isNaN(index) ? -1 : index, count: countOf(m['count']) };
    }
    case 'members':
      if (!Array.isArray(m['ids'])) return null;
      return { type: 'members', gen: genOf(m['gen']), ids: strs(m['ids']), count: countOf(m['count']) };
    case 'layout': return { type: 'layout', layout: m['layout'] === 'overlay' ? 'overlay' : 'dock' };
    case 'show': return { type: 'show', open: m['open'] === true };
    default: return null;
  }
}

/** The rail's requests as src/folder-rail.js and src/unified-viewer.js read them. */
export class FolderRailWire implements IFolderRailPort {
  constructor(private readonly post: (message: Outbound) => void) {}

  opened(): void { this.rail({ op: 'open' }); }
  closed(): void { this.rail({ op: 'close' }); }
  prefs(p: FolderRailPrefs): void { this.rail({ op: 'prefs', width: p.width, column: p.column, playable: p.playable }); }
  browse(gen: number, id: string): void { this.rail({ op: 'browse', gen, id }); }
  activate(gen: number, id: string, carry: FolderRailCarry): void { this.rail({ op: 'activate', gen, id, rail: { ...carry } }); }
  compare(gen: number, id: string, seconds: number): void { this.rail({ op: 'compare', gen, id, t: seconds }); }
  compareFolder(gen: number, id: string): void { this.rail({ op: 'compareFolder', gen, id }); }
  hover(gen: number, id: string | null): void { this.rail({ op: 'hover', gen, id }); }
  visible(gen: number, ids: readonly string[]): void { this.rail({ op: 'visible', gen, ids: [...ids] }); }
  filter(text: string): void { this.rail({ op: 'filter', filter: text }); }

  neighbour(direction: FolderDirection, auto: boolean, carry: FolderRailCarry): void {
    this.post({ type: 'neighbour', d: direction, ...(auto ? { auto: true } : {}), rail: { ...carry } });
  }

  private rail(fields: Rec): void { this.post({ type: 'rail', ...fields }); }
}
