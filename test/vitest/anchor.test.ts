import { describe, expect, it } from 'vitest';
import { anchorOfReceipt, pictureAnchor, samePicture } from '../../media/playback/anchor';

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

  it('refuses picture times that are not numbers it can compare', () => {
    expect(() => pictureAnchor(Number.NaN)).toThrow(RangeError);
    expect(() => pictureAnchor(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});
