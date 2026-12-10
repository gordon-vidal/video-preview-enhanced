import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  COLUMNS,
  LAYOUTS,
  ON_END,
  RAIL_PREFS_KEY,
  WIDTH,
  createFolderRail,
  createHandoffs,
  createMetaCache,
  isPlayable,
  naturalCompare,
  neighbourOf,
  planCompareRow,
  planFolderCompare,
  playableIn,
  resolveOnEnd,
  routeRailMessage,
  sanitizeRailCarry,
  sanitizeRailPrefs,
} from '../../src/ts/folder-rail';
import type {
  Dirent,
  Entry,
  FolderRail,
  FolderRailDeps,
  FsLike,
  HandoffIntent,
  ProbedMeta,
  RailMessage,
  RailPrefs,
  RailRouteHost,
  Stat,
} from '../../src/ts/folder-rail';

const P = path.posix;

interface Node {
  readonly dir?: boolean;
  readonly link?: string;
  readonly size?: number;
  readonly mtimeMs?: number;
}

/** A posix file tree in memory: a missing directory or a broken link throws like node:fs does. */
class FakeFs implements FsLike {
  readonly stats: string[] = [];
  readonly reads: string[] = [];
  gate: Promise<void> | null = null;

  constructor(readonly tree: Record<string, Node>) {}

  private resolve(p: string): Node | undefined {
    const n = this.tree[p];
    return n && n.link !== undefined ? this.tree[n.link] : n;
  }

  async readdir(dir: string): Promise<Dirent[]> {
    this.reads.push(dir);
    if (this.gate) await this.gate;
    if (!this.tree[dir]?.dir) throw Object.assign(new Error(`ENOENT: ${dir}`), { code: 'ENOENT' });
    return Object.keys(this.tree)
      .filter((p) => p !== dir && P.dirname(p) === dir)
      .map((p) => {
        const n = this.tree[p] ?? {};
        return {
          name: P.basename(p),
          isDirectory: () => !!n.dir && n.link === undefined,
          isFile: () => !n.dir && n.link === undefined,
          isSymbolicLink: () => n.link !== undefined,
        };
      });
  }

  async stat(p: string): Promise<Stat> {
    this.stats.push(p);
    const n = this.resolve(p);
    if (!n) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    return { size: n.size ?? 0, mtimeMs: n.mtimeMs ?? 1000.4, isDirectory: () => !!n.dir, isFile: () => !n.dir };
  }
}

const tree = (): Record<string, Node> => ({
  '/': { dir: true },
  '/v': { dir: true },
  '/v/clip10.mp4': { size: 10, mtimeMs: 5000.6 },
  '/v/clip2.mp4': { size: 2 },
  '/v/Clip3.MKV': { size: 3 },
  '/v/notes.txt': { size: 1 },
  '/v/.hidden.mp4': { size: 1 },
  '/v/sub': { dir: true },
  '/v/Alpha': { dir: true },
  '/v/link.mp4': { link: '/v/clip2.mp4' },
  '/v/dirlink': { link: '/v/sub' },
  '/v/broken.mp4': { link: '/nowhere' },
  '/v/sub/a.mov': { size: 4 },
});

const tick = async (n = 10): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

interface RailRig {
  readonly rail: FolderRail;
  readonly fs: FakeFs;
  readonly posted: RailMessage[];
  readonly probes: string[];
  readonly logs: string[];
  readonly flush: () => void;
  readonly timers: Array<() => void>;
}

const railRig = (over: Partial<FolderRailDeps> = {}, files = tree()): RailRig => {
  const fs = new FakeFs(files);
  const posted: RailMessage[] = [];
  const probes: string[] = [];
  const logs: string[] = [];
  const timers: Array<() => void> = [];
  const probe = async (file: string): Promise<ProbedMeta | null> => {
    probes.push(file);
    return { duration: 12.5, width: 1920, height: 1080, codec: 'h264' };
  };
  const rail = createFolderRail({
    fs,
    path: P,
    post: (m) => posted.push(m),
    probe,
    log: (m) => logs.push(m),
    setTimer: (fn) => {
      timers.push(fn);
      return timers.length;
    },
    clearTimer: () => {},
    ...over,
  });
  return {
    rail,
    fs,
    posted,
    probes,
    logs,
    timers,
    flush: () => {
      for (const fn of timers.splice(0)) fn();
    },
  };
};

const listOf = (m: RailMessage | null | undefined): RailMessage => {
  if (!m) throw new Error('no list');
  return m;
};
const idOf = (m: RailMessage, name: string): string => {
  const e = (m.entries ?? []).find((x) => x.name === name);
  if (!e) throw new Error(`no ${name}`);
  return e.id;
};
const metaPatches = (posted: RailMessage[]) => posted.filter((m) => m.op === 'meta').flatMap((m) => m.patches ?? []);

describe('folder rail constants', () => {
  it('keeps the setting values and the stored key', () => {
    expect(ON_END).toEqual(['off', 'next', 'loop']);
    expect(COLUMNS).toEqual(['duration', 'size', 'modified', 'none']);
    expect(LAYOUTS).toEqual(['dock', 'overlay']);
    expect(WIDTH).toEqual({ min: 176, max: 360, dflt: 218 });
    expect(RAIL_PREFS_KEY).toBe('videoPreviewEnhanced.folderRail');
  });
});

describe('naturalCompare and isPlayable', () => {
  it('orders numbers by value and ties by code unit, never by readdir order', () => {
    expect(['clip10.mp4', 'clip2.mp4', 'Clip1.mp4'].sort(naturalCompare)).toEqual([
      'Clip1.mp4',
      'clip2.mp4',
      'clip10.mp4',
    ]);
    expect(['a.mp4', 'A.mp4'].sort(naturalCompare)).toEqual(['A.mp4', 'a.mp4']);
    expect(['A.mp4', 'a.mp4'].sort(naturalCompare)).toEqual(['A.mp4', 'a.mp4']);
    expect(naturalCompare('x', 'x')).toBe(0);
  });

  it('knows video extensions in any case', () => {
    expect(isPlayable('a.MP4')).toBe(true);
    expect(isPlayable('a.mkv')).toBe(true);
    expect(isPlayable('a.txt')).toBe(false);
  });
});

describe('resolveOnEnd', () => {
  it('takes the most specific scope that sets onEnd', () => {
    expect(resolveOnEnd({ globalValue: 'loop', workspaceValue: 'next' }, undefined)).toBe('next');
    expect(resolveOnEnd({ globalValue: 'loop', workspaceValue: 'next', workspaceFolderValue: 'off' }, undefined)).toBe(
      'off',
    );
    expect(resolveOnEnd({ globalValue: 'loop' }, { workspaceValue: false })).toBe('loop');
  });

  it('falls back to the old loop flag, then to off', () => {
    expect(resolveOnEnd(undefined, { globalValue: true })).toBe('loop');
    expect(resolveOnEnd({ globalValue: 'bogus' }, { workspaceValue: false })).toBe('off');
    expect(resolveOnEnd({ workspaceValue: 'bogus', globalValue: 'next' }, { globalValue: true })).toBe('loop');
    expect(resolveOnEnd(undefined, { globalValue: 'yes' })).toBe('off');
    expect(resolveOnEnd(null, 'x')).toBe('off');
  });
});

describe('sanitizeRailPrefs and sanitizeRailCarry', () => {
  it('clamps and rounds the width and defaults what is missing or wrong', () => {
    expect(sanitizeRailPrefs(undefined)).toEqual({ width: 218, column: 'duration', playable: true });
    expect(sanitizeRailPrefs({ width: 10, column: 'size', playable: false })).toEqual({
      width: 176,
      column: 'size',
      playable: false,
    });
    expect(sanitizeRailPrefs({ width: '999', column: 'bogus', playable: 0 })).toEqual({
      width: 360,
      column: 'duration',
      playable: true,
    });
    expect(sanitizeRailPrefs({ width: 200.6 })).toMatchObject({ width: 201 });
    expect(sanitizeRailPrefs({ width: -5 })).toMatchObject({ width: 218 });
    expect(sanitizeRailPrefs('x')).toEqual({ width: 218, column: 'duration', playable: true });
  });

  it('carries only a true open, a short filter, a known onEnd and a clamped width', () => {
    expect(sanitizeRailCarry(null)).toEqual({ open: false, width: undefined, filter: '', onEnd: undefined });
    expect(sanitizeRailCarry({ open: 'yes', width: 9999, filter: 'f'.repeat(300), onEnd: 'next' })).toEqual({
      open: false,
      width: 360,
      filter: 'f'.repeat(200),
      onEnd: 'next',
    });
    expect(sanitizeRailCarry({ open: true, width: 0, filter: 5, onEnd: 'bogus' })).toEqual({
      open: true,
      width: undefined,
      filter: '',
      onEnd: undefined,
    });
  });
});

describe('planCompareRow', () => {
  it('opens a pair from the player, or nothing for the same video', () => {
    expect(planCompareRow({ compareKeys: null, playerKey: 'a', targetKey: 'b', max: 4 })).toEqual({
      action: 'open',
      keys: ['a', 'b'],
    });
    expect(planCompareRow({ compareKeys: null, playerKey: 'a', targetKey: 'a', max: 4 })).toEqual({
      action: 'none',
      keys: [],
      skipped: 0,
    });
  });

  it('adds what Compare lacks while there is room', () => {
    expect(planCompareRow({ compareKeys: ['x'], playerKey: 'a', targetKey: 'b', max: 4 })).toEqual({
      action: 'add',
      keys: ['a', 'b'],
      skipped: 0,
    });
    expect(planCompareRow({ compareKeys: ['x', 'y', 'z'], playerKey: 'a', targetKey: 'b', max: 4 })).toEqual({
      action: 'add',
      keys: ['a'],
      skipped: 1,
    });
    expect(planCompareRow({ compareKeys: ['a', 'b'], playerKey: 'a', targetKey: 'b', max: 4 })).toEqual({
      action: 'none',
      keys: [],
      skipped: 0,
    });
    expect(planCompareRow({ compareKeys: ['x', 'y'], playerKey: 'a', targetKey: 'a', max: 2 })).toEqual({
      action: 'full',
      keys: [],
      skipped: 1,
    });
  });
});

describe('planFolderCompare', () => {
  it('needs two different videos to open Compare, capped at max', () => {
    expect(planFolderCompare({ videoKeys: ['a', 'a'], compareKeys: null, max: 4 })).toEqual({
      action: 'few',
      keys: [],
      skipped: 0,
    });
    expect(planFolderCompare({ videoKeys: ['a', 'b', 'c'], compareKeys: null, max: 2 })).toEqual({
      action: 'open',
      keys: ['a', 'b'],
      skipped: 1,
    });
  });

  it('adds the folder to an open Compare', () => {
    expect(planFolderCompare({ videoKeys: [], compareKeys: ['x'], max: 4 })).toEqual({
      action: 'few',
      keys: [],
      skipped: 0,
    });
    expect(planFolderCompare({ videoKeys: ['x', 'a', 'b'], compareKeys: ['x'], max: 2 })).toEqual({
      action: 'add',
      keys: ['a'],
      skipped: 1,
    });
    expect(planFolderCompare({ videoKeys: ['x'], compareKeys: ['x'], max: 2 })).toEqual({
      action: 'none',
      keys: [],
      skipped: 0,
    });
    expect(planFolderCompare({ videoKeys: ['a'], compareKeys: ['x', 'y'], max: 2 })).toEqual({
      action: 'full',
      keys: [],
      skipped: 1,
    });
  });
});

describe('createHandoffs', () => {
  const intent = (browse: string | null): HandoffIntent => ({
    rail: { open: true, filter: '' },
    fromAutoNext: false,
    browse,
  });

  it('hands an intent to its column, or to any column when registered without one, once', () => {
    const h = createHandoffs();
    h.register('k', 2, intent('/a'));
    h.register('k', undefined, intent('/any'));
    expect(h.size()).toBe(2);
    expect(h.take('k', 2)?.browse).toBe('/a');
    expect(h.take('k', 2)?.browse).toBe('/any');
    expect(h.take('k', 2)).toBeNull();
    expect(h.take('other', 1)).toBeNull();
  });

  it('drops only the registration its token names', () => {
    const h = createHandoffs();
    const old = h.register('k', 1, intent('/old'));
    const fresh = h.register('k', 1, intent('/new'));
    expect(fresh.id).toBeGreaterThan(old.id);
    h.drop(old);
    expect(h.size()).toBe(1);
    h.drop(fresh);
    expect(h.size()).toBe(0);
  });

  it('forgets intents after their time to live', () => {
    let now = 1000;
    const h = createHandoffs({ now: () => now, ttlMs: 50 });
    h.register('k', 1, intent('/a'));
    now = 1050;
    expect(h.size()).toBe(1);
    now = 1051;
    expect(h.size()).toBe(0);
    expect(h.take('k', 1)).toBeNull();
  });
});

describe('createMetaCache', () => {
  it('keys by authority, file, size and rounded time', () => {
    const c = createMetaCache();
    expect(c.key('wsl', '/a.mp4', 10, 1000.6)).toBe('wsl|/a.mp4|10|1001');
  });

  it('evicts the least recently used entry beyond its size', () => {
    const c = createMetaCache(2);
    c.set('a', { duration: 1 });
    c.set('b', { duration: 2 });
    expect(c.get('a')).toEqual({ duration: 1 });
    c.set('c', { duration: 3 });
    expect(c.size).toBe(2);
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')).toEqual({ duration: 1 });
    c.set('a', { duration: 9 });
    c.set('d', {});
    expect(c.get('c')).toBeUndefined();
    expect(c.get('a')).toEqual({ duration: 9 });
    expect(c.get('d')).toEqual({});
  });
});

describe('playableIn and neighbourOf', () => {
  it('lists visible playable files (links followed) in natural order', async () => {
    const fs = new FakeFs(tree());
    expect(await playableIn(fs, '/v', P)).toEqual(['clip2.mp4', 'Clip3.MKV', 'clip10.mp4', 'link.mp4']);
  });

  it('finds the next and previous video, case-insensitively when it must', async () => {
    const fs = new FakeFs(tree());
    expect(await neighbourOf(fs, '/v/clip2.mp4', 1, P)).toEqual({ index: 0, count: 4, target: '/v/Clip3.MKV' });
    expect(await neighbourOf(fs, '/v/CLIP10.mp4', -1, P)).toEqual({ index: 2, count: 4, target: '/v/Clip3.MKV' });
    expect(await neighbourOf(fs, '/v/link.mp4', 1, P)).toEqual({ index: 3, count: 4, target: null });
    expect(await neighbourOf(fs, '/v/clip2.mp4', 0, P)).toEqual({ index: 0, count: 4, target: null });
    expect(await neighbourOf(fs, '/v/gone.mp4', 1, P)).toEqual({ index: -1, count: 4, target: null });
  });

  it('uses node:path by default', async () => {
    const dir = path.resolve('videos');
    const read: string[] = [];
    const flat: FsLike = {
      readdir: async (d) => {
        read.push(d);
        return ['b.mp4', 'a.mp4'].map((name) => ({
          name,
          isDirectory: () => false,
          isFile: () => true,
          isSymbolicLink: () => false,
        }));
      },
      stat: () => Promise.reject(new Error('not needed')),
    };
    expect(await neighbourOf(flat, path.join(dir, 'a.mp4'), 1)).toEqual({
      index: 0,
      count: 2,
      target: path.join(dir, 'b.mp4'),
    });
    expect(read).toEqual([dir]);
  });
});

describe('createFolderRail', () => {
  it('lists the folder: up, folders, then files, hidden ones left out, with the playing video and its members', async () => {
    const r = railRig({ current: () => '/v/clip2.mp4', members: () => ['/v/clip10.mp4', '/elsewhere.mp4'] });
    const m = listOf(await r.rail.browse('/v'));
    expect(r.posted[0]).toBe(m);
    expect(m).toMatchObject({ type: 'rail', op: 'list', gen: 1, crumb: 'v', root: false, count: 2 });
    expect((m.entries ?? []).map((e) => [e.name, e.kind])).toEqual([
      ['..', 'up'],
      ['Alpha', 'dir'],
      ['dirlink', 'dir'],
      ['sub', 'dir'],
      ['clip2.mp4', 'video'],
      ['Clip3.MKV', 'video'],
      ['clip10.mp4', 'video'],
      ['link.mp4', 'video'],
      ['notes.txt', 'file'],
    ]);
    expect((m.entries ?? []).every((e) => /^1\.\d+$/.test(e.id))).toBe(true);
    expect(m.current).toBe(idOf(m, 'clip2.mp4'));
    expect(m.members).toEqual([idOf(m, 'clip10.mp4')]);
    expect(m.from).toBeUndefined();
    expect(r.rail.dir()).toBe('/v');
    expect(r.rail.gen()).toBe(1);
    expect(r.rail.entry(1, idOf(m, 'sub'))).toEqual({ id: idOf(m, 'sub'), name: 'sub', kind: 'dir', path: '/v/sub' });
    expect(r.rail.entry(2, idOf(m, 'sub'))).toBeNull();
    expect(r.rail.entry(1, 5)).toBeNull();
  });

  it('marks the root, names the crumb by its parent, and points back at the folder it came from', async () => {
    const r = railRig();
    expect(listOf(await r.rail.browse('/'))).toMatchObject({ crumb: '/', root: true });
    await r.rail.browse('/v/sub');
    const up = listOf(await r.rail.browse('/v'));
    expect(up.from).toBe(idOf(up, 'sub'));
    expect(listOf(await r.rail.browse('/v/sub')).crumb).toBe('v / sub');
  });

  it('matches the playing video by case only on a caseless file system', async () => {
    const strict = railRig({ current: () => '/v/CLIP2.mp4' });
    expect(listOf(await strict.rail.browse('/v')).current).toBeUndefined();
    const caseless = railRig({ current: () => '/v/CLIP2.mp4', caseless: true });
    const m = listOf(await caseless.rail.browse('/v'));
    expect(m.current).toBe(idOf(m, 'clip2.mp4'));
  });

  it('answers an unreadable folder with an error list and a log line', async () => {
    const r = railRig();
    const m = listOf(await r.rail.browse('/missing'));
    expect(m).toEqual({
      type: 'rail',
      op: 'list',
      gen: 1,
      crumb: 'missing',
      entries: [],
      error: 'This folder cannot be read',
    });
    expect(r.logs).toEqual(['folder rail: cannot read /missing: ENOENT']);
  });

  it('stats rows and sends sizes and dates in one batched patch', async () => {
    const r = railRig({ statPool: 2 });
    const m = listOf(await r.rail.browse('/v'));
    await tick();
    expect(r.timers).toHaveLength(1);
    r.flush();
    const patches = metaPatches(r.posted);
    expect(patches.find((p) => p.id === idOf(m, 'clip10.mp4'))).toMatchObject({ size: 10, mtime: 5001 });
    expect(patches.find((p) => p.id === idOf(m, 'sub'))).toEqual({ id: idOf(m, 'sub'), mtime: 1000 });
    expect(patches.some((p) => p.id === idOf(m, '..'))).toBe(false);
    expect((m.entries ?? []).some((e) => e.name === 'broken.mp4')).toBe(false);
    expect(r.rail.stats()).toMatchObject({ flushes: 1, statWant: 0, statBusy: 0 });
  });

  it('probes visible videos one at a time and caches what it learns', async () => {
    const cache = createMetaCache();
    const r = railRig({ cache, authority: 'wsl' });
    const m = listOf(await r.rail.browse('/v'));
    await tick();
    expect(r.probes).toEqual([]);
    r.rail.setVisible(1, [idOf(m, 'clip10.mp4'), 'bogus', 7]);
    await tick();
    expect(r.probes).toEqual(['/v/clip10.mp4']);
    r.flush();
    expect(metaPatches(r.posted).find((p) => p.id === idOf(m, 'clip10.mp4') && p.duration)).toMatchObject({
      duration: 12.5,
      width: 1920,
      height: 1080,
      codec: 'h264',
    });
    expect(cache.get(cache.key('wsl', '/v/clip10.mp4', 10, 5000.6))).toEqual({
      duration: 12.5,
      width: 1920,
      height: 1080,
      codec: 'h264',
    });

    const again = railRig({ cache, authority: 'wsl' });
    const m2 = listOf(await again.rail.browse('/v'));
    again.rail.setVisible(1, [idOf(m2, 'clip10.mp4')]);
    await tick();
    expect(again.probes).toEqual([]);
    again.flush();
    expect(metaPatches(again.posted).find((p) => p.id === idOf(m2, 'clip10.mp4'))).toMatchObject({ duration: 12.5 });
  });

  it('remembers a file that cannot be probed as unknown, so hovering does not probe it again', async () => {
    const probes: string[] = [];
    const r = railRig({
      probe: async (f) => {
        probes.push(f);
        throw new Error('bad');
      },
    });
    const m = listOf(await r.rail.browse('/v'));
    await tick();
    const id = idOf(m, 'clip2.mp4');
    r.rail.setHover(1, id);
    await tick();
    r.rail.setHover(1, null);
    r.rail.setHover(1, id);
    await tick();
    expect(probes).toEqual(['/v/clip2.mp4']);
  });

  it('keeps only positive numbers and a short codec from a probe', async () => {
    const r = railRig({ probe: async () => ({ duration: -1, width: 10, height: 0, codec: 'x'.repeat(50) }) });
    const m = listOf(await r.rail.browse('/v'));
    await tick();
    r.rail.setHover(1, idOf(m, 'clip2.mp4'));
    await tick();
    r.flush();
    const got = metaPatches(r.posted).filter((p) => p.id === idOf(m, 'clip2.mp4'));
    expect(Object.assign({}, ...got)).toEqual({
      id: idOf(m, 'clip2.mp4'),
      size: 2,
      mtime: 1000,
      codec: 'x'.repeat(40),
    });
  });

  it('drops answers for a folder it has left', async () => {
    const r = railRig();
    const fs = r.fs;
    let open!: () => void;
    fs.gate = new Promise((resolve) => {
      open = resolve;
    });
    const first = r.rail.browse('/v');
    fs.gate = null;
    const second = r.rail.browse('/v/sub');
    open();
    expect(await first).toBeNull();
    expect(listOf(await second).gen).toBe(2);
    expect(r.posted.filter((m) => m.op === 'list')).toHaveLength(1);
  });

  it('suspends on cancel and lists again on resume when the listing was cut short', async () => {
    const r = railRig();
    let open!: () => void;
    r.fs.gate = new Promise((resolve) => {
      open = resolve;
    });
    const cut = r.rail.browse('/v');
    r.rail.cancel();
    r.fs.gate = null;
    open();
    expect(await cut).toBeNull();
    expect(r.rail.stats()).toMatchObject({ suspended: true, relist: true });
    const again = listOf(await r.rail.resume());
    expect(again).toMatchObject({ op: 'list', gen: 2, crumb: 'v' });
  });

  it('republishes known metadata on resume without statting again', async () => {
    const r = railRig();
    const m = listOf(await r.rail.browse('/v'));
    await tick();
    r.rail.cancel();
    const before = r.fs.stats.length;
    r.posted.length = 0;
    expect(r.rail.resume()).toBeNull();
    expect(r.posted).toHaveLength(1);
    expect(r.posted[0]).toMatchObject({ op: 'meta', gen: 1 });
    expect((r.posted[0]?.patches ?? []).find((p) => p.id === idOf(m, 'clip10.mp4'))).toMatchObject({
      size: 10,
      mtime: 5001,
    });
    await tick();
    expect(r.fs.stats).toHaveLength(before);
  });

  it('stats again on resume the rows whose answers a cancel dropped, never the up row', async () => {
    const r = railRig({ statPool: 1 });
    await r.rail.browse('/v');
    r.rail.cancel();
    await tick();
    expect(metaPatches(r.posted)).toEqual([]);
    const before = r.fs.stats.length;
    expect(r.rail.resume()).toBeNull();
    await tick();
    expect(r.fs.stats.length).toBeGreaterThan(before);
    expect(r.fs.stats).not.toContain('/');
    r.flush();
    expect(metaPatches(r.posted).length).toBeGreaterThan(0);
  });

  it('seeds metadata the player already knows, now and for the next listing', async () => {
    const r = railRig();
    const m = listOf(await r.rail.browse('/v'));
    r.rail.seed('/v/clip2.mp4', { duration: 3, width: 640, height: 360, codec: 'vp9' });
    r.rail.seed('/v/clip2.mp4', { bogus: 1 });
    r.flush();
    expect(metaPatches(r.posted).find((p) => p.id === idOf(m, 'clip2.mp4'))).toMatchObject({
      duration: 3,
      codec: 'vp9',
    });
    const n = listOf(await r.rail.browse('/v'));
    await tick();
    r.rail.setVisible(2, [idOf(n, 'clip2.mp4')]);
    await tick();
    expect(r.probes).not.toContain('/v/clip2.mp4');
  });

  it('refreshes the Compare members of the current listing', async () => {
    let members = ['/v/clip2.mp4'];
    const r = railRig({ members: () => members });
    r.rail.refreshMembers();
    expect(r.posted).toEqual([]);
    const m = listOf(await r.rail.browse('/v'));
    members = ['/v/clip2.mp4', '/v/link.mp4'];
    r.rail.refreshMembers();
    expect(r.posted.at(-1)).toEqual({
      type: 'rail',
      op: 'members',
      gen: 1,
      ids: [idOf(m, 'clip2.mp4'), idOf(m, 'link.mp4')],
      count: 2,
    });
  });

  it('does nothing after dispose', async () => {
    const r = railRig();
    await r.rail.browse('/v');
    r.rail.dispose();
    expect(await r.rail.browse('/v')).toBeNull();
    expect(r.rail.resume()).toBeNull();
    expect(r.rail.entry(1, '1.1')).toBeNull();
  });

  it('flushes through its own timer when none is given', async () => {
    const posted: RailMessage[] = [];
    const rail = createFolderRail({ fs: new FakeFs(tree()), path: P, post: (m) => posted.push(m), flushMs: 0 });
    await rail.browse('/v');
    await tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(posted.some((m) => m.op === 'meta')).toBe(true);
    rail.dispose();
  });

  it('cancels its own pending flush on dispose', async () => {
    const posted: RailMessage[] = [];
    const rail = createFolderRail({ fs: new FakeFs(tree()), path: P, post: (m) => posted.push(m), flushMs: 20 });
    await rail.browse('/v');
    await tick();
    rail.dispose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(posted.map((m) => m.op)).toEqual(['list']);
  });
});

describe('routeRailMessage', () => {
  interface Seen {
    open: boolean[];
    browse: string[];
    prefs: RailPrefs[];
    seeds: unknown[];
    calls: string[];
  }

  const route = async (raw: unknown, stored: unknown = { width: 300, column: 'size', playable: false }) => {
    const r = railRig();
    const seen: Seen = { open: [], browse: [], prefs: [], seeds: [], calls: [] };
    const host: RailRouteHost = {
      ctl: r.rail,
      startDir: () => '/v',
      setOpen: (o) => {
        seen.open.push(o);
      },
      setBrowse: (d) => {
        seen.browse.push(d);
      },
      prefs: {
        get: () => stored,
        set: (v) => {
          seen.prefs.push(v);
          return 'saved';
        },
      },
      seed: (m) => {
        seen.seeds.push(m);
      },
      onVideo: (e: Entry) => {
        seen.calls.push(`video ${e.path}`);
        return 'played';
      },
      onCompareVideo: (e: Entry) => {
        seen.calls.push(`compare ${e.path}`);
        return 'compared';
      },
      onCompareFolder: (e: Entry) => {
        seen.calls.push(`folder ${e.path}`);
        return 'folder';
      },
    };
    const list = listOf((await routeRailMessage(host, { op: 'open' })) as RailMessage | null);
    const msg = typeof raw === 'function' ? (raw as (l: RailMessage) => unknown)(list) : raw;
    return { result: await routeRailMessage(host, msg), seen, list, r };
  };

  it('opens on the start folder and closes by suspending', async () => {
    const { seen, list, r } = await route({ op: 'close' });
    expect(list).toMatchObject({ op: 'list', crumb: 'v' });
    expect(seen.open).toEqual([true, false]);
    expect(r.rail.stats().suspended).toBe(true);
  });

  it('merges pref changes over the stored ones and saves them sanitized', async () => {
    const { result, seen } = await route({ op: 'prefs', width: 100 });
    expect(result).toBe('saved');
    expect(seen.prefs).toEqual([{ width: 176, column: 'size', playable: false }]);
    const other = await route({ op: 'prefs', column: 'modified', playable: true }, null);
    expect(other.seen.prefs).toEqual([{ width: 218, column: 'modified', playable: true }]);
  });

  it('passes the page self-description to seed', async () => {
    const msg = { op: 'self', duration: 4 };
    const { seen } = await route(msg);
    expect(seen.seeds).toEqual([msg]);
  });

  it('browses into folders and up, and opens or compares videos and folders', async () => {
    const browse = await route((l: RailMessage) => ({ op: 'browse', gen: l.gen, id: idOf(l, 'sub') }));
    expect(browse.seen.browse).toEqual(['/v/sub']);
    expect(browse.result).toMatchObject({ op: 'list', crumb: 'v / sub' });
    const up = await route((l: RailMessage) => ({ op: 'browse', gen: l.gen, id: idOf(l, '..') }));
    expect(up.seen.browse).toEqual(['/']);
    const video = await route((l: RailMessage) => ({ op: 'activate', gen: l.gen, id: idOf(l, 'clip2.mp4') }));
    expect([video.result, video.seen.calls]).toEqual(['played', ['video /v/clip2.mp4']]);
    const compare = await route((l: RailMessage) => ({ op: 'compare', gen: l.gen, id: idOf(l, 'clip2.mp4') }));
    expect([compare.result, compare.seen.calls]).toEqual(['compared', ['compare /v/clip2.mp4']]);
    const folder = await route((l: RailMessage) => ({ op: 'compareFolder', gen: l.gen, id: idOf(l, 'sub') }));
    expect([folder.result, folder.seen.calls]).toEqual(['folder', ['folder /v/sub']]);
  });

  it('ignores mismatched kinds, stale generations, unknown ops and junk', async () => {
    for (const make of [
      (l: RailMessage) => ({ op: 'browse', gen: l.gen, id: idOf(l, 'clip2.mp4') }),
      (l: RailMessage) => ({ op: 'activate', gen: l.gen, id: idOf(l, 'sub') }),
      (l: RailMessage) => ({ op: 'compareFolder', gen: l.gen, id: idOf(l, 'clip2.mp4') }),
      (l: RailMessage) => ({ op: 'activate', gen: Number(l.gen) + 1, id: idOf(l, 'clip2.mp4') }),
      (l: RailMessage) => ({ op: 'bogus', gen: l.gen, id: idOf(l, 'clip2.mp4') }),
      () => null,
      () => 'open',
    ]) {
      const { result, seen } = await route(make);
      expect(result).toBeUndefined();
      expect(seen.calls).toEqual([]);
      expect(seen.browse).toEqual([]);
    }
  });

  it('forwards visible rows and hover to the controller', async () => {
    const { r, list } = await route({ op: 'noop' });
    await tick();
    await routeRailMessage(
      {
        ctl: r.rail,
        startDir: () => '/v',
        setOpen: () => {},
        setBrowse: () => {},
        prefs: { get: () => null, set: () => undefined },
      },
      { op: 'hover', gen: list.gen, id: idOf(list, 'clip10.mp4') },
    );
    await tick();
    expect(r.probes).toEqual(['/v/clip10.mp4']);
    await routeRailMessage(
      {
        ctl: r.rail,
        startDir: () => '/v',
        setOpen: () => {},
        setBrowse: () => {},
        prefs: { get: () => null, set: () => undefined },
      },
      { op: 'visible', gen: list.gen, ids: [idOf(list, 'link.mp4')] },
    );
    await tick();
    expect(r.probes).toEqual(['/v/clip10.mp4', '/v/link.mp4']);
  });
});
