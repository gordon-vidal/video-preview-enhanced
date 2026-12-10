import { describe, expect, it } from 'vitest';
import {
  containerFor,
  copyArgs,
  fallbackFor,
  seconds,
  selectRange,
  streamsForClip,
  validRange,
} from '../../src/ts/cliprange';
import type { ClipFrame, ClipStream } from '../../src/ts/cliprange';

const frames: ClipFrame[] = [10, 10.04, 10.11, 10.14].map((t) => ({ t, duration: 0.04 }));
const after = (args: string[], flag: string): string | undefined => args[args.indexOf(flag) + 1];

describe('containerFor', () => {
  it('keeps .mov for a MOV-family .mov source', () => {
    expect(containerFor('clip.mov', 'mov,mp4,m4a')).toBe('.mov');
    expect(containerFor('CLIP.MOV', 'mov,mp4,m4a')).toBe('.mov');
  });

  it('writes .mp4 for other MOV-family sources', () => {
    expect(containerFor('clip.mp4', 'mov,mp4,m4a')).toBe('.mp4');
    expect(containerFor('clip.m4v', 'mov,mp4,m4a')).toBe('.mp4');
  });

  it('writes .mp4 for anything else, whatever the extension', () => {
    expect(containerFor('clip.avi', 'avi')).toBe('.mp4');
    expect(containerFor('clip.mkv', 'matroska,webm')).toBe('.mp4');
    expect(containerFor('clip.mov', 'avi')).toBe('.mp4');
    expect(containerFor('clip.3gp', 'mov,mp4,m4a')).toBe('.mp4');
  });
});

describe('fallbackFor', () => {
  it('splits Matroska and WebM by the source extension', () => {
    expect(fallbackFor('clip.webm', 'matroska,webm')).toBe('.webm');
    expect(fallbackFor('clip.WEBM', 'matroska,webm')).toBe('.webm');
    expect(fallbackFor('clip.mkv', 'matroska,webm')).toBe('.mkv');
  });

  it('maps known demuxers to their muxer extension', () => {
    expect(fallbackFor('clip.webm', 'webm')).toBe('.webm');
    expect(fallbackFor('clip.avi', 'avi')).toBe('.avi');
    expect(fallbackFor('clip.wmv', 'asf')).toBe('.wmv');
    expect(fallbackFor('clip.mxf', 'mxf')).toBe('.mxf');
    expect(fallbackFor('clip.ts', 'mpegts')).toBe('.ts');
    expect(fallbackFor('clip.mpg', 'mpeg')).toBe('.mpg');
    expect(fallbackFor('clip.flv', 'flv')).toBe('.flv');
    expect(fallbackFor('clip.ogv', 'ogg')).toBe('.ogv');
  });

  it('uses only the first format name and has no fallback for MOV or unknown formats', () => {
    expect(fallbackFor('clip.ts', 'mpegts,avi')).toBe('.ts');
    expect(fallbackFor('clip.mp4', 'mov,mp4,m4a')).toBeUndefined();
    expect(fallbackFor('clip.xyz', 'nope')).toBeUndefined();
    expect(fallbackFor('clip.xyz', '')).toBeUndefined();
  });
});

describe('streamsForClip', () => {
  it('picks the first non-cover video and every audio and subtitle stream', () => {
    const cover: ClipStream = { index: 0, codec_type: 'video', disposition: { attached_pic: 1 } };
    const audio: ClipStream[] = [
      { index: 1, codec_type: 'audio' },
      { index: 2, codec_type: 'audio' },
    ];
    const video: ClipStream = { index: 3, codec_type: 'video' };
    const second: ClipStream = { index: 5, codec_type: 'video', disposition: { attached_pic: 0 } };
    const subtitles: ClipStream[] = [{ index: 4, codec_type: 'subtitle' }];
    const data: ClipStream = { index: 6, codec_type: 'data' };
    expect(streamsForClip([cover, ...audio, video, ...subtitles, second, data])).toEqual({ video, audio, subtitles });
  });

  it('has no video when only a cover picture is present', () => {
    const out = streamsForClip([{ index: 0, codec_type: 'video', disposition: { attached_pic: true } }]);
    expect(out).toEqual({ video: undefined, audio: [], subtitles: [] });
  });

  it('keeps the caller’s stream objects', () => {
    const v = { index: 0, codec_type: 'video', extra: 'kept' };
    expect(streamsForClip([v]).video).toBe(v);
  });
});

describe('validRange', () => {
  it('accepts an ordered finite range with early in [0, 1]', () => {
    expect(validRange({ a: 1, b: 2, early: 0 })).toBe(true);
    expect(validRange({ a: 1, b: 1, early: 1 })).toBe(true);
    expect(validRange({ a: 0, b: 0.5, early: 0.5 })).toBe(true);
  });

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['reversed', { a: 2, b: 1, early: 0 }],
    ['infinite b', { a: 1, b: Infinity, early: 0 }],
    ['NaN a', { a: NaN, b: 1, early: 0 }],
    ['missing early', { a: 0, b: 1 }],
    ['negative early', { a: 0, b: 1, early: -0.1 }],
    ['early above 1', { a: 0, b: 1, early: 1.5 }],
  ])('refuses %s', (_name, range) => {
    expect(validRange(range)).toBe(false);
  });
});

describe('selectRange', () => {
  it('maps player time to the marked source frames', () => {
    expect(selectRange({ a: 0.04, b: 0.11, early: 0 }, frames, 10, 0.001, 10.18)).toEqual({
      first: 1,
      last: 2,
      start: 10.04,
      end: 10.14,
      startDelta: 10.04 - 10 - 0.04,
      endDelta: 10.11 - 10 - 0.11,
    });
  });

  it('ends the last frame at its duration when no frame follows', () => {
    const s = selectRange({ a: 0.14, b: 0.14, early: 0 }, frames, 10, 0.001, 10.18);
    expect([s.first, s.last, s.end]).toEqual([3, 3, 10.18]);
  });

  it('tolerates microsecond rounding of the player clock', () => {
    expect(selectRange({ a: 0.039999, b: 0.039999, early: 0 }, frames, 10, 0.000001, 10.18).first).toBe(1);
  });

  it('shifts the lookup by early', () => {
    expect(selectRange({ a: 0.03, b: 0.03, early: 0.01 }, frames, 10, 0.001, 10.18).first).toBe(1);
  });

  it('refuses ranges outside the video', () => {
    expect(() => selectRange({ a: -0.01, b: 0.14, early: 0 }, frames, 10, 0.001, 10.18)).toThrow(/outside/);
    expect(() => selectRange({ a: 0, b: 0.18, early: 0 }, frames, 10, 0.001, 10.18)).toThrow(/outside/);
  });

  it('refuses a range before the first frame', () => {
    expect(() => selectRange({ a: 0, b: 0.1, early: 0 }, frames, 9, 0.001, 20)).toThrow(/marked video frames/);
    expect(() => selectRange({ a: 0, b: 0, early: 0 }, [], 0, 0.001, 1)).toThrow(/marked video frames/);
  });

  it('refuses a last frame without a usable end', () => {
    const zero: ClipFrame[] = [{ t: 0, duration: 0 }];
    expect(() => selectRange({ a: 0, b: 0, early: 0 }, zero, 0, 0.001, 1)).toThrow(/end of the last marked frame/);
    const short: ClipFrame[] = [{ t: 0, duration: 0.01 }];
    expect(() => selectRange({ a: 0, b: 0.5, early: 0 }, short, 0, 0.001, 1)).toThrow(/end of the last marked frame/);
  });
});

describe('seconds', () => {
  it('formats with six decimals', () => {
    expect(seconds(0)).toBe('0.000000');
    expect(seconds(1.5)).toBe('1.500000');
    expect(seconds(-0.04)).toBe('-0.040000');
    expect(seconds(1 / 3)).toBe('0.333333');
  });
});

describe('copyArgs', () => {
  it('builds an exact stream copy with an edit list', () => {
    const args = copyArgs('a b.mkv', 'target.mp4', {
      video: 3,
      streams: [1, 2],
      start: 0.04,
      duration: 0.1,
      exact: true,
    });
    expect(args.slice(0, 5)).toEqual(['-v', 'error', '-xerror', '-nostdin', '-n']);
    expect(args.slice(5, 18)).toEqual([
      '-ss',
      '0.040000',
      '-protocol_whitelist',
      'file',
      '-i',
      'a b.mkv',
      '-map',
      '0:3',
      '-map',
      '0:1',
      '-map',
      '0:2',
      '-map_chapters',
    ]);
    expect(after(args, '-c')).toBe('copy');
    expect(after(args, '-t')).toBe('0.100000');
    expect(after(args, '-avoid_negative_ts')).toBe('disabled');
    expect(after(args, '-use_editlist')).toBe('1');
    expect(after(args, '-movie_timescale')).toBe('1000000');
    expect(after(args, '-movflags')).toBe('+faststart');
    expect(after(args, '-write_tmcd')).toBe('0');
    expect(args).not.toContain('-itsoffset');
    expect(args.at(-1)).toBe('target.mp4');
  });

  it('makes timestamps zero-based for a plain copy', () => {
    const args = copyArgs('in.mkv', 'out.mkv', { video: 0, streams: [], start: 0, duration: 2 });
    expect(args).not.toContain('-ss');
    expect(after(args, '-avoid_negative_ts')).toBe('make_zero');
    expect(args).not.toContain('-use_editlist');
  });

  it('seeks to the preroll and offsets the input for an exact cut', () => {
    const args = copyArgs('in.mp4', 'out.mp4', {
      video: 0,
      streams: [],
      start: 2,
      seek: 1.5,
      duration: 1,
      exact: true,
    });
    expect(after(args, '-ss')).toBe('1.500000');
    expect(after(args, '-itsoffset')).toBe('-0.500000');
  });

  it('keeps the preroll without an offset for a plain copy', () => {
    const args = copyArgs('in.mp4', 'out.mp4', { video: 0, streams: [], start: 2, seek: 1.5, duration: 1 });
    expect(after(args, '-ss')).toBe('1.500000');
    expect(args).not.toContain('-itsoffset');
  });

  it('maps attachments when asked', () => {
    expect(copyArgs('in.mkv', 'o.mkv', { video: 0, streams: [], start: 0, duration: 1, attachments: true })).toContain(
      '0:t?',
    );
    expect(copyArgs('in.mkv', 'o.mkv', { video: 0, streams: [], start: 0, duration: 1 })).not.toContain('0:t?');
  });

  it('reads exact subtitles from a second, unseeked input and clips their cues', () => {
    const args = copyArgs('in.mkv', 'out.mp4', {
      video: 0,
      streams: [1, 2],
      start: 3,
      seek: 2,
      duration: 1.25,
      exact: true,
      subtitles: [{ index: 2 }],
    });
    const inputs = args.flatMap((a, i) => (a === '-i' ? [i] : []));
    expect(inputs).toHaveLength(2);
    const second = inputs[1] ?? -1;
    expect(args.slice(second - 6, second + 2)).toEqual([
      '-itsoffset',
      '-3.000000',
      '-vn',
      '-an',
      '-protocol_whitelist',
      'file',
      '-i',
      'in.mkv',
    ]);
    const maps = args.flatMap((a, i) => (a === '-map' ? [args[i + 1]] : []));
    expect(maps).toEqual(['0:0', '0:1', '1:2']);
    const bsf = after(args, '-bsf:s') ?? '';
    expect(bsf).toContain(String.raw`gte(pts*tb\,1.250000)`);
    expect(bsf).toContain(String.raw`min(PTS+DURATION\,1.250000/TB)`);
  });

  it('ignores subtitles for a plain copy', () => {
    const args = copyArgs('in.mkv', 'out.mkv', {
      video: 0,
      streams: [2],
      start: 0,
      duration: 1,
      subtitles: [{ index: 2 }],
    });
    expect(args.filter((a) => a === '-i')).toHaveLength(1);
    expect(args).toContain('0:2');
    expect(args).not.toContain('-bsf:s');
  });

  it('trims PCM audio tracks for an exact cut and leaves others as copies', () => {
    const args = copyArgs('in.mov', 'out.mov', {
      video: 0,
      streams: [1, 2, 3, 4],
      start: 0,
      duration: 0.5,
      exact: true,
      audio: [{ codec_name: 'aac' }, { codec_name: 'pcm_s16le' }, { codec_name: 'pcm_f32be' }, {}],
    });
    expect(after(args, '-c:a:1')).toBe('pcm_s16le');
    expect(after(args, '-filter:a:1')).toBe('atrim=start=0:end=0.500000');
    expect(after(args, '-c:a:2')).toBe('pcm_f32be');
    expect(args).not.toContain('-c:a:0');
    expect(args).not.toContain('-c:a:3');
  });

  it.each(['pcm_s24le', 'pcm_u8', 'pcm_s16be', 'pcm_f64le'])('recognises %s as PCM', (codec) => {
    const args = copyArgs('in.mov', 'o.mov', {
      video: 0,
      streams: [1],
      start: 0,
      duration: 1,
      exact: true,
      audio: [{ codec_name: codec }],
    });
    expect(after(args, '-c:a:0')).toBe(codec);
  });

  it.each(['pcm_alaw', 'pcm_mulaw', 'pcm_bluray', 'mp3'])('does not trim %s', (codec) => {
    const args = copyArgs('in.mov', 'o.mov', {
      video: 0,
      streams: [1],
      start: 0,
      duration: 1,
      exact: true,
      audio: [{ codec_name: codec }],
    });
    expect(args).not.toContain('-c:a:0');
  });

  it('passes URL inputs through ffmpeg’s URL arguments', () => {
    const args = copyArgs({ url: 'https://example.com/v.mp4' }, 'o.mp4', {
      video: 0,
      streams: [],
      start: 0,
      duration: 1,
    });
    expect(after(args, '-i')).toBe('https://example.com/v.mp4');
    expect(args).toContain('-rw_timeout');
  });
});
