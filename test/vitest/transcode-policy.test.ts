import { describe, expect, it } from 'vitest';
import {
  MIN_BITRATE_KBPS,
  MODES,
  RESOLUTIONS,
  STALL_SETTLE_MS,
  STALL_WINDOWS,
  autoMaxKbps,
  canDirectStreamVideo,
  compareCapsKbps,
  compareTileSize,
  effectiveMaxKbps,
  evaluateLocalStall,
  exceedsRawTransfer,
  fileKbpsOf,
  isDvProfile5,
  isHdr,
  remoteQualifies,
  resolutionOf,
  resolveSetting,
  shouldTranscodeOnOpen,
} from '../../src/ts/transcode_policy';
import type { OpenPolicyInput, StallInput, TranscodeVideo } from '../../src/ts/transcode_policy';

const h264 = (over: Partial<TranscodeVideo> = {}): TranscodeVideo => ({
  codec: 'h264',
  pixFmt: 'yuv420p',
  width: 1920,
  height: 1080,
  fps: 30,
  bitRate: 5e6,
  ...over,
});
const hevc10 = (over: Partial<TranscodeVideo> = {}): TranscodeVideo => ({
  codec: 'hevc',
  pixFmt: 'yuv420p10le',
  width: 3840,
  height: 2160,
  fps: 30,
  ...over,
});
const pq = hevc10({ colorTransfer: 'smpte2084' });

describe('resolveSetting', () => {
  it.each<[Parameters<typeof resolveSetting>[0], string]>([
    [undefined, 'auto'],
    [{ transcode: 'always' }, 'always'],
    [{ transcode: 'ask' }, 'auto'],
    [{ transcode: 'bogus' }, 'auto'],
    [{ transcode: 'off', transcodeExplicit: true, remoteStream: 'on', remoteStreamExplicit: true }, 'off'],
    [{ transcode: 'auto', remoteStream: 'on', remoteStreamExplicit: true }, 'always'],
    [{ transcode: 'always', remoteStream: 'off', remoteStreamExplicit: true }, 'off'],
    [{ transcode: 'always', remoteStream: 'auto', remoteStreamExplicit: true }, 'auto'],
    [{ transcode: 'always', remoteStream: 'weird', remoteStreamExplicit: true }, 'always'],
    [{ transcode: 'ask', transcodeExplicit: true }, 'auto'],
  ])('%j -> %s', (settings, mode) => {
    expect(resolveSetting(settings)).toBe(mode);
  });

  it('lists exactly three modes', () => {
    expect(MODES).toEqual(['auto', 'always', 'off']);
  });
});

describe('resolutionOf', () => {
  it.each([
    [1080, 1080],
    ['720', 720],
    [1000, 0],
    ['x', 0],
    [undefined, 0],
  ])('%j -> %d', (v, res) => {
    expect(resolutionOf(v)).toBe(res);
  });

  it('offers the ladder from 2160p down', () => {
    expect(RESOLUTIONS[0]).toBe(2160);
  });
});

describe('HDR detection', () => {
  it.each<[TranscodeVideo | null, boolean]>([
    [null, false],
    [h264(), false],
    [pq, true],
    [hevc10({ colorTransfer: 'ARIB-STD-B67' }), true],
    [hevc10({ colorTrc: 16 }), true],
    [hevc10({ colorTrc: 18 }), true],
    [hevc10({ dv: { profile: 8 } }), true],
  ])('%j -> %s', (v, hdr) => {
    expect(isHdr(v)).toBe(hdr);
  });

  it('spots Dolby Vision profile 5 by profile or IPT colour space', () => {
    expect(isDvProfile5(hevc10({ dv: { profile: 5 } }))).toBe(true);
    expect(isDvProfile5(hevc10({ colorSpace: 'ictcp' }))).toBe(false);
    expect(isDvProfile5(hevc10({ colorSpace: 'IPT-C2' }))).toBe(true);
    expect(isDvProfile5(hevc10({ dv: { profile: 8 } }))).toBe(false);
    expect(isDvProfile5(null)).toBe(false);
  });
});

describe('exceedsRawTransfer', () => {
  it('passes 4K30 and flags 4K60', () => {
    expect(exceedsRawTransfer(hevc10())).toBe(false);
    expect(exceedsRawTransfer(hevc10({ fps: 60 }))).toBe(true);
    expect(exceedsRawTransfer(hevc10({ fps: 0, width: 7680, height: 4320 }))).toBe(true);
    expect(exceedsRawTransfer(hevc10({ width: 0 }))).toBe(false);
    expect(exceedsRawTransfer(null)).toBe(false);
  });
});

describe('canDirectStreamVideo', () => {
  it('direct-streams plain 8-bit 4:2:0 H.264 at its own size', () => {
    expect(canDirectStreamVideo(h264())).toBe(true);
    expect(canDirectStreamVideo(h264(), { h: 1080, w: 1920, maxKbps: 6000 })).toBe(true);
  });

  it.each<[string, TranscodeVideo | null, Parameters<typeof canDirectStreamVideo>[1]]>([
    ['no video', null, {}],
    ['HEVC', hevc10({ pixFmt: 'yuv420p' }), {}],
    ['10-bit depth', h264({ depth: 10 }), {}],
    ['4:2:2', h264({ pixFmt: 'yuv422p' }), {}],
    ['HDR', h264({ colorTrc: 16 }), {}],
    ['rotated source', h264({ rotation: 90 }), {}],
    ['rotation asked', h264(), { rotation: 180 }],
    ['a quality tier', h264(), { tier: 1 }],
    ['another height', h264(), { height: 720 }],
    ['another width', h264(), { width: 1280 }],
    ['h wins over height', h264(), { h: 720, height: 1080 }],
    ['too high a bitrate', h264({ bitRate: 9e6 }), { maxKbps: 8000 }],
  ])('refuses %s', (_name, v, opts) => {
    expect(canDirectStreamVideo(v, opts)).toBe(false);
  });
});

describe('remoteQualifies', () => {
  it('transcodes anything WebCodecs cannot play', () => {
    expect(remoteQualifies(hevc10())).toBe(true);
    expect(remoteQualifies(null)).toBe(false);
  });

  it('transcodes heavy H.264 only', () => {
    expect(remoteQualifies(h264())).toBe(false);
    expect(remoteQualifies(h264({ bitRate: 13e6 }))).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 6e6 }), { maxBitrateMbps: 5 })).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 5.4e6 }), { maxBitrateMbps: 5 })).toBe(false);
    expect(remoteQualifies(h264({ bitRate: 7e6 }), { viewHeight: 720 })).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 5e6 }), { viewHeight: 720 })).toBe(false);
    expect(remoteQualifies({ codec: 'vp8', width: 1920, height: 1080, bitRate: 50e6 })).toBe(false);
  });

  it('transcodes an H.264 file the measured link cannot carry, and only then', () => {
    expect(remoteQualifies(h264({ bitRate: 5e6 }), { linkKbps: 4000 })).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 5e6 }), { linkKbps: 6000 })).toBe(false);
    expect(remoteQualifies(h264({ bitRate: 5e6 }), { linkKbps: 0 })).toBe(false);
  });

  it('rates an H.264 file by everything its direct reads carry: 11.5 Mb/s of video with 1.5 Mb/s of PCM is 13', () => {
    expect(remoteQualifies(h264({ bitRate: 11.5e6 }))).toBe(false);
    expect(remoteQualifies(h264({ bitRate: 11.5e6 }), { sourceKbps: 13036 })).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 4.8e6 }), { maxBitrateMbps: 5, sourceKbps: 6336 })).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 5.5e6 }), { viewHeight: 720, sourceKbps: 6100 })).toBe(true);
    expect(remoteQualifies(h264({ bitRate: 4.8e6 }), { maxBitrateMbps: 5, sourceKbps: 4928 })).toBe(false);
    expect(remoteQualifies({ codec: 'vp8', width: 1920, height: 1080 }, { sourceKbps: 50000 })).toBe(false);
  });

  it('passes the file rate through the open decision in a remote window', () => {
    const at = (sourceKbps: number) =>
      shouldTranscodeOnOpen({ mode: 'auto', remote: 'ssh-remote', video: h264({ bitRate: 11.5e6 }), sourceKbps })
        .action;
    expect([at(0), at(13036)]).toEqual(['skip', 'stream']);
  });
});

describe('fileKbpsOf', () => {
  it("takes the container's rate first, sound and every other stream included", () => {
    expect(fileKbpsOf({ bitRate: 13036000, duration: 10, video: h264({ bitRate: 11.5e6 }) }, 1)).toBe(13036);
  });

  it('takes the size over the length when the container names no rate', () => {
    expect(fileKbpsOf({ bitRate: 0, duration: 8, video: h264({ bitRate: 0 }) }, 1_000_000)).toBe(1000);
  });

  it("falls back to the video stream's rate, and 0 when nothing names one", () => {
    expect(fileKbpsOf({ bitRate: 0, duration: 0, video: h264({ bitRate: 4e6 }) }, 1_000_000)).toBe(4000);
    expect(fileKbpsOf(null, 0)).toBe(0);
  });
});

describe('bitrate caps', () => {
  it.each([
    [{ w: 3840, h: 2160, fps: 60 }, 24000],
    [{ w: 3840, h: 2160 }, 16000],
    [{ w: 2560, h: 1440, fps: 60 }, 18000],
    [{ w: 2560, h: 1440 }, 12000],
    [{ w: 1920, h: 1080, fps: 50 }, 12000],
    [{ w: 1920, h: 1080 }, 8000],
    [{ w: 1280, h: 720 }, 4000],
    [{ w: 0, h: 0 }, 8000],
    [{ w: 3840, h: 2160, fps: 60, remote: true }, 20000],
  ])('Auto caps %j at %d kb/s', (tile, kbps) => {
    expect(autoMaxKbps(tile)).toBe(kbps);
  });

  it('honours an explicit cap above the floor', () => {
    expect(effectiveMaxKbps({ maxBitrateMbps: 5, w: 3840, h: 2160 })).toBe(5000);
    expect(effectiveMaxKbps({ maxBitrateMbps: 0.1, w: 3840, h: 2160 })).toBe(MIN_BITRATE_KBPS);
    expect(effectiveMaxKbps({ w: 3840, h: 2160 })).toBe(16000);
  });

  it('splits an explicit cap between Compare tiles', () => {
    const tiles = [
      { w: 1920, h: 1080 },
      { w: 3840, h: 2160 },
    ];
    expect(compareCapsKbps(tiles, 0)).toEqual([8000, 16000]);
    expect(compareCapsKbps(tiles, undefined)).toEqual([8000, 16000]);
    expect(compareCapsKbps(tiles, 10)).toEqual([5000, 5000]);
    expect(compareCapsKbps(tiles, 10, false)).toEqual([10000, 10000]);
    expect(compareCapsKbps(tiles, 0.3)).toEqual([MIN_BITRATE_KBPS, MIN_BITRATE_KBPS]);
  });

  it.each([
    [1, 8000],
    [2, 6000],
    [4, 3000],
    [16, 750],
    [64, MIN_BITRATE_KBPS],
  ])('shares 12 Mb/s between %i remote Compare tiles in Auto: %i kb/s each', (count, kbps) => {
    const tiles = Array.from({ length: count }, () => ({ w: 1920, h: 1080, fps: 30 }));
    expect(compareCapsKbps(tiles, 0, true, true)).toEqual(tiles.map(() => kbps));
  });

  it('keeps a remote Auto share within the cap for each tile size', () => {
    const tiles = [
      { w: 1920, h: 1080, fps: 60 },
      { w: 640, h: 360, fps: 60 },
    ];
    expect(compareCapsKbps(tiles, 0, true, true)).toEqual([6000, 4000]);
  });

  it('leaves the split opt-out and explicit caps alone in a remote Compare', () => {
    const tiles = [
      { w: 1920, h: 1080 },
      { w: 3840, h: 2160, fps: 60 },
    ];
    expect(compareCapsKbps(tiles, 0, false, true)).toEqual([8000, 24000]);
    expect(compareCapsKbps(tiles, 10, false, true)).toEqual([10000, 10000]);
    expect(compareCapsKbps(tiles, 40, true, true)).toEqual([20000, 20000]);
    expect(compareCapsKbps([], 0, true, true)).toEqual([]);
  });
});

describe('compareTileSize', () => {
  const src = { width: 3840, height: 2160, fps: 25 };

  it('fits the cell, keeping even sizes and the aspect', () => {
    expect(compareTileSize(src, 2160, { w: 1920, h: 1080, cols: 2, rows: 1 })).toEqual({ w: 960, h: 540, fps: 25 });
    expect(compareTileSize({ width: 1001, height: 563 }, 2160, { w: 333, h: 333 })).toEqual({
      w: 330,
      h: 186,
      fps: undefined,
    });
  });

  it('caps at the source and the transfer height', () => {
    expect(compareTileSize(src, 1440)).toEqual({ w: 2560, h: 1440, fps: 25 });
    expect(compareTileSize(src, 2160, { w: 1920, h: 1080, actual: true })).toEqual({ w: 3840, h: 2160, fps: 25 });
  });

  it('keeps the cell size for small zooms and upgrades for large ones', () => {
    const cell = { w: 1920, h: 1080, cols: 2, rows: 2 };
    expect(compareTileSize(src, 2160, { ...cell, zoom: 1.2, factor: 1.2 }).h).toBe(540);
    expect(compareTileSize(src, 2160, { ...cell, zoom: 2 }).h).toBe(1080);
    expect(compareTileSize(src, 2160, { ...cell, factor: 2 }).h).toBe(1080);
  });

  it('swaps the cell for a rotated tile', () => {
    expect(compareTileSize(src, 2160, { w: 1920, h: 1080 }, true)).toEqual({ w: 1076, h: 606, fps: 25 });
    expect(compareTileSize(src, 2160, { w: 1080, h: 1920 }, true)).toEqual({ w: 1920, h: 1080, fps: 25 });
    expect(compareTileSize(src, 2160, { w: 1080, h: 1920 })).toEqual({ w: 1076, h: 606, fps: 25 });
  });
});

describe('shouldTranscodeOnOpen', () => {
  const open = (over: Partial<OpenPolicyInput>) =>
    shouldTranscodeOnOpen({ mode: 'auto', remote: undefined, video: hevc10(), ...over });
  const toneMap = { cpu: true, any: true };

  it('skips without a video stream', () => {
    expect(open({ video: null })).toEqual({ action: 'skip', reason: 'no video stream' });
  });

  it('keeps local HDR on the native path unless forced or always', () => {
    expect(open({ video: pq, toneMap }).reason).toBe('local HDR stays on the exact native path');
    expect(open({ video: pq, toneMap, mode: 'off' }).reason).toBe('transcode off');
    expect(open({ video: pq, toneMap, mode: 'always' })).toEqual({
      action: 'stream',
      hdrTonemap: true,
      reason: 'HDR tone-mapped to SDR (forced, transcode always)',
    });
    expect(open({ video: pq, toneMap, mode: 'off', forced: true }).action).toBe('stream');
  });

  it('tone-maps remote HDR when the filter exists and the profile allows', () => {
    expect(open({ video: pq, toneMap, remote: 'ssh-remote' }).reason).toBe(
      'HDR tone-mapped to SDR (remote window (ssh-remote), transcode auto)',
    );
    expect(open({ video: pq, remote: 'ssh-remote' }).reason).toBe('no HDR tone-mapping filter in this ffmpeg');
    expect(open({ video: pq, remote: 'ssh-remote', toneMap: { cpu: false, any: false } }).action).toBe('skip');
    expect(open({ video: hevc10({ dv: { profile: 5 } }), toneMap, remote: 'ssh-remote' }).reason).toMatch(/profile 5/);
    expect(open({ video: pq, toneMap, remote: 'wsl' }).reason).toBe('local HDR stays on the exact native path');
  });

  it('streams when forced or always, never when off', () => {
    expect(open({ forced: true, mode: 'off' })).toEqual({ action: 'stream', reason: 'enabled for this session' });
    expect(open({ mode: 'off' })).toEqual({ action: 'skip', reason: 'transcode off' });
    expect(open({ mode: 'always' }).reason).toBe('transcode always');
    expect(open({ mode: 'always', compare: true }).reason).toBe('transcode always in Compare');
    expect(open({ mode: 'always', remote: 'ssh-remote' }).reason).toBe('remote window (ssh-remote), transcode always');
  });

  it('streams remote video only past the link budget', () => {
    expect(open({ remote: 'ssh-remote' })).toEqual({
      action: 'stream',
      reason: 'remote window (ssh-remote), transcode auto',
    });
    expect(open({ remote: 'ssh-remote', video: h264() }).action).toBe('skip');
    expect(open({ remote: 'ssh-remote', video: h264(), maxBitrateMbps: 2 }).action).toBe('stream');
    expect(open({ remote: 'ssh-remote', video: h264({ bitRate: 7e6 }), viewHeight: 480 }).action).toBe('stream');
  });

  it('starts local video on WebCodecs or the native raw path', () => {
    expect(open({ video: h264() }).reason).toBe('WebCodecs plays this directly locally');
    expect(open({})).toEqual({ action: 'skip', reason: 'local auto: start on native raw path' });
    expect(open({ remote: 'wsl' }).action).toBe('skip');
  });

  it('streams Compare tiles too big to send raw', () => {
    expect(open({ compare: true, video: hevc10({ fps: 60 }) }).reason).toBe(
      'Compare tile exceeds the raw frame transfer threshold',
    );
    expect(open({ compare: true }).action).toBe('skip');
  });
});

describe('evaluateLocalStall', () => {
  const stall: StallInput = {
    mode: 'auto',
    slowWindows: STALL_WINDOWS,
    hostKeepsUp: true,
    playing: true,
    rate: 1,
    hidden: false,
    sinceEventMs: STALL_SETTLE_MS,
    video: hevc10(),
    alreadyTranscoding: false,
  };

  it('switches after enough slow windows with the host keeping up', () => {
    expect(evaluateLocalStall(stall)).toBe('switch');
    expect(evaluateLocalStall({ ...stall, rate: 0 })).toBe('switch');
  });

  it.each<[string, Partial<StallInput>]>([
    ['transcode off', { mode: 'off' }],
    ['already transcoding', { alreadyTranscoding: true }],
    ['HDR', { video: pq }],
    ['paused', { playing: false }],
    ['hidden', { hidden: true }],
    ['not at 1x', { rate: 2 }],
    ['just after an event', { sinceEventMs: STALL_SETTLE_MS - 1 }],
    ['a decode bottleneck', { hostKeepsUp: false }],
    ['too few slow windows', { slowWindows: STALL_WINDOWS - 1 }],
  ])('stays put when %s', (_name, over) => {
    expect(evaluateLocalStall({ ...stall, ...over })).toBe('none');
  });
});
