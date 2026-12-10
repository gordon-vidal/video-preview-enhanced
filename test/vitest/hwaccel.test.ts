import { describe, expect, it } from 'vitest';
import {
  CLASS_PIXELS,
  TYPICAL_BPP,
  bitrateFactor,
  checkFallback,
  classOf,
  depthOf,
  fallbackReason,
  gpuFilter,
  inputArgs,
  inputPixFmt,
  methodMayDecode,
  methodOrder,
  previewMethods,
  psnr,
  videoBpp,
  videoFilter,
} from '../../src/ts/hwaccel';

const gpus = (...vendors: string[]) => vendors.map((vendor) => ({ vendor }));
const graphLine = (pixFmt: string) =>
  `[graph 0 input from stream 0:0 @ 000001] w:1920 h:1080 pixfmt:${pixFmt} tb:1/30 fr:30/1 sar:1/1\n`;

describe('methodOrder', () => {
  it('tries d3d11va first on Windows, then the vendors, then dxva2 and software', () => {
    expect(methodOrder({ os: 'win32', gpus: gpus('intel', 'nvidia') })).toEqual([
      'd3d11va',
      'qsv',
      'cuda',
      'dxva2',
      'none',
    ]);
    expect(methodOrder({ os: 'win32', gpus: gpus('amd') })).toEqual(['d3d11va', 'dxva2', 'none']);
    expect(methodOrder({ os: 'win32' })).toEqual(['d3d11va', 'dxva2', 'none']);
  });

  it('tries VA-API only where it was found on Linux', () => {
    expect(methodOrder({ os: 'linux', vaapi: true, gpus: gpus('nvidia') })).toEqual(['vaapi', 'cuda', 'none']);
    expect(methodOrder({ os: 'linux', gpus: gpus('intel') })).toEqual(['none']);
  });

  it('uses VideoToolbox on macOS and only software elsewhere', () => {
    expect(methodOrder({ os: 'darwin' })).toEqual(['videotoolbox', 'none']);
    expect(methodOrder({ os: 'freebsd', gpus: null })).toEqual(['none']);
  });
});

describe('previewMethods', () => {
  it('puts d3d11va last on Windows', () => {
    expect(previewMethods({ os: 'win32', gpus: gpus('nvidia') })).toEqual(['d3d12va', 'cuda', 'd3d11va']);
    expect(previewMethods({ os: 'win32', gpus: gpus('intel') })).toEqual(['d3d12va', 'd3d11va']);
  });

  it('lists only the GPU paths, never software', () => {
    expect(previewMethods({ os: 'linux', vaapi: true, gpus: gpus('nvidia') })).toEqual(['vaapi', 'cuda']);
    expect(previewMethods({ os: 'linux' })).toEqual([]);
    expect(previewMethods({ os: 'darwin' })).toEqual(['videotoolbox']);
    expect(previewMethods({ os: 'sunos' })).toEqual([]);
  });

  it('has nothing without hardware info', () => {
    expect(previewMethods(null)).toEqual([]);
    expect(previewMethods(undefined)).toEqual([]);
  });
});

describe('methodMayDecode', () => {
  it('lets software and auto decode anything', () => {
    expect(methodMayDecode('none', 'prores')).toBe(true);
    expect(methodMayDecode('auto', 'prores')).toBe(true);
  });

  it('keeps ProRes to VideoToolbox', () => {
    expect(methodMayDecode('videotoolbox', 'prores')).toBe(true);
    expect(methodMayDecode('cuda', 'prores')).toBe(false);
    expect(methodMayDecode('cuda', 'hevc')).toBe(true);
    expect(methodMayDecode('d3d11va', undefined)).toBe(true);
  });
});

describe('inputArgs', () => {
  it('adds nothing for software', () => {
    expect(inputArgs('none')).toEqual([]);
    expect(inputArgs(undefined)).toEqual([]);
    expect(inputArgs('')).toEqual([]);
  });

  it('keeps hardware surfaces for QSV and when a GPU filter follows', () => {
    expect(inputArgs('qsv')).toEqual(['-hwaccel', 'qsv', '-hwaccel_output_format', 'qsv']);
    expect(inputArgs('cuda', 'scale_cuda')).toEqual(['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda']);
    expect(inputArgs('d3d11va')).toEqual(['-hwaccel', 'd3d11va']);
    expect(inputArgs('cuda', '')).toEqual(['-hwaccel', 'cuda']);
  });
});

describe('gpuFilter', () => {
  const cudaFilters = new Set(['scale_cuda']);

  it('uses vpp_qsv for QSV unless the filter list lacks it', () => {
    expect(gpuFilter('qsv')).toBe('vpp_qsv');
    expect(gpuFilter('qsv', null)).toBe('vpp_qsv');
    expect(gpuFilter('qsv', new Set(['vpp_qsv']))).toBe('vpp_qsv');
    expect(gpuFilter('qsv', new Set(['scale_cuda']))).toBe('');
  });

  it('scales 4:2:0 8-bit and 10-bit on CUDA', () => {
    expect(gpuFilter('cuda', cudaFilters, { codec: 'hevc', pixFmt: 'yuv420p10le' })).toBe('scale_cuda');
    expect(gpuFilter('cuda', cudaFilters, { codec: 'av1', pixFmt: 'p010le' })).toBe('scale_cuda');
    expect(gpuFilter('cuda', cudaFilters, { codec: 'h264', pixFmt: 'yuv420p' })).toBe('scale_cuda');
  });

  it('keeps full range, 10-bit H.264 and 4:4:4 on the CPU path', () => {
    expect(gpuFilter('cuda', cudaFilters, { codec: 'h264', pixFmt: 'yuvj420p' })).toBe('');
    expect(gpuFilter('cuda', cudaFilters, { codec: 'h264', pixFmt: 'yuv420p10le' })).toBe('');
    expect(gpuFilter('cuda', cudaFilters, { codec: 'hevc', pixFmt: 'yuv444p' })).toBe('');
  });

  it('needs scale_cuda and a known stream', () => {
    expect(gpuFilter('cuda', new Set<string>(), { codec: 'hevc', pixFmt: 'yuv420p' })).toBe('');
    expect(gpuFilter('cuda', cudaFilters)).toBe('');
    expect(gpuFilter('cuda', cudaFilters, {})).toBe('');
    expect(gpuFilter('d3d11va', cudaFilters, { codec: 'hevc', pixFmt: 'yuv420p' })).toBe('');
  });
});

describe('videoFilter', () => {
  it('scales on the CPU for plain hwaccels', () => {
    expect(videoFilter('d3d11va', 640, 360)).toBe('scale=640:360:flags=bilinear,format=yuv420p');
    expect(videoFilter('none', 640, 360, '')).toBe('scale=640:360:flags=bilinear,format=yuv420p');
  });

  it('runs the GPU scaler and downloads its result', () => {
    expect(videoFilter('cuda', 640, 360, 'scale_cuda')).toBe(
      'scale_cuda=w=640:h=360:format=yuv420p:interp_algo=bilinear,hwdownload,format=yuv420p',
    );
    expect(videoFilter('qsv', 640, 360)).toBe('vpp_qsv=w=640:h=360:format=nv12,hwdownload,format=nv12,format=yuv420p');
  });

  it('downloads QSV surfaces in the right bit depth without vpp_qsv', () => {
    expect(videoFilter('qsv', 640, 360, '')).toBe('hwdownload,format=nv12,scale=640:360:flags=bilinear,format=yuv420p');
    expect(videoFilter('qsv', 640, 360, '', 10)).toBe(
      'hwdownload,format=p010le,scale=640:360:flags=bilinear,format=yuv420p',
    );
  });

  it('converts to another output format on the CPU', () => {
    expect(videoFilter('cuda', 64, 36, 'scale_cuda', 8, 'rgb24')).toBe('scale=64:36:flags=bilinear,format=rgb24');
    expect(videoFilter('qsv', 64, 36, 'vpp_qsv', 10, 'gray')).toBe(
      'hwdownload,format=p010le,scale=64:36:flags=bilinear,format=gray',
    );
  });
});

describe('inputPixFmt', () => {
  it('reads the filter graph input format', () => {
    expect(inputPixFmt(graphLine('nv12'))).toBe('nv12');
    expect(inputPixFmt('')).toBe('');
    expect(inputPixFmt(null)).toBe('');
  });

  it('matches a stream by its frame rate when the graph prefix is missing', () => {
    const log =
      'w:1920 h:1080 pixfmt:yuv420p tb:1/25 fr:25/1 sar:1/1\nw:1920 h:1080 pixfmt:p010le tb:1/30 fr:30/1 sar:1/1\n';
    expect(inputPixFmt(log, 30)).toBe('p010le');
    expect(inputPixFmt(log, 25)).toBe('yuv420p');
    expect(inputPixFmt(log, 60)).toBe('');
  });
});

describe('checkFallback', () => {
  it('reports software for no method', () => {
    expect(checkFallback('none', graphLine('yuv420p'))).toEqual({ hw: false, pixFmt: 'yuv420p', reason: 'software' });
    expect(checkFallback(undefined, '')).toEqual({ hw: false, pixFmt: '', reason: 'software' });
  });

  it('takes the reason from a fallback line without its [tag] prefix', () => {
    const log = `[hevc @ 0000abc] Failed setup for format d3d11: hwaccel initialisation returned error.\n${graphLine('yuv420p10le')}`;
    expect(checkFallback('d3d11va', log)).toEqual({
      hw: false,
      pixFmt: 'yuv420p10le',
      reason: 'Failed setup for format d3d11: hwaccel initialisation returned error.',
    });
  });

  it('treats planar YUV frames as software decoding', () => {
    expect(checkFallback('d3d11va', graphLine('yuv420p'))).toEqual({
      hw: false,
      pixFmt: 'yuv420p',
      reason: 'frames arrived as yuv420p (software decoding)',
    });
  });

  it('accepts downloaded GPU formats, and CUDA 4:4:4', () => {
    expect(checkFallback('d3d11va', graphLine('nv12'))).toEqual({ hw: true, pixFmt: 'nv12', reason: '' });
    expect(checkFallback('cuda', graphLine('yuv444p'))).toEqual({ hw: true, pixFmt: 'yuv444p', reason: '' });
  });

  it('fails when no frame was decoded', () => {
    expect(checkFallback('cuda', 'nothing here')).toEqual({ hw: false, pixFmt: '', reason: 'no frame was decoded' });
  });

  it("blames the tested decoder's own line in a multi-stream run", () => {
    const log = [
      '[h264 @ 01] No device available for decoder',
      '[av1 @ 02] Failed setup for format dxva2_vld',
      'w:1920 h:1080 pixfmt:yuv420p tb:1/24 fr:24/1 sar:1/1',
    ].join('\n');
    expect(checkFallback('dxva2', log, { codec: 'av1', rate: 24 })).toEqual({
      hw: false,
      pixFmt: 'yuv420p',
      reason: 'Failed setup for format dxva2_vld',
    });
    expect(checkFallback('dxva2', log, { codec: 'vp9', rate: 24 })).toEqual({
      hw: false,
      pixFmt: 'yuv420p',
      reason: 'No device available for decoder',
    });
  });

  it("ignores other streams' fallback lines when its own frames came from the GPU", () => {
    const log = '[h264 @ 01] Failed setup for format d3d11\nw:1920 h:1080 pixfmt:nv12 tb:1/30 fr:30/1 sar:1/1\n';
    expect(checkFallback('d3d11va', log, { codec: 'hevc', rate: 30 })).toEqual({
      hw: true,
      pixFmt: 'nv12',
      reason: '',
    });
  });
});

describe('fallbackReason', () => {
  it('is empty without a fallback message', () => {
    expect(fallbackReason('all fine')).toBe('');
    expect(fallbackReason(undefined)).toBe('');
  });

  it('returns the whole matching line, at most 200 characters', () => {
    expect(fallbackReason('ok\n[AVHWDeviceContext @ 1] Cannot load nvcuda.dll\r\nmore')).toBe('Cannot load nvcuda.dll');
    expect(fallbackReason(`[x @ 1] Device creation failed: ${'y'.repeat(300)}`)).toHaveLength(200);
  });
});

describe('psnr', () => {
  it('is Infinity for identical pictures', () => {
    expect(psnr([1, 2, 3], [1, 2, 3])).toBe(Infinity);
  });

  it('measures the mean squared error against 255', () => {
    expect(psnr([0], [255])).toBe(0);
    expect(psnr(new Uint8Array([0, 0]), new Uint8Array([0, 255]))).toBeCloseTo(10 * Math.log10(2), 12);
  });

  it('is 0 for missing, empty or mismatched input', () => {
    expect(psnr(null, [1])).toBe(0);
    expect(psnr([], [])).toBe(0);
    expect(psnr([1, 2], [1])).toBe(0);
  });
});

describe('depthOf and classOf', () => {
  it('reads the bit depth from the pixel format', () => {
    expect(depthOf('yuv420p10le', 'hevc')).toBe(10);
    expect(depthOf('p010le', 'hevc')).toBe(10);
    expect(depthOf('y210', 'hevc')).toBe(10);
    expect(depthOf('yuv420p', 'h264')).toBe(8);
    expect(depthOf('nv12', 'h264')).toBe(8);
    expect(depthOf(undefined, undefined)).toBe(8);
  });

  it('counts ProRes as 10-bit whatever its format', () => {
    expect(depthOf('yuv422p', 'prores')).toBe(10);
  });

  it('groups by codec family, depth and resolution', () => {
    expect(classOf('hevc', 10, 3840, 2160)).toBe('hevc/10/2160');
    expect(classOf('h264', 8, 2560, 1440)).toBe('h264/8/1080');
    expect(classOf('h264', 12, 2560, 1441)).toBe('h264/10/2160');
    expect(classOf('mpeg2video', 8, 720, 576)).toBe('mpeg2video/8/1080');
    expect(classOf(undefined, 8, 0, 0)).toBe('other/8/1080');
  });

  it('knows the pixels of each class', () => {
    expect(CLASS_PIXELS['1080']).toBe(1920 * 1080);
    expect(CLASS_PIXELS['2160']).toBe(3840 * 2160);
    expect(CLASS_PIXELS['720']).toBeUndefined();
  });
});

describe('videoBpp and bitrateFactor', () => {
  it('divides the bit rate by pixels per second', () => {
    expect(videoBpp({ width: 1920, height: 1080, fps: 25, bitRate: 1920 * 1080 * 25 * 0.1 })).toBeCloseTo(0.1, 12);
    expect(videoBpp({ width: 1000, height: 1000, bitRate: 3e6 })).toBeCloseTo(0.1, 12);
  });

  it('assumes a typical file without a bit rate or size', () => {
    expect(videoBpp({ width: 1920, height: 1080 })).toBe(TYPICAL_BPP);
    expect(videoBpp({ bitRate: 5e6 })).toBe(TYPICAL_BPP);
  });

  it('leaves GPU estimates and unmeasured clips alone', () => {
    const v = { width: 1920, height: 1080, fps: 30, bitRate: 50e6 };
    expect(bitrateFactor('cuda', 0.05, v)).toBe(1);
    expect(bitrateFactor('none', undefined, v)).toBe(1);
    expect(bitrateFactor('none', 0, v)).toBe(1);
    expect(bitrateFactor('none', null, v)).toBe(1);
  });

  it('slows software down for files heavier than the test clip, never speeds it up', () => {
    const v = { width: 1000, height: 1000, fps: 10, bitRate: 2e6 };
    expect(bitrateFactor('none', 0.1, v)).toBeCloseTo(0.85 * 2 ** -0.4, 12);
    expect(bitrateFactor('none', 0.4, v)).toBeCloseTo(0.85, 12);
  });
});
