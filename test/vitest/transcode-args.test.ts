import { describe, expect, it } from 'vitest';
import {
  CPU_ENCODERS,
  ENCODER_NAMES,
  GPU_ENCODERS,
  buildDirectStreamArgs,
  buildVideoPipeline,
  canCudaFullGpu,
  canQsvFullGpu,
  canVaapiFullGpu,
  defaultCodecLevel,
  encoderArgs,
  encoderFrame,
  isGpuEncoder,
  parseSpsProfileLevel,
  pipelineLabel,
  seekArgs,
  toneMapSupport,
} from '../../src/ts/transcode_args';
import type { PipelineOptions, PipelineVideo } from '../../src/ts/transcode_args';
import { STRICT_VBV_KBPS } from '../../src/ts/strict-vbv';

const after = (args: readonly string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

const sdr: PipelineVideo = { codec: 'hevc', pixFmt: 'yuv420p10le', width: 3840, height: 2160 };
const pq: PipelineVideo = { ...sdr, colorTransfer: 'smpte2084' };
const all = new Set([
  'scale_cuda',
  'vpp_qsv',
  'scale_vaapi',
  'hwdownload',
  'hwupload',
  'zscale',
  'tonemap',
  'tonemap_vaapi',
  'tonemap_opencl',
  'libplacebo',
]);
const pipe = (over: Partial<PipelineOptions> & Pick<PipelineOptions, 'encoder'>) =>
  buildVideoPipeline({
    video: sdr,
    w: 1920,
    h: 1080,
    fps: 30,
    maxKbps: 8000,
    gpuFilters: all,
    decodeMethod: 'auto',
    ...over,
  });

describe('encoder lists', () => {
  it('tells GPU encoders from CPU encoders and stream copy', () => {
    for (const enc of GPU_ENCODERS) expect(isGpuEncoder(enc)).toBe(true);
    for (const enc of CPU_ENCODERS) expect(isGpuEncoder(enc)).toBe(false);
    expect(isGpuEncoder('copy')).toBe(false);
    expect(isGpuEncoder('')).toBe(false);
    expect(isGpuEncoder(null)).toBe(false);
  });

  it('names every encoder', () => {
    for (const enc of [...GPU_ENCODERS, ...CPU_ENCODERS, 'copy']) expect(ENCODER_NAMES[enc]).toBeTruthy();
  });
});

describe('encoderArgs', () => {
  it('sets the GOP from fps and seconds, with 30 fps and 2 s defaults', () => {
    expect(after(encoderArgs('libx264', 25, 4000), '-g')).toBe('50');
    expect(after(encoderArgs('libx264', 0, 4000), '-g')).toBe('60');
    expect(after(encoderArgs('libx264', 24, 4000, 0.5), '-g')).toBe('12');
    expect(after(encoderArgs('libx264', 24, 4000, 0), '-g')).toBe('48');
    expect(after(encoderArgs('libx264', 24, 4000, null), '-g')).toBe('48');
    expect(after(encoderArgs('libx264', 1, 4000, 0.1), '-g')).toBe('1');
  });

  it('caps the rate at maxKbps, or 20 Mb/s by default', () => {
    expect(after(encoderArgs('h264_nvenc', 30, 4000.4), '-maxrate')).toBe('4000k');
    expect(after(encoderArgs('h264_nvenc', 30, 4000.4), '-bufsize')).toBe('4000k');
    expect(after(encoderArgs('h264_nvenc', 30), '-maxrate')).toBe('20000k');
    expect(after(encoderArgs('h264_nvenc', 30, -5), '-maxrate')).toBe('20000k');
  });

  it('keeps the low-latency settings per encoder', () => {
    expect(encoderArgs('h264_nvenc', 30, 8000)).toEqual([
      '-c:v',
      'h264_nvenc',
      '-preset',
      'p4',
      '-tune',
      'll',
      '-rc',
      'vbr',
      '-cq',
      '22',
      '-b:v',
      '0',
      '-maxrate',
      '8000k',
      '-bufsize',
      '8000k',
      '-bf',
      '0',
      '-g',
      '60',
      '-profile:v',
      'high',
    ]);
    expect(encoderArgs('h264_mf', 30, 8000)).toContain('-hw_encoding');
    expect(encoderArgs('h264_videotoolbox', 30, 8000)).toEqual([
      '-c:v',
      'h264_videotoolbox',
      '-realtime',
      'true',
      '-b:v',
      '8000k',
      '-maxrate',
      '8000k',
      '-bf',
      '0',
      '-g',
      '60',
      '-profile:v',
      'high',
    ]);
    expect(after(encoderArgs('h264_qsv', 30, 8000), '-async_depth')).toBe('1');
    expect(after(encoderArgs('h264_amf', 30, 8000), '-rc')).toBe('vbr_peak');
    expect(after(encoderArgs('h264_vaapi', 30, 8000), '-qp')).toBe('22');
    expect(encoderArgs('unknown', 30, 8000)[1]).toBe('libx264');
  });

  it('gives OpenH264 8 Mb/s without a cap', () => {
    expect(after(encoderArgs('libopenh264', 30), '-b:v')).toBe('8M');
    expect(after(encoderArgs('libopenh264', 30, 3000), '-b:v')).toBe('3000k');
    expect(after(encoderArgs('libopenh264', 30), '-slices')).toBe('4');
  });

  it('sizes the first keyframe for libx264 only, within 8 kbit and the cap', () => {
    expect(after(encoderArgs('libx264', 30, 8000, 2, { firstKeyBits: 400000.4 }), '-rc_init_occupancy')).toBe('400000');
    expect(after(encoderArgs('libx264', 30, 8000, 2, { firstKeyBits: 10 }), '-rc_init_occupancy')).toBe('8000');
    expect(after(encoderArgs('libx264', 30, 100, 2, { firstKeyBits: 1e9 }), '-rc_init_occupancy')).toBe('100000');
    expect(encoderArgs('h264_nvenc', 30, 8000, 2, { firstKeyBits: 400000 })).not.toContain('-rc_init_occupancy');
    expect(encoderArgs('libx264', 30, 8000, 2, { firstKeyBits: 0 })).not.toContain('-rc_init_occupancy');
    expect(encoderArgs('libx264', 30, 8000, 2, null)).not.toContain('-rc_init_occupancy');
  });

  it('switches to near-lossless settings for sharp pauses, without a cap', () => {
    const sharp = encoderArgs('libx264', 30, 8000, 2, { sharp: true, firstKeyBits: 400000 });
    expect(sharp).toEqual([
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-tune',
      'zerolatency',
      '-crf',
      '11',
      '-g',
      '60',
      '-profile:v',
      'high',
    ]);
    for (const enc of [...GPU_ENCODERS, ...CPU_ENCODERS]) {
      const args = encoderArgs(enc, 30, 8000, 2, { sharp: true });
      expect(args).not.toContain('-maxrate');
      expect(after(args, '-c:v')).toBe(enc);
    }
    expect(after(encoderArgs('h264_nvenc', 30, 8000, 2, { sharp: true }), '-cq')).toBe('13');
  });
});

describe('encoderFrame', () => {
  it('uploads to VA-API on the given or default device', () => {
    expect(encoderFrame('h264_vaapi')).toEqual({
      pre: ['-vaapi_device', '/dev/dri/renderD128'],
      vf: 'format=nv12,hwupload',
    });
    expect(encoderFrame('h264_vaapi', '/dev/dri/renderD129').pre).toEqual(['-vaapi_device', '/dev/dri/renderD129']);
  });

  it('feeds NV12 to the hardware encoders and yuv420p to the rest', () => {
    for (const enc of ['h264_qsv', 'h264_amf', 'h264_mf', 'h264_videotoolbox'])
      expect(encoderFrame(enc)).toEqual({ pre: [], vf: 'format=nv12' });
    expect(encoderFrame('h264_nvenc')).toEqual({ pre: [], vf: 'format=yuv420p' });
    expect(encoderFrame('libx264')).toEqual({ pre: [], vf: 'format=yuv420p' });
  });
});

describe('full-GPU checks', () => {
  it('runs CUDA on 4:2:0 8-bit and 10-bit (not 10-bit H.264)', () => {
    const f = new Set(['scale_cuda']);
    expect(canCudaFullGpu({ codec: 'hevc', pixFmt: 'p010le' }, f)).toBe(true);
    expect(canCudaFullGpu({ codec: 'h264', pixFmt: 'yuv420p' }, f)).toBe(true);
    expect(canCudaFullGpu({ codec: 'h264', pixFmt: 'yuv420p10le' }, f)).toBe(false);
    expect(canCudaFullGpu({ codec: 'hevc', pixFmt: 'yuv420p' }, new Set())).toBe(false);
    expect(canCudaFullGpu(null, f)).toBe(false);
    expect(canCudaFullGpu({ codec: 'hevc', pixFmt: 'yuv420p' }, null)).toBe(false);
  });

  it('runs QSV and VA-API on 4:2:0, assuming yuv420p when unknown', () => {
    expect(canQsvFullGpu({ codec: 'vp9' }, new Set(['vpp_qsv']))).toBe(true);
    expect(canQsvFullGpu({ codec: 'vp9', pixFmt: 'yuv444p' }, new Set(['vpp_qsv']))).toBe(false);
    expect(canQsvFullGpu({ codec: 'mpeg2video', pixFmt: 'yuv420p' }, new Set(['vpp_qsv']))).toBe(false);
    expect(canQsvFullGpu({ codec: 'h264' }, new Set(['scale_vaapi']))).toBe(false);
    expect(canVaapiFullGpu({ codec: 'av1', pixFmt: 'nv12' }, new Set(['scale_vaapi']))).toBe(true);
    expect(canVaapiFullGpu({ codec: 'av1', pixFmt: 'nv12' }, new Set(['vpp_qsv']))).toBe(false);
    expect(canVaapiFullGpu(undefined, new Set(['scale_vaapi']))).toBe(false);
  });
});

describe('toneMapSupport', () => {
  it('needs zscale and tonemap for the CPU path', () => {
    expect(toneMapSupport(new Set(['zscale', 'tonemap']))).toEqual({ cpu: true, any: true });
    expect(toneMapSupport(new Set(['zscale']))).toEqual({ cpu: false, any: false });
    expect(toneMapSupport(null)).toEqual({ cpu: false, any: false });
  });

  it('counts the GPU tone-mappers the encoder can use', () => {
    expect(toneMapSupport(new Set(['vpp_qsv']))).toEqual({ cpu: false, any: true });
    expect(toneMapSupport(new Set(['vpp_qsv']), 'h264_qsv').any).toBe(true);
    expect(toneMapSupport(new Set(['vpp_qsv']), 'h264_nvenc').any).toBe(false);
    expect(toneMapSupport(new Set(['tonemap_vaapi']), 'h264_vaapi').any).toBe(true);
    expect(toneMapSupport(new Set(['tonemap_vaapi']), 'h264_qsv').any).toBe(false);
    expect(toneMapSupport(new Set(['libplacebo']), 'h264_nvenc').any).toBe(true);
    expect(toneMapSupport(new Set(['libplacebo']), 'libx264').any).toBe(false);
  });

  it('runs OpenCL beside every GPU encoder but VA-API', () => {
    const ocl = new Set(['tonemap_opencl', 'hwupload', 'hwdownload']);
    expect(toneMapSupport(ocl, 'h264_nvenc').any).toBe(true);
    expect(toneMapSupport(ocl, 'h264_vaapi').any).toBe(false);
    expect(toneMapSupport(new Set(['tonemap_opencl', 'hwupload']), 'h264_nvenc').any).toBe(false);
  });
});

describe('buildVideoPipeline (SDR)', () => {
  it('decodes, scales and encodes on NVIDIA without leaving the GPU', () => {
    const p = pipe({ encoder: 'h264_nvenc' });
    expect(p).toEqual({
      pre: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
      vf: 'scale_cuda=w=1920:h=1080:format=nv12:interp_algo=bilinear',
      encArgs: encoderArgs('h264_nvenc', 30, 8000),
      mode: 'gpu-full',
      tonemap: null,
    });
  });

  it('runs full GPU on QSV, VA-API and VideoToolbox', () => {
    expect(pipe({ encoder: 'h264_qsv', decodeMethod: 'qsv' })).toMatchObject({
      vf: 'vpp_qsv=w=1920:h=1080:format=nv12',
      mode: 'gpu-full',
    });
    expect(pipe({ encoder: 'h264_vaapi', decodeMethod: 'vaapi' })).toMatchObject({
      pre: ['-hwaccel', 'vaapi', '-hwaccel_device', '/dev/dri/renderD128', '-hwaccel_output_format', 'vaapi'],
      vf: 'scale_vaapi=w=1920:h=1080:format=nv12',
      mode: 'gpu-full',
    });
    expect(pipe({ encoder: 'h264_vaapi', device: '/dev/dri/card1' }).pre).toContain('/dev/dri/card1');
    expect(pipe({ encoder: 'h264_videotoolbox' })).toMatchObject({
      pre: ['-hwaccel', 'videotoolbox'],
      vf: 'scale=1920:1080:flags=bilinear,format=nv12',
      mode: 'gpu-full',
    });
  });

  it('decodes on the CPU when the decode method does not match the encoder', () => {
    expect(pipe({ encoder: 'h264_nvenc', decodeMethod: 'd3d11va' })).toEqual({
      pre: [],
      vf: 'scale=1920:1080:flags=bilinear,format=yuv420p',
      encArgs: encoderArgs('h264_nvenc', 30, 8000),
      mode: 'gpu-encode',
      tonemap: null,
    });
    expect(pipe({ encoder: 'h264_nvenc', decodeMethod: 'none' }).mode).toBe('gpu-encode');
    expect(pipe({ encoder: 'h264_nvenc', gpuFilters: null }).mode).toBe('gpu-encode');
    expect(pipe({ encoder: 'h264_vaapi', decodeMethod: 'none' })).toMatchObject({
      pre: ['-vaapi_device', '/dev/dri/renderD128'],
      vf: 'scale=1920:1080:flags=bilinear,format=nv12,hwupload',
    });
  });

  it('lets a CPU encoder still decode on NVDEC', () => {
    expect(pipe({ encoder: 'libx264', decodeMethod: 'cuda' })).toEqual({
      pre: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
      vf: 'scale_cuda=w=1920:h=1080:format=nv12:interp_algo=bilinear,hwdownload,format=nv12,format=yuv420p',
      encArgs: encoderArgs('libx264', 30, 8000),
      mode: 'cpu',
      tonemap: null,
      gpuDecode: true,
    });
    const plain = pipe({ encoder: 'libx264', decodeMethod: 'auto' });
    expect(plain).toEqual({
      pre: [],
      vf: 'scale=1920:1080:flags=bilinear,format=yuv420p',
      encArgs: encoderArgs('libx264', 30, 8000),
      mode: 'cpu',
      tonemap: null,
    });
    expect('gpuDecode' in plain).toBe(false);
  });

  it('passes the GOP, sharpness and first keyframe to the encoder', () => {
    expect(pipe({ encoder: 'libx264', gopS: 1, sharp: true }).encArgs).toEqual(
      encoderArgs('libx264', 30, 8000, 1, { sharp: true }),
    );
    expect(pipe({ encoder: 'libx264', firstKeyBits: 50000 }).encArgs).toContain('-rc_init_occupancy');
  });
});

describe('buildVideoPipeline (HDR)', () => {
  it('tone-maps on QSV and VA-API in a full-GPU pipeline', () => {
    expect(pipe({ encoder: 'h264_qsv', video: pq })).toMatchObject({
      vf: 'vpp_qsv=w=1920:h=1080:format=nv12:tonemap=1',
      mode: 'gpu-full',
      tonemap: 'qsv',
    });
    expect(pipe({ encoder: 'h264_vaapi', video: pq })).toMatchObject({
      vf: 'scale_vaapi=w=1920:h=1080,tonemap_vaapi=format=nv12:p=bt709:t=bt709:m=bt709',
      mode: 'gpu-full',
      tonemap: 'vaapi',
    });
  });

  it('prefers libplacebo next, uploading for VA-API', () => {
    expect(pipe({ encoder: 'h264_nvenc', video: pq })).toEqual({
      pre: [],
      mode: 'gpu-encode',
      tonemap: 'libplacebo',
      encArgs: encoderArgs('h264_nvenc', 30, 8000),
      vf: 'libplacebo=w=1920:h=1080:tonemapping=bt.2390:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:format=yuv420p',
    });
    const vaapi = pipe({ encoder: 'h264_vaapi', video: pq, badTonemap: new Set(['vaapi']) });
    expect(vaapi).toMatchObject({ pre: ['-vaapi_device', '/dev/dri/renderD128'], tonemap: 'libplacebo' });
    expect(vaapi.vf).toMatch(/format=nv12,hwupload$/);
  });

  it('runs OpenCL behind NVDEC when libplacebo failed before', () => {
    const p = pipe({ encoder: 'h264_nvenc', video: pq, badTonemap: new Set(['libplacebo']) });
    expect(p).toEqual({
      pre: [
        '-hwaccel',
        'cuda',
        '-hwaccel_output_format',
        'cuda',
        '-init_hw_device',
        'opencl=ocl',
        '-filter_hw_device',
        'ocl',
      ],
      mode: 'gpu-encode',
      tonemap: 'opencl',
      encArgs: encoderArgs('h264_nvenc', 30, 8000),
      gpuDecode: true,
      vf:
        'scale_cuda=w=1920:h=1080:format=p010le:interp_algo=bilinear,hwdownload,format=p010le,hwupload,' +
        'tonemap_opencl=tonemap=hable:desat=0:t=bt709:m=bt709:p=bt709:format=nv12,hwdownload,format=nv12,format=yuv420p',
    });
  });

  it('scales on the CPU in front of OpenCL without CUDA decoding', () => {
    const p = pipe({ encoder: 'h264_qsv', decodeMethod: 'd3d11va', video: pq, badTonemap: new Set(['libplacebo']) });
    expect(p.pre).toEqual(['-init_hw_device', 'opencl=ocl', '-filter_hw_device', 'ocl']);
    expect(p.vf).toBe(
      'scale=1920:1080:flags=bilinear,format=p010le,hwupload,' +
        'tonemap_opencl=tonemap=hable:desat=0:t=bt709:m=bt709:p=bt709:format=nv12,hwdownload,format=nv12',
    );
    expect('gpuDecode' in p).toBe(false);
  });

  it('falls back to zscale on the CPU, from PQ or HLG', () => {
    const cpu = pipe({ encoder: 'libx264', video: pq, decodeMethod: 'none' });
    expect(cpu).toEqual({
      pre: [],
      encArgs: encoderArgs('libx264', 30, 8000),
      mode: 'cpu',
      tonemap: 'cpu',
      vf:
        'scale=1920:1080:flags=bilinear,zscale=tin=smpte2084:min=bt2020nc:pin=bt2020:rin=tv:t=linear:npl=100,format=gbrpf32le,' +
        'zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p',
    });
    expect(
      pipe({ encoder: 'libx264', video: { ...sdr, colorTransfer: 'ARIB-STD-B67' }, decodeMethod: 'none' }).vf,
    ).toContain('tin=arib-std-b67');
    expect(pipe({ encoder: 'libx264', video: { ...sdr, colorTrc: 18 }, decodeMethod: 'none' }).vf).toContain(
      'tin=arib-std-b67',
    );
    expect(
      pipe({ encoder: 'libx264', video: { ...sdr, dv: { profile: 8, compat: 4 } }, decodeMethod: 'none' }).vf,
    ).toContain('tin=arib-std-b67');
    expect(
      pipe({ encoder: 'libx264', video: { ...sdr, dv: { profile: 8, compat: 1 } }, decodeMethod: 'none' }).vf,
    ).toContain('tin=smpte2084');
  });

  it('downloads NVDEC frames in front of the CPU tone-mapper', () => {
    const p = pipe({ encoder: 'libx264', video: pq, decodeMethod: 'cuda' });
    expect(p).toMatchObject({
      pre: ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
      mode: 'cpu',
      tonemap: 'cpu',
      gpuDecode: true,
    });
    expect(
      p.vf.startsWith('scale_cuda=w=1920:h=1080:format=p010le:interp_algo=bilinear,hwdownload,format=p010le,zscale='),
    ).toBe(true);
  });

  it('refuses HDR without any tone-mapper', () => {
    expect(() => pipe({ encoder: 'libx264', video: pq, gpuFilters: new Set(['scale_cuda']) })).toThrow(
      /no HDR tone-mapping filter/,
    );
    expect(() => pipe({ encoder: 'libx264', video: pq, badTonemap: new Set(['cpu']) })).toThrow(
      /no HDR tone-mapping filter/,
    );
  });
});

describe('seekArgs', () => {
  it('does not seek at the start', () => {
    expect(seekArgs(0)).toEqual({ input: [], vf: '' });
    expect(seekArgs(-1)).toEqual({ input: [], vf: '' });
    expect(seekArgs(NaN)).toEqual({ input: [], vf: '' });
  });

  it('seeks just past t and drops the frames before it', () => {
    expect(seekArgs(1)).toEqual({
      input: ['-ss', '1.000500', '-noaccurate_seek'],
      vf: "select='gte(t,-0.001000)',setpts=PTS+0.001000/TB",
    });
    expect(seekArgs(1, { formatName: 'mov,mp4', bFrames: true }).input[1]).toBe('1.000500');
  });

  it('undoes the Matroska B-frame seek heuristic', () => {
    expect(seekArgs(1, { formatName: 'matroska,webm', bFrames: true })).toEqual({
      input: ['-ss', '1.130935', '-noaccurate_seek'],
      vf: "select='gte(t,-0.131435)',setpts=PTS+0.131435/TB",
    });
    expect(seekArgs(1, { formatName: 'matroska,webm' }).input[1]).toBe('1.000500');
  });
});

describe('buildDirectStreamArgs', () => {
  it('copies the stream to MPEG-TS with source timestamps', () => {
    const args = buildDirectStreamArgs({ file: '/clips/a.mp4' });
    expect(args.slice(0, 4)).toEqual(['-hide_banner', '-nostdin', '-v', 'error']);
    expect(args).not.toContain('-ss');
    expect(after(args, '-i')).toBe('/clips/a.mp4');
    expect(after(args, '-map')).toBe('0:0');
    expect(after(args, '-c:v')).toBe('copy');
    expect(after(args, '-bsf:v')).toBe('h264_mp4toannexb');
    expect(args.slice(-3)).toEqual(['-f', 'mpegts', 'pipe:1']);
  });

  it('seeks half a millisecond early and maps the given stream', () => {
    const args = buildDirectStreamArgs({ file: 'a.mkv', streamIndex: 2, startTime: 3.25 });
    expect(args.slice(4, 6)).toEqual(['-ss', '3.2495']);
    expect(after(args, '-map')).toBe('0:2');
    expect(buildDirectStreamArgs({ file: 'a.mkv', startTime: 0.0001 })).toContain('0.0000');
  });
});

describe('defaultCodecLevel', () => {
  it('picks the H.264 level by macroblocks and their rate', () => {
    expect(defaultCodecLevel(1920, 1080, 30)).toBe(40);
    expect(defaultCodecLevel(1920, 1080, 60)).toBe(42);
    expect(defaultCodecLevel(3840, 2160, 30)).toBe(51);
    expect(defaultCodecLevel(3840, 2160, 60)).toBe(52);
    expect(defaultCodecLevel(4096, 2304, 24)).toBe(51);
    expect(defaultCodecLevel(4096, 2400, 1)).toBe(52);
    expect(defaultCodecLevel(2560, 1440, 30)).toBe(51);
  });

  it('assumes 1080p30 for missing values', () => {
    expect(defaultCodecLevel(undefined, undefined, undefined)).toBe(40);
    expect(defaultCodecLevel(0, 0, 0)).toBe(40);
  });
});

describe('parseSpsProfileLevel', () => {
  const sps = [0x67, 0x64, 0x00, 0x28, 0xac];

  it('reads profile, constraints and level from the first SPS', () => {
    const data = new Uint8Array([0, 0, 0, 1, 9, 0xf0, 0, 0, 0, 1, ...sps, 0, 0, 1, 0x68, 0xee]);
    expect(parseSpsProfileLevel(data)).toEqual({
      profileIdc: 100,
      constraintFlags: 0,
      levelIdc: 40,
      codecString: 'avc1.640028',
    });
  });

  it('accepts a three-byte start code', () => {
    expect(parseSpsProfileLevel(new Uint8Array([0xff, 0, 0, 1, 0x27, 0x42, 0xe0, 0x1f, 0]))?.codecString).toBe(
      'avc1.42e01f',
    );
  });

  it('is null without an SPS or for short input', () => {
    expect(parseSpsProfileLevel(new Uint8Array([0, 0, 1, 0x65, 1, 2, 3, 4]))).toBeNull();
    expect(parseSpsProfileLevel(new Uint8Array([0, 0, 1, 0x67, 0x64]))).toBeNull();
    expect(parseSpsProfileLevel(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0]))).toBeNull();
    expect(parseSpsProfileLevel(null)).toBeNull();
  });
});

describe('pipelineLabel', () => {
  it('describes a live transcode with its stages, size, rate and cap', () => {
    expect(
      pipelineLabel({ encoder: 'h264_nvenc', mode: 'gpu-full', w: 1920, h: 1080, fps: 29.97, maxKbps: 8000 }),
    ).toBe(
      'Live transcode locally: GPU decode → NVIDIA NVENC → WebCodecs, 1920×1080 29.97 fps, 8-bit, lossy, max 8 Mb/s',
    );
    expect(pipelineLabel({ encoder: 'h264_amf', mode: 'gpu-encode', remote: true, maxKbps: 2500 })).toBe(
      'Live transcode on the remote machine: CPU decode → AMD AMF → WebCodecs, 8-bit, lossy, max 2.5 Mb/s',
    );
    expect(
      pipelineLabel({ encoder: 'libx264', mode: 'cpu', w: 640, h: 360, fps: 25.004, maxKbps: 500, hdrTonemap: true }),
    ).toBe(
      'Live transcode locally: CPU (libx264) → WebCodecs, 640×360 25 fps, 8-bit, HDR → SDR tone-mapped, lossy, max 500 kb/s',
    );
  });

  it("falls back to the encoder's own name, then H.264", () => {
    expect(pipelineLabel({ encoder: 'h264_foo' })).toBe('Live transcode locally: h264_foo → WebCodecs, 8-bit, lossy');
    expect(pipelineLabel({ encoder: '' })).toBe('Live transcode locally: H.264 → WebCodecs, 8-bit, lossy');
  });

  it('describes a direct stream as lossless', () => {
    expect(pipelineLabel({ encoder: 'copy', remote: true, w: 3840, h: 2160, fps: 30 })).toBe(
      'Direct stream (video copy) on the remote machine → WebCodecs, 3840×2160 30 fps, lossless',
    );
    expect(pipelineLabel({ encoder: 'libx264', mode: 'direct-stream', w: 3840 })).toBe(
      'Direct stream (video copy) locally → WebCodecs, lossless',
    );
  });
});

describe('encoderArgs on the lowest Live transcode steps', () => {
  const ENCODERS = [
    'libx264',
    'h264_nvenc',
    'h264_vaapi',
    'h264_mf',
    'h264_videotoolbox',
    'libopenh264',
    'h264_qsv',
    'h264_amf',
  ];
  const at = (args: readonly string[], k: string): string | undefined => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const rows = ENCODERS.flatMap((enc) => [150, 280].map((kbps) => ({ enc, kbps, args: encoderArgs(enc, 30, kbps) })));

  it('gives every encoder -maxrate at 150 and 280 kb/s, with -bufsize and -b:v within the cap', () => {
    const bad = rows.filter(({ enc, kbps, args }) => {
      const buf = at(args, '-bufsize');
      const bv = at(args, '-b:v');
      const bufOk = enc === 'libopenh264' || (buf !== undefined && Number.parseInt(buf, 10) <= kbps);
      const bvOk = bv === undefined || bv === '0' || Number.parseInt(bv, 10) <= kbps;
      return at(args, '-maxrate') !== `${kbps}k` || !bufOk || !bvOk;
    });
    expect(bad.map((r) => `${r.enc}@${r.kbps}`)).toEqual([]);
  });

  it('switches quality modes that ignore the cap to bit-rate modes, except libx264 and NVENC whose VBV holds', () => {
    const ignoresCap: readonly (readonly [string, string | undefined])[] = [
      ['-qp', undefined],
      ['-global_quality', undefined],
      ['-rate_control', 'quality'],
      ['-rc_mode', 'quality'],
      ['-crf', undefined],
    ];
    const bad = rows
      .filter(({ enc }) => enc !== 'libx264' && enc !== 'h264_nvenc')
      .filter(({ args }) =>
        ignoresCap.some(([flag, value]) => args.includes(flag) && (value === undefined || at(args, flag) === value)),
      );
    expect(bad.map((r) => `${r.enc}@${r.kbps}`)).toEqual([]);
  });

  it('never lets OpenH264 skip frames (frame-exact stepping keeps every frame), and keeps the usual args above the low rungs', () => {
    const open = rows
      .filter((r) => r.enc === 'libopenh264')
      .map((r) => [at(r.args, '-allow_skip_frames'), at(r.args, '-rc_mode')]);
    expect(open).toEqual([
      ['0', 'bitrate'],
      ['0', 'bitrate'],
    ]);
    expect(encoderArgs('h264_vaapi', 30, STRICT_VBV_KBPS + 1)).toContain('-qp');
  });
});
