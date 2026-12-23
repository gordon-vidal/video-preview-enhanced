import { describe, expect, it } from 'vitest';
import {
  CONFIRM_FRAMES,
  MAX_FRAMES,
  clipFileName,
  ffmpegRange,
  frameFileName,
  nextRangeFrame,
  parseStride,
  quote,
  rangeFrameCount,
  rangeFrames,
  rangeProblem,
  shellKind,
  strideInputOptions,
  strideProblem,
} from '../../src/ts/rangecmd';

const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

describe('file names', () => {
  it('numbers frames from 1, six digits', () => {
    expect(frameFileName('clip', 123)).toBe('clip_f000123.png');
    expect(frameFileName('a b', 1)).toBe('a b_f000001.png');
    expect(frameFileName('x', 1234567)).toBe('x_f1234567.png');
  });

  it('names A-B clips with an optional compare letter', () => {
    expect(clipFileName('clip', '.mov', 'B')).toBe('B_clip_A-B.mov');
    expect(clipFileName('clip', '.mp4')).toBe('clip_A-B.mp4');
    expect(clipFileName('clip', '.mp4', '')).toBe('clip_A-B.mp4');
  });

  it('keeps the frame limits', () => {
    expect(MAX_FRAMES).toBe(2000);
    expect(CONFIRM_FRAMES).toBe(300);
  });
});

describe('parseStride / strideProblem', () => {
  it.each<[unknown, number]>([
    [1, 1],
    [5, 5],
    ['1', 1],
    [' 12 ', 12],
    ['007', 7],
  ])('parses %j as %d', (value, out) => {
    expect(parseStride(value)).toBe(out);
    expect(strideProblem(value)).toBeNull();
  });

  it.each<unknown>([
    0,
    -1,
    -10,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '',
    '   ',
    '0',
    '-3',
    '2.5',
    'abc',
    '3px',
    '1e2',
    '0x4',
    '99999999999999999999',
    null,
    undefined,
    {},
    [],
    true,
  ])('refuses %j', (value) => {
    expect(parseStride(value)).toBeNull();
    expect(strideProblem(value)).toMatch(/whole number/);
  });
});

describe('rangeFrameCount / rangeFrames', () => {
  it('counts every stride-th frame including A', () => {
    expect(rangeFrameCount({ fa: 0, fb: 10 }, 5)).toBe(3);
    expect(rangeFrameCount({ fa: 0, fb: 9 }, 5)).toBe(2);
    expect(rangeFrameCount({ fa: 2, fb: 6 }, 10)).toBe(1);
    expect(rangeFrameCount({ fa: 0, fb: 4999 }, 1)).toBe(5000);
    expect(rangeFrameCount({ fa: 3, fb: 3 })).toBe(1);
  });

  it('brings a long range under the limits with a stride', () => {
    expect(rangeFrameCount({ fa: 0, fb: 4999 }, 5)).toBe(1000);
    expect(rangeFrameCount({ fa: 0, fb: 499 }, 2)).toBe(250);
  });

  it('takes the stride from the range unless one is passed', () => {
    expect(rangeFrameCount({ fa: 0, fb: 10, stride: 5 })).toBe(3);
    expect(rangeFrameCount({ fa: 0, fb: 10, stride: 5 }, 2)).toBe(6);
    expect(rangeFrameCount({ fa: 0, fb: 10, stride: '5' })).toBe(3);
  });

  it.each<[string, Parameters<typeof rangeFrameCount>[0], unknown]>([
    ['null', null, 1],
    ['undefined', undefined, 1],
    ['bad stride', { fa: 0, fb: 4 }, 0],
    ['bad range stride', { fa: 0, fb: 4, stride: 'x' }, undefined],
    ['reversed', { fa: 5, fb: 4 }, 1],
    ['negative A', { fa: -1, fb: 4 }, 1],
    ['fractional', { fa: 0.5, fb: 4 }, 1],
    ['string frames', { fa: '0', fb: '4' }, 1],
  ])('is empty for %s', (_name, range, stride) => {
    expect(rangeFrameCount(range, stride)).toBe(0);
    expect(rangeFrames(range, stride)).toEqual([]);
  });

  it('lists the exported frame indices', () => {
    expect(rangeFrames({ fa: 0, fb: 4 }, 1)).toEqual([0, 1, 2, 3, 4]);
    expect(rangeFrames({ fa: 0, fb: 10 }, 5)).toEqual([0, 5, 10]);
    expect(rangeFrames({ fa: 0, fb: 9 }, 5)).toEqual([0, 5]);
    expect(rangeFrames({ fa: 2, fb: 6, stride: 10 })).toEqual([2]);
    expect(rangeFrames({ fa: 7, fb: 13, stride: '3' })).toEqual([7, 10, 13]);
  });
});

describe('nextRangeFrame', () => {
  it('steps by the stride from k', () => {
    expect(nextRangeFrame(0, 0, 1)).toBe(1);
    expect(nextRangeFrame(0, 0, 5)).toBe(5);
    expect(nextRangeFrame(0, 2, 5)).toBe(5);
  });

  it('skips past a VFR jump in stride multiples', () => {
    expect(nextRangeFrame(0, 3, 1)).toBe(4);
    expect(nextRangeFrame(0, 5, 5)).toBe(10);
    expect(nextRangeFrame(0, 7, 5)).toBe(10);
    expect(nextRangeFrame(10, 31, 10)).toBe(40);
  });

  it('falls back to a stride of 1 and ignores an unusable shown frame', () => {
    expect(nextRangeFrame(4, 4)).toBe(5);
    expect(nextRangeFrame(4, 4, 'bad')).toBe(5);
    expect(nextRangeFrame(4, 'x', 3)).toBe(7);
    expect(nextRangeFrame(4, 9.5, 3)).toBe(7);
    expect(nextRangeFrame(4, null, 2)).toBe(6);
  });
});

describe('strideInputOptions', () => {
  it('titles the box with 1-based frames and the span', () => {
    const o = strideInputOptions({ fa: 12, fb: 21 });
    expect(o.title).toBe('Export Frames 13–22 (10 frames)');
    expect(o.value).toBe('1');
    expect(o.prompt).toMatch(/stride/);
    expect(strideInputOptions({ fa: 0, fb: 0 }).title).toBe('Export Frames 1–1 (1 frame)');
  });

  it('validates with strideProblem', () => {
    const o = strideInputOptions({ fa: 0, fb: 1 });
    expect(o.validateInput('5')).toBeNull();
    expect(o.validateInput('0')).toMatch(/whole number/);
    expect(o.validateInput('abc')).toMatch(/whole number/);
  });
});

describe('shellKind', () => {
  it.each<[string, string, string]>([
    ['linux', '', 'posix'],
    ['darwin', '/bin/zsh', 'posix'],
    ['linux', '/usr/bin/pwsh', 'powershell'],
    ['linux', '/usr/bin/fish', 'fish'],
    ['linux', 'cmd.exe', 'posix'],
    ['win32', '', 'powershell'],
    ['win32', PS, 'powershell'],
    ['win32', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'powershell'],
    ['win32', 'C:\\Windows\\System32\\cmd.exe', 'cmd'],
    ['win32', 'CMD.EXE', 'cmd'],
    ['win32', 'C:\\Program Files\\Git\\bin\\bash.exe', 'posix'],
    ['win32', 'wsl.exe', 'posix'],
    ['win32', 'C:/tools/fish.exe', 'fish'],
    ['win32', 'C:\\tools\\nu.exe', 'powershell'],
  ])('%s with %j is %s', (platform, shell, kind) => {
    expect(shellKind(platform, shell)).toBe(kind);
  });

  it('treats a missing shell as the platform default', () => {
    expect(shellKind('linux', null)).toBe('posix');
    expect(shellKind('win32', undefined)).toBe('powershell');
  });
});

describe('quote', () => {
  it('single-quotes for POSIX shells', () => {
    expect(quote("it's", 'linux')).toBe(`'it'\\''s'`);
    expect(quote('$(x) `y`', 'linux')).toBe("'$(x) `y`'");
  });

  it('doubles quote characters for PowerShell, curly ones included', () => {
    expect(quote("it's", 'win32')).toBe("'it''s'");
    expect(quote('a‘b’c', 'win32', PS)).toBe("'a‘‘b’’c'");
    expect(quote('$(calc)', 'win32')).toBe("'$(calc)'");
  });

  it('escapes backslashes and quotes for fish', () => {
    expect(quote("a\\b'c", 'linux', 'fish')).toBe("'a\\\\b\\'c'");
  });

  it('double-quotes for cmd and refuses characters cmd would expand', () => {
    expect(quote('C:\\v\\a b.mp4', 'win32', 'cmd.exe')).toBe('"C:\\v\\a b.mp4"');
    for (const bad of ['50%off', 'a"b', 'wow!', 'x^y']) {
      expect(() => quote(bad, 'win32', 'cmd.exe')).toThrow(/cmd\.exe/);
    }
  });

  it('stringifies non-strings', () => {
    expect(quote(42, 'linux')).toBe("'42'");
  });
});

describe('ffmpegRange', () => {
  it('cuts half a frame outside A and B, never below 0', () => {
    const c = ffmpegRange('C:\\v\\my clip.mkv', { fa: 0, fb: 9, fps: 25 }, 'win32');
    expect([c.ss, c.to]).toEqual(['0', '0.38']);
    expect(c.exact.startsWith("ffmpeg -ss 0 -to 0.38 -i 'C:\\v\\my clip.mkv' ")).toBe(true);
    expect(c.exact).toContain('-c:v libx264 -crf 16');
    expect(c.exact.endsWith("'.\\my clip_f000001-f000010.mp4'")).toBe(true);
    expect(c.copy).toContain(' -c copy ');
    expect(c.copy.endsWith("'.\\my clip_f000001-f000010_copy.mkv'")).toBe(true);
  });

  it('keeps PowerShell injection attempts literal', () => {
    const c = ffmpegRange("C:\\v\\clip $(calc) `x` it's.mp4", { fa: 0, fb: 1, fps: 25 }, 'win32', PS);
    expect(c.exact).toContain("-i 'C:\\v\\clip $(calc) `x` it''s.mp4' ");
  });

  it('uses cmd quoting and refuses % in cmd', () => {
    expect(
      ffmpegRange('C:\\v\\a b.mp4', { fa: 0, fb: 1, fps: 25 }, 'win32', 'C:\\Windows\\System32\\cmd.exe').exact,
    ).toContain('-i "C:\\v\\a b.mp4" ');
    expect(() => ffmpegRange('C:\\v\\50%off.mp4', { fa: 0, fb: 1, fps: 25 }, 'win32', 'cmd.exe')).toThrow();
  });

  it('writes ./ outputs for Git Bash on Windows so a leading - is not an option', () => {
    const c = ffmpegRange('C:\\v\\-y.mp4', { fa: 0, fb: 1, fps: 25 }, 'win32', 'C:\\Program Files\\Git\\bin\\bash.exe');
    expect(c.exact.endsWith("'./-y_f000001-f000002.mp4'")).toBe(true);
    expect(c.copy.endsWith("'./-y_f000001-f000002_copy.mp4'")).toBe(true);
  });

  it('parses POSIX paths on POSIX platforms', () => {
    const c = ffmpegRange("/home/u/it's.mov", { fa: 12, fb: 21, fps: 30000 / 1001 }, 'linux');
    expect(c.ss).toBe(String(Math.round(((11.5 * 1001) / 30000) * 1e4) / 1e4));
    expect(c.to).toBe(String(Math.round(((21.5 * 1001) / 30000) * 1e4) / 1e4));
    expect(c.exact).toContain(`-i '/home/u/it'\\''s.mov' `);
    expect(c.exact.endsWith(`'./it'\\''s_f000013-f000022.mp4'`)).toBe(true);
  });

  it('defaults the copy container to .mkv when the source has no extension', () => {
    expect(
      ffmpegRange('/v/raw', { fa: 0, fb: 0, fps: 10 }, 'linux').copy.endsWith("'./raw_f000001-f000001_copy.mkv'"),
    ).toBe(true);
  });
});

describe('rangeProblem', () => {
  it.each<[string, Parameters<typeof rangeProblem>[0], RegExp]>([
    ['no range', null, /Set an A-B loop/],
    ['no A', { fb: 3, fps: 25 }, /Set an A-B loop/],
    ['null B', { fa: 0, fb: null, fps: 25 }, /Set an A-B loop/],
    ['string frame', { fa: '0', fb: 3, fps: 25 }, /not valid/],
    ['fractional frame', { fa: 0, fb: 3.5, fps: 25 }, /not valid/],
    ['negative A', { fa: -1, fb: 3, fps: 25 }, /not valid/],
    ['unsafe frame', { fa: 0, fb: 2 ** 60, fps: 25 }, /not valid/],
    ['no fps', { fa: 3, fb: 9 }, /frame rate/],
    ['zero fps', { fa: 3, fb: 9, fps: 0 }, /frame rate/],
    ['NaN fps', { fa: 3, fb: 9, fps: NaN }, /frame rate/],
    ['reversed', { fa: 9, fb: 3, fps: 25 }, /empty/],
    ['zero stride', { fa: 0, fb: 10, fps: 25, stride: 0 }, /whole number/],
    ['negative stride', { fa: 0, fb: 10, fps: 25, stride: -2 }, /whole number/],
    ['fractional stride', { fa: 0, fb: 10, fps: 25, stride: 1.5 }, /whole number/],
    ['text stride', { fa: 0, fb: 10, fps: 25, stride: 'abc' }, /whole number/],
  ])('reports %s', (_name, range, problem) => {
    expect(rangeProblem(range)).toMatch(problem);
  });

  it('accepts a valid range with or without a stride', () => {
    expect(rangeProblem({ fa: 0, fb: 0, fps: 25 })).toBeNull();
    expect(rangeProblem({ fa: 0, fb: 10, fps: 25, stride: 5 })).toBeNull();
    expect(rangeProblem({ fa: 0, fb: 10, fps: 25, stride: '5' })).toBeNull();
  });
});
