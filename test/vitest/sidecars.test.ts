import { describe, expect, it } from 'vitest';
import { MAX_BYTES, MAX_TOTAL, SUB_EXT, findSidecars, matchSidecars, tagsOf } from '../../src/ts/sidecars';
import type { SidecarUri, SidecarVscode } from '../../src/ts/sidecars';

const FILE = 1;
const DIRECTORY = 2;

describe('tagsOf', () => {
  it('reads language and flags', () => {
    expect(tagsOf([])).toEqual({ lang: '', flags: [] });
    expect(tagsOf(['eng', 'forced'])).toEqual({ lang: 'eng', flags: ['forced'] });
    expect(tagsOf(['SDH', 'CC', 'FORCED'])).toEqual({ lang: '', flags: ['sdh', 'cc', 'forced'] });
  });

  it('drops an index prefix and maps a language name', () => {
    expect(tagsOf(['2_English'])).toEqual({ lang: 'en', flags: [] });
    expect(tagsOf(['12 German'])).toEqual({ lang: 'de', flags: [] });
    expect(tagsOf(['07-Brazilian'])).toEqual({ lang: 'pt-BR', flags: [] });
  });

  it('turns an underscore region into a dash and keeps the first language', () => {
    expect(tagsOf(['pt_BR'])).toEqual({ lang: 'pt-BR', flags: [] });
    expect(tagsOf(['en', 'de'])).toEqual({ lang: 'en', flags: [] });
    expect(tagsOf(['en', 'forced', 'de'])).toEqual({ lang: 'en', flags: ['forced'] });
  });

  it('ignores words that are no language and empty parts', () => {
    expect(tagsOf(['extended'])).toEqual({ lang: '', flags: [] });
    expect(tagsOf(['', '3_', '___'])).toEqual({ lang: '', flags: [] });
    expect(tagsOf(['x', 'abcd'])).toEqual({ lang: '', flags: [] });
  });

  it('never reads an Object.prototype name as a language', () => {
    for (const word of ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf']) {
      expect(tagsOf([word]), word).toEqual({ lang: '', flags: [] });
    }
  });
});

describe('SUB_EXT', () => {
  it('matches the four subtitle extensions at the end, case-insensitively', () => {
    for (const n of ['a.srt', 'a.VTT', 'a.Ass', 'a.ssa']) expect(SUB_EXT.test(n), n).toBe(true);
    for (const n of ['a.txt', 'a.srt.bak', 'asrt', 'a.sub']) expect(SUB_EXT.test(n), n).toBe(false);
  });
});

describe('matchSidecars', () => {
  const rels = (list: readonly { rel: string }[]): string[] => list.map((x) => x.rel);

  it('matches same-name and name.suffix files beside the video only', () => {
    const r = matchSidecars('Movie.mkv', [
      { name: 'movie.srt' },
      { name: 'Movie.en.srt' },
      { name: 'Movie.part2.srt' },
      { name: 'Other.srt' },
      { name: 'Movie.txt' },
      { name: 'Movie.forced.VTT' },
      { name: 'MOVIE.ASS' },
      { name: 'Moviesrt' },
    ]);
    expect(rels(r).slice(0, 2).sort()).toEqual(['MOVIE.ASS', 'movie.srt']);
    expect(r).toHaveLength(5);
    expect(r[0]).toMatchObject({ exact: true, auto: true, lang: '', flags: [] });
    expect(r.find((x) => x.name === 'Movie.en.srt')).toMatchObject({ auto: true, lang: 'en', exact: false });
    expect(r.find((x) => x.name === 'Movie.forced.VTT')).toMatchObject({ auto: true, flags: ['forced'] });
    expect(r.find((x) => x.name === 'Movie.part2.srt')?.auto).toBe(false);
    expect(r.find((x) => x.name === 'Other.srt')).toBeUndefined();
  });

  it('orders same folder, then Subs, then the per-video folder in numeric order', () => {
    const r = matchSidecars('Movie.mkv', [
      { name: '2_English.srt', dir: 'Subs/Movie' },
      { name: '10_French.srt', dir: 'Subs/Movie' },
      { name: '3_German.srt', dir: 'Subs/Movie' },
      { name: 'Movie.en.srt', dir: 'Subs' },
      { name: 'Unrelated.srt', dir: 'Subs' },
      { name: 'Movie.srt' },
    ]);
    expect(rels(r)).toEqual([
      'Movie.srt',
      'Subs/Movie.en.srt',
      'Subs/Movie/2_English.srt',
      'Subs/Movie/3_German.srt',
      'Subs/Movie/10_French.srt',
    ]);
    expect(r.map((x) => x.exact)).toEqual([true, false, false, false, false]);
    expect(r.slice(2).map((x) => x.lang)).toEqual(['en', 'de', 'fr']);
  });

  it('is exact only for a same-name file in the video folder', () => {
    const r = matchSidecars('Movie.mkv', [{ name: 'Movie.srt', dir: 'Subs' }]);
    expect(r).toEqual([{ name: 'Movie.srt', rel: 'Subs/Movie.srt', lang: '', flags: [], exact: false, auto: true }]);
  });

  it('handles videos without an extension and dotted names', () => {
    expect(rels(matchSidecars('clip', [{ name: 'clip.srt' }, { name: 'clip.de.srt' }]))).toEqual([
      'clip.srt',
      'clip.de.srt',
    ]);
    expect(rels(matchSidecars('a.b.mp4', [{ name: 'a.b.srt' }, { name: 'a.srt' }]))).toEqual(['a.b.srt']);
  });

  it('matches a dotted video name with a language suffix', () => {
    expect(rels(matchSidecars('a.b.c.mp4', [{ name: 'a.b.c.fr.srt' }]))).toEqual(['a.b.c.fr.srt']);
  });

  it('offers a per-video folder file automatically only when its name tells a language or flag', () => {
    const r = matchSidecars('m.mp4', [
      { name: 'forced.srt', dir: 'Subs/m' },
      { name: 'whatever.srt', dir: 'Subs/m' },
    ]);
    expect(r.find((x) => x.name === 'forced.srt')?.auto).toBe(true);
    expect(r.find((x) => x.name === 'whatever.srt')?.auto).toBe(false);
  });

  it('sorts ties numerically and ignores case', () => {
    const r = matchSidecars('m.mkv', [
      { name: 'm.10.srt' },
      { name: 'm.9.srt' },
      { name: 'm.B.srt' },
      { name: 'm.a.srt' },
    ]);
    expect(rels(r)).toEqual(['m.9.srt', 'm.10.srt', 'm.a.srt', 'm.B.srt']);
  });

  it('returns nothing for no entries', () => {
    expect(matchSidecars('m.mkv', [])).toEqual([]);
  });
});

interface Tree {
  [name: string]: Tree | string | number;
}
type Found = Awaited<ReturnType<typeof findSidecars>>;

/** An in-memory vscode: a number leaf is a file of that many zero bytes, a string leaf is its text, an object is a folder. */
const fakeVscode = (root: Tree, failRead: ReadonlySet<string> = new Set()): SidecarVscode => {
  const uri = (path: string): SidecarUri => ({ path, toString: () => `mem://${path}` });
  const lookup = (path: string): Tree | string | number | undefined => {
    let node: Tree | string | number | undefined = root;
    for (const part of path.split('/').filter(Boolean)) {
      if (typeof node !== 'object') return undefined;
      node = node[part];
    }
    return node;
  };
  return {
    FileType: { Directory: DIRECTORY },
    Uri: {
      joinPath: (base, ...parts) => {
        const segs = base.path.split('/');
        for (const p of parts) {
          if (p === '..') segs.pop();
          else segs.push(p);
        }
        return uri(segs.join('/'));
      },
    },
    workspace: {
      fs: {
        readDirectory: async (u) => {
          const node = lookup(u.path);
          if (typeof node !== 'object') throw new Error('ENOENT');
          return Object.entries(node).map(
            ([name, child]) => [name, typeof child === 'object' ? DIRECTORY : FILE] as const,
          );
        },
        stat: async (u) => {
          const node = lookup(u.path);
          if (node === undefined || typeof node === 'object') throw new Error('ENOENT');
          return { size: typeof node === 'number' ? node : node.length };
        },
        readFile: async (u) => {
          if (failRead.has(u.path)) throw new Error('EACCES');
          const node = lookup(u.path);
          if (typeof node === 'number') return new Uint8Array(node);
          if (typeof node !== 'string') throw new Error('ENOENT');
          return new TextEncoder().encode(node);
        },
      },
    },
  };
};

const find = async (root: Tree, failRead?: ReadonlySet<string>): Promise<{ files: Found; logs: string[] }> => {
  const logs: string[] = [];
  const files = await findSidecars(
    fakeVscode(root, failRead),
    { path: '/v/Movie.mkv', toString: () => 'mem:///v/Movie.mkv' },
    (m) => logs.push(m),
  );
  return { files, logs };
};

describe('findSidecars', () => {
  it('reads same-folder, Subs and Subs/<video> sidecars with their tags and bytes', async () => {
    const { files, logs } = await find({
      v: {
        'Movie.mkv': 1000,
        'Movie.srt': 'one',
        'Movie.de.srt': 'zwei',
        Subs: {
          'Movie.en.srt': 'three',
          'Unrelated.srt': 'x',
          Movie: { '2_English.srt': 'four', 'readme.txt': 'no' },
          Other: { '1_French.srt': 'no' },
        },
        subtitles: { 'Movie.fr.vtt': 'five' },
        Extras: { 'Movie.srt': 'not searched' },
      },
    });
    expect(files.map((f) => f.name)).toEqual([
      'Movie.srt',
      'Movie.de.srt',
      'Subs/Movie.en.srt',
      'Subs/Movie/2_English.srt',
      'subtitles/Movie.fr.vtt',
    ]);
    expect(files[0]).toMatchObject({ id: 'mem:///v/Movie.srt', exact: true, auto: true, lang: '', flags: [] });
    expect(new TextDecoder().decode(files[0]?.data)).toBe('one');
    expect(files[1]).toMatchObject({ lang: 'de', exact: false });
    expect(files[3]).toMatchObject({ lang: 'en', exact: false });
    expect(logs).toEqual([]);
  });

  it('matches the per-video folder case-insensitively', async () => {
    const { files } = await find({ v: { 'Movie.mkv': 1, SUBS: { movie: { '1_German.srt': 'g' } } } });
    expect(files.map((f) => [f.name, f.lang])).toEqual([['SUBS/movie/1_German.srt', 'de']]);
  });

  it('returns nothing when the folder cannot be listed', async () => {
    expect((await find({})).files).toEqual([]);
  });

  it('skips a file over the per-file cap and logs it', async () => {
    const { files, logs } = await find({ v: { 'Movie.srt': MAX_BYTES + 1, 'Movie.en.srt': 'ok' } });
    expect(files.map((f) => f.name)).toEqual(['Movie.en.srt']);
    expect(logs).toEqual([`subtitles: Movie.srt skipped (${MAX_BYTES + 1} bytes)`]);
  });

  it('accepts a file of exactly the per-file cap', async () => {
    expect((await find({ v: { 'Movie.srt': MAX_BYTES } })).files).toHaveLength(1);
  });

  it('skips what would pass the total cap but keeps smaller later files', async () => {
    const big = 15 * 1024 * 1024;
    const { files, logs } = await find({
      v: { 'Movie.srt': big, 'Movie.a.srt': big, 'Movie.b.srt': big, 'Movie.c.srt': 100 },
    });
    expect(files.map((f) => f.name)).toEqual(['Movie.srt', 'Movie.a.srt', 'Movie.c.srt']);
    expect(logs).toEqual([`subtitles: Movie.b.srt skipped (over ${MAX_TOTAL} bytes of subtitles)`]);
  });

  it('logs an unreadable file and carries on', async () => {
    const { files, logs } = await find({ v: { 'Movie.srt': 'a', 'Movie.en.srt': 'b' } }, new Set(['/v/Movie.srt']));
    expect(files.map((f) => f.name)).toEqual(['Movie.en.srt']);
    expect(logs).toEqual(['subtitles: cannot read Movie.srt: EACCES']);
  });

  it('reads at most 40 candidates', async () => {
    const folder: Tree = { 'Movie.mkv': 1 };
    for (let i = 0; i < 60; i++) folder[`Movie.${String(i).padStart(2, '0')}.srt`] = 'x';
    expect((await find({ v: folder })).files).toHaveLength(40);
  });

  it('returns each file as a Uint8Array of its own bytes', async () => {
    const { files } = await find({ v: { 'Movie.srt': 'abc' } });
    expect(files[0]?.data).toBeInstanceOf(Uint8Array);
    expect(files[0]?.data.byteLength).toBe(3);
  });
});
