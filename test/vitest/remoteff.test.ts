import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as remoteff from '../../src/ts/remoteff';
import type { RunTool, ToolResult } from '../../src/ts/setup';

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-remoteff-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const serve = async (routes: Record<string, string>): Promise<string> => {
  const server = http.createServer((req, res) => {
    const body = routes[req.url ?? ''];
    if (body === undefined) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
};

interface Call {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly signal: AbortSignal | undefined;
}

interface FakeTar {
  /** What `tar -tf` lists. */
  readonly listing?: readonly string[];
  readonly list?: ToolResult;
  readonly extract?: ToolResult;
  /** Files `tar -xf` writes, relative to the target folder; null for none. */
  readonly writes?: readonly string[] | null;
}

/** A fake tar: `-tf` lists members, `-xf` writes the named members as plain files. */
const fakeTar = ({ listing = ['ffmpeg-x/', 'ffmpeg-x/bin/ffmpeg', 'ffmpeg-x/bin/ffprobe'], list, extract, writes }: FakeTar = {}): { run: RunTool; calls: Call[] } => {
  const calls: Call[] = [];
  const run: RunTool = async (cmd, args, _timeoutMs, signal) => {
    calls.push({ cmd, args, signal });
    if (args[0] === '-tf') return list ?? { code: 0, stdout: `${listing.join('\r\n')}\n`, stderr: '' };
    if (extract) return extract;
    const dir = String(args[3]);
    const members = writes === undefined ? args.slice(args.indexOf('--') + 1) : writes ?? [];
    for (const m of members) {
      const p = path.join(dir, ...m.split('/'));
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, path.posix.basename(m));
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
};

describe('supported', () => {
  it('downloads only for Linux x64 and arm64', () => {
    expect(remoteff.supported('linux', 'x64')).toBe(true);
    expect(remoteff.supported('linux', 'arm64')).toBe(true);
    expect(remoteff.supported('linux', 'ia32')).toBe(false);
    expect(remoteff.supported('linux', 'arm')).toBe(false);
    expect(remoteff.supported('win32', 'x64')).toBe(false);
    expect(remoteff.supported('darwin', 'arm64')).toBe(false);
  });

  it('defaults to this machine', () => {
    expect(remoteff.supported()).toBe(remoteff.supported(process.platform, process.arch));
  });
});

describe('safeMember', () => {
  it.each(['ffmpeg', 'ffmpeg-x/bin/ffmpeg', 'a/..b/ffmpeg', 'a/b../ffmpeg', './ffmpeg'])('accepts %s', (name) => {
    expect(remoteff.safeMember(name)).toBe(true);
  });

  it.each([
    [''], [null], [undefined], ['/usr/bin/ffmpeg'], ['C:ffmpeg'], ['c:/ffmpeg'], ['../ffmpeg'], ['a/../../ffmpeg'], ['a/..'],
    ['a\\ffmpeg'], ['ff*'], ['ff?'], ['ff[1]'], ['ff]'], ['ff\0mpeg'], ['ff\nmpeg'], ['ff\x1fmpeg'], ['a'.repeat(1025)],
  ])('rejects %j', (name) => {
    expect(remoteff.safeMember(name)).toBe(false);
  });

  it('accepts a 1024-character name', () => {
    expect(remoteff.safeMember('a'.repeat(1024))).toBe(true);
  });
});

describe('pickMember', () => {
  it('takes the shallowest, then shortest, match and skips folders', () => {
    const names = ['x/deep/bin/ffmpeg', 'ffmpeg/', 'longer-name/ffmpeg', 'b/ffmpeg', 'x/ffprobe'];
    expect(remoteff.pickMember(names, 'ffmpeg')).toBe('b/ffmpeg');
    expect(remoteff.pickMember(names, 'ffprobe')).toBe('x/ffprobe');
    expect(remoteff.pickMember(names, 'ffplay')).toBeNull();
    expect(remoteff.pickMember(['a/ffmpeg.exe', 'a/ffmpeg-x'], 'ffmpeg')).toBeNull();
  });
});

describe('extractTools', () => {
  it('lists, then unpacks only ffmpeg and ffprobe by exact name', async () => {
    const dir = tmp();
    const abort = new AbortController();
    const { run, calls } = fakeTar();
    const got = await remoteff.extractTools('/tmp/b.tar.xz', dir, abort.signal, { run, tar: 'mytar' });
    expect(got).toEqual({ ffmpeg: path.join(dir, 'ffmpeg-x', 'bin', 'ffmpeg'), ffprobe: path.join(dir, 'ffmpeg-x', 'bin', 'ffprobe') });
    expect(calls.map((c) => [c.cmd, c.args])).toEqual([
      ['mytar', ['-tf', '/tmp/b.tar.xz']],
      ['mytar', ['-xf', '/tmp/b.tar.xz', '-C', dir, '--no-same-owner', '--', 'ffmpeg-x/bin/ffmpeg', 'ffmpeg-x/bin/ffprobe']],
    ]);
    expect(calls.every((c) => c.signal === abort.signal)).toBe(true);
  });

  it('unpacks other names on request', async () => {
    const dir = tmp();
    const { run } = fakeTar({ listing: ['bin/ffplay'] });
    expect(await remoteff.extractTools('a.tar', dir, undefined, { run, tar: 't', names: ['ffplay'] })).toEqual({ ffplay: path.join(dir, 'bin', 'ffplay') });
  });

  it('says when the archive cannot be read, hinting at xz', async () => {
    await expect(remoteff.extractTools('/x/b.tar.xz', tmp(), undefined, { run: fakeTar({ list: { code: 2, stderr: 'tar: xz: Cannot exec\n' } }).run, tar: 't' }))
      .rejects.toThrow('could not read b.tar.xz: tar: xz: Cannot exec (is xz installed on this host?)');
    await expect(remoteff.extractTools('/x/b.tar', tmp(), undefined, { run: fakeTar({ list: { code: 1 } }).run, tar: 't' }))
      .rejects.toThrow(/^could not read b\.tar: exit 1$/);
  });

  it('fails when a tool is missing from the archive', async () => {
    await expect(remoteff.extractTools('b.tar', tmp(), undefined, { run: fakeTar({ listing: ['x/ffmpeg', 'x/ffprobe/'] }).run, tar: 't' }))
      .rejects.toThrow('the archive did not contain ffprobe');
  });

  it('refuses unsafe member paths before unpacking anything', async () => {
    const { run, calls } = fakeTar({ listing: ['/abs/ffmpeg', 'x/ffprobe'] });
    await expect(remoteff.extractTools('b.tar', tmp(), undefined, { run, tar: 't' })).rejects.toThrow('unsafe path in the archive: "/abs/ffmpeg"');
    expect(calls).toHaveLength(1);
    await expect(remoteff.extractTools('b.tar', tmp(), undefined, { run: fakeTar({ listing: ['ffmpeg', '../x/ffprobe'] }).run, tar: 't' }))
      .rejects.toThrow('unsafe path in the archive: "../x/ffprobe"');
  });

  it('reports a failed unpack', async () => {
    await expect(remoteff.extractTools('/a/b.tar', tmp(), undefined, { run: fakeTar({ extract: { code: 2, stderr: ' disk full ' } }).run, tar: 't' }))
      .rejects.toThrow('could not unpack b.tar: disk full');
    await expect(remoteff.extractTools('/a/b.tar', tmp(), undefined, { run: fakeTar({ extract: { code: null } }).run, tar: 't' }))
      .rejects.toThrow('could not unpack b.tar: exit null');
  });

  it('checks that each tool landed as a plain file', async () => {
    await expect(remoteff.extractTools('b.tar', tmp(), undefined, { run: fakeTar({ writes: null }).run, tar: 't' }))
      .rejects.toThrow('ffmpeg was not unpacked');
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'ffmpeg-x', 'bin', 'ffmpeg'), { recursive: true });
    await expect(remoteff.extractTools('b.tar', dir, undefined, { run: fakeTar({ writes: ['ffmpeg-x/bin/ffprobe'] }).run, tar: 't' }))
      .rejects.toThrow('ffmpeg-x/bin/ffmpeg in the archive is not a plain file');
  });

  it('refuses a tool that resolves outside the build folder', async () => {
    const outside = tmp();
    fs.writeFileSync(path.join(outside, 'ffmpeg'), '');
    const dir = tmp();
    fs.symlinkSync(outside, path.join(dir, 'link'), 'junction');
    const { run } = fakeTar({ listing: ['link/ffmpeg', 'ffprobe'], writes: ['ffprobe'] });
    await expect(remoteff.extractTools('b.tar', dir, undefined, { run, tar: 't' })).rejects.toThrow('link/ffmpeg would land outside the build folder');
  });
});

const LINES = ['7.1', '8.1', '9.0'];
const btbn = async (): Promise<string> => serve({
  '/latest/checksums.sha256': LINES.flatMap((l) => [
    `${'a'.repeat(64)}  ffmpeg-n${l}-latest-linux64-lgpl-${l}.tar.xz`,
    `${'b'.repeat(64)}  ffmpeg-n${l}-latest-linuxarm64-lgpl-${l}.tar.xz`,
  ]).join('\n'),
});

describe('chooseRemoteBuild', () => {
  it('refuses architectures without a download', async () => {
    await expect(remoteff.chooseRemoteBuild('ia32', { detect: async () => null })).rejects.toThrow('no ffmpeg download for Linux ia32');
  });

  it('chooses the Linux build for the remote GPU and driver', async () => {
    const base = await btbn();
    const b = await remoteff.chooseRemoteBuild('x64', {
      base, detect: async () => ({ os: 'linux', arch: 'x64', gpus: [{ vendor: 'nvidia', name: 'GeForce', driver: '581.15' }], nvidiaDriver: '581.15', vaapi: true, status: 'detected' }),
    });
    expect(b.label).toBe('ffmpeg 8.1 (linux64, LGPL)');
    expect(b.note).toBe('GPU decoding via NVIDIA NVDEC, VA-API');
    expect(b.files[0]?.name).toBe('ffmpeg-n8.1-latest-linux64-lgpl-8.1.tar.xz');
    const arm = await remoteff.chooseRemoteBuild('arm64', { base, detect: async () => null });
    expect(arm.label).toBe('ffmpeg 9.0 (linuxarm64, LGPL)');
    expect(arm.note).toBe('CPU decoding');
  });

  it('falls back to a CPU choice when detection fails', async () => {
    const base = await btbn();
    const b = await remoteff.chooseRemoteBuild('x64', { base, detect: async () => { throw new Error('lspci missing'); } });
    expect(b.line).toEqual({ major: 9, minor: 0 });
    expect(b.note).toBe('CPU decoding');
  });
});

describe('installRemoteBuild', () => {
  it('downloads, checks and unpacks only the two tools into a new build folder', async () => {
    const body = 'archive bytes';
    const base = await serve({ '/b.tar.xz': body });
    const storage = tmp();
    const { run, calls } = fakeTar();
    const progress: number[] = [];
    const files = [{ name: 'b.tar.xz', url: `${base}b.tar.xz`, sha256: crypto.createHash('sha256').update(body).digest('hex') }];
    const got = await remoteff.installRemoteBuild({ files, sizeMB: 1 }, storage, (f) => progress.push(f), undefined, { run, tar: 't' });
    expect(path.dirname(got.dir)).toBe(path.join(storage, 'ffmpeg-builds'));
    expect(got.ffmpeg).toBe(path.join(got.dir, 'ffmpeg-x', 'bin', 'ffmpeg'));
    expect(got.ffprobe).toBe(path.join(got.dir, 'ffmpeg-x', 'bin', 'ffprobe'));
    expect(fs.existsSync(path.join(got.dir, 'b.tar.xz'))).toBe(false);
    expect(calls[0]?.args).toEqual(['-tf', path.join(got.dir, 'b.tar.xz')]);
    expect(progress.at(-1)).toBe(1);
  });

  it('removes the build folder when the archive holds no ffprobe', async () => {
    const body = 'x';
    const base = await serve({ '/b.tar.xz': body });
    const storage = tmp();
    const files = [{ name: 'b.tar.xz', url: `${base}b.tar.xz`, sha256: crypto.createHash('sha256').update(body).digest('hex') }];
    await expect(remoteff.installRemoteBuild({ files }, storage, null, undefined, { run: fakeTar({ listing: ['ffmpeg'] }).run, tar: 't' }))
      .rejects.toThrow('the archive did not contain ffprobe');
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-builds'))).toEqual([]);
  });
});
