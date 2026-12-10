// The page never sends a path: entry ids are valid only for their snapshot's generation.
import * as nodePath from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostToPage } from '../../media/wire/hostToPage';
import { VIDEO_EXT } from './open-video';
import { fireAndLog } from './best-effort';

export type EntryKind = 'up' | 'dir' | 'video' | 'file';
export type RailOnEnd = 'off' | 'next' | 'loop';
export type RailColumn = 'duration' | 'size' | 'modified' | 'none';

export interface Entry {
  readonly id: string;
  readonly name: string;
  readonly kind: EntryKind;
  readonly path: string;
}

export interface Meta {
  size?: number;
  mtime?: number;
  duration?: number;
  width?: number;
  height?: number;
  codec?: string;
  items?: number;
}

export interface Dirent {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface Stat {
  readonly size: number;
  readonly mtimeMs: number;
  isDirectory(): boolean;
  isFile(): boolean;
}

export type RailMessage = HostToPage<'rail'>;

export interface FsLike {
  readdir(dir: string, o: { withFileTypes: true }): Promise<Dirent[]>;
  stat(p: string): Promise<Stat>;
}

/** The part of node:path the rail uses. */
export interface PathLike {
  join(...parts: string[]): string;
  dirname(p: string): string;
  basename(p: string): string;
}

export interface RailCarry {
  readonly open: boolean;
  readonly width?: number;
  readonly filter: string;
  readonly onEnd?: RailOnEnd;
}

export interface HandoffIntent {
  readonly rail: RailCarry;
  readonly fromAutoNext: boolean;
  readonly browse: string | null;
}

export interface HandoffToken {
  readonly key: string;
  readonly id: number;
}

export interface RailHandoffMessage {
  readonly type: 'railHandoff';
  readonly id: number;
  readonly rail: RailCarry;
  readonly onEnd?: string;
  readonly fromAutoNext: boolean;
}

export interface RailAdoptedMessage {
  readonly type: 'railAdopted';
  readonly id: number;
  readonly ok: boolean;
}

export interface RailPrefs {
  readonly width: number;
  readonly column: RailColumn;
  readonly playable: boolean;
}

export const ON_END: RailOnEnd[] = ['off', 'next', 'loop'];
export const COLUMNS: RailColumn[] = ['duration', 'size', 'modified', 'none'];
export const LAYOUTS: string[] = ['dock', 'overlay'];
export const WIDTH = { min: 176, max: 360, dflt: 218 };
export const RAIL_PREFS_KEY = 'videoPreviewEnhanced.folderRail';

type Rec = Readonly<Record<string, unknown>>;
const recordOf = (x: unknown): Rec => (x && typeof x === 'object' ? (x as Rec) : {});
const isOnEnd = (x: unknown): x is RailOnEnd => (ON_END as readonly unknown[]).includes(x);
const isColumn = (x: unknown): x is RailColumn => (COLUMNS as readonly unknown[]).includes(x);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
// Collator ties ("A.mp4" vs "a.mp4") fall back to code-unit order, so the order never depends on readdir's.
export function naturalCompare(a: string, b: string): number {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export const isPlayable = (name: string): boolean => VIDEO_EXT.test(name);

/** Each argument is a configuration inspect() result: the first scope that sets a value wins. */
export function resolveOnEnd(onEnd: unknown, loop: unknown): RailOnEnd {
  const explicit = (i: unknown): unknown => {
    if (!i) return undefined;
    const r = recordOf(i);
    for (const k of ['workspaceFolderValue', 'workspaceValue', 'globalValue']) if (r[k] !== undefined) return r[k];
    return undefined;
  };
  const o = explicit(onEnd);
  if (isOnEnd(o)) return o;
  const l = explicit(loop);
  if (typeof l === 'boolean') return l ? 'loop' : 'off';
  return 'off';
}

const widthOf = (raw: unknown): number | undefined => {
  const w = Math.round(Number(raw));
  return Number.isFinite(w) && w > 0 ? Math.max(WIDTH.min, Math.min(WIDTH.max, w)) : undefined;
};

export function sanitizeRailPrefs(raw: unknown): RailPrefs {
  const r = recordOf(raw);
  return {
    width: widthOf(r['width']) ?? WIDTH.dflt,
    column: isColumn(r['column']) ? r['column'] : 'duration',
    playable: r['playable'] !== false,
  };
}

export function sanitizeRailCarry(raw: unknown): {
  open: boolean;
  width: number | undefined;
  filter: string;
  onEnd: RailOnEnd | undefined;
} {
  const r = recordOf(raw);
  const filter = r['filter'];
  const onEnd = r['onEnd'];
  return {
    open: r['open'] === true,
    width: widthOf(r['width']),
    filter: typeof filter === 'string' ? filter.slice(0, 200) : '',
    onEnd: isOnEnd(onEnd) ? onEnd : undefined,
  };
}

export type CompareRowPlan =
  | { action: 'open'; keys: string[] }
  | { action: 'add'; keys: string[]; skipped: number }
  | { action: 'none' | 'full'; keys: string[]; skipped: number };

export function planCompareRow({
  compareKeys,
  playerKey,
  targetKey,
  max,
}: {
  compareKeys: string[] | null;
  playerKey: string;
  targetKey: string;
  max: number;
}): CompareRowPlan {
  if (!compareKeys) {
    if (playerKey === targetKey) return { action: 'none', keys: [], skipped: 0 };
    return { action: 'open', keys: [playerKey, targetKey] };
  }
  const have = new Set(compareKeys);
  const missing = [...new Set([playerKey, targetKey])].filter((k) => !have.has(k));
  const room = Math.max(0, max - compareKeys.length);
  const keys = missing.slice(0, room);
  const skipped = missing.length - keys.length;
  if (keys.length) return { action: 'add', keys, skipped };
  return { action: skipped ? 'full' : 'none', keys: [], skipped };
}

export interface Handoffs {
  register(key: string, column: number | undefined, intent: HandoffIntent): HandoffToken;
  take(key: string, column: number | undefined): HandoffIntent | null;
  drop(token: HandoffToken): void;
  size(): number;
}

export function createHandoffs({
  now = Date.now,
  ttlMs = 15000,
}: {
  now?: () => number;
  ttlMs?: number;
} = {}): Handoffs {
  const map = new Map<string, { token: number; intent: HandoffIntent; until: number }>();
  let seq = 0;
  const slot = (key: string, column: number | undefined) => `${typeof column === 'number' ? column : '*'}|${key}`;
  const sweep = () => {
    const t = now();
    for (const [k, v] of map) if (v.until < t) map.delete(k);
  };
  return {
    register(key, column, intent) {
      sweep();
      const token = { key: slot(key, column), id: ++seq };
      map.set(token.key, { token: token.id, intent, until: now() + ttlMs });
      return token;
    },
    take(key, column) {
      sweep();
      const at = map.has(slot(key, column))
        ? slot(key, column)
        : map.has(slot(key, undefined))
          ? slot(key, undefined)
          : null;
      const v = at === null ? undefined : map.get(at);
      if (at === null || !v) return null;
      map.delete(at);
      return v.intent;
    },
    drop(token) {
      const v = map.get(token.key);
      if (v && v.token === token.id) map.delete(token.key);
    },
    size() {
      sweep();
      return map.size;
    },
  };
}

export interface FolderComparePlan {
  action: 'open' | 'add' | 'few' | 'full' | 'none';
  keys: string[];
  skipped: number;
}

export function planFolderCompare({
  videoKeys,
  compareKeys,
  max,
}: {
  videoKeys: string[];
  compareKeys: string[] | null;
  max: number;
}): FolderComparePlan {
  const unique = [...new Set(videoKeys)];
  if (!compareKeys) {
    if (unique.length < 2) return { action: 'few', keys: [], skipped: 0 };
    return { action: 'open', keys: unique.slice(0, max), skipped: Math.max(0, unique.length - max) };
  }
  if (!unique.length) return { action: 'few', keys: [], skipped: 0 };
  const have = new Set(compareKeys);
  const missing = unique.filter((k) => !have.has(k));
  const room = Math.max(0, max - compareKeys.length);
  const keys = missing.slice(0, room);
  const skipped = missing.length - keys.length;
  if (keys.length) return { action: 'add', keys, skipped };
  return { action: skipped ? 'full' : 'none', keys: [], skipped };
}

export interface MetaCache {
  key(authority: string, file: string, size: number, mtime: number): string;
  get(k: string): Meta | undefined;
  set(k: string, v: Meta): void;
  readonly size: number;
}

export function createMetaCache(max = 500): MetaCache {
  const m = new Map<string, Meta>();
  return {
    key: (authority, file, size, mtime) => `${authority}|${file}|${size}|${Math.round(mtime)}`,
    get(k) {
      const v = m.get(k);
      if (v === undefined) return undefined;
      m.delete(k);
      m.set(k, v);
      return v;
    },
    set(k, v) {
      m.delete(k);
      m.set(k, v);
      for (const k of m.keys()) {
        if (m.size <= max) break;
        m.delete(k);
      }
    },
    get size() {
      return m.size;
    },
  };
}

async function entryType(fs: FsLike, e: Dirent, full: string): Promise<'dir' | 'file' | null> {
  if (e.isDirectory()) return 'dir';
  if (e.isFile()) return 'file';
  if (!e.isSymbolicLink()) return null;
  try {
    const st = await fs.stat(full);
    if (st.isDirectory()) return 'dir';
    return st.isFile() ? 'file' : null;
  } catch {
    return null;
  }
}

export async function playableIn(fs: FsLike, dir: string, pathMod: PathLike = nodePath): Promise<string[]> {
  const ents = await fs.readdir(dir, { withFileTypes: true });
  const cands = ents.filter((e) => isPlayable(e.name) && !e.name.startsWith('.'));
  const types = await Promise.all(cands.map((e) => entryType(fs, e, pathMod.join(dir, e.name))));
  return cands
    .filter((_, i) => types[i] === 'file')
    .map((e) => e.name)
    .sort(naturalCompare);
}

export async function neighbourOf(
  fs: FsLike,
  file: string,
  d: number,
  pathMod: PathLike = nodePath,
): Promise<{ index: number; count: number; target: string | null }> {
  const dir = pathMod.dirname(file);
  const base = pathMod.basename(file);
  const vids = await playableIn(fs, dir, pathMod);
  let index = vids.indexOf(base);
  // A case-insensitive file system can report another case than the opened uri.
  if (index < 0) index = vids.findIndex((n) => n.toLowerCase() === base.toLowerCase());
  const t = index >= 0 && d ? vids[index + d] : undefined;
  return { index, count: vids.length, target: t ? pathMod.join(dir, t) : null };
}

/** What a probe answers; only positive numbers and a non-empty codec are kept. */
export interface ProbedMeta {
  readonly duration?: unknown;
  readonly width?: unknown;
  readonly height?: unknown;
  readonly codec?: unknown;
}

export interface FolderRailDeps {
  readonly fs: FsLike;
  readonly probe?: (file: string, signal: AbortSignal) => Promise<ProbedMeta | null>;
  readonly post: (msg: RailMessage) => void;
  readonly path?: PathLike;
  readonly cache?: MetaCache;
  readonly authority?: string;
  readonly statPool?: number;
  readonly probePool?: number;
  readonly flushMs?: number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (h: unknown) => void;
  readonly log?: (msg: string) => void;
  readonly current?: () => string | null;
  readonly members?: () => string[];
  readonly caseless?: boolean;
}

export interface FolderRailStats {
  readonly stat: number;
  readonly probe: number;
  readonly flushes: number;
  readonly statWant: number;
  readonly probeWant: number;
  readonly statBusy: number;
  readonly probeBusy: number;
  readonly suspended: boolean;
  readonly relist: boolean;
}

export interface FolderRail {
  browse(d: string): Promise<RailMessage | null>;
  dir(): string | null;
  gen(): number;
  entry(g: unknown, id: unknown): Entry | null;
  setVisible(g: unknown, ids: unknown): void;
  setHover(g: unknown, id: unknown): void;
  refreshMembers(): void;
  seed(file: string, m: unknown): void;
  cancel(): void;
  resume(): Promise<RailMessage | null> | null;
  dispose(): void;
  stats(): FolderRailStats;
}

const pick = (raw: unknown): Meta => {
  const r = recordOf(raw);
  const o: Meta = {};
  if (Number(r['duration']) > 0) o.duration = Number(r['duration']);
  if (Number(r['width']) > 0 && Number(r['height']) > 0) {
    o.width = Number(r['width']);
    o.height = Number(r['height']);
  }
  const codec = r['codec'];
  if (typeof codec === 'string' && codec) o.codec = codec.slice(0, 40);
  return o;
};

// The default flush timer: its handle is the controller that cancels it.
const startTimer = (fn: () => void, ms: number): AbortController => {
  const ctl = new AbortController();
  delay(ms, undefined, { signal: ctl.signal }).then(fn, () => {});
  return ctl;
};
const stopTimer = (h: unknown): void => {
  if (h instanceof AbortController) h.abort();
};

const errorCode = (e: unknown): unknown => (e && typeof e === 'object' && 'code' in e ? e.code : undefined);

export function createFolderRail(deps: FolderRailDeps): FolderRail {
  const fs = deps.fs;
  const P = deps.path || nodePath;
  const post = deps.post;
  const cache = deps.cache || createMetaCache();
  const authority = deps.authority || '';
  const STAT_POOL = deps.statPool || 4;
  const PROBE_POOL = deps.probePool || 1;
  const FLUSH_MS = deps.flushMs === undefined ? 40 : deps.flushMs;
  const setTimer = deps.setTimer || startTimer;
  const clearTimer = deps.clearTimer || stopTimer;
  const log = deps.log || (() => {});
  const caseless = !!deps.caseless;
  const probe = deps.probe;

  let gen = 0;
  let disposed = false;
  let dir: string | null = null;
  let entries = new Map<string, Entry>();
  let metas = new Map<string, Meta>();
  let statWant = new Set<string>();
  let probeWant = new Set<string>();
  let visible: string[] = [];
  let hovered: string | null = null;
  let statBusy = 0;
  let probeBusy = 0;
  let abort = new AbortController();
  let patches = new Map<string, Meta>();
  let flushTimer: unknown = null;
  // Bumped by every stop (folder change, close, hide): answers from older work are dropped.
  let work = 0;
  let suspended = false;
  let relist = false;
  let listing = false;
  const seeded = new Map<string, Meta>();
  const stats = { stat: 0, probe: 0, flushes: 0 };

  function stopWork(): void {
    work++;
    abort.abort();
    abort = new AbortController();
    statWant = new Set();
    probeWant = new Set();
    if (flushTimer !== null) {
      clearTimer(flushTimer);
      flushTimer = null;
    }
    patches = new Map();
  }

  async function browse(d: string): Promise<RailMessage | null> {
    if (disposed) return null;
    stopWork();
    suspended = false;
    relist = false;
    listing = true;
    const w = work;
    const g = ++gen;
    const prev = dir;
    dir = d;
    entries = new Map();
    metas = new Map();
    visible = [];
    hovered = null;
    let ents: Dirent[];
    try {
      ents = await fs.readdir(d, { withFileTypes: true });
    } catch (e) {
      if (stale(w)) return null;
      listing = false;
      log(`folder rail: cannot read ${d}: ${String(errorCode(e) || e)}`);
      const msg: RailMessage = {
        type: 'rail',
        op: 'list',
        gen: g,
        crumb: crumbOf(d),
        entries: [],
        error: 'This folder cannot be read',
      };
      post(msg);
      return msg;
    }
    if (stale(w)) return null;
    const dirs: string[] = [];
    const files: string[] = [];
    const shown = ents.filter((e) => !e.name.startsWith('.'));
    const types = await Promise.all(shown.map((e) => entryType(fs, e, P.join(d, e.name))));
    if (stale(w)) return null;
    listing = false;
    shown.forEach((e, k) => {
      if (types[k] === 'dir') dirs.push(e.name);
      else if (types[k] === 'file') files.push(e.name);
    });
    dirs.sort(naturalCompare);
    files.sort(naturalCompare);
    const list: Entry[] = [];
    let i = 0;
    const id = () => `${g}.${i++}`;
    const parent = P.dirname(d);
    if (parent && parent !== d) list.push({ id: id(), name: '..', kind: 'up', path: parent });
    for (const n of dirs) list.push({ id: id(), name: n, kind: 'dir', path: P.join(d, n) });
    for (const n of files) list.push({ id: id(), name: n, kind: isPlayable(n) ? 'video' : 'file', path: P.join(d, n) });
    for (const e of list) entries.set(e.id, e);
    for (const e of list) if (e.kind === 'video' || e.kind === 'file' || e.kind === 'dir') statWant.add(e.id);
    const playing = deps.current ? deps.current() : null;
    const same = (a: string, b: string | null | undefined): boolean =>
      !!b && (a === b || (caseless && a.toLowerCase() === b.toLowerCase()));
    const current = list.find((e) => e.kind === 'video' && same(e.path, playing));
    const members = memberIds(list, same);
    const from = prev ? list.find((e) => e.kind === 'dir' && same(e.path, prev)) : undefined;
    const msg: RailMessage = {
      type: 'rail',
      op: 'list',
      gen: g,
      crumb: crumbOf(d),
      root: !(parent && parent !== d),
      entries: list.map((e) => ({ id: e.id, name: e.name, kind: e.kind })),
      ...(current ? { current: current.id } : {}),
      ...(from ? { from: from.id } : {}),
      ...(deps.members ? { members, count: deps.members().length } : {}),
    };
    post(msg);
    pump();
    return msg;
  }

  function stale(w: number): boolean {
    if (w === work && !disposed) return false;
    if (suspended) relist = true;
    return true;
  }

  function memberIds(list: Entry[], same: (a: string, b: string) => boolean): string[] {
    if (!deps.members) return [];
    const files = deps.members();
    return list.filter((e) => e.kind === 'video' && files.some((f) => same(e.path, f))).map((e) => e.id);
  }

  function crumbOf(d: string): string {
    const base = P.basename(d) || d;
    const up = P.dirname(d);
    const upName = up && up !== d ? P.basename(up) : '';
    return upName ? `${upName} / ${base}` : base;
  }

  function next(want: Set<string>): string | null {
    if (hovered && want.has(hovered)) return hovered;
    for (const v of visible) if (want.has(v)) return v;
    const it = want.values().next();
    return it.done ? null : it.value;
  }

  function pump(): void {
    if (disposed || suspended) return;
    while (statBusy < STAT_POOL) {
      const id = next(statWant);
      if (!id) break;
      statWant.delete(id);
      statBusy++;
      fireAndLog(
        runStat(id, work, abort.signal).finally(() => {
          statBusy--;
          pump();
        }),
        'folder rail stat',
        log,
      );
    }
    if (!probe) return;
    while (probeBusy < PROBE_POOL) {
      // Only rows whose size and date are known: the cache key needs them.
      let id: string | null = null;
      for (const c of [hovered, ...visible])
        if (c && probeWant.has(c) && metas.get(c)?.size !== undefined) {
          id = c;
          break;
        }
      if (!id) break;
      probeWant.delete(id);
      probeBusy++;
      fireAndLog(
        runProbe(id, work, abort.signal).finally(() => {
          probeBusy--;
          pump();
        }),
        'folder rail probe',
        log,
      );
    }
  }

  async function runStat(id: string, w: number, signal: AbortSignal): Promise<void> {
    const e = entries.get(id);
    if (!e) return;
    let st: Stat;
    try {
      stats.stat++;
      st = await fs.stat(e.path);
    } catch {
      return;
    }
    if (w !== work || signal.aborted || disposed) return;
    const m: Meta = { ...(metas.get(id) || {}), mtime: Math.round(st.mtimeMs) };
    if (e.kind !== 'dir') m.size = st.size;
    metas.set(id, m);
    patch(id, e.kind === 'dir' ? { mtime: m.mtime } : { size: m.size, mtime: m.mtime });
    if (e.kind !== 'video') return;
    const known = seeded.get(e.path);
    const hit = known || cache.get(cache.key(authority, e.path, st.size, st.mtimeMs));
    if (hit) {
      Object.assign(m, hit);
      patch(id, hit);
      return;
    }
    probeWant.add(id);
  }

  async function runProbe(id: string, w: number, signal: AbortSignal): Promise<void> {
    const e = entries.get(id);
    const m = metas.get(id);
    if (!e || !m || !probe) return;
    let r: ProbedMeta | null = null;
    try {
      stats.probe++;
      r = await probe(e.path, signal);
    } catch {
      r = null;
    }
    if (w !== work || signal.aborted || disposed) return;
    const got: Meta = r ? pick(r) : {};
    // A file that cannot be probed is remembered as unknown too, so it is not probed again on every hover.
    cache.set(cache.key(authority, e.path, m.size as number, m.mtime as number), got);
    Object.assign(m, got);
    patch(id, got);
  }

  function patch(id: string, m: Meta): void {
    // Suspended: the value is in metas and goes out with resume()'s republish.
    if (!Object.keys(m).length || suspended) return;
    patches.set(id, { ...(patches.get(id) || {}), ...m });
    if (flushTimer !== null) return;
    const g = gen;
    flushTimer = setTimer(() => {
      flushTimer = null;
      if (g !== gen || disposed || !patches.size) return;
      const list = [...patches].map(([pid, pm]) => ({ id: pid, ...pm }));
      patches = new Map();
      stats.flushes++;
      post({ type: 'rail', op: 'meta', gen: g, patches: list });
    }, FLUSH_MS);
  }

  function entry(g: unknown, id: unknown): Entry | null {
    if (g !== gen || typeof id !== 'string') return null;
    return entries.get(id) || null;
  }

  return {
    browse,
    dir: () => dir,
    gen: () => gen,
    entry,
    setVisible(g, ids) {
      if (g !== gen || !Array.isArray(ids)) return;
      visible = ids.filter((x): x is string => typeof x === 'string' && entries.has(x)).slice(0, 200);
      pump();
    },
    setHover(g, id) {
      if (g !== gen) return;
      hovered = typeof id === 'string' && entries.has(id) ? id : null;
      if (hovered) {
        const e = entries.get(hovered);
        const m = metas.get(hovered);
        if (
          e &&
          e.kind === 'video' &&
          m &&
          m.size !== undefined &&
          m.duration === undefined &&
          !probeWant.has(hovered) &&
          !cache.get(cache.key(authority, e.path, m.size, m.mtime as number))
        )
          probeWant.add(hovered);
      }
      pump();
    },
    refreshMembers() {
      if (disposed || !deps.members || !gen || suspended) return;
      const same = (a: string, b: string) => a === b || (caseless && a.toLowerCase() === b.toLowerCase());
      post({
        type: 'rail',
        op: 'members',
        gen,
        ids: memberIds([...entries.values()], same),
        count: deps.members().length,
      });
    },
    seed(file, m) {
      const got = pick(m || {});
      if (!Object.keys(got).length) return;
      seeded.set(file, got);
      for (const [id, e] of entries)
        if (e.path === file) {
          metas.set(id, { ...(metas.get(id) || {}), ...got });
          patch(id, got);
        }
    },
    cancel() {
      if (disposed) return;
      if (listing) {
        listing = false;
        relist = true;
      }
      suspended = true;
      stopWork();
    },
    resume() {
      if (disposed) return null;
      suspended = false;
      if (relist && dir !== null) {
        relist = false;
        return browse(dir);
      }
      if (!gen) return null;
      const known = [...metas].filter(([id]) => entries.has(id)).map(([id, m]) => ({ id, ...m }));
      if (known.length) post({ type: 'rail', op: 'meta', gen, patches: known });
      for (const [id, e] of entries) {
        const m = metas.get(id);
        if (e.kind === 'up') continue;
        if (!m || m.mtime === undefined) statWant.add(id);
        else if (
          e.kind === 'video' &&
          m.duration === undefined &&
          !cache.get(cache.key(authority, e.path, m.size as number, m.mtime))
        )
          probeWant.add(id);
      }
      pump();
      return null;
    },
    dispose() {
      disposed = true;
      stopWork();
      entries = new Map();
    },
    stats: () => ({
      ...stats,
      statWant: statWant.size,
      probeWant: probeWant.size,
      statBusy,
      probeBusy,
      suspended,
      relist,
    }),
  };
}

export interface RailRouteHost {
  readonly ctl: FolderRail;
  startDir(): string;
  setOpen(open: boolean): void;
  setBrowse(dir: string): void;
  readonly prefs: { get(): unknown; set(v: RailPrefs): unknown };
  readonly seed?: (m: Rec) => void;
  readonly onVideo?: (e: Entry, m: Rec) => unknown;
  readonly onCompareVideo?: (e: Entry, m: Rec) => unknown;
  readonly onCompareFolder?: (e: Entry, m: Rec) => unknown;
}

export async function routeRailMessage(host: RailRouteHost, raw: unknown): Promise<unknown> {
  const { ctl } = host;
  const m = recordOf(raw);
  switch (m['op']) {
    case 'open':
      host.setOpen(true);
      return ctl.browse(host.startDir());
    case 'close':
      host.setOpen(false);
      ctl.cancel();
      return undefined;
    case 'visible':
      ctl.setVisible(m['gen'], m['ids']);
      return undefined;
    case 'hover':
      ctl.setHover(m['gen'], m['id']);
      return undefined;
    case 'self':
      if (host.seed) host.seed(m);
      return undefined;
    case 'prefs': {
      const prev = sanitizeRailPrefs(host.prefs.get());
      return host.prefs.set(
        sanitizeRailPrefs({
          ...prev,
          ...(m['width'] !== undefined ? { width: m['width'] } : {}),
          ...(m['column'] !== undefined ? { column: m['column'] } : {}),
          ...(m['playable'] !== undefined ? { playable: m['playable'] } : {}),
        }),
      );
    }
    default:
      break;
  }
  const e = ctl.entry(m['gen'], m['id']);
  if (!e) return undefined;
  const op = m['op'];
  if (op === 'browse' && (e.kind === 'dir' || e.kind === 'up')) {
    host.setBrowse(e.path);
    return ctl.browse(e.path);
  }
  if (op === 'activate' && e.kind === 'video' && host.onVideo) return host.onVideo(e, m);
  if (op === 'compare' && e.kind === 'video' && host.onCompareVideo) return host.onCompareVideo(e, m);
  if (op === 'compareFolder' && e.kind === 'dir' && host.onCompareFolder) return host.onCompareFolder(e, m);
  return undefined;
}
