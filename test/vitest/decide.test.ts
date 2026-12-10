import { describe, expect, it } from 'vitest';
import {
  FAILED_KEY,
  FAILED_TTL_MS,
  FRAME_SERVER_BPS,
  FRAME_SERVER_HEIGHT,
  SPEED_KEY,
  TRANSPORT_BPS,
  addFailed,
  builtinSpeed,
  decide,
  defaultMethod,
  describe as describeStream,
  failedBefore,
  nativeEstimate,
  nativeMethod,
  probeEntry,
  recordSpeed,
  streamHeight,
  transportFps,
  vendorMethod,
  videoClass,
  webcodecsPlays,
} from '../../src/ts/decide';
import type { DecideContext, FailedList, ProbeRecord, ProbeTry, SpeedTable, VideoInfo } from '../../src/ts/decide';

const tried = (list: readonly (readonly [string, number])[]): ProbeTry[] =>
  list.map(([method, fps]) => ({ method, ok: fps > 0, fps }));

/** A laptop with an Intel iGPU: GPU paths download at ~55-70 fps in 4K, the CPU is faster. */
const probe: ProbeRecord = {
  results: {
    'h264/8/1080': {
      method: 'd3d11va',
      tried: tried([
        ['d3d11va', 163],
        ['qsv', 97],
        ['dxva2', 232],
        ['none', 586],
      ]),
    },
    'hevc/10/1080': {
      method: 'd3d11va',
      tried: tried([
        ['d3d11va', 110],
        ['qsv', 81],
        ['dxva2', 248],
        ['none', 591],
      ]),
    },
    'hevc/10/2160': {
      method: 'dxva2',
      tried: tried([
        ['d3d11va', 58],
        ['qsv', 43],
        ['dxva2', 64],
        ['none', 142],
      ]),
    },
    'av1/8/2160': {
      method: 'none',
      tried: tried([
        ['d3d11va', 0],
        ['none', 20],
      ]),
    },
    'prores/10/1080': { method: 'none', tried: tried([['none', 293]]) },
    'vp9/8/1080': {
      method: 'qsv',
      tried: tried([
        ['qsv', 118],
        ['none', 1262],
      ]),
    },
  },
};

const video = (codec: string, pixFmt: string | undefined, width: number, height: number, fps = 30): VideoInfo => ({
  codec,
  pixFmt,
  width,
  height,
  fps,
});
const hevc4k = video('hevc', 'yuv420p10le', 3840, 2160);
const base: DecideContext = {
  setting: 'auto',
  trusted: true,
  tools: { ffmpeg: 'ffmpeg' },
  probe,
  failed: false,
  gpu: true,
};
const go = (over: DecideContext) => decide({ ...base, ...over });

describe('decide', () => {
  it.each<[string, DecideContext, RegExp]>([
    ['the built-in setting', { setting: 'builtin', video: hevc4k }, /setting: built-in/],
    ['pixel tools', { fullRes: true, video: hevc4k }, /full resolution/],
    ['Restricted Mode', { trusted: false, video: hevc4k }, /Restricted Mode/],
    ['no ffmpeg', { tools: null, video: hevc4k }, /not installed/],
    ['an earlier native failure', { failed: true, video: hevc4k }, /failed on this file/],
    ['an SSH window', { remote: 'ssh-remote', video: hevc4k }, /remote window \(ssh-remote\)/],
    [
      'a dev container, even with ffmpeg set',
      { remote: 'dev-container', setting: 'ffmpeg', video: hevc4k },
      /raw frames/,
    ],
    ['sound only', { video: null }, /no video stream/],
  ])('keeps the built-in decoder for %s', (_name, over, reason) => {
    const d = go(over);
    expect(d.use).toBe('builtin');
    expect(d.method).toBeNull();
    expect(d.reason).toMatch(reason);
  });

  it.each([
    ['h264', 'yuv420p'],
    ['h264', 'yuvj420p'],
    ['h264', undefined],
    ['vp8', 'yuv420p'],
  ])('leaves %s %s to WebCodecs', (codec, pixFmt) => {
    const d = go({ video: video(codec, pixFmt, 3840, 2160) });
    expect(d).toMatchObject({ use: 'builtin', method: null });
    expect(d.reason).toMatch(/GPU decoder \(WebCodecs\)/);
  });

  it('plays WSL natively, as a local window', () => {
    expect(go({ remote: 'wsl', video: hevc4k }).use).toBe('native');
  });

  it('lets the ffmpeg setting reach WSL but never an SSH window', () => {
    expect(go({ setting: 'ffmpeg', remote: 'wsl', video: video('h264', 'yuv420p', 1920, 1080) }).use).toBe('native');
    expect(go({ setting: 'ffmpeg', remote: 'ssh-remote', video: video('h264', 'yuv420p', 1920, 1080) }).use).toBe(
      'builtin',
    );
  });

  it('plays light HEVC and unprobed codecs natively too, with the common method', () => {
    expect(go({ video: video('hevc', 'yuv420p', 1280, 720) }).use).toBe('native');
    expect(go({ video: video('mpeg2video', 'yuv420p', 1920, 1080) })).toMatchObject({
      use: 'native',
      method: 'd3d11va',
    });
    for (const [codec, pixFmt] of [
      ['h264', 'yuv420p10le'],
      ['h264', 'yuv422p'],
    ] as const) {
      expect(go({ video: video(codec, pixFmt, 1920, 1080) }).use).toBe('native');
    }
  });

  it('lets a GPU test result win over the vendor guess', () => {
    const d = go({ hw: { os: 'win32', gpus: [{ vendor: 'nvidia' }] }, video: hevc4k });
    expect(d.guessed).toBeFalsy();
    expect(d.method).toBe('dxva2');
  });

  it('with no GPU test and GPUs known, guesses per vendor and honours gpuDecoding off and the ffmpeg setting', () => {
    const nvidia = { os: 'win32', gpus: [{ vendor: 'nvidia' }] };
    expect(
      go({ probe: null, hw: { os: 'win32', gpus: [{ vendor: 'intel' }, { vendor: 'nvidia' }] }, video: hevc4k }),
    ).toMatchObject({ method: 'cuda', guessed: true });
    expect(go({ probe: null, hw: nvidia, setting: 'ffmpeg', video: video('h264', 'yuv420p', 1920, 1080) }).method).toBe(
      'cuda',
    );
    expect(go({ probe: null, hw: nvidia, gpu: false, video: hevc4k }).method).toBe('none');
    expect(go({ probe: null, gpu: false, video: video('prores', 'yuv422p10le', 1920, 1080) }).method).toBe('none');
    expect(go({ probe: null, video: video('h264', 'yuv420p', 1920, 1080) }).use).toBe('builtin');
    expect(go({ probe: null, setting: 'ffmpeg', video: video('h264', 'yuv420p', 1920, 1080) }).method).toBe('auto');
  });

  it('names the 1440p cap and does not mention a cap for 4K30 over the frame server', () => {
    expect(go({ video: hevc4k, maxHeight: 1440 }).reason).toMatch(/~27 fps .*capped by sending 1440p/);
    const stream = go({ video: hevc4k, maxHeight: 2160, transport: 'stream' }).reason;
    expect(stream).toMatch(/ffmpeg \w+ ~\d+ fps \(probe hevc\/10\/2160/);
    expect(stream).not.toMatch(/1080p/);
  });

  it('forces native with the ffmpeg setting, even for WebCodecs-friendly video', () => {
    expect(go({ setting: 'ffmpeg', video: video('h264', 'yuv420p', 1920, 1080) })).toEqual({
      use: 'native',
      method: 'd3d11va',
      guessed: false,
      reason: 'setting: ffmpeg',
    });
  });

  it('guesses the vendor method with the ffmpeg setting and no GPU test yet', () => {
    const d = go({ setting: 'ffmpeg', probe: null, hw: { os: 'win32', gpus: [{ vendor: 'nvidia' }] }, video: hevc4k });
    expect(d).toEqual({ use: 'native', method: 'cuda', guessed: true, reason: 'setting: ffmpeg' });
  });

  it('takes the first comfortable method from the probe', () => {
    const d = go({ video: video('hevc', 'yuv420p10le', 1920, 1080), transport: 'stream' });
    expect(d).toEqual({
      use: 'native',
      method: 'd3d11va',
      reason: 'hevc/10/1080: ffmpeg d3d11va ~110 fps (probe hevc/10/1080)',
    });
    expect(go({ video: hevc4k }).method).toBe('dxva2');
  });

  it('names the transport cap when frames are scaled down for the editor', () => {
    expect(go({ video: hevc4k }).reason).toMatch(
      /~48 fps \(probe hevc\/10\/2160, capped by sending 1080p frames to the editor\)$/,
    );
    expect(go({ video: hevc4k, maxHeight: 2160, transport: 'stream' }).reason).toMatch(
      /~32 fps .*capped by sending 2160p frames/,
    );
  });

  it('falls back to the CPU when the GPU paths are too slow for 60 fps', () => {
    expect(go({ video: video('hevc', 'yuv420p10le', 3840, 2160, 60) }).method).toBe('none');
  });

  it('says why it could not estimate', () => {
    expect(go({ gpu: false, video: hevc4k }).reason).toBe('hevc/10/2160: ffmpeg (gpuDecoding off)');
    expect(go({ probe: null, video: hevc4k }).reason).toBe(
      "hevc/10/2160: ffmpeg (GPU test not run yet: ffmpeg's own pick)",
    );
    expect(go({ probe: null, hw: { os: 'win32', gpus: [{ vendor: 'amd' }] }, video: hevc4k })).toMatchObject({
      method: 'd3d11va',
      guessed: true,
      reason: 'hevc/10/2160: ffmpeg (GPU test not run yet: d3d11va for this GPU)',
    });
    expect(go({ probe: { results: {} }, video: hevc4k })).toMatchObject({
      method: 'none',
      guessed: false,
      reason: 'hevc/10/2160: ffmpeg (hevc/10/2160 not probed)',
    });
  });
});

describe('probeEntry', () => {
  it('returns null without results', () => {
    expect(probeEntry(null, hevc4k)).toBeNull();
    expect(probeEntry({}, hevc4k)).toBeNull();
  });

  it('scales the exact class by pixels', () => {
    expect(probeEntry(probe, hevc4k)).toMatchObject({ cls: 'hevc/10/2160', from: 'hevc/10/2160', scale: 1 });
  });

  it('borrows the other resolution, then the other depth', () => {
    const hd = probeEntry(probe, video('hevc', 'yuv420p10le', 1280, 720));
    expect(hd).toMatchObject({ cls: 'hevc/10/1080', from: 'hevc/10/1080' });
    expect(hd?.scale).toBeCloseTo((1920 * 1080) / (1280 * 720));
    expect(probeEntry(probe, video('av1', 'yuv420p10le', 1920, 1080))).toMatchObject({
      cls: 'av1/10/1080',
      from: 'av1/8/2160',
      scale: 4,
    });
  });

  it('measures intermediate codecs against ProRes', () => {
    expect(probeEntry(probe, video('dnxhd', 'yuv422p10le', 1920, 1080))?.from).toBe('prores/10/1080');
  });

  it('skips classes no method works for', () => {
    expect(probeEntry({ results: { 'hevc/10/2160': { method: null, tried: [] } } }, hevc4k)).toBeNull();
  });
});

describe('nativeEstimate', () => {
  it('reports the method, speed, real-time factor and source class', () => {
    expect(nativeEstimate(probe, hevc4k)).toEqual({ method: 'dxva2', fps: 64, factor: 2.13, from: 'hevc/10/2160' });
  });

  it('keeps an earlier method unless a later one is 1.3x faster', () => {
    const record: ProbeRecord = {
      results: {
        'hevc/8/1080': {
          method: 'a',
          tried: tried([
            ['a', 50],
            ['b', 60],
            ['c', 70],
          ]),
        },
      },
    };
    expect(nativeEstimate(record, video('hevc', 'yuv420p', 1920, 1080, 60))?.method).toBe('c');
    const close: ProbeRecord = {
      results: {
        'hevc/8/1080': {
          method: 'a',
          tried: tried([
            ['a', 50],
            ['b', 60],
          ]),
        },
      },
    };
    expect(nativeEstimate(close, video('hevc', 'yuv420p', 1920, 1080, 60))?.method).toBe('a');
  });

  it('scales by pixels from the nearest class', () => {
    expect(nativeEstimate(probe, video('hevc', 'yuv420p10le', 2560, 1440))).toMatchObject({
      fps: 62,
      method: 'd3d11va',
      from: 'hevc/10/1080',
    });
    expect(nativeEstimate(probe, video('hevc', 'yuv420p', 1920, 1080))).not.toBeNull();
    expect(nativeEstimate(probe, video('dnxhd', 'yuv422p10le', 1920, 1080))?.method).toBe('none');
  });

  describe('with the bit rate of the file', () => {
    const light: ProbeRecord = {
      results: {
        'hevc/10/2160': {
          method: 'qsv',
          bpp: 0.004,
          tried: tried([
            ['d3d11va', 55],
            ['qsv', 100],
            ['none', 250],
          ]),
        },
      },
    };
    const heavy4k = (bitRate: number, fps = 30): VideoInfo => ({
      ...video('hevc', 'yuv420p10le', 3840, 2160, fps),
      bitRate,
    });

    it('slows software estimates for a file heavier than the test clip, and leaves GPU ones alone', () => {
      expect(nativeEstimate(light, heavy4k(12e6), false)).toMatchObject({ method: 'none', fps: 79 });
      expect(nativeEstimate(light, heavy4k(12e6))?.method).toBe('qsv');
    });

    it('prefers a GPU path that is clearly better than the slowed CPU', () => {
      expect(nativeEstimate(light, heavy4k(60e6, 60))).toMatchObject({ method: 'qsv', fps: 100 });
    });

    it('keeps the earlier method when a later one is not 1.3x faster', () => {
      const close: ProbeRecord = {
        results: {
          'h264/8/2160': {
            method: 'd3d11va',
            bpp: 0.006,
            tried: tried([
              ['d3d11va', 50],
              ['dxva2', 58],
              ['none', 150],
            ]),
          },
        },
      };
      expect(nativeEstimate(close, { ...video('h264', 'yuv420p', 3840, 2160), bitRate: 18e6 })?.method).toBe('d3d11va');
    });
  });

  it('uses only the CPU without GPU decoding', () => {
    expect(nativeEstimate(probe, hevc4k, false)?.method).toBe('none');
  });

  it('returns null when nothing worked', () => {
    const record: ProbeRecord = { results: { 'hevc/10/2160': { method: 'x', tried: tried([['x', 0]]) } } };
    expect(nativeEstimate(record, hevc4k)).toBeNull();
  });
});

describe('defaultMethod and vendorMethod', () => {
  it('picks the most common 1080 method, swapping qsv for its fallback', () => {
    expect(defaultMethod(probe)).toBe('d3d11va');
    const qsvOnly: ProbeRecord = {
      results: {
        'vp9/8/1080': {
          method: 'qsv',
          tried: tried([
            ['qsv', 118],
            ['none', 1262],
          ]),
        },
      },
    };
    expect(defaultMethod(qsvOnly)).toBe('none');
  });

  it('defaults without a record or without the GPU', () => {
    expect(defaultMethod(null)).toBe('auto');
    expect(defaultMethod(probe, false)).toBe('none');
    expect(defaultMethod({ results: {} })).toBe('none');
  });

  it.each([
    [{ os: 'win32', gpus: [{ vendor: 'nvidia' }, { vendor: 'intel' }] }, 'cuda'],
    [{ os: 'win32', gpus: [{ vendor: 'intel' }] }, 'qsv'],
    [{ os: 'win32', gpus: [{ vendor: 'amd' }] }, 'd3d11va'],
    [{ os: 'win32', gpus: [] }, 'auto'],
    [{ os: 'linux', gpus: [{ vendor: 'nvidia' }] }, 'cuda'],
    [{ os: 'linux', gpus: [{ vendor: 'intel' }] }, 'auto'],
    [{ os: 'darwin', gpus: [{ vendor: 'apple' }] }, 'auto'],
    [{ os: 'win32' }, 'auto'],
  ])('maps %j to %s', (hw, method) => {
    expect(vendorMethod(hw)).toBe(method);
  });

  it('nativeMethod honours gpuDecoding off', () => {
    expect(nativeMethod(probe, hevc4k, false)).toEqual({ method: 'none', est: null });
    expect(nativeMethod(probe, null, true)).toEqual({ method: 'd3d11va', est: null });
  });
});

describe('transport', () => {
  it('counts frames per second through each transport', () => {
    const v = { width: 3840, height: 2160 };
    expect(transportFps(v)).toBe(Math.round(TRANSPORT_BPS / (1920 * 1080 * 1.5)));
    expect(transportFps(v, 2160, 'stream')).toBe(Math.round(FRAME_SERVER_BPS / (3840 * 2160 * 1.5)));
  });

  it('streams 4K30 whole and steps 4K60 down to 1440p', () => {
    expect(streamHeight({ width: 3840, height: 2160, fps: 30 })).toBe(2160);
    expect(streamHeight({ width: 3840, height: 2160, fps: 60 })).toBe(1440);
    expect(streamHeight({ width: 7680, height: 4320, fps: 120 })).toBe(1080);
    expect(streamHeight({ width: 7680, height: 4320, fps: 30 })).toBe(2160);
    expect(streamHeight({ width: 2560, height: 1440, fps: 120 })).toBe(1080);
    expect(streamHeight({ width: 1920, height: 1080, fps: 60 })).toBe(2160);
    expect(streamHeight({ width: 3840, height: 2160, fps: 30000 / 1001 })).toBe(2160);
    expect(streamHeight(null)).toBe(FRAME_SERVER_HEIGHT);
    expect(streamHeight({ width: 0, height: 0 })).toBe(FRAME_SERVER_HEIGHT);
  });
});

describe('webcodecsPlays', () => {
  it.each<[VideoInfo | null, boolean]>([
    [video('h264', 'yuv420p', 1, 1), true],
    [video('h264', 'yuvj420p', 1, 1), true],
    [video('h264', undefined, 1, 1), true],
    [video('vp8', 'yuv422p', 1, 1), true],
    [video('h264', 'yuv420p10le', 1, 1), false],
    [video('h264', 'yuv422p', 1, 1), false],
    [video('hevc', 'yuv420p', 1, 1), false],
    [null, false],
  ])('%j -> %s', (v, plays) => {
    expect(webcodecsPlays(v)).toBe(plays);
  });
});

describe('built-in speed records', () => {
  const sample = { codec: 'hevc', depth: 10, width: 3840, height: 2160 };

  it('starts, smooths and caps the count', () => {
    let speeds: SpeedTable = recordSpeed(undefined, { ...sample, ratio: 0.5 }, 1);
    expect(speeds).toEqual({ 'hevc/10/2160': { ratio: 0.5, n: 1, at: 1 } });
    speeds = recordSpeed(speeds, { ...sample, ratio: 1 }, 2);
    expect(speeds['hevc/10/2160']).toEqual({ ratio: 0.65, n: 2, at: 2 });
    expect(
      recordSpeed({ 'hevc/10/2160': { ratio: 1, n: 1000, at: 0 } }, { ...sample, ratio: 1 }, 3)['hevc/10/2160']?.n,
    ).toBe(1000);
  });

  it('counts real time as at least 1 and ignores empty samples', () => {
    expect(recordSpeed({}, { ...sample, ratio: 0.4, realtime: true }, 1)['hevc/10/2160']?.ratio).toBe(1);
    const before: SpeedTable = { x: { ratio: 1, n: 1, at: 0 } };
    expect(recordSpeed(before, { ...sample, ratio: 0 })).toBe(before);
    expect(recordSpeed(null, { ...sample })).toEqual({});
  });

  it('does not mutate its input', () => {
    const before: SpeedTable = {};
    recordSpeed(before, { ...sample, ratio: 2 }, 1);
    expect(before).toEqual({});
  });

  it('reads a speed back by class', () => {
    const speeds: SpeedTable = {
      'hevc/10/2160': { ratio: 0.8, n: 3, at: 0 },
      'h264/8/1080': { ratio: 2, n: 0, at: 0 },
    };
    expect(builtinSpeed(speeds, hevc4k)).toBe(0.8);
    expect(builtinSpeed(speeds, video('h264', 'yuv420p', 1920, 1080))).toBeNull();
    expect(builtinSpeed(null, hevc4k)).toBeNull();
    expect(videoClass(hevc4k)).toBe('hevc/10/2160');
  });

  it('keeps its storage key stable', () => {
    expect(SPEED_KEY).toBe('videoPreviewEnhanced.builtinSpeed');
  });
});

describe('describe', () => {
  it.each([
    [{ codec: 'hevc', depth: 10, width: 3840, height: 2160 }, 'HEVC 10-bit 4K'],
    [{ codec: 'h264', depth: 8, width: 1920, height: 1080 }, 'H.264 1080p'],
    [{ codec: 'h264', depth: 8, width: 1440, height: 1080 }, 'H.264 1080p'],
    [{ codec: 'av1', depth: 8, width: 2560, height: 1440 }, 'AV1 1440p'],
    [{ codec: 'mpeg2video', depth: 8, width: 720, height: 576 }, 'MPEG-2 576p'],
    [{ codec: 'theora', depth: 8, width: 640, height: 360 }, 'THEORA 360p'],
  ])('%j -> %s', (s, text) => {
    expect(describeStream(s)).toBe(text);
  });
});

describe('native failure cache', () => {
  const st = { size: 10, mtimeMs: 5 };

  it('matches only the same size and time', () => {
    const list = addFailed(undefined, 'a.mkv', st, new Error('boom'), 7);
    expect(list['a.mkv']).toEqual({ size: 10, mtime: 5, at: 7, error: 'Error: boom' });
    expect(failedBefore(list, 'a.mkv', st, undefined, 8)).toBe(true);
    expect(failedBefore(list, 'a.mkv', { size: 11, mtimeMs: 5 }, undefined, 8)).toBe(false);
    expect(failedBefore(list, 'a.mkv', null)).toBe(false);
    expect(failedBefore(list, 'b.mkv', st)).toBe(false);
    expect(failedBefore(null, 'a.mkv', st)).toBe(false);
  });

  it('forgets a failure after its age limit or from another build', () => {
    const list = addFailed(undefined, 'a.mkv', st, 'boom', 1000, '1.2.3');
    expect(list['a.mkv']?.build).toBe('1.2.3');
    expect(failedBefore(list, 'a.mkv', st, '1.2.3', 1000 + FAILED_TTL_MS - 1)).toBe(true);
    expect(failedBefore(list, 'a.mkv', st, '1.2.3', 1000 + FAILED_TTL_MS)).toBe(false);
    expect(failedBefore(list, 'a.mkv', st, '1.2.4', 2000)).toBe(false);
    expect(failedBefore({ 'a.mkv': { size: 10, mtime: 5, at: 1000, error: '' } }, 'a.mkv', st, '1.2.3', 2000)).toBe(
      false,
    );
  });

  it('truncates errors and keeps the 100 newest', () => {
    expect(addFailed({}, 'x', st, 'e'.repeat(400), 0).x?.error).toHaveLength(300);
    let list: FailedList = {};
    for (let i = 0; i < 105; i++) list = addFailed(list, `f${i}`, st, '', i);
    expect(Object.keys(list)).toHaveLength(100);
    expect(list.f0).toBeUndefined();
    expect(list.f104).toBeDefined();
    expect(FAILED_KEY).toBe('videoPreviewEnhanced.nativeRejectedMedia');
  });
});
