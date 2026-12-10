import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as archive from '../../src/ts/ffmpeg/archive';
import type { RunTar, TarResult } from '../../src/ts/ffmpeg/archive';
import { ustar } from './ustar';
import type { TarEntry } from './ustar';

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-archive-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

interface Call {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly signal: AbortSignal | undefined;
}

/** A listed member: a plain name, or a symlink ('l') or hard link ('h'). */
type Listed = string | { readonly name: string; readonly type: 'l' | 'h' };

const verboseLine = (e: Listed): string =>
  typeof e === 'string'
    ? `${e.endsWith('/') ? 'd' : '-'}rwxr-xr-x  0 0      0           2 Jan  1  2026 ${e}`
    : `${e.type}rwxrwxrwx  0 0      0           0 Jan  1  2026 ${e.name} ${e.type === 'l' ? '-> somewhere' : 'link to somewhere'}`;

/** A fake tar: `-tf` and `-tvf` print `listing`, `-xf` runs `onExtract` with the target folder. */
const fakeTar = (
  listing: readonly Listed[],
  onExtract: (dir: string) => TarResult | void = () => {},
): { run: RunTar; calls: Call[] } => {
  const calls: Call[] = [];
  const run: RunTar = async (cmd, args, _timeoutMs, signal) => {
    calls.push({ cmd, args, signal });
    if (args[0] === '-tf')
      return {
        code: 0,
        stdout: `${listing.map((e) => (typeof e === 'string' ? e : e.name)).join('\r\n')}\n`,
        stderr: '',
      };
    if (args[0] === '-tvf') return { code: 0, stdout: `${listing.map(verboseLine).join('\r\n')}\n`, stderr: '' };
    return onExtract(String(args[3])) ?? { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
};

const write = (dir: string, rel: string, text = rel): void => {
  const p = path.join(dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
};

/** A folder link that needs no privileges on Windows (a junction); a plain symlink elsewhere. */
const linkDir = (target: string, at: string): void => fs.symlinkSync(target, at, 'junction');

describe('systemTar', () => {
  it('uses the system bsdtar on Windows and tar on PATH elsewhere', () => {
    expect(archive.systemTar('win32', 'D:\\Win')).toBe('D:\\Win\\System32\\tar.exe');
    expect(archive.systemTar('win32', undefined)).toBe('C:\\Windows\\System32\\tar.exe');
    expect(archive.systemTar('linux', 'D:\\Win')).toBe('tar');
    expect(archive.systemTar('darwin')).toBe('tar');
  });
});

describe('safePath', () => {
  it.each(['ffmpeg', 'ffmpeg-x/bin/ffmpeg', 'a/..b/ffmpeg', 'a/b../ffmpeg', './ffmpeg', 'dir/', 'ff[1].txt', 'a*b'])(
    'accepts %s',
    (name) => {
      expect(archive.safePath(name)).toBe(true);
    },
  );

  it.each([
    [''],
    [null],
    [undefined],
    ['/etc/passwd'],
    ['C:ffmpeg'],
    ['c:/ffmpeg'],
    ['../ffmpeg'],
    ['a/../../ffmpeg'],
    ['a/..'],
    ['..'],
    ['a\\..\\..\\ffmpeg'],
    ['ff\0mpeg'],
    ['ff\nmpeg'],
    ['a'.repeat(4097)],
  ])('rejects %j', (name) => {
    expect(archive.safePath(name)).toBe(false);
  });
});

describe('safeMember', () => {
  it.each(['ffmpeg', 'ffmpeg-x/bin/ffmpeg', 'a/..b/ffmpeg', 'a/b../ffmpeg', './ffmpeg'])('accepts %s', (name) => {
    expect(archive.safeMember(name)).toBe(true);
  });

  it.each([
    [''],
    [null],
    [undefined],
    ['/usr/bin/ffmpeg'],
    ['C:ffmpeg'],
    ['c:/ffmpeg'],
    ['../ffmpeg'],
    ['a/../../ffmpeg'],
    ['a/..'],
    ['a\\ffmpeg'],
    ['ff*'],
    ['ff?'],
    ['ff[1]'],
    ['ff]'],
    ['ff\0mpeg'],
    ['ff\nmpeg'],
    ['ff\x1fmpeg'],
    ['a'.repeat(1025)],
  ])('rejects %j', (name) => {
    expect(archive.safeMember(name)).toBe(false);
  });

  it('accepts a 1024-character name', () => {
    expect(archive.safeMember('a'.repeat(1024))).toBe(true);
  });
});

describe('pickMember', () => {
  it('takes the shallowest, then shortest, match and skips folders', () => {
    const names = ['x/deep/bin/ffmpeg', 'ffmpeg/', 'longer-name/ffmpeg', 'b/ffmpeg', 'x/ffprobe'];
    expect(archive.pickMember(names, 'ffmpeg')).toBe('b/ffmpeg');
    expect(archive.pickMember(names, 'ffprobe')).toBe('x/ffprobe');
    expect(archive.pickMember(names, 'ffplay')).toBeNull();
    expect(archive.pickMember(['a/ffmpeg.exe', 'a/ffmpeg-x'], 'ffmpeg')).toBeNull();
  });
});

describe('extractArchive', () => {
  it('lists, then unpacks the whole archive without taking owners from it', async () => {
    const dir = tmp();
    const abort = new AbortController();
    const { run, calls } = fakeTar(['b/', 'b/bin/ffmpeg'], (d) => {
      write(d, 'b/bin/ffmpeg');
    });
    await archive.extractArchive('/x/b.zip', dir, { run, tar: 'mytar', signal: abort.signal });
    expect(calls.map((c) => [c.cmd, c.args])).toEqual([
      ['mytar', ['-tf', '/x/b.zip']],
      ['mytar', ['-tvf', '/x/b.zip']],
      ['mytar', ['-xf', '/x/b.zip', '-C', dir, '--no-same-owner']],
    ]);
    expect(calls.every((c) => c.signal === abort.signal)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'b', 'bin', 'ffmpeg'), 'utf8')).toBe('b/bin/ffmpeg');
  });

  it.each([
    ['a parent folder', '../evil'],
    ['a parent folder further down', 'b/../../evil'],
    ['an absolute path', '/etc/cron.d/evil'],
    ['a drive path', 'C:/Windows/evil.exe'],
    ['a drive-relative path', 'C:evil.exe'],
    ['backslash separators', 'b\\..\\..\\evil'],
  ])('refuses %s before anything is unpacked', async (_what, member) => {
    const { run, calls } = fakeTar(['b/bin/ffmpeg', member]);
    await expect(archive.extractArchive('b.tar', tmp(), { run, tar: 't' })).rejects.toThrow(
      `unsafe path in the archive: ${JSON.stringify(member)}`,
    );
    expect(calls).toHaveLength(1);
  });

  it.each([
    ['beneath it', [{ name: 'escape', type: 'l' }, 'escape/pwned'], 'escape/pwned', 'escape'],
    ['listed before it', ['b/escape/x/pwned', { name: 'b/escape/', type: 'l' }], 'b/escape/x/pwned', 'b/escape/'],
    ['in another case', [{ name: 'Escape', type: 'l' }, 'escape/pwned'], 'escape/pwned', 'Escape'],
    [
      'with a trailing dot Windows drops',
      [{ name: 'escape', type: 'l' }, 'escape. /pwned'],
      'escape. /pwned',
      'escape',
    ],
    ['spelled with ./', [{ name: './escape', type: 'l' }, 'escape//pwned'], 'escape//pwned', './escape'],
  ] satisfies [string, Listed[], string, string][])(
    'refuses a member that goes through a symlink member (%s) before anything is unpacked',
    async (_what, listing, member, link) => {
      const { run, calls } = fakeTar(listing);
      await expect(archive.extractArchive('b.tar', tmp(), { run, tar: 't' })).rejects.toThrow(
        `${JSON.stringify(member)} in the archive goes through the link ${JSON.stringify(link)}`,
      );
      expect(calls.map((c) => c.args[0])).toEqual(['-tf', '-tvf']);
    },
  );

  it('refuses hard links before anything is unpacked', async () => {
    const { run, calls } = fakeTar(['b/bin/ffmpeg', { name: 'b/bin/ffprobe', type: 'h' }]);
    await expect(archive.extractArchive('b.tar', tmp(), { run, tar: 't' })).rejects.toThrow(
      'hard link in the archive: "b/bin/ffprobe"',
    );
    expect(calls).toHaveLength(2);
  });

  it('refuses an archive whose two listings disagree', async () => {
    const run: RunTar = async (_cmd, args) => ({
      code: 0,
      stdout: args[0] === '-tf' ? 'a\nb\n' : '-rw-r--r-- 0 0 0 1 Jan 1 2026 a\n',
    });
    await expect(archive.extractArchive('b.tar', tmp(), { run, tar: 't' })).rejects.toThrow(
      'could not list the archive consistently',
    );
  });

  it('refuses a link that resolves outside the folder', async () => {
    const outside = tmp();
    const dir = tmp();
    const { run } = fakeTar(['b/', { name: 'b/escape', type: 'l' }], (d) => {
      write(d, 'b/bin/ffmpeg');
      linkDir(outside, path.join(d, 'b', 'escape'));
    });
    await expect(archive.extractArchive('b.tar', dir, { run, tar: 't' })).rejects.toThrow(
      'b/escape in the archive links outside the folder',
    );
  });

  it('refuses a dangling link that points outside the folder', async () => {
    const dir = tmp();
    const gone = path.join(tmp(), 'not-there-yet');
    const { run } = fakeTar([{ name: 'escape', type: 'l' }], (d) => {
      linkDir(gone, path.join(d, 'escape'));
    });
    await expect(archive.extractArchive('b.tar', dir, { run, tar: 't' })).rejects.toThrow(
      'escape in the archive links outside the folder',
    );
  });

  it('accepts a link that stays inside the folder', async () => {
    const dir = tmp();
    const { run } = fakeTar(['b/bin/ffmpeg', { name: 'current', type: 'l' }], (d) => {
      write(d, 'b/bin/ffmpeg');
      linkDir(path.join(d, 'b'), path.join(d, 'current'));
    });
    await archive.extractArchive('b.tar', dir, { run, tar: 't' });
    expect(fs.existsSync(path.join(dir, 'current', 'bin', 'ffmpeg'))).toBe(true);
  });

  it('accepts a link into a folder whose name starts with two dots', async () => {
    const dir = tmp();
    const { run } = fakeTar(['..data/ffmpeg', { name: 'current', type: 'l' }], (d) => {
      write(d, '..data/ffmpeg');
      linkDir(path.join(d, '..data'), path.join(d, 'current'));
    });
    await archive.extractArchive('b.tar', dir, { run, tar: 't' });
    expect(fs.existsSync(path.join(dir, 'current', 'ffmpeg'))).toBe(true);
  });

  it('says when the archive cannot be read or unpacked', async () => {
    const unreadable: RunTar = async () => ({ code: 2, stderr: 'tar: xz: Cannot exec\n' });
    await expect(archive.extractArchive('/x/b.tar.xz', tmp(), { run: unreadable, tar: 't' })).rejects.toThrow(
      'could not read b.tar.xz: tar: xz: Cannot exec (is xz installed on this host?)',
    );
    await expect(
      archive.extractArchive('/x/b.zip', tmp(), {
        run: fakeTar(['a'], () => ({ code: 1, stderr: ' disk full ' })).run,
        tar: 't',
      }),
    ).rejects.toThrow('could not unpack b.zip: disk full');
    await expect(
      archive.extractArchive('/x/b.zip', tmp(), { run: fakeTar(['a'], () => ({ code: null })).run, tar: 't' }),
    ).rejects.toThrow('could not unpack b.zip: exit null');
  });
});

describe('extractArchive with the system tar', () => {
  const pack = (entries: readonly TarEntry[]): { file: string; dir: string; outside: string } => {
    const work = tmp();
    const file = path.join(work, 'evil.tar');
    fs.writeFileSync(file, ustar(entries));
    const dir = path.join(work, 'into');
    fs.mkdirSync(dir);
    const outside = path.join(work, 'outside');
    fs.mkdirSync(outside);
    return { file, dir, outside };
  };

  it('unpacks a plain archive', async () => {
    const { file, dir } = pack([
      { name: 'b/', type: '5' },
      { name: 'b/bin/ffmpeg', data: 'ff' },
    ]);
    await archive.extractArchive(file, dir);
    expect(fs.readFileSync(path.join(dir, 'b', 'bin', 'ffmpeg'), 'utf8')).toBe('ff');
  });

  it('refuses an archive with a hard link and writes nothing', async () => {
    const { file, dir } = pack([
      { name: 'b/ffmpeg', data: 'ff' },
      { name: 'b/ffprobe', type: '1', link: 'b/ffmpeg' },
    ]);
    await expect(archive.extractArchive(file, dir)).rejects.toThrow('hard link in the archive: "b/ffprobe"');
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refuses a member that climbs out of the folder and writes nothing', async () => {
    const { file, dir, outside } = pack([
      { name: 'b/ffmpeg', data: 'ff' },
      { name: '../outside/pwned', data: 'x' },
    ]);
    await expect(archive.extractArchive(file, dir)).rejects.toThrow('unsafe path in the archive: "../outside/pwned"');
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('refuses a symlink out of the folder and never writes through it', async () => {
    const { file, dir, outside } = pack([
      { name: 'escape', type: '2', link: '../outside' },
      { name: 'escape/pwned', data: 'x' },
    ]);
    await expect(archive.extractArchive(file, dir)).rejects.toThrow(
      '"escape/pwned" in the archive goes through the link "escape"',
    );
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe('extractMembers', () => {
  it('unpacks only the named tools and checks each landed as a plain file inside', async () => {
    const dir = tmp();
    const { run, calls } = fakeTar(['x/', 'x/bin/ffmpeg', 'x/bin/ffprobe', 'x/doc/a.html'], (d) => {
      write(d, 'x/bin/ffmpeg');
      write(d, 'x/bin/ffprobe');
    });
    expect(await archive.extractMembers('b.tar', dir, ['ffmpeg', 'ffprobe'], { run, tar: 't' })).toEqual({
      ffmpeg: path.join(dir, 'x', 'bin', 'ffmpeg'),
      ffprobe: path.join(dir, 'x', 'bin', 'ffprobe'),
    });
    expect(calls[1]?.args).toEqual([
      '-xf',
      'b.tar',
      '-C',
      dir,
      '--no-same-owner',
      '--',
      'x/bin/ffmpeg',
      'x/bin/ffprobe',
    ]);
  });

  it('refuses a picked member with an unsafe path', async () => {
    const { run, calls } = fakeTar(['/abs/ffmpeg']);
    await expect(archive.extractMembers('b.tar', tmp(), ['ffmpeg'], { run, tar: 't' })).rejects.toThrow(
      'unsafe path in the archive: "/abs/ffmpeg"',
    );
    expect(calls).toHaveLength(1);
  });
});

describe('the CommonJS module (src/ffmpeg/archive.js)', () => {
  it('keeps every export', () => {
    const cjs = createRequire(import.meta.url)('../../src/ffmpeg/archive.js') as Record<string, unknown>;
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(archive).sort());
  });
});
