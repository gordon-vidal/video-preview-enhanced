import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_TILES,
  RECENT_MAX,
  TILE_KEYS,
  VIDEO_EXT,
  collectFolderVideos,
  compareTargets,
  droppedVideos,
  fileOfKey,
  folderVideos,
  getPickHook,
  pickRows,
  planAddToCompare,
  pushRecent,
  setPickHook,
} from '../../src/ts/comparepick';
import type { CollectFolderOptions, PickHook } from '../../src/ts/comparepick';
import { TILE_KEYS as WIRE_TILE_KEYS } from '../../media/wire/tileKeys';

describe('fileOfKey', () => {
  it('maps tile keys and scan keys to file indexes', () => {
    expect(fileOfKey('A')).toBe(0);
    expect(fileOfKey('P')).toBe(15);
    expect(fileOfKey('sA')).toBe(0);
    expect(fileOfKey('sB')).toBe(1);
    expect(MAX_TILES).toBe(16);
    expect(TILE_KEYS).toBe('ABCDEFGHIJKLMNOP');
    expect(TILE_KEYS, 'the host mirrors the wire tile letters').toBe(WIRE_TILE_KEYS);
  });

  it('answers -1 for anything malformed, never file A', () => {
    for (const k of ['', 'AB', 'sC', 'SA', 'a', 'Q', 'sAB', 'xA', undefined, null, 0, {}, ['A']])
      expect(fileOfKey(k), String(k)).toBe(-1);
  });
});

describe('pick hook', () => {
  afterEach(() => setPickHook(null));

  it('stores a function and clears on anything else', () => {
    expect(getPickHook()).toBeNull();
    const hook: PickHook = async (items) => items[0];
    setPickHook(hook);
    expect(getPickHook()).toBe(hook);
    setPickHook(null);
    expect(getPickHook()).toBeNull();
    setPickHook(hook);
    setPickHook('not a function' as unknown as PickHook);
    expect(getPickHook()).toBeNull();
  });
});

describe('pushRecent', () => {
  it('puts the newest first and removes its older entry', () => {
    expect(pushRecent(['a', 'b', 'c'], 'b')).toEqual(['b', 'a', 'c']);
    expect(pushRecent([], 'a')).toEqual(['a']);
    expect(pushRecent(undefined, 'a')).toEqual(['a']);
    expect(pushRecent(null, 'a')).toEqual(['a']);
  });

  it('caps the list at RECENT_MAX and leaves its input alone', () => {
    const list = Array.from({ length: 25 }, (_, i) => `u${i}`);
    const out = pushRecent(list, 'new');
    expect(out).toHaveLength(RECENT_MAX);
    expect(out[0]).toBe('new');
    expect(list).toHaveLength(25);
  });
});

describe('pickRows', () => {
  const tail = [
    { kind: 'sep', label: '' },
    { kind: 'explorer', label: 'Click videos in the Explorer…' },
    { kind: 'browse', label: 'Browse…' },
  ];

  it('with nothing to offer shows the explorer and browse rows only', () => {
    expect(pickRows({ current: 'file:///a.mp4', folder: [], workspace: [] })).toEqual(tail);
  });

  it('lists the folder first, the rest of the workspace after, without the current file or non-videos', () => {
    const rows = pickRows({
      current: 'file:///d/cur.mp4',
      folder: ['file:///d/b.mp4', 'file:///d/a.mkv', 'file:///d/cur.mp4', 'file:///d/notes.txt'],
      workspace: ['file:///d/a.mkv', 'file:///w/z.mov', 'file:///w/y.webm'],
    });
    expect(rows).toEqual([
      { kind: 'sep', label: 'Same folder' },
      { kind: 'file', label: 'a.mkv', uri: 'file:///d/a.mkv' },
      { kind: 'file', label: 'b.mp4', uri: 'file:///d/b.mp4' },
      { kind: 'sep', label: 'Workspace' },
      { kind: 'file', label: 'y.webm', uri: 'file:///w/y.webm' },
      { kind: 'file', label: 'z.mov', uri: 'file:///w/z.mov' },
      ...tail,
    ]);
  });

  it('ranks recent files first within the folder and within the workspace', () => {
    const d = 'file:///v/';
    const rows = pickRows({
      current: `${d}a.mp4`,
      folder: [`${d}a.mp4`, `${d}clip10.mkv`, `${d}clip2.mkv`, `${d}notes.txt`, `${d}z.webm`],
      workspace: [`${d}clip2.mkv`, 'file:///w/b.mov', 'file:///w/a.mov', 'file:///w/readme.md'],
      recent: ['file:///w/b.mov', `${d}z.webm`],
    });
    expect(rows.map((r) => r.label)).toEqual([
      'Same folder',
      'z.webm',
      'clip2.mkv',
      'clip10.mkv',
      'Workspace',
      'b.mov',
      'a.mov',
      '',
      'Click videos in the Explorer…',
      'Browse…',
    ]);
  });

  it('ranks recent files first, then orders numerically', () => {
    const rows = pickRows({
      current: '',
      folder: ['file:///d/clip10.mp4', 'file:///d/clip9.mp4', 'file:///d/clip2.mp4'],
      workspace: [],
      recent: ['file:///d/clip10.mp4', 'file:///d/clip2.mp4'],
    });
    expect(rows.filter((r) => r.kind === 'file').map((r) => r.label)).toEqual(['clip10.mp4', 'clip2.mp4', 'clip9.mp4']);
  });

  it('decodes escaped names, drops duplicates and does not mutate its input', () => {
    const folder = ['file:///d/my%20clip.mp4', 'file:///d/my%20clip.mp4'];
    const rows = pickRows({ current: '', folder, workspace: [] });
    expect(rows.filter((r) => r.kind === 'file')).toEqual([
      { kind: 'file', label: 'my clip.mp4', uri: 'file:///d/my%20clip.mp4' },
    ]);
    expect(folder).toHaveLength(2);
  });

  it('breaks a full tie on the uri', () => {
    const rows = pickRows({ current: '', folder: ['file:///b/x.mp4', 'file:///a/x.mp4'], workspace: [] });
    expect(rows.filter((r) => r.kind === 'file').map((r) => r.uri)).toEqual(['file:///a/x.mp4', 'file:///b/x.mp4']);
  });
});

describe('VIDEO_EXT', () => {
  it('matches video extensions at the end, case-insensitively', () => {
    for (const n of ['a.mp4', 'a.MKV', 'a.webm', 'a.mpg', 'a.mpeg', 'a.m2ts', 'a.y4m'])
      expect(VIDEO_EXT.test(n), n).toBe(true);
    for (const n of ['a.txt', 'a.mp4.txt', 'mp4', 'a.mp3', 'a.srt']) expect(VIDEO_EXT.test(n), n).toBe(false);
  });
});

describe('droppedVideos', () => {
  it('reads one uri per line, skipping comments, blanks and non-videos', () => {
    expect(droppedVideos(['# c\nfile:///a.mp4\n\r\n  file:///b.mkv\nfile:///c.txt\r\nfile:///d.mov?x=1#t'])).toEqual([
      'file:///a.mp4',
      'file:///b.mkv',
      'file:///d.mov?x=1#t',
    ]);
  });

  it('matches the extension in any case', () => {
    expect(droppedVideos(['file:///v/a.mp4\r\nfile:///v/readme.md\r\n# comment\r\nfile:///v/b.MKV'])).toEqual([
      'file:///v/a.mp4',
      'file:///v/b.MKV',
    ]);
  });

  it('reads a JSON array of uris and survives bad JSON and other JSON shapes', () => {
    expect(droppedVideos(['["file:///a.mp4", 3, null, "file:///b.txt", " file:///c.webm"]'])).toEqual([
      'file:///a.mp4',
      'file:///c.webm',
    ]);
    expect(droppedVideos(['[not json'])).toEqual([]);
    expect(droppedVideos(['[{"a":1}]'])).toEqual([]);
  });

  it('merges several values, removes duplicates and ignores non-strings', () => {
    expect(droppedVideos(['file:///a.mp4', 5, null, ['x'], 'file:///a.mp4\nfile:///b.mp4'])).toEqual([
      'file:///a.mp4',
      'file:///b.mp4',
    ]);
    expect(droppedVideos(undefined)).toEqual([]);
    expect(droppedVideos(null)).toEqual([]);
    expect(droppedVideos([])).toEqual([]);
  });
});

describe('folderVideos', () => {
  it('keeps videos, removes duplicates and sorts numerically', () => {
    expect(folderVideos(['b10.mp4', 'a.txt', 'b9.mp4', 'B9.mp4', 'b10.mp4', 'c.MKV'])).toEqual([
      'B9.mp4',
      'b9.mp4',
      'b10.mp4',
      'c.MKV',
    ]);
    expect(folderVideos(['clip10.mkv', 'notes.txt', 'Clip2.MKV', 'a.mp4', 'a.mp4', 'sub'])).toEqual([
      'a.mp4',
      'Clip2.MKV',
      'clip10.mkv',
    ]);
    expect(folderVideos([])).toEqual([]);
  });
});

describe('collectFolderVideos', () => {
  interface Dir {
    [name: string]: Dir | null;
  }
  const DIR = 2;
  const LINK = 64;

  /** Paths are '/'-joined strings; a null leaf is a file; `links` maps a symlink path to the path it points at. */
  const harness = (
    tree: Dir,
    links: Readonly<Record<string, string>> = {},
    failDir: ReadonlySet<string> = new Set(),
  ): {
    collect: (opts?: CollectFolderOptions<string>) => Promise<string[]>;
    reads: string[];
    logs: string[];
  } => {
    const reads: string[] = [];
    const logs: string[] = [];
    const resolve = (path: string): Dir | null | undefined => {
      let node: Dir | null | undefined = tree;
      let walked = '';
      for (const part of path.split('/').filter(Boolean)) {
        walked += `/${part}`;
        const target = links[walked];
        if (target !== undefined) return resolve(target);
        if (node === null || node === undefined) return undefined;
        node = node[part];
      }
      return node;
    };
    const readDirectory = async (dir: string): Promise<[string, number][]> => {
      reads.push(dir);
      if (failDir.has(dir)) throw new Error('EACCES');
      const node = resolve(dir);
      if (!node) throw new Error('ENOENT');
      return Object.entries(node).map(([name, child]): [string, number] =>
        `${dir}/${name}` in links ? [name, LINK] : [name, child ? DIR : 1],
      );
    };
    const stat = async (uri: string): Promise<{ type: number }> => {
      const node = resolve(uri);
      if (node === undefined) throw new Error('ENOENT');
      return { type: node ? DIR : 1 };
    };
    const realPath = async (uri: string): Promise<string> => links[uri] ?? uri;
    return {
      collect: (opts = {}) =>
        collectFolderVideos<string>('/r', readDirectory, (d, n) => `${d}/${n}`, {
          stat,
          realPath,
          log: (m) => logs.push(m),
          ...opts,
        }),
      reads,
      logs,
    };
  };

  it('walks breadth first, a folder files before its children, names sorted numerically', async () => {
    const h = harness({
      r: {
        'b10.mp4': null,
        'b9.mp4': null,
        'notes.txt': null,
        z: { 'deep.mkv': null, y: { 'deeper.mp4': null } },
        a: { 'in.webm': null },
      },
    });
    expect(await h.collect()).toEqual([
      '/r/b9.mp4',
      '/r/b10.mp4',
      '/r/a/in.webm',
      '/r/z/deep.mkv',
      '/r/z/y/deeper.mp4',
    ]);
  });

  it('follows a symlink that points at a folder and ignores one that points at a file', async () => {
    const h = harness(
      { r: { real: { 'in.mp4': null }, 'file.txt': null, linkdir: {}, linkfile: null }, other: { 'x.mkv': null } },
      { '/r/linkdir': '/other', '/r/linkfile': '/r/file.txt' },
    );
    expect(await h.collect()).toEqual(['/r/linkdir/x.mkv', '/r/real/in.mp4']);
  });

  it('visits each canonical folder once, so a symlink loop ends', async () => {
    const h = harness({ r: { 'a.mp4': null, sub: { 'b.mp4': null, back: {} } } }, { '/r/sub/back': '/r' });
    expect(await h.collect()).toEqual(['/r/a.mp4', '/r/sub/b.mp4']);
    expect(h.reads).toEqual(['/r', '/r/sub']);
  });

  it('stops at maxDepth and at maxDirs', async () => {
    const tree: Dir = { r: { 'a.mp4': null, l1: { 'b.mp4': null, l2: { 'c.mp4': null, l3: { 'd.mp4': null } } } } };
    expect(await harness(tree).collect({ maxDepth: 1 })).toEqual(['/r/a.mp4', '/r/l1/b.mp4']);
    expect(await harness(tree).collect({ maxDepth: 0 })).toEqual(['/r/a.mp4']);
    expect(await harness(tree).collect({ maxDirs: 2 })).toEqual(['/r/a.mp4', '/r/l1/b.mp4']);
  });

  const join = (p: string, name: string): string => `${p}/${name}`;
  const reader =
    (dirs: Record<string, [string, number][]>) =>
    async (p: string): Promise<[string, number][]> =>
      dirs[p] ?? [];

  it('walks sibling folders in natural order, lists a symlinked video and follows a symlinked folder', async () => {
    const tree = reader({
      '/rec': [
        ['intro.mp4', 1],
        ['cam10', 2],
        ['cam2', 2],
        ['cam1', 2],
        ['link-loop', 2 | 64],
        ['unreadable', 2],
      ],
      '/rec/cam1': [
        ['video.mp4', 1],
        ['sub', 2],
      ],
      '/rec/cam1/sub': [['deep.mkv', 1]],
      '/rec/cam2': [
        ['video.mp4', 1 | 64],
        ['notes.txt', 1],
      ],
      '/rec/cam10': [['video.mp4', 1]],
      '/rec/link-loop': [['bad.mp4', 1]],
    });
    const readDir = async (p: string): Promise<[string, number][]> => {
      if (p === '/rec/unreadable') throw new Error('EACCES');
      return tree(p);
    };
    const top = ['/rec/intro.mp4', '/rec/cam1/video.mp4', '/rec/cam2/video.mp4', '/rec/cam10/video.mp4'];
    expect(await collectFolderVideos('/rec', readDir, join)).toEqual([
      ...top,
      '/rec/link-loop/bad.mp4',
      '/rec/cam1/sub/deep.mkv',
    ]);
    expect(await collectFolderVideos('/rec', readDir, join, { maxDepth: 1 })).toEqual([
      ...top,
      '/rec/link-loop/bad.mp4',
    ]);
    expect(await collectFolderVideos('/rec', readDir, join, { maxDirs: 2 })).toEqual(top.slice(0, 2));
  });

  it('follows bare symlink and unknown entries only when stat says folder', async () => {
    const readDir = reader({
      '/r': [
        ['lnk', 2 | 64],
        ['mnt', 64],
        ['unk', 0],
        ['f', 0],
        ['a.mp4', 1],
      ],
      '/r/lnk': [['x.mp4', 1]],
      '/r/mnt': [['y.mkv', 1]],
      '/r/unk': [['z.mov', 1]],
    });
    const stat = async (p: string): Promise<{ type: number }> => ({ type: p === '/r/f' ? 1 : 2 });
    expect(await collectFolderVideos('/r', readDir, join, { stat })).toEqual([
      '/r/a.mp4',
      '/r/lnk/x.mp4',
      '/r/mnt/y.mkv',
      '/r/unk/z.mov',
    ]);
    expect(await collectFolderVideos('/r', readDir, join)).toEqual(['/r/a.mp4', '/r/lnk/x.mp4']);
  });

  it('ends a symlink loop by maxDepth without a real path, listing no uri twice', async () => {
    const readDir = reader({
      '/c': [
        ['loop', 2 | 64],
        ['a', 2],
        ['top.mp4', 1],
      ],
      '/c/a': [
        ['b', 2 | 64],
        ['in.mp4', 1],
      ],
    });
    const seen = await collectFolderVideos('/c', readDir, join, { maxDepth: 3 });
    expect(seen).toContain('/c/a/in.mp4');
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('reaches a sibling video before a deep empty subtree uses up maxDirs', async () => {
    const readDir = async (p: string): Promise<[string, number][]> => {
      if (p === '/d')
        return [
          ['aaa', 2],
          ['zzz', 2],
        ];
      if (p === '/d/zzz') return [['v.mp4', 1]];
      return p.split('/').length < 14
        ? [
            ['n', 2],
            ['m', 2],
          ]
        : [];
    };
    expect(await collectFolderVideos('/d', readDir, join, { maxDirs: 50 })).toEqual(['/d/zzz/v.mp4']);
  });

  it('logs and skips a folder it cannot read', async () => {
    const h = harness({ r: { 'a.mp4': null, bad: { 'x.mp4': null }, ok: { 'y.mp4': null } } }, {}, new Set(['/r/bad']));
    expect(await h.collect()).toEqual(['/r/a.mp4', '/r/ok/y.mp4']);
    expect(h.logs).toEqual(['readDirectory /r/bad: EACCES']);
  });

  it('falls back to the uri key when the real path fails, and logs it', async () => {
    const logs: string[] = [];
    const out = await collectFolderVideos(
      '/r',
      async () => [['a.mp4', 1]],
      (d, n) => `${d}/${n}`,
      {
        realPath: async () => {
          throw new Error('ELOOP');
        },
        log: (m) => logs.push(m),
      },
    );
    expect(out).toEqual(['/r/a.mp4']);
    expect(logs).toEqual(['realpath /r: ELOOP']);
  });

  it('logs a stat failure and goes on, and needs no stat when none is given', async () => {
    const logs: string[] = [];
    const entries: [string, number][] = [
      ['maybe', 64],
      ['a.mp4', 1],
    ];
    const join = (d: string, n: string): string => `${d}/${n}`;
    expect(
      await collectFolderVideos('/r', async () => entries, join, {
        stat: async () => {
          throw new Error('EPERM');
        },
        log: (m) => logs.push(m),
      }),
    ).toEqual(['/r/a.mp4']);
    expect(logs).toEqual(['stat /r/maybe: EPERM']);
    expect(await collectFolderVideos('/r', async () => entries, join)).toEqual(['/r/a.mp4']);
  });

  it('stats only unknown-type and symlinked non-video entries', async () => {
    const statted: string[] = [];
    const entries: [string, number][] = [
      ['u', 0],
      ['notes.txt', 1],
      ['v.mp4', 0],
      ['sub', 64],
    ];
    const out = await collectFolderVideos(
      '/r',
      async (d) => (d === '/r' ? entries : []),
      (d, n) => `${d}/${n}`,
      {
        stat: async (u) => {
          statted.push(u);
          return { type: u.endsWith('sub') ? DIR : 1 };
        },
      },
    );
    expect(out).toEqual(['/r/v.mp4']);
    expect(statted).toEqual(['/r/u', '/r/sub']);
  });

  it('collapses a uri reached twice by its key, and honours a custom directory bit', async () => {
    const out = await collectFolderVideos(
      '/r',
      async (d) =>
        d === '/r'
          ? [
              ['A.mp4', 1],
              ['a.mp4', 1],
              ['s', 8],
            ]
          : [['A.mp4', 1]],
      (d, n) => `${d}/${n}`,
      { key: (u) => (u.split('/').pop() ?? '').toLowerCase(), dir: 8 },
    );
    expect(out).toEqual(['/r/A.mp4']);
  });
});

describe('compareTargets', () => {
  const tab = (u: string | undefined, isSelected = true): { isSelected: boolean; input?: { uri?: string } } => ({
    isSelected,
    input: u === undefined ? undefined : { uri: u },
  });
  const isVideo = (u: string): boolean => u.toLowerCase().endsWith('.mp4');

  it('uses an explicit second list as is', () => {
    expect(compareTargets('a.mp4', ['b.mp4', 'c.mp4'], [], isVideo)).toEqual(['b.mp4', 'c.mp4']);
  });

  it('takes every selected video tab of the group the clicked one is in', () => {
    const groups = [
      { tabs: [tab('x.mp4'), tab('y.mp4')] },
      { tabs: [tab('a.mp4'), tab('b.mp4'), tab('c.mp4', false), tab('d.txt')] },
    ];
    expect(compareTargets('b.mp4', undefined, groups, isVideo)).toEqual(['a.mp4', 'b.mp4']);
  });

  it('falls back to the clicked file for a single selection, an unselected click or no groups', () => {
    expect(compareTargets('a.mp4', null, [{ tabs: [tab('a.mp4')] }], isVideo)).toEqual(['a.mp4']);
    expect(compareTargets('c.mp4', null, [{ tabs: [tab('a.mp4'), tab('b.mp4')] }], isVideo)).toEqual(['c.mp4']);
    expect(compareTargets('a.mp4', [], null, isVideo)).toEqual(['a.mp4']);
    expect(
      compareTargets('a.mp4', undefined, [{}, { tabs: [tab(undefined), tab('a.mp4'), tab('b.mp4')] }], isVideo),
    ).toEqual(['a.mp4', 'b.mp4']);
  });

  it('falls back to a clicked tab that is in the group but outside the selection', () => {
    const groups = [{ tabs: [tab('a.mp4'), tab('b.mp4'), tab('x.mp4', false)] }];
    expect(compareTargets('x.mp4', undefined, groups, isVideo)).toEqual(['x.mp4']);
  });

  it('compares through the key function', () => {
    const groups = [{ tabs: [tab('A.MP4'), tab('b.mp4')] }];
    expect(compareTargets('a.mp4', undefined, groups, isVideo, (u) => u.toLowerCase())).toEqual(['A.MP4', 'b.mp4']);
  });
});

describe('planAddToCompare', () => {
  const key = (u: string): string => u.toLowerCase();

  it('appends the new files to an open compare, skipping the ones it holds', () => {
    const compare = { uris: ['a', 'B'] };
    expect(planAddToCompare({ videos: ['b', 'c', 'C', 'd'], compare, max: 16, key })).toEqual({
      target: compare,
      append: true,
      files: ['c', 'd'],
      skipped: 0,
    });
  });

  it('starts from the player file when there is no compare', () => {
    const player = { uri: 'a' };
    expect(planAddToCompare({ videos: ['a', 'b'], player, max: 16, key })).toEqual({
      target: player,
      append: false,
      files: ['b'],
      skipped: 0,
    });
  });

  it('prefers the compare over the player', () => {
    const compare = { uris: ['x'] };
    expect(planAddToCompare({ videos: ['b'], compare, player: { uri: 'a' }, max: 16, key }).target).toBe(compare);
  });

  it('plans from nothing when neither is open', () => {
    expect(planAddToCompare({ videos: ['a', 'b'], max: 16, key })).toEqual({
      target: undefined,
      append: false,
      files: ['a', 'b'],
      skipped: 0,
    });
  });

  it('counts a video held by two tiles twice against the space', () => {
    expect(planAddToCompare({ videos: ['c'], compare: { uris: ['a', 'a', 'b'] }, max: 3, key }).files).toEqual([]);
  });

  it('counts what does not fit as skipped, never below zero', () => {
    expect(planAddToCompare({ videos: ['c', 'd', 'e'], compare: { uris: ['a', 'b'] }, max: 3, key })).toMatchObject({
      files: ['c'],
      skipped: 2,
    });
    expect(planAddToCompare({ videos: ['c', 'd'], compare: { uris: ['a', 'b', 'x'] }, max: 2, key })).toMatchObject({
      files: [],
      skipped: 2,
    });
  });
});
