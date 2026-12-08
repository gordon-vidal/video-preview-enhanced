import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as localff from '../../src/ts/localff';
import type { RunTool, ToolResult } from '../../src/ts/setup';

const exe = process.platform === 'win32' ? '.exe' : '';
const FFMPEG = `ffmpeg${exe}`;
const FFPROBE = `ffprobe${exe}`;
const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-localff-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const tools = (dir: string, names: readonly string[] = [FFMPEG, FFPROBE]): string => {
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) fs.writeFileSync(path.join(dir, n), '');
  return dir;
};

interface Call {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
}

const OK_FFMPEG: ToolResult = { code: 0, stdout: 'ffmpeg version 8.1-full_build Copyright (c) 2000-2026\nbuilt with gcc\n', stderr: '' };
const OK_FFPROBE: ToolResult = { code: 0, stdout: 'ffprobe version 8.1-full_build\r\n', stderr: '' };

/** A fake `ffmpeg.run`: tar calls go to `onTar`, ffmpeg/ffprobe `-version` calls answer from `answers`. */
const fakeRun = (answers: { ffmpeg?: ToolResult; ffprobe?: ToolResult; onTar?: (args: readonly string[]) => ToolResult } = {}): { run: RunTool; calls: Call[] } => {
  const calls: Call[] = [];
  const run: RunTool = async (cmd, args, timeoutMs) => {
    calls.push({ cmd, args, timeoutMs });
    if (args[0] === '-xf') return answers.onTar ? answers.onTar(args) : { code: 0, stdout: '', stderr: '' };
    const base = path.basename(cmd).toLowerCase();
    if (base.startsWith('ffprobe')) return answers.ffprobe ?? OK_FFPROBE;
    return answers.ffmpeg ?? OK_FFMPEG;
  };
  return { run, calls };
};

describe('ARCHIVE_RE', () => {
  it.each(['a.zip', 'a.7z', 'a.tar.xz', 'a.TXZ', 'a.tar.gz', 'a.tgz', 'a.tar'])('treats %s as an archive', (name) => {
    expect(localff.ARCHIVE_RE.test(name)).toBe(true);
  });

  it.each(['ffmpeg.exe', 'ffmpeg', 'a.gz', 'a.xz', 'a.rar', 'zip'])('does not treat %s as an archive', (name) => {
    expect(localff.ARCHIVE_RE.test(name)).toBe(false);
  });
});

describe('findIn', () => {
  it('finds the tools in the folder itself, then in bin/', () => {
    const top = tools(tmp());
    expect(localff.findIn(top)).toEqual({ ffmpeg: path.join(top, FFMPEG), ffprobe: path.join(top, FFPROBE) });
    const root = tmp();
    const bin = tools(path.join(root, 'bin'));
    expect(localff.findIn(root)).toEqual({ ffmpeg: path.join(bin, FFMPEG), ffprobe: path.join(bin, FFPROBE) });
  });

  it('needs ffprobe next to ffmpeg', () => {
    const root = tmp();
    tools(path.join(root, 'only-ffmpeg'), [FFMPEG]);
    tools(path.join(root, 'only-ffprobe'), [FFPROBE]);
    expect(localff.findIn(root)).toBeNull();
  });

  it('searches breadth-first, so the shallowest pair wins', () => {
    const root = tmp();
    tools(path.join(root, 'a', 'deep', 'bin'));
    const shallow = tools(path.join(root, 'b', 'bin'));
    expect(localff.findIn(root)?.ffmpeg).toBe(path.join(shallow, FFMPEG));
  });

  it('looks four folders deep and no further', () => {
    const four = tmp();
    const found = tools(path.join(four, '1', '2', '3', '4'));
    expect(localff.findIn(four)?.ffprobe).toBe(path.join(found, FFPROBE));
    const five = tmp();
    tools(path.join(five, '1', '2', '3', '4', '5'));
    expect(localff.findIn(five)).toBeNull();
  });

  it('returns null for a folder that does not exist', () => {
    expect(localff.findIn(path.join(tmp(), 'missing'))).toBeNull();
  });
});

describe('unpack', () => {
  it('unpacks into a new folder under ffmpeg-local with tar', async () => {
    const storage = tmp();
    const { run, calls } = fakeRun();
    const dir = await localff.unpack(path.join(storage, 'ff.zip'), storage, run);
    expect(path.dirname(dir)).toBe(path.join(storage, 'ffmpeg-local'));
    expect(path.basename(dir)).toMatch(/^[0-9a-f]{8}-[0-9a-z]+$/);
    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(['-xf', path.join(storage, 'ff.zip'), '-C', dir]);
    expect(calls[0]?.timeoutMs).toBe(600000);
    expect(path.basename(calls[0]?.cmd ?? '').toLowerCase()).toBe(process.platform === 'win32' ? 'tar.exe' : 'tar');
  });

  it('removes its folder and says why when tar fails', async () => {
    const storage = tmp();
    const { run } = fakeRun({ onTar: () => ({ code: 1, stderr: '  tar: bad archive \n' }) });
    await expect(localff.unpack(path.join(storage, 'ff.zip'), storage, run)).rejects.toThrow('could not unpack ff.zip: tar: bad archive');
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-local'))).toEqual([]);
  });

  it('falls back to the exit code and hints at unpacking a 7z by hand', async () => {
    const storage = tmp();
    const { run } = fakeRun({ onTar: () => ({ code: 2 }) });
    await expect(localff.unpack(path.join(storage, 'ff.7z'), storage, run))
      .rejects.toThrow('could not unpack ff.7z: exit 2 (unpack it yourself and choose the folder)');
  });
});

describe('resolveLocal', () => {
  it('fails for a path that does not exist', async () => {
    const missing = path.join(tmp(), 'nope');
    await expect(localff.resolveLocal(missing, { run: fakeRun().run })).rejects.toThrow(`${missing} does not exist`);
  });

  it('resolves a folder and checks both tools run', async () => {
    const root = tmp();
    const bin = tools(path.join(root, 'bin'));
    const { run, calls } = fakeRun();
    const got = await localff.resolveLocal(root, { run });
    expect(got).toEqual({
      ffmpeg: path.join(bin, FFMPEG), ffprobe: path.join(bin, FFPROBE),
      version: 'ffmpeg version 8.1-full_build Copyright (c) 2000-2026', unpackedTo: null,
    });
    expect(calls.map((c) => [c.cmd, c.args, c.timeoutMs])).toEqual([
      [path.join(bin, FFMPEG), ['-hide_banner', '-version'], 15000],
      [path.join(bin, FFPROBE), ['-hide_banner', '-version'], 15000],
    ]);
  });

  it('fails for a folder without the tools', async () => {
    const root = tmp();
    await expect(localff.resolveLocal(root, { run: fakeRun().run }))
      .rejects.toThrow(`no ${FFMPEG} with ${FFPROBE} next to it in ${root} (looked in bin/ and below)`);
  });

  it('takes either binary and finds the other next to it', async () => {
    const dir = tools(tmp());
    const { run } = fakeRun();
    expect(await localff.resolveLocal(path.join(dir, FFMPEG), { run })).toMatchObject({ ffmpeg: path.join(dir, FFMPEG), ffprobe: path.join(dir, FFPROBE) });
    expect(await localff.resolveLocal(path.join(dir, FFPROBE), { run })).toMatchObject({ ffmpeg: path.join(dir, FFMPEG), ffprobe: path.join(dir, FFPROBE) });
  });

  it('treats any other file as ffmpeg and needs ffprobe beside it', async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'my-ffmpeg-build'), '');
    await expect(localff.resolveLocal(path.join(dir, 'my-ffmpeg-build'), { run: fakeRun().run }))
      .rejects.toThrow(`${FFPROBE} is missing next to my-ffmpeg-build (both come in every ffmpeg build)`);
    fs.writeFileSync(path.join(dir, FFPROBE), '');
    expect((await localff.resolveLocal(path.join(dir, 'my-ffmpeg-build'), { run: fakeRun().run })).ffprobe).toBe(path.join(dir, FFPROBE));
  });

  it('needs a storage folder to unpack an archive', async () => {
    const archive = path.join(tmp(), 'ff.zip');
    fs.writeFileSync(archive, '');
    await expect(localff.resolveLocal(archive, { run: fakeRun().run })).rejects.toThrow('no folder to unpack into');
  });

  it('unpacks an archive and finds the tools inside', async () => {
    const work = tmp();
    const archive = path.join(work, 'ffmpeg-8.1.tar.xz');
    fs.writeFileSync(archive, '');
    const { run } = fakeRun({ onTar: (args) => { tools(path.join(String(args[3]), 'ffmpeg-8.1', 'bin')); return { code: 0 }; } });
    const got = await localff.resolveLocal(archive, { run, storageDir: work });
    expect(got.unpackedTo).not.toBeNull();
    expect(path.dirname(got.unpackedTo ?? '')).toBe(path.join(work, 'ffmpeg-local'));
    expect(got.ffmpeg).toBe(path.join(got.unpackedTo ?? '', 'ffmpeg-8.1', 'bin', FFMPEG));
  });

  it('removes an unpacked archive without the tools', async () => {
    const work = tmp();
    const archive = path.join(work, 'junk.zip');
    fs.writeFileSync(archive, '');
    await expect(localff.resolveLocal(archive, { run: fakeRun().run, storageDir: work }))
      .rejects.toThrow(`junk.zip holds no ${FFMPEG} with ${FFPROBE}`);
    expect(fs.readdirSync(path.join(work, 'ffmpeg-local'))).toEqual([]);
  });

  it('removes an unpacked archive whose ffmpeg does not run', async () => {
    const work = tmp();
    const archive = path.join(work, 'ff.zip');
    fs.writeFileSync(archive, '');
    const { run } = fakeRun({
      onTar: (args) => { tools(String(args[3])); return { code: 0 }; },
      ffmpeg: { code: 1, stdout: '', stderr: '\n  wrong architecture\nmore\n' },
    });
    await expect(localff.resolveLocal(archive, { run, storageDir: work })).rejects.toThrow(/does not run as ffmpeg: wrong architecture$/);
    expect(fs.readdirSync(path.join(work, 'ffmpeg-local'))).toEqual([]);
  });

  it('explains a tool that is not ffmpeg by its output or exit code', async () => {
    const dir = tools(tmp());
    const ffmpeg = path.join(dir, FFMPEG);
    await expect(localff.resolveLocal(dir, { run: fakeRun({ ffmpeg: { code: 0, stdout: 'avconv version 12', stderr: '' } }).run }))
      .rejects.toThrow(`${ffmpeg} does not run as ffmpeg: avconv version 12`);
    await expect(localff.resolveLocal(dir, { run: fakeRun({ ffmpeg: { code: null } }).run }))
      .rejects.toThrow(`${ffmpeg} does not run as ffmpeg: exit null`);
  });

  it('checks that ffprobe runs too', async () => {
    const dir = tools(tmp());
    await expect(localff.resolveLocal(dir, { run: fakeRun({ ffprobe: { code: 0, stdout: 'ffmpeg version 8.1' } }).run }))
      .rejects.toThrow(`${path.join(dir, FFPROBE)} does not run as ffprobe`);
    await expect(localff.resolveLocal(dir, { run: fakeRun({ ffprobe: { code: 3, stdout: OK_FFPROBE.stdout } }).run }))
      .rejects.toThrow('does not run as ffprobe');
  });
});

describe('the CommonJS module (src/localff.js)', () => {
  it('keeps every export and lets host tests stub them', () => {
    const cjs = createRequire(import.meta.url)('../../src/localff.js') as Record<string, unknown>;
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(localff).sort());
    for (const key of Object.keys(cjs)) {
      const live = cjs[key];
      const stub = Symbol(key);
      cjs[key] = stub;
      expect(cjs[key], key).toBe(stub);
      cjs[key] = live;
      expect(cjs[key], key).toBe(live);
    }
  });
});
