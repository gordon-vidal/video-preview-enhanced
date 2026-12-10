import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as setup from '../../src/ts/setup';
import type { Build, BuildFile, ExtractTools } from '../../src/ts/setup';
import { ustar } from './ustar';

const exe = process.platform === 'win32' ? '.exe' : '';
const sha = (body: Buffer | string): string => crypto.createHash('sha256').update(body).digest('hex');
const closers: (() => void)[] = [];

afterEach(() => {
  setup.setAgentFor(null);
  while (closers.length) closers.pop()?.();
});

const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-setup-'));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

type Route = (req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A local HTTP server (setup allows plain http only to this machine); `hits` counts requests per path. */
const serve = async (
  routes: Record<string, Route | string | Buffer>,
): Promise<{ base: string; hits: Map<string, number> }> => {
  const hits = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    hits.set(url, (hits.get(url) ?? 0) + 1);
    const route = Object.hasOwn(routes, url) ? routes[url] : undefined;
    if (route === undefined) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (typeof route === 'function') {
      route(req, res);
      return;
    }
    res.writeHead(200, { 'Content-Length': Buffer.byteLength(route) });
    res.end(route);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, hits };
};

const HASH = 'a'.repeat(64);
const asset = (name: string): string => `${HASH}  ${name}`;

/** BtbN's checksums.sha256 with every platform for the given lines, plus GPL builds that must never be picked. */
const checksums = (lines: readonly string[]): string =>
  lines
    .flatMap((l) => [
      asset(`ffmpeg-n${l}-latest-win64-lgpl-shared-${l}.zip`),
      asset(`ffmpeg-n${l}-latest-win64-gpl-shared-${l}.zip`),
      asset(`ffmpeg-n${l}-latest-winarm64-lgpl-shared-${l}.zip`),
      asset(`ffmpeg-n${l}-latest-linux64-lgpl-${l}.tar.xz`),
      asset(`ffmpeg-n${l}-latest-linux64-gpl-${l}.tar.xz`),
      asset(`ffmpeg-n${l}-latest-linuxarm64-lgpl-${l}.tar.xz`),
    ])
    .join('\n');

const btbn = async (lines: readonly string[] = ['7.1', '8.0', '8.1', '9.0']): Promise<string> =>
  (await serve({ '/latest/checksums.sha256': checksums(lines) })).base;

describe('downloadSizeMB', () => {
  it('knows the download size per platform', () => {
    expect(setup.downloadSizeMB('darwin', 'arm64')).toBe(60);
    expect(setup.downloadSizeMB('win32', 'x64')).toBe(77);
    expect(setup.downloadSizeMB('win32', 'arm64')).toBe(54);
    expect(setup.downloadSizeMB('linux', 'x64')).toBe(135);
    expect(setup.downloadSizeMB('linux', 'arm64')).toBe(135);
  });

  it('defaults to this machine', () => {
    expect(setup.downloadSizeMB()).toBe(setup.downloadSizeMB(process.platform, process.arch));
  });
});

describe('nvidiaLineMax', () => {
  it.each([
    ['470.42', { major: 7, minor: 1 }],
    ['535', { major: 7, minor: 1 }],
    ['569.99', { major: 7, minor: 1 }],
    ['570', { major: 8, minor: 1 }],
    ['581.15', { major: 8, minor: 1 }],
    ['  609.9 ', { major: 8, minor: 1 }],
  ])('driver %s caps the ffmpeg line', (driver, line) => {
    expect(setup.nvidiaLineMax(driver)).toEqual(line);
  });

  it.each([['610'], ['650.12'], [''], ['abc'], ['0'], [null], [undefined]])('driver %s sets no cap', (driver) => {
    expect(setup.nvidiaLineMax(driver)).toBeNull();
  });
});

describe('ffmpegLine', () => {
  it('reads release and n-prefixed versions', () => {
    expect(setup.ffmpegLine('ffmpeg version n8.1-12-gabc Copyright (c) 2000-2026')).toEqual({ major: 8, minor: 1 });
    expect(setup.ffmpegLine('ffmpeg version 7.0.2-essentials_build')).toEqual({ major: 7, minor: 0 });
    expect(setup.ffmpegLine('FFMPEG VERSION 6.1')).toEqual({ major: 6, minor: 1 });
    expect(setup.ffmpegLine('ffmpeg version 8.1-full_build-www.gyan.dev Copyright')).toEqual({ major: 8, minor: 1 });
    expect(setup.ffmpegLine('ffmpeg version 7.1.1 Copyright')).toEqual({ major: 7, minor: 1 });
  });

  it('returns null for git snapshots and missing text', () => {
    expect(setup.ffmpegLine('ffmpeg version N-118000-g1234 Copyright')).toBeNull();
    expect(setup.ffmpegLine('ffmpeg version 2024-11-03-git-df00705e00-full_build Copyright')).toBeNull();
    expect(setup.ffmpegLine('')).toBeNull();
    expect(setup.ffmpegLine(null)).toBeNull();
    expect(setup.ffmpegLine(undefined)).toBeNull();
  });
});

describe('chooseBuild', () => {
  it('offers the signed macOS builds without asking BtbN', async () => {
    const arm = await setup.chooseBuild({ os: 'darwin', arch: 'arm64' }, { base: 'http://192.0.2.1/' });
    expect(arm).toMatchObject({ source: 'martin-riedl.de', sizeMB: 60, note: 'VideoToolbox GPU decoding' });
    expect(arm.label).toBe('ffmpeg (latest release, macOS arm64, signed)');
    expect(arm.files.map((f) => f.name)).toEqual(['ffmpeg.zip', 'ffprobe.zip']);
    expect(arm.files[0]).toEqual({
      name: 'ffmpeg.zip',
      url: 'https://ffmpeg.martin-riedl.de/redirect/latest/macos/arm64/release/ffmpeg.zip',
      sha256Url: 'https://ffmpeg.martin-riedl.de/redirect/latest/macos/arm64/release/ffmpeg.zip.sha256',
    });
    const intel = await setup.chooseBuild({ os: 'darwin', arch: 'x64' });
    expect(intel.label).toContain('macOS amd64');
    expect(intel.line).toBeUndefined();
  });

  it('picks the newest LGPL shared build on Windows', async () => {
    const base = await btbn();
    const b = await setup.chooseBuild({ os: 'win32', arch: 'x64', gpus: [] }, { base });
    expect(b.label).toBe('ffmpeg 9.0 (win64, LGPL)');
    expect(b.line).toEqual({ major: 9, minor: 0 });
    expect(b.licence).toBe('LGPL-2.1');
    expect(b.sizeMB).toBe(77);
    expect(b.note).toBe('GPU decoding via Direct3D 11');
    expect(b.files).toEqual([
      {
        sha256: HASH,
        name: 'ffmpeg-n9.0-latest-win64-lgpl-shared-9.0.zip',
        url: `${base}latest/ffmpeg-n9.0-latest-win64-lgpl-shared-9.0.zip`,
      },
    ]);
  });

  it('picks the static LGPL tar.xz on Linux, per architecture', async () => {
    const base = await btbn();
    const x64 = await setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base });
    expect(x64.files[0]?.name).toBe('ffmpeg-n9.0-latest-linux64-lgpl-9.0.tar.xz');
    expect(x64.note).toBe('CPU decoding');
    const arm = await setup.chooseBuild({ os: 'linux', arch: 'arm64' }, { base });
    expect(arm.files[0]?.name).toBe('ffmpeg-n9.0-latest-linuxarm64-lgpl-9.0.tar.xz');
    const winArm = await setup.chooseBuild({ os: 'win32', arch: 'arm64' }, { base });
    expect(winArm.files[0]?.name).toBe('ffmpeg-n9.0-latest-winarm64-lgpl-shared-9.0.zip');
    expect(winArm.sizeMB).toBe(54);
  });

  it('caps the line at what the NVIDIA driver can encode with', async () => {
    const base = await btbn();
    const nv = [{ vendor: 'nvidia', name: 'GPU' }];
    expect(
      (await setup.chooseBuild({ os: 'win32', arch: 'x64', gpus: nv, nvidiaDriver: '581.15' }, { base })).line,
    ).toEqual({ major: 8, minor: 1 });
    expect(
      (await setup.chooseBuild({ os: 'win32', arch: 'x64', gpus: nv, nvidiaDriver: '535.1' }, { base })).line,
    ).toEqual({ major: 7, minor: 1 });
    expect(
      (await setup.chooseBuild({ os: 'win32', arch: 'x64', gpus: nv, nvidiaDriver: '615.0' }, { base })).line,
    ).toEqual({ major: 9, minor: 0 });
  });

  it('takes the oldest line when every line is too new for the driver', async () => {
    const base = await btbn(['8.0', '9.0']);
    const b = await setup.chooseBuild({ os: 'linux', arch: 'x64', nvidiaDriver: '535' }, { base });
    expect(b.line).toEqual({ major: 8, minor: 0 });
  });

  it('treats a known NVIDIA driver as an NVIDIA GPU even with no GPU listed', async () => {
    const base = await btbn();
    const b = await setup.chooseBuild({ os: 'linux', arch: 'x64', gpus: null, nvidiaDriver: '581' }, { base });
    expect(b.line).toEqual({ major: 8, minor: 1 });
    expect(b.note).toBe('GPU decoding via NVIDIA NVDEC');
  });

  it('ignores the driver cap without an NVIDIA GPU', async () => {
    const base = await btbn();
    const b = await setup.chooseBuild({ os: 'win32', arch: 'x64', gpus: [{ vendor: 'intel' }] }, { base });
    expect(b.line).toEqual({ major: 9, minor: 0 });
    expect(b.note).toBe('GPU decoding via Direct3D 11, Intel Quick Sync');
  });

  it('names VA-API on Linux only', async () => {
    const base = await btbn();
    expect(
      (await setup.chooseBuild({ os: 'linux', arch: 'x64', vaapi: true, gpus: [{ vendor: 'intel' }] }, { base })).note,
    ).toBe('GPU decoding via Intel Quick Sync, VA-API');
    expect((await setup.chooseBuild({ os: 'win32', arch: 'x64', vaapi: true }, { base })).note).toBe(
      'GPU decoding via Direct3D 11',
    );
  });

  it('accepts binary-mode checksum lines and skips junk', async () => {
    const { base } = await serve({
      '/latest/checksums.sha256': `junk\r\n${HASH.toUpperCase()} *ffmpeg-n8.1-latest-linux64-lgpl-8.1.tar.xz\r\nnot a line\r\n`,
    });
    const b = await setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base });
    expect(b.files[0]).toMatchObject({ sha256: HASH, name: 'ffmpeg-n8.1-latest-linux64-lgpl-8.1.tar.xz' });
  });

  it('fails when the release has no build for the platform', async () => {
    const { base } = await serve({ '/latest/checksums.sha256': asset('ffmpeg-n8.1-latest-win64-gpl-shared-8.1.zip') });
    await expect(setup.chooseBuild({ os: 'win32', arch: 'x64' }, { base })).rejects.toThrow(
      "no win64 build found in BtbN's latest release",
    );
  });

  it('follows redirects and reports HTTP errors', async () => {
    const target = await btbn();
    const { base } = await serve({
      '/latest/checksums.sha256': (_req, res) => {
        res.writeHead(302, { Location: `${target}latest/checksums.sha256` });
        res.end();
      },
    });
    expect((await setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base })).line).toEqual({ major: 9, minor: 0 });
    const empty = await serve({});
    await expect(setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base: empty.base })).rejects.toThrow(
      `HTTP 404 for ${empty.base}latest/checksums.sha256`,
    );
  });

  it('stops after six redirects', async () => {
    const { base, hits } = await serve({
      '/latest/checksums.sha256': (_req, res) => {
        res.writeHead(302, { Location: '/latest/checksums.sha256' });
        res.end();
      },
    });
    await expect(setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base })).rejects.toThrow('HTTP 302');
    expect(hits.get('/latest/checksums.sha256')).toBe(7);
  });

  it('refuses plain http to anything but this machine', async () => {
    await expect(setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base: 'http://192.0.2.1/' })).rejects.toThrow(
      'refusing to download from http://192.0.2.1 (https only)',
    );
    await expect(setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base: 'ftp://localhost/' })).rejects.toThrow(
      'refusing to download from ftp://localhost (https only)',
    );
  });

  it('asks setAgentFor for each request until it is reset', async () => {
    const base = await btbn();
    const asked: string[] = [];
    setup.setAgentFor((url) => {
      asked.push(url);
      return undefined;
    });
    await setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base });
    expect(asked).toEqual([`${base}latest/checksums.sha256`]);
    setup.setAgentFor(null);
    await setup.chooseBuild({ os: 'linux', arch: 'x64' }, { base });
    expect(asked).toHaveLength(1);
  });
});

describe('downloadItem', () => {
  const build = {
    label: 'ffmpeg 8.1 (win64, LGPL)',
    sizeMB: 77,
    source: 'BtbN/FFmpeg-Builds',
    note: 'GPU decoding via NVIDIA NVDEC',
    line: { major: 8, minor: 1 },
  };

  it('recommends the download when no ffmpeg was found', () => {
    const item = setup.downloadItem({ build });
    expect(item).toEqual({
      id: 'build',
      label: '$(cloud-download) Download portable ffmpeg  (recommended)',
      description: 'ffmpeg 8.1 (win64, LGPL), ~77 MB from BtbN/FFmpeg-Builds, no admin rights',
      detail:
        "Real-time 4K, HEVC 10-bit, AV1 and ProRes. GPU decoding via NVIDIA NVDEC. Checked against the SHA-256 listed in the same release; stored in the extension's folder.",
      recommended: true,
      mismatch: null,
    });
  });

  it('names a remote host and leaves out a missing note', () => {
    const item = setup.downloadItem({
      build: { label: 'x', sizeMB: 135, source: 's' },
      found: { version: 'ffmpeg version 8.1' },
      host: 'devbox',
    });
    expect(item.label).toBe('$(cloud-download) Download portable ffmpeg for devbox');
    expect(item.recommended).toBe(false);
    expect(item.detail).toBe(
      "Real-time 4K, HEVC 10-bit, AV1 and ProRes. Checked against the SHA-256 listed in the same release; stored in the extension's folder.",
    );
  });

  it('says the build matches the NVIDIA driver', () => {
    const item = setup.downloadItem({ build, found: { version: 'ffmpeg version 8.1' }, nvidiaDriver: '581.15' });
    expect(item.description).toBe(
      'ffmpeg 8.1 (win64, LGPL), matches NVIDIA driver 581.15, ~77 MB from BtbN/FFmpeg-Builds, no admin rights',
    );
    expect(item.recommended).toBe(false);
    expect(item.mismatch).toBeNull();
  });

  it('recommends it when the ffmpeg in use is too new for the driver', () => {
    const item = setup.downloadItem({
      build,
      found: { version: 'ffmpeg version n9.0-1-gabc' },
      nvidiaDriver: '581.15',
    });
    expect(item.recommended).toBe(true);
    expect(item.label).toContain('(recommended)');
    expect(item.mismatch).toEqual({ have: '9.0', need: 'driver 610+', buildLine: '8.1' });
    expect(item.detail).toMatch(
      /^Matches NVIDIA driver 581\.15, so GPU encoding \(NVENC\) works\. The ffmpeg you have \(9\.0\) needs driver 610 or newer for it\. Real-time/,
    );
  });

  it('takes the needed driver from the probe notice', () => {
    const item = setup.downloadItem({
      build,
      found: { version: 'ffmpeg version N-1234' },
      nvidiaDriver: '581.15',
      driverNotice: { minDriver: '610.00' },
    });
    expect(item.mismatch).toEqual({ have: '', need: 'driver 610+', buildLine: '8.1' });
    expect(item.detail).toContain('The ffmpeg you have needs driver 610 or newer');
    const vague = setup.downloadItem({
      build,
      found: { version: 'ffmpeg version 8.0' },
      nvidiaDriver: '581.15',
      driverNotice: { minDriver: null },
    });
    expect(vague.mismatch).toEqual({ have: '8.0', need: 'a newer driver', buildLine: '8.1' });
    expect(vague.detail).toContain('needs a newer driver for it');
  });

  it('changes nothing for an ffmpegPath setting, which wins over a download', () => {
    const item = setup.downloadItem({
      build,
      found: { version: 'ffmpeg version 9.0', source: 'setting' },
      nvidiaDriver: '581.15',
      driverNotice: { minDriver: '610' },
    });
    expect(item.recommended).toBe(false);
    expect(item.mismatch).toBeNull();
  });

  it('says why this build line when no ffmpeg was found and the NVIDIA driver is known', () => {
    const item = setup.downloadItem({ build, found: null, nvidiaDriver: '581.15' });
    expect(item.id).toBe('build');
    expect(item.label).toMatch(/\(recommended\)$/);
    expect(item.recommended).toBe(true);
    expect(item.description).toBe(
      'ffmpeg 8.1 (win64, LGPL), matches NVIDIA driver 581.15, ~77 MB from BtbN/FFmpeg-Builds, no admin rights',
    );
  });

  it('does not say GPU decoding fails when only encoding is capped by the driver', () => {
    const item = setup.downloadItem({
      build,
      found: { version: 'ffmpeg version n9.0-12-gabc Copyright (c) 2000-2026 the FFmpeg developers', source: 'PATH' },
      nvidiaDriver: '581.15',
    });
    expect(
      item.detail.startsWith(
        'Matches NVIDIA driver 581.15, so GPU encoding (NVENC) works. The ffmpeg you have (9.0) needs driver 610 or newer for it. ',
      ),
    ).toBe(true);
    expect(item.detail).not.toMatch(/decod(es|ing) (fails|doesn)/i);
  });

  it.each<[string, Parameters<typeof setup.downloadItem>[0]]>([
    [
      'ffmpeg 8.1 on PATH already matches driver 581',
      { build, found: { version: 'ffmpeg version n8.1 Copyright', source: 'PATH' }, nvidiaDriver: '581.15' },
    ],
    [
      'driver 610+ has no NVENC cap, any line works',
      {
        build: { ...build, line: { major: 9, minor: 0 } },
        found: { version: 'ffmpeg version n9.0 Copyright', source: 'PATH' },
        nvidiaDriver: '612.10',
      },
    ],
    [
      'no NVIDIA driver',
      {
        build: { ...build, line: { major: 9, minor: 0 } },
        found: { version: 'ffmpeg version n9.0 Copyright', source: 'PATH' },
        nvidiaDriver: null,
      },
    ],
    [
      'a master build tells nothing about NVENC',
      { build, found: { version: 'ffmpeg version N-114833-g1234 Copyright', source: 'PATH' }, nvidiaDriver: '581.15' },
    ],
    [
      'the download is not a matching line',
      {
        build: { ...build, line: { major: 9, minor: 0 } },
        found: { version: 'ffmpeg version n9.0 Copyright', source: 'PATH' },
        nvidiaDriver: '581.15',
      },
    ],
    [
      'a build without a line (macOS)',
      {
        build: { label: build.label, sizeMB: build.sizeMB, source: build.source, note: build.note },
        found: { version: 'ffmpeg version n9.0 Copyright', source: 'PATH' },
        nvidiaDriver: '581.15',
      },
    ],
  ])('does not recommend the download when %s', (_why, input) => {
    const item = setup.downloadItem(input);
    expect(item.label).not.toMatch(/\(recommended\)$/);
    expect(item.recommended).toBe(false);
    expect(item.detail.startsWith('Real-time 4K, HEVC 10-bit, AV1 and ProRes. GPU decoding via NVIDIA NVDEC. ')).toBe(
      true,
    );
  });

  it('does not offer a build that is itself too new for the driver', () => {
    const item = setup.downloadItem({
      build: { ...build, line: { major: 9, minor: 0 } },
      found: { version: 'ffmpeg version 9.0' },
      nvidiaDriver: '581.15',
      driverNotice: { minDriver: '610' },
    });
    expect(item.mismatch).toBeNull();
    expect(item.description).not.toContain('matches NVIDIA driver');
  });
});

describe('findBinary and prune', () => {
  it('finds a binary anywhere below a folder', async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, 'a', 'b', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'a', 'b', 'bin', `ffprobe${exe}`), '');
    expect(await setup.findBinary(dir, 'ffprobe')).toBe(path.join(dir, 'a', 'b', 'bin', `ffprobe${exe}`));
    expect(await setup.findBinary(dir, 'ffmpeg')).toBeNull();
  });

  it('drops headers, docs, presets and ffplay but keeps licences', async () => {
    const dir = tmp();
    const b = path.join(dir, 'ffmpeg-x');
    for (const d of ['include/libavcodec', 'doc', 'presets', 'lib', 'bin'])
      fs.mkdirSync(path.join(b, d), { recursive: true });
    for (const f of [
      'LICENSE.txt',
      `bin/ffplay${exe}`,
      `bin/ffmpeg${exe}`,
      'lib/x.lib',
      'include/libavcodec/avcodec.h',
    ])
      fs.writeFileSync(path.join(b, f), '');
    await setup.prune(dir);
    expect(fs.readdirSync(b).sort()).toEqual(
      process.platform === 'win32' ? ['LICENSE.txt', 'bin'] : ['LICENSE.txt', 'bin', 'lib'],
    );
    expect(fs.readdirSync(path.join(b, 'bin'))).toEqual([`ffmpeg${exe}`]);
  });
});

describe('installBuild', () => {
  const fakeExtract =
    (log: string[]): ExtractTools =>
    async (archive, dir) => {
      log.push(path.basename(archive));
      const name = path.basename(archive).replace(/\.zip$/, '');
      const p = path.join(dir, `${name}${exe}`);
      await fs.promises.writeFile(p, name);
      return { [name]: p };
    };

  const twoFiles = async (
    bodies: Record<string, string>,
    shaFor: (name: string, body: string) => Partial<BuildFile>,
  ): Promise<BuildFile[]> => {
    const { base } = await serve(Object.fromEntries(Object.entries(bodies).map(([n, b]) => [`/${n}`, b])));
    return Object.entries(bodies).map(([name, body]) => ({ name, url: `${base}${name}`, ...shaFor(name, body) }));
  };

  it('downloads, checks and hands each archive to extract, then removes older builds', async () => {
    const storage = tmp();
    const old = path.join(storage, 'ffmpeg-builds', 'old-build');
    fs.mkdirSync(old, { recursive: true });
    const files = await twoFiles({ 'ffmpeg.zip': 'one', 'ffprobe.zip': 'two' }, (_n, body) => ({ sha256: sha(body) }));
    const progress: number[] = [];
    const log: string[] = [];
    const got = await setup.installBuild({ files, sizeMB: 1 }, storage, (f) => progress.push(f), undefined, {
      extract: fakeExtract(log),
    });
    expect(log).toEqual(['ffmpeg.zip', 'ffprobe.zip']);
    expect(fs.readFileSync(got.ffmpeg, 'utf8')).toBe('ffmpeg');
    expect(fs.readFileSync(got.ffprobe, 'utf8')).toBe('ffprobe');
    expect(path.dirname(got.dir)).toBe(path.join(storage, 'ffmpeg-builds'));
    expect(fs.readdirSync(got.dir).sort()).toEqual([`ffmpeg${exe}`, `ffprobe${exe}`]);
    expect(fs.existsSync(old)).toBe(false);
    expect(progress.at(-1)).toBe(1);
    expect(progress.slice(0, -1).every((f) => f > 0 && f <= 0.97)).toBe(true);
  });

  it('reads the expected hash from a sha256 file', async () => {
    const storage = tmp();
    const { base } = await serve({
      '/ffmpeg.zip': 'one',
      '/ffmpeg.zip.sha256': `${sha('one')}  ffmpeg.zip\n`,
      '/ffprobe.zip': 'two',
      '/ffprobe.zip.sha256': sha('two').toUpperCase(),
    });
    const files = ['ffmpeg', 'ffprobe'].map((n) => ({
      name: `${n}.zip`,
      url: `${base}${n}.zip`,
      sha256Url: `${base}${n}.zip.sha256`,
    }));
    const got = await setup.installBuild({ files }, storage, null, undefined, { extract: fakeExtract([]) });
    expect(fs.existsSync(got.ffmpeg) && fs.existsSync(got.ffprobe)).toBe(true);
  });

  it('fails a checksum mismatch and leaves no folder behind', async () => {
    const storage = tmp();
    const files = await twoFiles({ 'ffmpeg.zip': 'one' }, () => ({ sha256: 'b'.repeat(64) }));
    await expect(setup.installBuild({ files }, storage, null, undefined, { extract: fakeExtract([]) })).rejects.toThrow(
      /^ffmpeg\.zip failed its checksum \(expected bbbbbbbbbbbb…, got [0-9a-f]{12}…\)$/,
    );
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-builds'))).toEqual([]);
  });

  it('refuses a file with no published checksum', async () => {
    const storage = tmp();
    const files = await twoFiles({ 'ffmpeg.zip': 'one' }, () => ({}));
    await expect(setup.installBuild({ files }, storage, null, undefined, { extract: fakeExtract([]) })).rejects.toThrow(
      'no checksum published for ffmpeg.zip',
    );
    const { base } = await serve({ '/x.zip': 'one', '/x.zip.sha256': 'nothing here' });
    await expect(
      setup.installBuild(
        { files: [{ name: 'x.zip', url: `${base}x.zip`, sha256Url: `${base}x.zip.sha256` }] },
        storage,
        null,
        undefined,
        { extract: fakeExtract([]) },
      ),
    ).rejects.toThrow('no checksum published for x.zip');
  });

  it('fails when extract finds no ffprobe', async () => {
    const storage = tmp();
    const files = await twoFiles({ 'ffmpeg.zip': 'one' }, (_n, body) => ({ sha256: sha(body) }));
    await expect(setup.installBuild({ files }, storage, null, undefined, { extract: fakeExtract([]) })).rejects.toThrow(
      'the archive did not contain ffmpeg and ffprobe',
    );
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-builds'))).toEqual([]);
  });

  it('fails a download that ends early', async () => {
    const storage = tmp();
    const { base } = await serve({
      '/x.zip': (_req, res) => {
        res.writeHead(200, { 'Content-Length': '10' });
        res.write('abc');
        res.destroy();
      },
    });
    await expect(
      setup.installBuild(
        { files: [{ name: 'x.zip', url: `${base}x.zip`, sha256: sha('abc') }] },
        storage,
        null,
        undefined,
        { extract: fakeExtract([]) },
      ),
    ).rejects.toThrow();
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-builds'))).toEqual([]);
  });

  it('stops on abort and cleans up', async () => {
    const storage = tmp();
    const abort = new AbortController();
    const { base } = await serve({
      '/x.zip': (_req, res) => {
        res.writeHead(200, { 'Content-Length': '1000' });
        res.write('abc', () => abort.abort());
      },
    });
    await expect(
      setup.installBuild(
        { files: [{ name: 'x.zip', url: `${base}x.zip`, sha256: HASH }] },
        storage,
        null,
        abort.signal,
        { extract: fakeExtract([]) },
      ),
    ).rejects.toThrow(/abort/i);
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-builds'))).toEqual([]);
  });

  it('unpacks with the system tar and prunes the build without extract', async () => {
    const work = tmp();
    const bin = path.join(work, 'src', 'ffmpeg-x', 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const n of ['ffmpeg', 'ffprobe', 'ffplay']) fs.writeFileSync(path.join(bin, `${n}${exe}`), n);
    fs.mkdirSync(path.join(work, 'src', 'ffmpeg-x', 'doc'));
    const win = process.platform === 'win32';
    const name = win ? 'build.zip' : 'build.tar.gz';
    const archive = path.join(work, name);
    const tar = win ? path.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, [win ? '-a' : '-z', '-cf', archive, '-C', path.join(work, 'src'), 'ffmpeg-x']);
    const body = fs.readFileSync(archive);
    const { base } = await serve({ [`/${name}`]: body });
    const storage = path.join(work, 'storage');
    const build: Pick<Build, 'files'> = { files: [{ name, url: `${base}${name}`, sha256: sha(body) }] };
    const got = await setup.installBuild(build, storage);
    expect(fs.readFileSync(got.ffmpeg, 'utf8')).toBe('ffmpeg');
    expect(fs.readFileSync(got.ffprobe, 'utf8')).toBe('ffprobe');
    expect(fs.readdirSync(path.dirname(got.ffmpeg)).sort()).toEqual([`ffmpeg${exe}`, `ffprobe${exe}`]);
    expect(fs.readdirSync(path.join(got.dir, 'ffmpeg-x'))).toEqual(['bin']);
    if (!win) expect(fs.statSync(got.ffmpeg).mode & 0o777).toBe(0o755);
  });

  it('refuses an archive that climbs out of the build folder and keeps nothing', async () => {
    const work = tmp();
    const body = ustar([
      { name: 'ffmpeg-x/bin/ffmpeg', data: 'ffmpeg' },
      { name: '../../escaped', data: 'x' },
    ]);
    const { base } = await serve({ '/build.tar': body });
    const storage = path.join(work, 'storage');
    await expect(
      setup.installBuild({ files: [{ name: 'build.tar', url: `${base}build.tar`, sha256: sha(body) }] }, storage),
    ).rejects.toThrow('unsafe path in the archive: "../../escaped"');
    expect(fs.readdirSync(path.join(storage, 'ffmpeg-builds'))).toEqual([]);
    expect(fs.existsSync(path.join(work, 'escaped'))).toBe(false);
  });
});

describe('the CommonJS module (src/setup.js)', () => {
  it('keeps every export and lets host tests stub them', () => {
    const cjs = createRequire(import.meta.url)('../../src/setup.js') as Record<string, unknown>;
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(setup).sort());
    expect(cjs['BTBN_DL']).toBe('https://github.com/BtbN/FFmpeg-Builds/releases/download/');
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
