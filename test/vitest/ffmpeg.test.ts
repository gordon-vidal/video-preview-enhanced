import fc from 'fast-check';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRequest, RunResult } from '../../src/ts/process-runner';
import {
  TOOLS_CACHE_VER,
  URL_PROTOCOLS,
  activateRunner,
  inputArgs,
  isPlaylistFile,
  isUrlInput,
  locateTools,
  looksLikePlaylist,
  lowerPriority,
  parseGpuFilters,
  probe,
  probeCache,
  redactErrorUrls,
  resolveTool,
  run,
  toolsKey,
  unwrapShim,
  wantedVariant,
  whichFile,
} from '../../src/ts/ffmpeg';
import type { RunOutput, RunTool, ToolsCache, ToolsRecord } from '../../src/ts/ffmpeg';
import { lowerPriority as hostLowerPriority } from '../../src/ts/platform/process/media-process-host';
import { isLegacyVersion } from '../../src/ts/ffmpeg/locate';
import { ProbeCache } from '../../src/ts/ffmpeg/ffprobe';
import { parseProbe } from '../../src/ts/ffmpeg/probe-parse';
import type { RawProbe, RawStream } from '../../src/ts/ffmpeg/probe-parse';
import { toRunOutput } from '../../src/ts/ffmpeg/run';

/** Every ProcessRunner the ffmpeg modules build answers from `fake.reply`: no child process starts. */
const fake = vi.hoisted(() => ({
  requests: [] as RunRequest[],
  runners: 0,
  reply: (_req: RunRequest): RunResult => ({ kind: 'exited', code: 0, signal: null, stdout: '', stderr: '' }),
}));

vi.mock('../../src/ts/process-runner', () => ({
  ProcessRunner: class {
    readonly id = ++fake.runners;
    run(req: RunRequest): Promise<RunResult> {
      fake.requests.push(req);
      return Promise.resolve(fake.reply(req));
    }
    dispose(): void {}
  },
}));

const exited = (stdout: string, code: number | null = 0, stderr = ''): RunResult => ({
  kind: 'exited',
  code,
  signal: null,
  stdout,
  stderr,
});

const dir = mkdtempSync(join(tmpdir(), 'vpe-ffmpeg-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (): string => {
  const d = join(dir, `d${++dirs}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const EXE = process.platform === 'win32' ? '.exe' : '';

beforeEach(() => {
  fake.requests.length = 0;
  fake.reply = () => exited('');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('input', () => {
  it('opens files with the file protocol only', () => {
    expect(inputArgs('/v/a.mp4')).toEqual(['-protocol_whitelist', 'file', '-i', '/v/a.mp4']);
  });

  it('opens http(s) URLs with network protocols, a read timeout, TLS checks and a proxy', () => {
    expect(inputArgs({ url: 'https://example.test/a.m3u8', proxy: 'http://proxy.test:3128' })).toEqual([
      '-protocol_whitelist',
      URL_PROTOCOLS,
      '-rw_timeout',
      '20000000',
      '-tls_verify',
      '1',
      '-http_proxy',
      'http://proxy.test:3128',
      '-i',
      'https://example.test/a.m3u8',
    ]);
    expect(inputArgs({ url: 'http://example.test/a.mp4' })).not.toContain('-tls_verify');
    expect(inputArgs({ url: 'https://example.test/a.mp4', strictSSL: false })).not.toContain('-tls_verify');
    expect(inputArgs({ url: 'https://example.test/a.mp4', proxy: 'socks5://p.test' })).not.toContain('-http_proxy');
    expect(URL_PROTOCOLS.split(',')).not.toContain('file');
  });

  it('refuses other schemes, URLs with white space and missing input', () => {
    expect(() => inputArgs({ url: 'file:///etc/passwd' })).toThrow('only http and https');
    expect(() => inputArgs({ url: 'https://a.test/x y' })).toThrow('only http and https');
    expect(() => inputArgs(undefined as unknown as string)).toThrow('no input');
  });

  it('tells URL inputs and picked variants apart', () => {
    expect(isUrlInput({ url: 'https://a.test' })).toBe(true);
    expect(isUrlInput('https://a.test')).toBe(false);
    expect(isUrlInput(null)).toBe(false);
    expect(wantedVariant({ url: 'https://a.test', variant: { bandwidth: 800000 } })).toBe('800000');
    expect(wantedVariant({ url: 'https://a.test', variant: { bandwidth: 0 } })).toBe('');
    expect(wantedVariant({ url: 'https://a.test', variant: null })).toBe('');
    expect(wantedVariant('/v/a.mp4')).toBe('');
  });

  it('recognises text manifests by content, never MP4 boxes', () => {
    const b = (s: string): Buffer => Buffer.from(s, 'latin1');
    expect(looksLikePlaylist(b('#EXTM3U\n#EXT-X-VERSION:3'))).toBe(true);
    expect(looksLikePlaylist(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), b('  <?xml version="1.0"?><MPD>')]))).toBe(
      true,
    );
    expect(looksLikePlaylist(b('\r\n\t<MPD>'))).toBe(true);
    expect(looksLikePlaylist(b('ffconcat version 1.0\nfile a.mp4'))).toBe(true);
    expect(looksLikePlaylist(b('   \n'))).toBe(true);
    expect(looksLikePlaylist(Buffer.alloc(0))).toBe(false);
    expect(looksLikePlaylist(b('\x00\x00\x00\x20ftypisom'))).toBe(false);
    expect(looksLikePlaylist(b(' <#\x20moov....'))).toBe(false);
    expect(looksLikePlaylist(b('RIFF....AVI '))).toBe(false);
  });

  it('never calls a file with an MP4 box header a playlist (property)', () => {
    const boxes = fc.constantFrom('ftyp', 'mdat', 'moov', 'free', 'skip', 'wide', 'pnot', 'uuid');
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 4, maxLength: 4 }),
        boxes,
        fc.uint8Array({ maxLength: 64 }),
        (size, box, rest) =>
          !looksLikePlaylist(Buffer.concat([Buffer.from(size), Buffer.from(box, 'latin1'), Buffer.from(rest)])),
      ),
      { seed: 0x5eed, numRuns: 200 },
    );
  });

  it('reads only the head of a file and treats unreadable files as not playlists', async () => {
    const d = freshDir();
    writeFileSync(join(d, 'a.mp4'), '#EXTM3U\n');
    writeFileSync(
      join(d, 'b.mp4'),
      Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(8000, 0x23)]),
    );
    expect(await isPlaylistFile(join(d, 'a.mp4'))).toBe(true);
    expect(await isPlaylistFile(join(d, 'b.mp4'))).toBe(false);
    expect(await isPlaylistFile(join(d, 'missing.mp4'))).toBe(false);
    expect(await isPlaylistFile(d)).toBe(false);
  });
});

describe('run', () => {
  it('re-exports the shared lowerPriority', () => {
    expect(lowerPriority).toBe(hostLowerPriority);
    expect(lowerPriority(null)).toBeNull();
  });

  it('drops credentials, query and fragment from URLs in error text', () => {
    expect(redactErrorUrls(`Could not open 'HTTPS://u:p'w@${'host.test'}:8443/c.mp4?token=s#f' (403)`)).toBe(
      `Could not open 'HTTPS://host.test:8443/c.mp4' (403)`,
    );
    expect(redactErrorUrls('no urls here')).toBe('no urls here');
  });

  it('never leaks a URL secret (property)', () => {
    const secret = fc.stringMatching(/^[A-Za-z0-9]{6,12}$/).map((s) => `S3cr${s}`);
    fc.assert(
      fc.property(secret, secret, (user, token) => {
        const out = redactErrorUrls(`open "https://${user}:${user}@cdn.test/v/a.mp4?sig=${token}#t=${token}" failed`);
        return !out.includes(user) && !out.includes(token) && out.includes('https://cdn.test/v/a.mp4');
      }),
      { seed: 0x5eed, numRuns: 150 },
    );
  });

  it('maps every ProcessRunner outcome to the legacy triple', () => {
    expect(toRunOutput(exited('o', 3, 'see http://a.test/x?k=1'))).toEqual({
      code: 3,
      stdout: 'o',
      stderr: 'see http://a.test/x',
    });
    expect(
      toRunOutput({ kind: 'spawnFailed', error: new Error(`ENOENT https://u@${'a.test'}/`), stdout: '', stderr: '' }),
    ).toEqual({ code: -1, stdout: '', stderr: 'Error: ENOENT https://a.test/' });
    expect(toRunOutput({ kind: 'aborted', stdout: 'part', stderr: 'x' })).toEqual({
      code: -1,
      stdout: 'part',
      stderr: 'AbortError: The operation was aborted',
    });
    expect(toRunOutput({ kind: 'timedOut', stdout: '', stderr: 'slow' })).toEqual({
      code: null,
      stdout: '',
      stderr: 'slow',
    });
    expect(toRunOutput({ kind: 'outputLimit', stdout: '', stderr: '' }).code).toBeNull();
  });

  it('runs through the shared runner with a 30 s default limit, and on a fresh one after activateRunner()', async () => {
    fake.reply = () => exited('ffmpeg version 8');
    const ac = new AbortController();
    expect(await run('ffmpeg', ['-version'])).toEqual({ code: 0, stdout: 'ffmpeg version 8', stderr: '' });
    await run('ffmpeg', ['-x'], 500, ac.signal);
    expect(fake.requests).toEqual([
      { command: 'ffmpeg', args: ['-version'], timeoutMs: 30000, signal: undefined },
      { command: 'ffmpeg', args: ['-x'], timeoutMs: 500, signal: ac.signal },
    ]);
    const before = fake.runners;
    const runner = activateRunner();
    expect(fake.runners).toBe(before + 1);
    expect(runner).toBeDefined();
  });
});

describe('which', () => {
  it('finds absolute files and PATH entries, never relative paths', async () => {
    const d = freshDir();
    const tool = join(d, `vpe-fake-tool${EXE}`);
    writeFileSync(tool, '');
    expect(await whichFile(tool)).toBe(tool);
    expect(await whichFile(join(d, 'missing'))).toBeNull();
    expect(await whichFile('sub/tool')).toBeNull();
    vi.stubEnv('PATH', [join(d, 'none'), d].join(process.platform === 'win32' ? ';' : ':'));
    expect(await whichFile('vpe-fake-tool')).toBe(tool);
    expect(await resolveTool('vpe-fake-tool')).toBe(tool);
    expect(await resolveTool('vpe-not-there')).toBeNull();
  });

  it('unwraps Scoop and Chocolatey shims on Windows only', () => {
    const scoop = freshDir();
    const real = join(freshDir(), 'ffmpeg.exe');
    writeFileSync(real, '');
    writeFileSync(join(scoop, 'ffmpeg.exe'), '');
    writeFileSync(join(scoop, 'ffmpeg.shim'), `path = "${real}"\nargs =\n`);
    expect(unwrapShim(join(scoop, 'ffmpeg.exe'), 'win32')).toBe(real);
    expect(unwrapShim(join(scoop, 'ffmpeg.exe'), 'linux')).toBe(join(scoop, 'ffmpeg.exe'));
    writeFileSync(join(scoop, 'ffprobe.exe'), '');
    writeFileSync(join(scoop, 'ffprobe.shim'), 'path = C:\\gone\\ffprobe.exe\n');
    expect(unwrapShim(join(scoop, 'ffprobe.exe'), 'win32')).toBe(join(scoop, 'ffprobe.exe'));

    const root = join(freshDir(), 'chocolatey');
    const nested = join(root, 'lib', 'ffmpeg', 'tools', 'ffmpeg-8.0-full', 'bin');
    mkdirSync(nested, { recursive: true });
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(nested, 'ffmpeg.exe'), '');
    expect(unwrapShim(join(root, 'bin', 'ffmpeg.exe'), 'win32')).toBe(join(nested, 'ffmpeg.exe'));
    expect(unwrapShim(join(root, 'bin', 'ffprobe.exe'), 'win32')).toBe(join(root, 'bin', 'ffprobe.exe'));
    expect(unwrapShim(join(root, 'bin', 'ffmpeg'), 'win32')).toBe(join(root, 'bin', 'ffmpeg'));
  });
});

describe('locate', () => {
  const FILTERS =
    ' T.. split   V->N  Split\n .S. scale_cuda  V->V  GPU\n ... libplacebo  N->V  placebo\n ... scale_npp_not V->V other\n';

  it('lists only the known GPU filters and spots builds older than 5.1', () => {
    expect([...parseGpuFilters(FILTERS)].sort()).toEqual(['libplacebo', 'scale_cuda']);
    expect(parseGpuFilters(undefined).size).toBe(0);
    expect(isLegacyVersion('ffmpeg version 4.4.2-0ubuntu')).toBe(true);
    expect(isLegacyVersion('ffmpeg version 5.0.1')).toBe(true);
    expect(isLegacyVersion('ffmpeg version n5.1')).toBe(false);
    expect(isLegacyVersion('ffmpeg version N-112000-g1234')).toBe(false);
  });

  /** A tools folder with ffmpeg and ffprobe side by side, and a scripted runner. */
  const pair = (): {
    ffmpeg: string;
    ffprobe: string;
    calls: string[][];
    run: RunTool;
    answers: Map<string, RunOutput>;
  } => {
    const d = freshDir();
    const ffmpeg = join(d, `ffmpeg${EXE}`);
    const ffprobe = join(d, `ffprobe${EXE}`);
    writeFileSync(ffmpeg, 'a');
    writeFileSync(ffprobe, 'b');
    const calls: string[][] = [];
    const answers = new Map<string, RunOutput>([
      ['ffmpeg -version', { code: 0, stdout: 'ffmpeg version 4.4 Copyright\nbuilt', stderr: '' }],
      ['ffprobe -version', { code: 0, stdout: 'ffprobe version 4.4', stderr: '' }],
      ['ffmpeg -filters', { code: 0, stdout: FILTERS, stderr: '' }],
    ]);
    const run: RunTool = async (cmd, args) => {
      calls.push([cmd, ...args]);
      const name = cmd.endsWith(`ffprobe${EXE}`) ? 'ffprobe' : 'ffmpeg';
      return answers.get(`${name} ${args[args.length - 1]}`) ?? { code: 1, stdout: '', stderr: '' };
    };
    return { ffmpeg, ffprobe, calls, run, answers };
  };

  const memory = (): ToolsCache & { rec: Partial<ToolsRecord> | null; sets: number } => {
    const c = {
      rec: null as Partial<ToolsRecord> | null,
      sets: 0,
      get: () => c.rec,
      set: (r: ToolsRecord) => {
        c.rec = r;
        c.sets++;
      },
    };
    return c;
  };

  it('finds ffprobe beside ffmpeg, reads the version and filters, and caches the inventory', async () => {
    const p = pair();
    const cache = memory();
    const tools = await locateTools(p.ffmpeg, '', cache, { run: p.run });
    expect(tools).toMatchObject({
      ffmpeg: p.ffmpeg,
      ffprobe: p.ffprobe,
      version: 'ffmpeg version 4.4 Copyright',
      legacy: true,
    });
    expect([...(tools?.gpuFilters ?? [])].sort()).toEqual(['libplacebo', 'scale_cuda']);
    expect(tools?.stamp).toBe(await toolsKey(p.ffmpeg, p.ffprobe));
    expect(cache.rec).toMatchObject({ v: TOOLS_CACHE_VER, version: 'ffmpeg version 4.4 Copyright', legacy: true });
    expect(p.calls).toHaveLength(3);

    const again = await locateTools(p.ffmpeg, '', cache, { run: p.run });
    expect(again).toMatchObject({ cached: true, legacy: true, version: 'ffmpeg version 4.4 Copyright' });
    expect(p.calls).toHaveLength(3);

    cache.rec = { ...cache.rec, v: TOOLS_CACHE_VER - 1 };
    expect((await locateTools(p.ffmpeg, p.ffprobe, cache, { run: p.run }))?.cached).toBeUndefined();
    expect(p.calls).toHaveLength(6);
  });

  it('gives null when either tool fails and never caches a failed filter list', async () => {
    const p = pair();
    const cache = memory();
    p.answers.set('ffmpeg -filters', { code: 1, stdout: '', stderr: 'boom' });
    const tools = await locateTools(p.ffmpeg, p.ffprobe, cache, { run: p.run });
    expect(tools?.gpuFilters.size).toBe(0);
    expect(cache.sets).toBe(0);
    p.answers.delete('ffprobe -version');
    expect(await locateTools(p.ffmpeg, p.ffprobe, cache, { run: p.run })).toBeNull();
    expect(await toolsKey(join(dir, 'missing'), p.ffprobe)).toBeNull();
  });

  it('runs through run() when no runner is given', async () => {
    fake.reply = (req) => exited(req.args.includes('-filters') ? '' : `${req.command} version 7.1`);
    const tools = await locateTools('vpe-ffmpeg-x', 'vpe-ffprobe-x');
    expect(tools).toMatchObject({
      ffmpeg: 'vpe-ffmpeg-x',
      ffprobe: 'vpe-ffprobe-x',
      version: 'vpe-ffmpeg-x version 7.1',
      legacy: false,
      stamp: '',
    });
    expect(fake.requests.map((r) => r.timeoutMs)).toEqual([10000, 10000, 10000]);
  });
});

const video = (over: Partial<RawStream> = {}): RawStream => ({
  index: 0,
  codec_type: 'video',
  codec_name: 'h264',
  width: 1920,
  height: 1080,
  pix_fmt: 'yuv420p',
  avg_frame_rate: '30000/1001',
  r_frame_rate: '30000/1001',
  ...over,
});
const audio = (over: Partial<RawStream> = {}): RawStream => ({
  index: 1,
  codec_type: 'audio',
  codec_name: 'aac',
  channels: 2,
  sample_rate: '48000',
  ...over,
});

describe('parseProbe', () => {
  it('reads a file: the first real video, its timing, colour and Dolby Vision fields', () => {
    const j: RawProbe = {
      format: {
        duration: '10.5',
        start_time: '0.000000',
        bit_rate: '6000000',
        format_name: 'mov,mp4',
        format_long_name: 'QuickTime / MOV',
      },
      streams: [
        video({ index: 0, disposition: { attached_pic: 1 }, codec_name: 'mjpeg' }),
        video({
          index: 1,
          start_time: '0.5',
          time_base: '1/30000',
          color_transfer: 'smpte2084',
          has_b_frames: 2,
          field_order: 'progressive',
          side_data_list: [
            null,
            { side_data_type: 'DOVI configuration record', dv_profile: 8, dv_bl_signal_compatibility_id: 1 },
          ],
        }),
        audio({ index: 2, bit_rate: '128000' }),
        { index: 3, codec_type: 'subtitle' },
      ],
    };
    const r = parseProbe(j, false);
    expect(r.duration).toBe(10.5);
    expect(r.bitRate).toBe(6000000);
    expect(r.video).toMatchObject({
      index: 1,
      codec: 'h264',
      fps: 30000 / 1001,
      frames: Math.round((10.5 * 30000) / 1001),
      bitRate: 6000000 - 128000,
      lead: 0.5,
      startTime: 0.5,
      fileStart: 0,
      cfr: true,
      bFrames: true,
      dv: { profile: 8, compat: 1 },
      colorTransfer: 'smpte2084',
      timeBase: '1/30000',
      fieldOrder: 'progressive',
      profile: '',
      colorSpace: '',
    });
    expect(r.audio).toEqual({ index: 2, codec: 'aac', channels: 2, sampleRate: 48000, bitRate: 128000 });
    expect(r.counts).toEqual({ audio: 1, sub: 1 });
    expect([r.format, r.formatName]).toEqual(['QuickTime / MOV', 'mov,mp4']);
  });

  it('falls back to r_frame_rate, then 30 fps, and leaves a lead over 2 s alone', () => {
    const r = parseProbe(
      {
        format: { start_time: '0' },
        streams: [video({ avg_frame_rate: '0/0', r_frame_rate: '25/1', start_time: '3', nb_frames: '99' })],
      },
      false,
    );
    expect(r.video).toMatchObject({ fps: 25, frames: 99, lead: 0, cfr: false });
    expect(parseProbe({ streams: [video({ avg_frame_rate: '2000/1', r_frame_rate: '' })] }, false).video?.fps).toBe(30);
    expect(parseProbe({}, false)).toEqual({
      duration: 0,
      bitRate: 0,
      video: null,
      audio: null,
      counts: { audio: 0, sub: 0 },
      format: '',
      formatName: '',
    });
  });

  it('picks the picked variant of a URL: its largest video and its audio', () => {
    const tag = (b: string): Partial<RawStream> => ({ tags: { variant_bitrate: b } });
    const streams = [
      video({ index: 0, width: 3840, height: 2160, ...tag('8000000') }),
      audio({ index: 1, ...tag('8000000') }),
      video({ index: 2, width: 1280, height: 720, ...tag('2000000') }),
      video({ index: 3, width: 640, height: 360, ...tag('2000000') }),
      audio({ index: 4, codec_name: 'opus', ...tag('2000000') }),
    ];
    const picked = parseProbe({ streams }, true, '2000000');
    expect(picked.video?.index).toBe(2);
    expect(picked.audio?.index).toBe(4);
    const largest = parseProbe({ streams }, true, '');
    expect(largest.video?.index).toBe(0);
    expect(largest.audio?.index).toBe(1);
    expect(parseProbe({ streams }, true, '999').video?.index).toBe(0);
    expect(parseProbe({ streams }, false, '2000000').video?.index).toBe(0);
  });
});

describe('ProbeCache', () => {
  it('hands out copies, keeps the most recently used and drops the oldest', () => {
    const c = new ProbeCache<{ n: number[] }>(2);
    const a = { n: [1] };
    c.set('a', a);
    a.n.push(9);
    const got = c.get('a');
    expect(got).toEqual({ n: [1] });
    got?.n.push(5);
    expect(c.get('a')).toEqual({ n: [1] });
    c.set('b', { n: [2] });
    c.get('a');
    c.set('c', { n: [3] });
    expect([c.get('a'), c.get('b'), c.get('c')]).toEqual([{ n: [1] }, undefined, { n: [3] }]);
    c.clear();
    expect(c.size).toBe(0);
  });

  it('never grows past its bound and serves the last write (property)', () => {
    const op = fc.tuple(fc.boolean(), fc.integer({ min: 0, max: 9 }), fc.integer());
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), fc.array(op, { maxLength: 60 }), (max, ops) => {
        const c = new ProbeCache<number>(max);
        for (const [write, k, v] of ops) {
          if (write) {
            c.set(String(k), v);
            if (c.get(String(k)) !== v) return false;
          } else c.get(String(k));
          if (c.size > max) return false;
        }
        return true;
      }),
      { seed: 0x5eed, numRuns: 150 },
    );
  });
});

describe('probe', () => {
  const json = JSON.stringify({ format: { duration: '2', format_name: 'matroska,webm' }, streams: [video(), audio()] });

  it('runs ffprobe with the input options before the output options, and caches by file and tools', async () => {
    const d = freshDir();
    const file = join(d, 'a.mkv');
    writeFileSync(file, Buffer.from('\x1aE\xdf\xa3 matroska', 'latin1'));
    fake.reply = () => exited(json);
    const tools = { ffprobe: 'ffprobe-x', version: 'v1', stamp: 'stamp-1' };
    const n = probeCache.size;
    const a = await probe(tools, file);
    expect(fake.requests).toEqual([
      {
        command: 'ffprobe-x',
        timeoutMs: 30000,
        signal: undefined,
        args: [
          '-v',
          'error',
          '-protocol_whitelist',
          'file',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          '-i',
          file,
        ],
      },
    ]);
    expect(a.formatName).toBe('matroska,webm');
    if (a.video) (a.video as { width?: number }).width = 1;
    const b = await probe(tools, file);
    expect(fake.requests).toHaveLength(1);
    expect(b.video?.width).toBe(1920);
    expect(probeCache.size).toBe(n + 1);
    await probe({ ...tools, version: 'v2' }, file);
    expect(fake.requests).toHaveLength(2);
  });

  it('gives URLs 60 s, never caches them, and refuses local manifests', async () => {
    fake.reply = () => exited(json);
    const url = { url: 'https://cdn.test/a.m3u8' };
    await probe({ ffprobe: 'ffprobe-x', stamp: 's' }, url);
    await probe({ ffprobe: 'ffprobe-x', stamp: 's' }, url);
    expect(fake.requests.map((r) => r.timeoutMs)).toEqual([60000, 60000]);
    expect(fake.requests[0]?.args.slice(-2)).toEqual(['-i', url.url]);
    const d = freshDir();
    writeFileSync(join(d, 'list.mp4'), '#EXTM3U\n');
    await expect(probe({ ffprobe: 'ffprobe-x' }, join(d, 'list.mp4'))).rejects.toThrow('text playlist or manifest');
    expect(fake.requests).toHaveLength(2);
  });

  it('reports ffprobe failures and honours the abort signal', async () => {
    fake.reply = () => exited('', 1, '  moov atom not found\n');
    await expect(probe({ ffprobe: 'ffprobe-x' }, join(dir, 'missing.mp4'))).rejects.toThrow(
      'ffprobe failed: moov atom not found',
    );
    fake.reply = () => exited('', 1, '');
    await expect(probe({ ffprobe: 'ffprobe-x' }, join(dir, 'missing.mp4'))).rejects.toThrow('ffprobe failed: 1');
    const ac = new AbortController();
    ac.abort();
    await expect(probe({ ffprobe: 'ffprobe-x' }, join(dir, 'missing.mp4'), ac.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});
