import { createRequire } from 'node:module';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunTool, ToolResult } from '../../src/ts/setup';
import * as tp from '../../src/ts/transcode_probe';
import type { EncoderChoice, EncoderStore, EncoderTools } from '../../src/ts/transcode_probe';

const listing = (...encoders: string[]): string =>
  ['Encoders:', ' ------', ...encoders.map((e) => ` V....D ${e}             H.264 encoder`)].join('\n');

const NVENC_DRIVER = [
  '[h264_nvenc @ 000001] Driver does not support the required nvenc API version. Required: 13.0 Found: 12.1',
  '[h264_nvenc @ 000001] The minimum required Nvidia driver for nvenc is 570.0 or newer',
  'Error while opening encoder - maybe incorrect parameters',
].join('\n');

interface Probe {
  readonly cmd: string;
  readonly args: readonly string[];
}

/** A fake ffmpeg: `-encoders` lists `encoders`; a test encode succeeds unless `fail` has its encoder (or encoder@device). */
const fakeFfmpeg = (
  encoders: readonly string[],
  fail: Record<string, ToolResult> = {},
  list?: ToolResult,
): { run: RunTool; probes: Probe[] } => {
  const probes: Probe[] = [];
  const run: RunTool = async (cmd, args) => {
    if (args.includes('-encoders')) return list ?? { code: 0, stdout: listing(...encoders), stderr: '' };
    probes.push({ cmd, args });
    const enc = args[args.indexOf('-c:v') + 1] ?? '';
    const device = args.includes('-vaapi_device') ? args[args.indexOf('-vaapi_device') + 1] : undefined;
    return fail[device ? `${enc}@${device}` : enc] ?? { code: 0, stdout: '', stderr: '' };
  };
  return { run, probes };
};

/** globalState over a Map. */
class MapStore implements EncoderStore {
  readonly data = new Map<string, Record<string, EncoderChoice>>();
  updates = 0;
  failing = false;

  get(key: string): Record<string, EncoderChoice> | undefined {
    return this.data.get(key);
  }

  async update(key: string, value: Record<string, EncoderChoice>): Promise<void> {
    this.updates++;
    if (this.failing) throw new Error('storage gone');
    this.data.set(key, value);
  }
}

let seq = 0;
/** The encoder cache lives for the module's lifetime, so each test gets its own ffmpeg path. */
const freshTools = (): EncoderTools => ({ ffmpeg: `/opt/ff-${++seq}/ffmpeg`, version: 'ffmpeg version 8.1' });

beforeEach(() => {
  vi.stubEnv('VPE_RS_ENCODER', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('platformEncoders and renderNodes', () => {
  it('lists the GPU encoders to try per platform, in order', () => {
    expect(tp.platformEncoders('win32')).toEqual(['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf']);
    expect(tp.platformEncoders('darwin')).toEqual(['h264_videotoolbox']);
    expect(tp.platformEncoders('linux')).toEqual(['h264_nvenc', 'h264_vaapi']);
    expect(tp.platformEncoders('freebsd')).toEqual(['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi']);
    expect(tp.platformEncoders()).toEqual(tp.platformEncoders(process.platform));
  });

  it('looks for render nodes on Linux only', () => {
    expect(tp.renderNodes('win32')).toEqual([]);
    expect(tp.renderNodes('darwin')).toEqual([]);
    const nodes = tp.renderNodes('linux');
    expect(nodes.every((n) => /^\/dev\/dri\/renderD\d+$/.test(n))).toBe(true);
    expect([...nodes].sort()).toEqual(nodes);
  });
});

describe('cpuEncoder', () => {
  it('prefers libx264, then libopenh264', () => {
    expect(tp.cpuEncoder(listing('libopenh264', 'libx264'))).toBe('libx264');
    expect(tp.cpuEncoder(listing('libopenh264'))).toBe('libopenh264');
    expect(tp.cpuEncoder(listing('libx264rgb'))).toBeNull();
    expect(tp.cpuEncoder('')).toBeNull();
    expect(tp.cpuEncoder(undefined)).toBeNull();
  });
});

describe('parseNvencDriverError', () => {
  it('reads the API versions and the minimum driver', () => {
    expect(tp.parseNvencDriverError(NVENC_DRIVER)).toEqual({
      requiredApi: '13.0',
      foundApi: '12.1',
      minDriver: '570.0',
    });
  });

  it('accepts either half alone', () => {
    expect(tp.parseNvencDriverError('Required: 13.1 Found: 13.0')).toEqual({
      requiredApi: '13.1',
      foundApi: '13.0',
      minDriver: null,
    });
    expect(tp.parseNvencDriverError('The minimum required Nvidia driver for nvenc is 610.0')).toEqual({
      requiredApi: null,
      foundApi: null,
      minDriver: '610.0',
    });
    expect(tp.parseNvencDriverError('Driver does not support the required NVENC API version')).toEqual({
      requiredApi: null,
      foundApi: null,
      minDriver: null,
    });
  });

  it('returns null for other failures', () => {
    expect(tp.parseNvencDriverError('No capable devices found')).toBeNull();
    expect(tp.parseNvencDriverError('')).toBeNull();
    expect(tp.parseNvencDriverError(null)).toBeNull();
  });
});

describe('probeEncoder', () => {
  it('takes the first GPU encoder that opens a test frame', async () => {
    const { run, probes } = fakeFfmpeg(['libx264', 'h264_nvenc', 'h264_qsv', 'h264_amf']);
    const r = await tp.probeEncoder('ff', run, { platform: 'win32', nodes: [] });
    expect(r).toEqual({
      encoder: 'h264_nvenc',
      hw: true,
      device: undefined,
      tried: [{ encoder: 'h264_nvenc', device: undefined, ok: true, error: undefined }],
      cpu: 'libx264',
      driverNotice: null,
    });
    expect(probes).toHaveLength(1);
    expect(probes[0]?.cmd).toBe('ff');
    const args = probes[0]?.args ?? [];
    expect(args.slice(0, 10)).toEqual([
      '-hide_banner',
      '-nostdin',
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=s=256x256:r=30:d=0.2',
      '-vf',
      'format=yuv420p',
    ]);
    expect(args.slice(10, 12)).toEqual(['-c:v', 'h264_nvenc']);
    expect(args.slice(-5)).toEqual(['-frames:v', '3', '-f', 'null', '-']);
  });

  it('keeps the NVENC driver notice when a later encoder works', async () => {
    const { run } = fakeFfmpeg(['h264_nvenc', 'h264_qsv', 'libopenh264'], {
      h264_nvenc: { code: 1, stderr: NVENC_DRIVER },
    });
    const r = await tp.probeEncoder('ff', run, { platform: 'win32', nodes: [] });
    expect(r.encoder).toBe('h264_qsv');
    expect(r.cpu).toBe('libopenh264');
    expect(r.driverNotice).toEqual({ requiredApi: '13.0', foundApi: '12.1', minDriver: '570.0' });
    expect(r.tried).toEqual([
      {
        encoder: 'h264_nvenc',
        device: undefined,
        ok: false,
        error: 'Driver does not support the required nvenc API version. Required: 13.0 Found: 12.1',
      },
      { encoder: 'h264_qsv', device: undefined, ok: true, error: undefined },
    ]);
  });

  it('falls back to the CPU encoder with every failed attempt', async () => {
    const { run } = fakeFfmpeg(['h264_amf', 'h264_mf', 'libx264'], {
      h264_amf: { code: 1, stderr: 'some line\nlast line\n' },
      h264_mf: { code: null },
    });
    const r = await tp.probeEncoder('ff', run, { platform: 'win32', nodes: [] });
    expect(r).toEqual({
      encoder: 'libx264',
      hw: false,
      cpu: 'libx264',
      driverNotice: null,
      tried: [
        { encoder: 'h264_amf', device: undefined, ok: false, error: 'last line' },
        { encoder: 'h264_mf', device: undefined, ok: false, error: 'null' },
      ],
    });
    expect('device' in r).toBe(false);
  });

  it('tries only encoders the build lists', async () => {
    const { run, probes } = fakeFfmpeg(['h264_nvenc_extra', 'libx264']);
    const r = await tp.probeEncoder('ff', run, { platform: 'win32', nodes: [] });
    expect(probes).toEqual([]);
    expect(r).toEqual({ encoder: 'libx264', hw: false, tried: [], cpu: 'libx264', driverNotice: null });
  });

  it('tries VA-API on each render node, also off Linux when nodes are given', async () => {
    const { run, probes } = fakeFfmpeg(['h264_vaapi'], {
      'h264_vaapi@/dev/dri/renderD128': { code: 1, stderr: '[h264_vaapi @ 0x1] No VA display' },
    });
    const r = await tp.probeEncoder('ff', run, {
      platform: 'darwin',
      nodes: ['/dev/dri/renderD128', '/dev/dri/renderD129'],
    });
    expect(r.encoder).toBe('h264_vaapi');
    expect(r.device).toBe('/dev/dri/renderD129');
    expect(r.tried.map((t) => [t.device, t.ok, t.error])).toEqual([
      ['/dev/dri/renderD128', false, 'No VA display'],
      ['/dev/dri/renderD129', true, undefined],
    ]);
    expect(probes[0]?.args.slice(4, 6)).toEqual(['-vaapi_device', '/dev/dri/renderD128']);
    const none = await tp.probeEncoder('ff', fakeFfmpeg(['h264_vaapi']).run, { platform: 'linux', nodes: [] });
    expect(none.tried).toEqual([]);
  });

  it('throws when ffmpeg cannot list its encoders', async () => {
    const { run } = fakeFfmpeg([], {}, { code: 1, stderr: ' broken \n' });
    await expect(tp.probeEncoder('ff', run, { platform: 'linux', nodes: [] })).rejects.toThrow(
      'ffmpeg -encoders failed (1): broken',
    );
  });
});

describe('encoderCacheKey', () => {
  it('keys by machine, ffmpeg, version and NVIDIA driver', () => {
    expect(tp.encoderCacheKey({ ffmpeg: '/f', version: 'v1' }, '581.15', 'wsl:abc')).toBe('wsl:abc|/f|v1|nv:581.15');
    expect(tp.encoderCacheKey({ ffmpeg: '/f' }, null, 'm')).toBe('m|/f|');
    expect(tp.encoderCacheKey({ ffmpeg: '/f' })).toBe(`${os.hostname()}|/f|`);
  });
});

describe('encoderFor', () => {
  it('uses VPE_RS_ENCODER without probing', async () => {
    vi.stubEnv('VPE_RS_ENCODER', 'h264_qsv');
    const { run, probes } = fakeFfmpeg([]);
    expect(await tp.encoderFor(freshTools(), run, null)).toEqual({
      encoder: 'h264_qsv',
      hw: true,
      cpu: 'libx264',
      driverNotice: null,
    });
    vi.stubEnv('VPE_RS_ENCODER', 'libopenh264');
    expect((await tp.encoderFor(freshTools(), run, null)).hw).toBe(false);
    expect(probes).toEqual([]);
  });

  it('probes once, remembers a GPU choice and saves it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1000);
    const tools = freshTools();
    const store = new MapStore();
    const logs: string[] = [];
    const { run, probes } = fakeFfmpeg(['h264_nvenc', 'libx264']);
    const a = await tp.encoderFor(tools, run, store, (m) => logs.push(m), {
      platform: 'win32',
      nodes: [],
      machine: 'm1',
    });
    expect(a).toEqual({
      v: tp.ENCODER_CACHE_VER,
      encoder: 'h264_nvenc',
      hw: true,
      device: undefined,
      cpu: 'libx264',
      driverNotice: null,
      at: 1000,
    });
    expect(logs).toEqual([`remote stream encoder on ${os.hostname()}: h264_nvenc, tested in 0 ms: h264_nvenc ok`]);
    const key = tp.encoderCacheKey(tools, undefined, 'm1');
    expect(store.get(tp.ENCODER_KEY)?.[key]).toEqual(a);
    const b = await tp.encoderFor(tools, run, store, undefined, { platform: 'win32', nodes: [], machine: 'm1' });
    expect(b).toBe(a);
    expect(probes).toHaveLength(1);
  });

  it('shares one probe between callers that ask at the same time', async () => {
    const tools = freshTools();
    const { run, probes } = fakeFfmpeg(['h264_qsv']);
    const [a, b] = await Promise.all([
      tp.encoderFor(tools, run, null, undefined, { platform: 'win32', nodes: [] }),
      tp.encoderFor(tools, run, null, undefined, { platform: 'win32', nodes: [] }),
    ]);
    expect(a).toBe(b);
    expect(probes).toHaveLength(1);
  });

  it('reads a saved GPU choice without probing', async () => {
    const tools = freshTools();
    const store = new MapStore();
    const key = tp.encoderCacheKey(tools, '581.15', 'm2');
    store.data.set(tp.ENCODER_KEY, {
      [key]: { v: tp.ENCODER_CACHE_VER, encoder: 'h264_nvenc', hw: false, cpu: 'libx264', driverNotice: null, at: 5 },
    });
    const { run, probes } = fakeFfmpeg(['h264_nvenc']);
    const got = await tp.encoderFor(tools, run, store, undefined, { nvidiaDriver: '581.15', machine: 'm2' });
    expect(got).toMatchObject({ encoder: 'h264_nvenc', hw: true });
    expect(probes).toEqual([]);
    expect(store.updates).toBe(0);
  });

  it('trusts a saved no-GPU record and ignores legacy unversioned ones', async () => {
    const store = new MapStore();
    const noGpu = freshTools();
    const legacy = freshTools();
    store.data.set(tp.ENCODER_KEY, {
      [tp.encoderCacheKey(noGpu, null, 'm')]: {
        v: tp.ENCODER_CACHE_VER,
        encoder: 'libx264',
        hw: true,
        cpu: 'libx264',
        driverNotice: null,
        noGpu: true,
      },
      [tp.encoderCacheKey(legacy, null, 'm')]: {
        encoder: 'libx264',
        hw: false,
        cpu: 'libx264',
        driverNotice: null,
        noGpu: true,
      },
    });
    const { run, probes } = fakeFfmpeg(['h264_qsv']);
    expect(
      await tp.encoderFor(noGpu, run, store, undefined, { platform: 'win32', nodes: [], machine: 'm' }),
    ).toMatchObject({ encoder: 'libx264', hw: false, noGpu: true });
    expect(probes).toHaveLength(0);
    expect(
      await tp.encoderFor(legacy, run, store, undefined, { platform: 'win32', nodes: [], machine: 'm' }),
    ).toMatchObject({ encoder: 'h264_qsv', hw: true });
    expect(probes).toHaveLength(1);
  });

  it('saves "no GPU encoder in this build" for good', async () => {
    const tools = freshTools();
    const store = new MapStore();
    const { run } = fakeFfmpeg(['libx264']);
    const got = await tp.encoderFor(tools, run, store, undefined, { platform: 'win32', nodes: [], machine: 'm' });
    expect(got).toMatchObject({ encoder: 'libx264', hw: false, noGpu: true });
    expect(store.get(tp.ENCODER_KEY)?.[tp.encoderCacheKey(tools, null, 'm')]).toBe(got);
  });

  it('keeps a CPU fallback after failed GPU tries in memory for a minute only', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(10_000);
    const tools = freshTools();
    const store = new MapStore();
    const { run, probes } = fakeFfmpeg(['h264_nvenc', 'libx264'], { h264_nvenc: { code: 1, stderr: NVENC_DRIVER } });
    const opts = { platform: 'win32', nodes: [], machine: 'm' } as const;
    const first = await tp.encoderFor(tools, run, store, undefined, opts);
    expect(first).toMatchObject({ encoder: 'libx264', hw: false, driverNotice: { minDriver: '570.0' } });
    expect(first.noGpu).toBeUndefined();
    expect(store.updates).toBe(0);
    expect(tp.knownDriverNotice(tools, store, undefined, 'm')).toEqual({
      requiredApi: '13.0',
      foundApi: '12.1',
      minDriver: '570.0',
    });
    vi.setSystemTime(10_000 + 59_999);
    expect(await tp.encoderFor(tools, run, store, undefined, opts)).toBe(first);
    expect(probes).toHaveLength(1);
    vi.setSystemTime(10_000 + 60_001);
    await tp.encoderFor(tools, run, store, undefined, opts);
    expect(probes).toHaveLength(2);
  });

  it('reports no encoder when the probe fails and probes again next time', async () => {
    const tools = freshTools();
    const logs: string[] = [];
    const { run } = fakeFfmpeg([], {}, { code: 1, stderr: 'boom' });
    expect(await tp.encoderFor(tools, run, null, (m) => logs.push(m), { platform: 'linux', nodes: [] })).toEqual({
      encoder: null,
      hw: false,
      cpu: null,
      driverNotice: null,
    });
    expect(logs[0]).toBe(
      `live transcode encoder probe on ${os.hostname()} failed: ffmpeg -encoders failed (1): boom; no encoder available for this stream`,
    );
    const ok = fakeFfmpeg(['h264_nvenc']);
    expect((await tp.encoderFor(tools, ok.run, null, undefined, { platform: 'linux', nodes: [] })).encoder).toBe(
      'h264_nvenc',
    );
  });

  it('keeps the 20 newest saved records and survives a failing store', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(100_000);
    const store = new MapStore();
    const old: Record<string, EncoderChoice> = {};
    for (let i = 0; i < 25; i++)
      old[`old-${i}`] = {
        v: tp.ENCODER_CACHE_VER,
        encoder: 'h264_qsv',
        hw: true,
        cpu: null,
        driverNotice: null,
        at: i,
      };
    store.data.set(tp.ENCODER_KEY, old);
    const tools = freshTools();
    await tp.encoderFor(tools, fakeFfmpeg(['h264_qsv']).run, store, undefined, {
      platform: 'win32',
      nodes: [],
      machine: 'm',
    });
    const saved = Object.keys(store.get(tp.ENCODER_KEY) ?? {});
    expect(saved).toHaveLength(20);
    expect(saved).toContain(tp.encoderCacheKey(tools, null, 'm'));
    expect(saved).not.toContain('old-5');
    expect(saved).toContain('old-6');
    store.failing = true;
    await expect(
      tp.encoderFor(freshTools(), fakeFfmpeg(['h264_qsv']).run, store, undefined, { platform: 'win32', nodes: [] }),
    ).resolves.toMatchObject({ encoder: 'h264_qsv' });
  });
});

describe('encoderFailed and knownDriverNotice', () => {
  it('reprobes only when the failed choice is the remembered one', async () => {
    const tools = freshTools();
    const { run, probes } = fakeFfmpeg(['h264_nvenc']);
    const opts = { platform: 'linux', nodes: [], machine: 'm' } as const;
    const choice = await tp.encoderFor(tools, run, null, undefined, opts);
    tp.encoderFailed(tools, { ...choice }, undefined, 'm');
    await tp.encoderFor(tools, run, null, undefined, opts);
    expect(probes).toHaveLength(1);
    tp.encoderFailed(tools, choice, undefined, 'm');
    const again = await tp.encoderFor(tools, run, null, undefined, opts);
    expect(probes).toHaveLength(2);
    expect(again).not.toBe(choice);
    tp.encoderFailed(freshTools(), again, undefined, 'm');
  });

  it('knows a stored driver notice only for the ffmpeg and NVIDIA driver it was found with', () => {
    const tools = freshTools();
    const notice = { requiredApi: '13.1', foundApi: '13.0', minDriver: '610.00' };
    const store = new MapStore();
    store.data.set(tp.ENCODER_KEY, {
      [tp.encoderCacheKey(tools, '581.15', 'm')]: {
        v: tp.ENCODER_CACHE_VER,
        encoder: 'h264_qsv',
        hw: true,
        cpu: null,
        driverNotice: notice,
      },
    });
    expect(tp.knownDriverNotice(tools, store, '581.15', 'm')).toEqual(notice);
    expect(tp.knownDriverNotice(tools, store, '612.10', 'm')).toBeNull();
    expect(tp.knownDriverNotice(null, store, '581.15', 'm')).toBeNull();
  });

  it('reads a driver notice from memory or the store', () => {
    expect(tp.knownDriverNotice(null, null)).toBeNull();
    const tools = freshTools();
    const store = new MapStore();
    expect(tp.knownDriverNotice(tools, store, null, 'm')).toBeNull();
    const notice = { requiredApi: null, foundApi: null, minDriver: '610' };
    store.data.set(tp.ENCODER_KEY, {
      [tp.encoderCacheKey(tools, null, 'm')]: { encoder: 'h264_qsv', hw: true, cpu: null, driverNotice: notice },
    });
    expect(tp.knownDriverNotice(tools, store, null, 'm')).toBe(notice);
    expect(tp.knownDriverNotice(tools, null, null, 'm')).toBeNull();
  });
});

describe('the CommonJS module (src/transcode_probe.js)', () => {
  it('keeps every export and lets host tests stub them', () => {
    const cjs = createRequire(import.meta.url)('../../src/transcode_probe.js') as Record<string, unknown>;
    expect(Object.keys(cjs).sort()).toEqual(Object.keys(tp).sort());
    expect(cjs['ENCODER_KEY']).toBe('remoteStreamEncoders');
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
