export const VIDEO_EXT = /\.(avi|mkv|mov|wmv|flv|mpe?g|m2ts|mts|3gp|ogv|m4v|vob|divx|asf|mxf|y4m|mp4|webm)$/i;
export const RECENT_MAX = 20;
const FOLDER_MAX_DEPTH = 16;
const FOLDER_MAX_DIRS = 1000;
const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// Duplicate of media/playback/compare-grid.ts TILE_KEYS (this module imports nothing); a test holds them equal.
export const TILE_KEYS = 'ABCDEFGHIJKLMNOP';
export const MAX_TILES = TILE_KEYS.length;
const SCAN_KEY = /^s[AB]$/;

/** One row of the compare file picker; the QuickPick items the host builds from these carry more fields. */
export interface PickRow {
  readonly kind: 'sep' | 'file' | 'explorer' | 'browse';
  readonly label: string;
  readonly uri?: string;
}

/** What the host's picker hook sees and answers: QuickPick items, whose extra fields this module does not know. */
export interface PickItem {
  readonly label: string;
  readonly uri?: unknown;
  readonly browse?: boolean;
  readonly [field: string]: unknown;
}

export type PickHook = (items: PickItem[]) => Promise<unknown>;

// A malformed key must never mean file A.
export function fileOfKey(key: unknown): number {
  if (typeof key !== 'string' || !(key.length === 1 || SCAN_KEY.test(key))) return -1;
  return TILE_KEYS.indexOf(key.slice(-1));
}

let pickHook: PickHook | null = null;
export function setPickHook(fn: PickHook | null): void {
  pickHook = typeof fn === 'function' ? fn : null;
}
export function getPickHook(): PickHook | null {
  return pickHook;
}

export function pushRecent(recent: readonly string[] | null | undefined, uri: string): string[] {
  return [uri, ...(recent || []).filter((u) => u !== uri)].slice(0, RECENT_MAX);
}

export interface PickRowsInput {
  readonly current: string;
  readonly folder: readonly string[];
  readonly workspace: readonly string[];
  readonly recent?: readonly string[];
}

export function pickRows({ current, folder, workspace, recent = [] }: PickRowsInput): PickRow[] {
  const rank = (u: string): number => {
    const i = recent.indexOf(u);
    return i < 0 ? Infinity : i;
  };
  const nameOf = (u: string): string => decodeURIComponent(u.slice(u.lastIndexOf('/') + 1));
  const order = (list: readonly string[]): string[] =>
    [...new Set(list)]
      .filter((u) => u !== current && VIDEO_EXT.test(nameOf(u)))
      .sort((a, b) => rank(a) - rank(b) || coll.compare(nameOf(a), nameOf(b)) || (a < b ? -1 : a > b ? 1 : 0));
  const inFolder = order(folder);
  const taken = new Set(inFolder);
  const rest = order(workspace).filter((u) => !taken.has(u));
  const rows: PickRow[] = [];
  if (inFolder.length)
    rows.push(
      { kind: 'sep', label: 'Same folder' },
      ...inFolder.map((uri): PickRow => ({ kind: 'file', label: nameOf(uri), uri })),
    );
  if (rest.length)
    rows.push(
      { kind: 'sep', label: 'Workspace' },
      ...rest.map((uri): PickRow => ({ kind: 'file', label: nameOf(uri), uri })),
    );
  rows.push(
    { kind: 'sep', label: '' },
    { kind: 'explorer', label: 'Click videos in the Explorer…' },
    { kind: 'browse', label: 'Browse…' },
  );
  return rows;
}

export function droppedVideos(values: readonly unknown[] | null | undefined): string[] {
  const out: string[] = [];
  for (const v of values || []) {
    if (typeof v !== 'string') continue;
    let parts: unknown[] = [];
    if (v.trim().startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(v);
        parts = Array.isArray(parsed) ? parsed : [];
      } catch {
        parts = [];
      }
    } else parts = v.split(/\r?\n/);
    for (const p of parts) {
      if (typeof p === 'string' && p.trim() && !p.startsWith('#') && VIDEO_EXT.test(p.split(/[?#]/)[0] ?? ''))
        out.push(p.trim());
    }
  }
  return [...new Set(out)];
}

export function folderVideos(names: readonly string[]): string[] {
  return [...new Set(names.filter((n) => VIDEO_EXT.test(n)))].sort(
    (a, b) => coll.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0),
  );
}

export interface CollectFolderOptions<T> {
  /** The directory bit of an entry type (vscode.FileType.Directory). */
  readonly dir?: number;
  /** The symbolic-link bit of an entry type (vscode.FileType.SymbolicLink). */
  readonly symlink?: number;
  readonly maxDepth?: number;
  readonly maxDirs?: number;
  readonly stat?: (uri: T) => Promise<{ readonly type: number }>;
  readonly realPath?: (uri: T) => Promise<string>;
  readonly key?: (uri: T) => string;
  readonly log?: (msg: string) => void;
}

const messageOf = (e: unknown): string => {
  const message = typeof e === 'object' && e !== null ? (e as { message?: unknown }).message : undefined;
  return typeof message === 'string' && message ? message : String(e);
};

// Breadth first: one huge empty subtree can't eat the dir budget. Each canonical dir once: symlink loops end.
export async function collectFolderVideos<T>(
  rootUri: T,
  readDirectory: (dir: T) => Promise<readonly (readonly [string, number])[]>,
  joinPath: (dir: T, name: string) => T,
  opts: CollectFolderOptions<T> = {},
): Promise<T[]> {
  const dir = opts.dir ?? 2;
  const symlink = opts.symlink ?? 64;
  const maxDepth = opts.maxDepth ?? FOLDER_MAX_DEPTH;
  const maxDirs = opts.maxDirs ?? FOLDER_MAX_DIRS;
  const { stat, realPath, log } = opts;
  const keyOf: (uri: T) => string = opts.key || String;
  const out: T[] = [];
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();
  const canonical = async (uri: T): Promise<string> => {
    if (realPath) {
      try {
        return 'real:' + (await realPath(uri));
      } catch (e) {
        if (log) log(`realpath ${keyOf(uri)}: ${messageOf(e)}`);
      }
    }
    return 'uri:' + keyOf(uri);
  };
  let visited = 0;
  let level: T[] = [rootUri];
  for (let depth = 0; level.length && visited < maxDirs; depth++) {
    const next: T[] = [];
    for (const folder of level) {
      if (visited >= maxDirs) break;
      const id = await canonical(folder);
      if (seenDirs.has(id)) continue;
      seenDirs.add(id);
      visited++;
      let entries: readonly (readonly [string, number])[] | undefined;
      try {
        entries = await readDirectory(folder);
      } catch (e) {
        if (log) log(`readDirectory ${keyOf(folder)}: ${messageOf(e)}`);
        continue;
      }
      const fileNames: string[] = [];
      const subDirs: string[] = [];
      for (const [name, type] of entries || []) {
        if (type & dir) {
          subDirs.push(name);
          continue;
        }
        if (!(type === 0 || type & symlink)) {
          fileNames.push(name);
          continue;
        }
        if (VIDEO_EXT.test(name)) {
          fileNames.push(name);
          continue;
        }
        if (!stat) continue;
        try {
          const st = await stat(joinPath(folder, name));
          if (st && st.type & dir) subDirs.push(name);
        } catch (e) {
          if (log) log(`stat ${keyOf(joinPath(folder, name))}: ${messageOf(e)}`);
        }
      }
      for (const name of folderVideos(fileNames)) {
        const uri = joinPath(folder, name);
        const k = keyOf(uri);
        if (seenFiles.has(k)) continue;
        seenFiles.add(k);
        out.push(uri);
      }
      if (depth >= maxDepth) continue;
      subDirs.sort((x, y) => coll.compare(x, y) || (x < y ? -1 : x > y ? 1 : 0));
      for (const name of new Set(subDirs)) next.push(joinPath(folder, name));
    }
    level = next;
  }
  return out;
}

export interface TabGroupLike<T> {
  readonly tabs?: readonly { readonly isSelected?: boolean; readonly input?: { readonly uri?: T } }[];
}

export function compareTargets<T>(
  uri: T,
  second: readonly T[] | null | undefined,
  groups: readonly TabGroupLike<T>[] | null | undefined,
  isVideo: (uri: T) => boolean,
  key: (uri: T) => string = String,
): readonly T[] {
  if (Array.isArray(second) && second.length) return second;
  const clicked = uri ? key(uri) : '';
  for (const group of groups || []) {
    const selected: T[] = [];
    for (const t of group.tabs || []) {
      const u = t.input?.uri;
      if (t.isSelected && u && isVideo(u)) selected.push(u);
    }
    if (selected.length > 1 && selected.some((u) => key(u) === clicked)) return selected;
  }
  return [uri];
}

export interface AddToComparePlanInput<T, C extends { readonly uris: readonly T[] }, P extends { readonly uri: T }> {
  readonly videos: readonly T[];
  readonly compare?: C | null;
  readonly player?: P | null;
  readonly max: number;
  readonly key: (uri: T) => string;
}

export interface AddToComparePlan<T, C, P> {
  readonly target: C | P | null | undefined;
  readonly append: boolean;
  readonly files: T[];
  readonly skipped: number;
}

export function planAddToCompare<T, C extends { readonly uris: readonly T[] }, P extends { readonly uri: T }>({
  videos,
  compare,
  player,
  max,
  key,
}: AddToComparePlanInput<T, C, P>): AddToComparePlan<T, C, P> {
  const target = compare || player;
  const existing: readonly T[] = compare ? compare.uris : player ? [player.uri] : [];
  const seen = new Set(existing.map(key));
  const unique = videos.filter((uri) => {
    const id = key(uri);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const room = Math.max(0, max - existing.length);
  return {
    target,
    append: !!compare,
    files: unique.slice(0, room),
    skipped: Math.max(0, unique.length - room),
  };
}
