import { describe, expect, it } from 'vitest';
import { LIVE_MESSAGE, NATIVE_MESSAGE, compareClipJobs, syntheticRefusal } from '../../src/ts/clipsource';

const native = { a: 1, b: 2, early: 0, native: true };

describe('syntheticRefusal', () => {
  it('refuses native-timed marks on a live-transcoded tile with the original-video fix', () => {
    expect(syntheticRefusal([{ range: native }], [0])).toEqual({
      message: LIVE_MESSAGE,
      label: 'Use original video',
      tiles: [0],
    });
  });

  it('refuses native-timed marks elsewhere with the built-in decoder fix, and no button in Compare', () => {
    expect(syntheticRefusal([{ range: native }], [])).toEqual({
      message: NATIVE_MESSAGE,
      label: 'Switch to built-in decoder',
      tiles: [],
    });
    expect(
      syntheticRefusal(
        [
          { tile: 1, range: native },
          { tile: 0, range: native },
        ],
        [],
        true,
      ),
    ).toEqual({ message: NATIVE_MESSAGE, label: null, tiles: [] });
  });

  it('defaults liveTiles to none and compare to false', () => {
    expect(syntheticRefusal([{ range: native }])?.label).toBe('Switch to built-in decoder');
  });

  it('lists only the live tiles among the ranged jobs, in job order, and treats a missing tile as 0', () => {
    expect(
      syntheticRefusal(
        [
          { tile: 2, range: native },
          { tile: 0, range: native },
        ],
        [0, 2, 5],
        true,
      )?.tiles,
    ).toEqual([2, 0]);
    expect(syntheticRefusal([{ range: native }, { tile: 3, range: native }], [0])?.tiles).toEqual([0]);
  });

  it('keeps the live message in Compare, where the fix button still applies', () => {
    expect(syntheticRefusal([{ tile: 1, range: native }], [1], true)?.label).toBe('Use original video');
  });

  it('does not refuse when any ranged job has exact marks', () => {
    expect(
      syntheticRefusal(
        [
          { tile: 0, range: native },
          { tile: 1, range: { ...native, native: false } },
        ],
        [0],
        true,
      ),
    ).toBeNull();
    expect(syntheticRefusal([{ range: { a: 1, b: 2, early: 0 } }], [0])).toBeNull();
  });

  it('ignores jobs without a range and refuses nothing when none has one', () => {
    expect(syntheticRefusal([], [0])).toBeNull();
    expect(syntheticRefusal([{ tile: 0 }, { tile: 1, range: null }], [0, 1])).toBeNull();
    expect(syntheticRefusal([{ tile: 0 }, { tile: 1, range: native }], [0, 1])?.tiles).toEqual([1]);
  });
});

describe('compareClipJobs', () => {
  const clips = [
    { id: 'a', uri: 'ua' },
    { id: 'b', uri: 'ub' },
    { id: 'c', uri: 'uc' },
  ];

  it('makes one job per clip with a valid range, keeping its tile index and letter', () => {
    const jobs = compareClipJobs(
      clips,
      [
        { clipId: 'c', range: { a: 1, b: 2, early: 0.04, native: true } },
        { clipId: 'a', range: { a: 0, b: 0.5, early: 0 } },
      ],
      ['A', 'B', 'C'],
    );
    expect(jobs).toEqual([
      { uri: 'ua', letter: 'A', tile: 0, range: { a: 0, b: 0.5, early: 0 } },
      { uri: 'uc', letter: 'C', tile: 2, range: { a: 1, b: 2, early: 0.04, native: true } },
    ]);
    expect('native' in (jobs[0]?.range ?? {})).toBe(false);
  });

  it("keeps the clip's own uri object", () => {
    const uri = { fsPath: '/x.mp4' };
    expect(compareClipJobs([{ id: 'a', uri }], [{ clipId: 'a', range: { a: 0, b: 1 } }], ['A'])[0]?.uri).toBe(uri);
  });

  it('numbers tiles without a letter from 1', () => {
    expect(compareClipJobs(clips, [{ clipId: 'b', range: { a: 0, b: 1 } }], ['A'])[0]?.letter).toBe('2');
    expect(compareClipJobs(clips, [{ clipId: 'a', range: { a: 0, b: 1 } }], [''])[0]?.letter).toBe('1');
  });

  it('allows a zero-length range and rejects a reversed or non-finite one', () => {
    expect(compareClipJobs(clips, [{ clipId: 'a', range: { a: 2, b: 2 } }], ['A'])).toHaveLength(1);
    for (const range of [{ a: 2, b: 1 }, { a: NaN, b: 1 }, { a: 0, b: Infinity }, { a: '0', b: 1 }, { a: 0 }, {}]) {
      expect(compareClipJobs(clips, [{ clipId: 'a', range }], ['A'])).toEqual([]);
    }
  });

  it('defaults a missing, negative or non-finite early to 0', () => {
    for (const early of [undefined, -0.1, NaN, Infinity, '0.04']) {
      expect(compareClipJobs(clips, [{ clipId: 'a', range: { a: 0, b: 1, early } }], ['A'])[0]?.range.early).toBe(0);
    }
    expect(compareClipJobs(clips, [{ clipId: 'a', range: { a: 0, b: 1, early: 0.02 } }], ['A'])[0]?.range.early).toBe(
      0.02,
    );
  });

  it('marks native only for a truthy native flag', () => {
    const one = (flag: unknown): unknown =>
      compareClipJobs(clips, [{ clipId: 'a', range: { a: 0, b: 1, native: flag } }], ['A'])[0]?.range;
    expect(one(1)).toEqual({ a: 0, b: 1, early: 0, native: true });
    expect(one(0)).toEqual({ a: 0, b: 1, early: 0 });
    expect(one(false)).toEqual({ a: 0, b: 1, early: 0 });
  });

  it('takes the first entry for a clip and skips malformed entries', () => {
    const jobs = compareClipJobs(
      clips,
      [
        null,
        7,
        'a',
        { clipId: 'x' },
        { clipId: 'a' },
        { clipId: 'a', range: { a: 5, b: 6 } },
        { clipId: 'b', range: null },
        { clipId: 'c', range: 3 },
      ],
      ['A', 'B', 'C'],
    );
    expect(jobs).toEqual([]);
  });

  it('returns nothing for ranges that are not an array', () => {
    for (const ranges of ['bad', undefined, null, { clipId: 'a', range: { a: 0, b: 1 } }]) {
      expect(compareClipJobs(clips, ranges, ['A'])).toEqual([]);
    }
  });

  it('returns nothing without clips', () => {
    expect(compareClipJobs([], [{ clipId: 'a', range: { a: 0, b: 1 } }], ['A'])).toEqual([]);
  });
});
