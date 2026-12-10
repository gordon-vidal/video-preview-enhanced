import { describe, expect, it } from 'vitest';
import {
  Resampler,
  SRC_UNKNOWN,
  STAMP_FD,
  STAMP_FILTER,
  StampParser,
  decodeSrc,
  encodeSrc,
  parseTimeBase,
  stampSeconds,
} from '../../src/ts/nativepts';

describe('STAMP_FILTER', () => {
  it("prints each picture's stamp to the extra pipe, with the colon escaped for the filter graph", () => {
    expect(STAMP_FD).toBe(4);
    expect(STAMP_FILTER).toBe('metadata=mode=add:key=vpe:value=1,metadata=mode=print:key=vpe:file=pipe\\\\:4:direct=1');
  });
});

describe('StampParser', () => {
  it('parses whole lines and keeps a partial one for the next chunk', () => {
    const parser = new StampParser();
    expect(parser.push('frame:0    pts:0       pts_time:0\nlavfi.vpe=1\nframe:1    pts:')).toEqual([
      { n: 0, pts: 0, time: 0 },
    ]);
    expect(parser.rest).toBe('frame:1    pts:');
    expect(parser.push('512     pts_time:0.04\n')).toEqual([{ n: 1, pts: 512, time: 0.04 }]);
    expect(parser.rest).toBe('');
  });

  it('reads N/A as NaN and keeps negative stamps', () => {
    const [na, negative] = new StampParser().push('frame:7 pts:N/A pts_time:N/A\nframe:8 pts:-1024 pts_time:-0.08\n');
    expect(na?.n).toBe(7);
    expect(na?.pts).toBeNaN();
    expect(na?.time).toBeNaN();
    expect(negative).toEqual({ n: 8, pts: -1024, time: -0.08 });
  });

  it('ignores other lines and returns nothing until a line ends', () => {
    const parser = new StampParser();
    expect(parser.push('frame:3 pts:9')).toEqual([]);
    expect(parser.push(' pts_time:0.3')).toEqual([]);
    expect(parser.push('\nnot a stamp\nframe:4 pts:10\n')).toEqual([{ n: 3, pts: 9, time: 0.3 }]);
  });
});

describe('stampSeconds', () => {
  it('computes seconds from ticks and the time base', () => {
    expect(stampSeconds({ n: 0, pts: 512, time: 0.04 }, [1, 12800])).toBe(512 / 12800);
    expect(stampSeconds({ n: 0, pts: 1001, time: 0.033367 }, [1, 30000])).toBe(1001 / 30000);
  });

  it('trusts the six-digit pts_time of long files within its rounding', () => {
    const pts = 123456789;
    const exact = pts * (1 / 90000);
    expect(stampSeconds({ n: 0, pts, time: 1371.74 }, [1, 90000])).toBe(exact);
  });

  it('is NaN when the graph changed the time base or a value is missing', () => {
    expect(stampSeconds({ n: 0, pts: 512, time: 0.04 }, [1, 25])).toBeNaN();
    expect(stampSeconds({ n: 0, pts: 512, time: 0.04 }, null)).toBeNaN();
    expect(stampSeconds({ n: 0, pts: NaN, time: 0.04 }, [1, 12800])).toBeNaN();
    expect(stampSeconds({ n: 0, pts: 512, time: NaN }, [1, 12800])).toBeNaN();
  });
});

describe('parseTimeBase', () => {
  it('parses num/den', () => {
    expect(parseTimeBase('1/12800')).toEqual([1, 12800]);
    expect(parseTimeBase('1001/30000')).toEqual([1001, 30000]);
  });

  it('rejects zero, signs, decimals and garbage', () => {
    for (const text of ['0/1', '1/0', '-1/25', '1.5/25', '1/25 ', 'abc', '', null, undefined])
      expect(parseTimeBase(text)).toBeNull();
  });
});

describe('Resampler', () => {
  it('defaults to 30 fps', () => {
    expect(new Resampler(0).fps).toBe(30);
    expect(new Resampler(-1).fps).toBe(30);
    expect(new Resampler(25).fps).toBe(25);
  });

  it('places pictures on the grid of the first one, holding the previous across gaps', () => {
    const r = new Resampler(25);
    expect(r.place(10)).toEqual({ hold: 0 });
    expect(r.place(10.04)).toEqual({ hold: 0 });
    expect(r.place(10.16)).toEqual({ hold: 2 });
    expect(r.place(10.2)).toEqual({ hold: 0 });
  });

  it('drops a picture landing on a filled slot, rounding to the nearest', () => {
    const r = new Resampler(25);
    r.place(0);
    expect(r.place(0.019)).toBeNull();
    expect(r.place(0.021)).toEqual({ hold: 0 });
    expect(r.place(0.05)).toBeNull();
  });

  it('counts a picture without a time as the next slot', () => {
    const r = new Resampler(10);
    expect(r.place(NaN)).toEqual({ hold: 0 });
    expect(r.place(5)).toEqual({ hold: 0 });
    expect(r.place(NaN)).toEqual({ hold: 0 });
    expect(r.place(5.1)).toBeNull();
    expect(r.place(5.2)).toEqual({ hold: 0 });
  });
});

describe('encodeSrc and decodeSrc', () => {
  it('round-trips the source time as microseconds from the label', () => {
    for (const [t, src] of [
      [1, 1.000042],
      [10, 9.5],
      [0, 2000],
    ] as const) {
      const word = encodeSrc(t, src);
      expect(Number.isInteger(word)).toBe(true);
      expect(decodeSrc(t, word)).toBeCloseTo(src, 6);
    }
  });

  it('marks unknown or out-of-range source times', () => {
    expect(encodeSrc(1, NaN)).toBe(SRC_UNKNOWN);
    expect(encodeSrc(0, Infinity)).toBe(SRC_UNKNOWN);
    expect(encodeSrc(0, 3000)).toBe(SRC_UNKNOWN);
    expect(encodeSrc(3000, 0)).toBe(SRC_UNKNOWN);
    expect(encodeSrc(0, 2147.483647)).toBe(0x7fffffff);
    expect(encodeSrc(2147.483647, 0)).toBe(-0x7fffffff);
    expect(decodeSrc(5, SRC_UNKNOWN)).toBeNull();
  });
});
