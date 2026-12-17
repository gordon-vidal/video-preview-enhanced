import { describe, expect, it } from 'vitest';
import {
  anchorOfReceipt,
  clipInstance,
  pictureAnchor,
  samePicture,
  type TileTarget,
  tileTarget,
  timeAnchor,
} from '../../media/playback/anchor';
import { timelineSec } from '../../media/playback/timeline';

describe('playback anchors (media/playback/anchor.ts)', () => {
  it('makes a receipt clip-relative: the same picture under any decoder origin', () => {
    const at = (startT: number) => anchorOfReceipt({ pts: startT + 0.5 }, startT);
    expect(at(0)).toEqual({ kind: 'picture', pts: 0.5 });
    expect(samePicture(at(0), at(3600.25))).toBe(true);
  });

  it('treats pictures within a millisecond of rounding as one, and the neighbour at 1000 fps as another', () => {
    const a = pictureAnchor(1 / 3);
    expect(samePicture(a, pictureAnchor(0.333))).toBe(true);
    expect(samePicture(a, pictureAnchor(1 / 3 + 0.0011))).toBe(false);
  });

  it('refuses times and instances that are not numbers it can compare', () => {
    expect(() => pictureAnchor(Number.NaN)).toThrow(RangeError);
    expect(() => timeAnchor(timelineSec(Number.POSITIVE_INFINITY))).toThrow(RangeError);
    expect(() => clipInstance(-1)).toThrow(RangeError);
    expect(() => clipInstance(1.5)).toThrow(RangeError);
  });

  it('validates and freezes a tile target, keeping its anchor kind', () => {
    const base: TileTarget = {
      instance: clipInstance(3),
      request: 7,
      anchor: timeAnchor(timelineSec(2)),
      steps: -1,
      playing: false,
    };
    const t = tileTarget(base);
    expect(t).toEqual(base);
    expect(Object.isFrozen(t)).toBe(true);
    expect(tileTarget({ ...base, anchor: pictureAnchor(0.04) }).anchor).toEqual({ kind: 'picture', pts: 0.04 });
    expect(() => tileTarget({ ...base, steps: 0.5 })).toThrow(RangeError);
    expect(() => tileTarget({ ...base, request: -1 })).toThrow(RangeError);
    expect(() => tileTarget({ ...base, anchor: { kind: 'picture', pts: Number.NaN } })).toThrow(RangeError);
  });
});
