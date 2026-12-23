import { describe, expect, it } from 'vitest';
import { PICTURE_PTS_SLACK_S as PTS_SLACK_S } from '../../media/playback/anchor';
import { PtsLanding, pictureAfter, pictureCovering } from '../../media/playback/pts-landing';

/** 15 -> 30 -> 60 fps on a 60 Hz clock, as test/media/make_heavy_media.js makes vfr.mp4: one second of each. */
const VFR = [
  ...Array.from({ length: 15 }, (_, i) => (4 * i) / 60),
  ...Array.from({ length: 30 }, (_, i) => (60 + 2 * i) / 60),
  ...Array.from({ length: 60 }, (_, i) => (120 + i) / 60),
];
const KEYS = new Set([0, 15, 45, 75]);
/** 30 fps on a 1/60000 timebase with picture 13 half a millisecond after picture 12 (0.400000 and 0.400500 s). */
const DENSE = Array.from({ length: 30 }, (_, i) => (i < 13 ? i * 2000 : i * 2000 - 1970) / 60000);
const DENSE_KEYS = new Set([0, 13]);
/** 30 fps on a microsecond timebase with picture 13 one microsecond after picture 12 (0.400000 and 0.400001 s). */
const MICRO = Array.from({ length: 30 }, (_, i) => (i === 12 ? 400000 : i === 13 ? 400001 : i * 33333) / 1e6);

type Resolve = (pts: readonly number[], keys: Set<number>, t: number) => number;

/** A seek starts at the last keyframe at or before the time. */
const exact: Resolve = (pts, keys, t) => {
  let start = 0;
  for (let i = 0; i < pts.length; i++) if (keys.has(i) && (pts[i] ?? 0) <= t) start = i;
  return start;
};

/** A seek starts at the keyframe nearest the time, as the AVI index does: just before a keyframe is that keyframe. */
const nearest: Resolve = (pts, keys, t) => {
  let start = 0;
  for (const k of keys) if (Math.abs((pts[k] ?? 0) - t) < Math.abs((pts[start] ?? 0) - t)) start = k;
  return start;
};

/**
 * A decoder over `pts` (presentation order) with keyframes at the `keys` indexes: a seek starts where `resolve` puts
 * it, every picture is offered until the landing shows one, extends (a new seek) or the file ends.
 */
function land(
  pts: readonly number[],
  keys: Set<number>,
  first: PtsLanding,
  resolve = exact,
): { index: number; seeks: number } {
  let landing = first;
  for (let seeks = 1; seeks < 20; seeks++) {
    const start = resolve(pts, keys, landing.seekAt);
    const run: number[] = [];
    let held = -1;
    let extended: number | null = null;
    for (let i = start; i < pts.length && extended === null; i++) {
      const v = landing.offer(pts[i] ?? Number.NaN);
      if (v.kind === 'show')
        return { index: v.picture === 'this' ? i : v.picture === 'held' ? held : (run[0] ?? i), seeks };
      if (v.kind === 'extend') extended = v.to;
      else if (v.kind === 'wait' && v.back) {
        run.push(i);
        if (run.length > landing.keep) run.shift();
      } else if (v.kind === 'wait') held = i;
    }
    if (extended === null) return { index: run[0] ?? held, seeks };
    landing = landing.extended(extended);
  }
  throw new Error('no landing after 20 seeks');
}

describe('PTS landing (media/playback/pts-landing.ts)', () => {
  it('steps exactly ±1 and ±5 pictures from every picture of a 15 -> 30 -> 60 fps clip, clamped at both ends', () => {
    const clamp = (i: number) => Math.max(0, Math.min(VFR.length - 1, i));
    const got: string[] = [];
    for (let i = 0; i < VFR.length; i++) {
      for (const k of [1, -1, 5, -5]) {
        const { index } = land(VFR, KEYS, PtsLanding.step(VFR[i] ?? 0, k, 0));
        if (index !== clamp(i + k)) got.push(`${i}${k > 0 ? '+' : ''}${k} -> ${index}`);
      }
    }
    expect(got).toEqual([]);
  });

  it('a step back past its keyframe decodes from the keyframe before, once per GOP crossed', () => {
    expect(land(VFR, KEYS, PtsLanding.step(VFR[46] ?? 0, -5, 0))).toEqual({ index: 41, seeks: 2 });
    expect(land(VFR, KEYS, PtsLanding.step(VFR[45] ?? 0, -1, 0))).toEqual({ index: 44, seeks: 1 });
    expect(land(VFR, KEYS, PtsLanding.step(VFR[16] ?? 0, -5, 0))).toEqual({ index: 11, seeks: 2 });
    expect(land(VFR, KEYS, PtsLanding.step(VFR[2] ?? 0, -5, 0))).toEqual({ index: 0, seeks: 1 });
  });

  it('a step back leaves a keyframe the demuxer resolves a seek just before it to, and stops at the clip start', () => {
    const pts = Array.from({ length: 90 }, (_, i) => (i + 1) / 30);
    const keys = new Set([0, 30, 60]);
    const clipStart = pts[0] ?? 0;
    const step = (from: number, k: number) => land(pts, keys, PtsLanding.step(pts[from] ?? 0, k, clipStart), nearest);
    const got: string[] = [];
    for (const from of [30, 31, 60, 61, 62])
      for (const k of [-1, -5, -70]) {
        const { index, seeks } = step(from, k);
        if (index !== Math.max(0, from + k) || seeks > 6) got.push(`${from}${k} -> ${index} in ${seeks} seeks`);
      }
    expect(got).toEqual([]);
    expect(step(0, -1)).toEqual({ index: 0, seeks: 1 });
  });

  it('covers a time with the last picture at or before it, never by a frame-rate slot', () => {
    const cover = (t: number) => land(VFR, KEYS, PtsLanding.cover(t, 0)).index;
    expect(cover(VFR[76] ?? 0)).toBe(76);
    expect(cover(((VFR[76] ?? 0) + (VFR[77] ?? 0)) / 2)).toBe(76);
    expect(cover(((VFR[13] ?? 0) + (VFR[14] ?? 0)) / 2)).toBe(13);
    expect(cover(-1)).toBe(0);
    expect(cover(99)).toBe(VFR.length - 1);
  });

  it('takes a rounded or one-ulp-off picture time as that picture, not the one before', () => {
    const pts = (77 * 1001) / 60000 + 0.0123;
    const next = (78 * 1001) / 60000 + 0.0123;
    for (const t of [pts, pts - 2 ** -48, pts - 0.9 * PTS_SLACK_S]) {
      const l = PtsLanding.cover(t, 0);
      expect(l.offer(pts - 1001 / 60000)).toEqual({ kind: 'wait' });
      expect(l.offer(pts)).toEqual({ kind: 'show', picture: 'this', clockTo: pts });
    }
    // One ulp past it: held until the next picture shows that none nearer follows.
    const past = PtsLanding.cover(pts + 2 ** -48, 0);
    expect([pts - 1001 / 60000, pts, next].map((t) => past.offer(t))).toEqual([
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'show', picture: 'held' },
    ]);
    // Rounded up past it: held until the next picture shows that none nearer follows.
    const up = PtsLanding.cover(Math.round(pts * 1000) / 1000, 0);
    expect(up.goal).toEqual({ kind: 'cover', t: 1.297 });
    expect([pts - 1001 / 60000, pts, next].map((t) => up.offer(t))).toEqual([
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'show', picture: 'held' },
    ]);
    expect(PtsLanding.cover(pts, 0).offer(next)).toEqual({ kind: 'show', picture: 'this', clockTo: next });
  });

  it('counts pictures in presentation order from a decode that starts before the picture stepped from', () => {
    const l = PtsLanding.step(1, 2, 0);
    expect(l.seekAt).toBe(1);
    expect([0.9, 1, 1.1, 1.2].map((t) => l.offer(t))).toEqual([
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'show', picture: 'this', clockTo: 1.2 },
    ]);
    // The decoder's own times are exact: any later time, however near, is another picture.
    const next = PtsLanding.step(1, 1, 0);
    expect([1, 1 + 2 ** -40].map((t) => next.offer(t))).toEqual([
      { kind: 'wait' },
      { kind: 'show', picture: 'this', clockTo: 1 + 2 ** -40 },
    ]);
  });

  it('a step back seeks just before its picture and keeps only the run it needs', () => {
    const l = PtsLanding.step(2, -2, 0);
    expect(l.seekAt).toBeLessThan(2);
    expect(l.keep).toBe(2);
    expect([1.7, 1.8, 1.9, 2].map((t) => l.offer(t))).toEqual([
      { kind: 'wait', back: true },
      { kind: 'wait', back: true },
      { kind: 'wait', back: true },
      { kind: 'show', picture: 'back' },
    ]);
  });

  it('backs off further each time a decode does not start before the last seek, down to the clip start', () => {
    const tos: number[] = [];
    let l = PtsLanding.step(2, -1, 0);
    let v = l.offer(2);
    while (v.kind === 'extend' && tos.length < 40) {
      tos.push(v.to);
      l = l.extended(v.to);
      v = l.offer(2);
    }
    expect(v).toEqual({ kind: 'show', picture: 'this', clockTo: 2 });
    expect(tos.at(-1)).toBe(0);
    expect(tos.every((t, i) => t < (i === 0 ? 2 : (tos[i - 1] ?? 0)))).toBe(true);
  });

  it('lands short only once a seek reached the clip start', () => {
    const short = PtsLanding.step(2, -3, 0).extended(1.5);
    expect(short.offer(1.5)).toEqual({ kind: 'wait', back: true });
    expect(short.offer(2).kind).toBe('extend');
    const atStart = PtsLanding.step(2, -3, 0.5).extended(0.5);
    expect(atStart.offer(1.5)).toEqual({ kind: 'wait', back: true });
    expect(atStart.offer(2)).toEqual({ kind: 'show', picture: 'back' });
    const after = PtsLanding.step(2, -1, 0);
    expect(after.offer(1.995)).toEqual({ kind: 'wait', back: true });
    expect(after.offer(2.01)).toEqual({ kind: 'show', picture: 'back' });
  });

  it('drops the rest of a decode once it asked for an earlier one', () => {
    const l = PtsLanding.step(2, -3, 0);
    expect(l.offer(1.9)).toEqual({ kind: 'wait', back: true });
    expect(l.offer(2)).toEqual({ kind: 'extend', to: 1.9 - PTS_SLACK_S });
    expect(l.offer(2.1)).toEqual({ kind: 'drop' });
  });

  it('steps through two pictures half a millisecond apart one at a time, forward and back, across their keyframe', () => {
    expect([DENSE[12], DENSE[13]]).toEqual([0.4, 0.4005]);
    const walk = (from: number, k: number, n: number): number[] => {
      const at = [from];
      for (let i = 0; i < n; i++) at.push(land(DENSE, DENSE_KEYS, PtsLanding.step(DENSE[at[i] ?? 0] ?? 0, k, 0)).index);
      return at;
    };
    expect(walk(10, 1, 4)).toEqual([10, 11, 12, 13, 14]);
    expect(walk(14, -1, 4)).toEqual([14, 13, 12, 11, 10]);
    expect(walk(11, 2, 2)).toEqual([11, 13, 15]);
    expect(walk(15, -2, 2)).toEqual([15, 13, 11]);
  });

  it('covers the exact time of each of two pictures half a millisecond apart with that picture', () => {
    const cover = (t: number) => land(DENSE, new Set([0]), PtsLanding.cover(t, 0)).index;
    expect([12, 13].map((i) => cover(DENSE[i] ?? 0))).toEqual([12, 13]);
    expect(cover((DENSE[13] ?? 0) + 0.01)).toBe(13);
    expect([11, 14].map((i) => cover(Math.round((DENSE[i] ?? 0) * 1000) / 1000))).toEqual([11, 14]);
  });

  it('steps through two pictures a microsecond apart one at a time, forward and back, across their keyframe', () => {
    expect([MICRO[12], MICRO[13]]).toEqual([0.4, 0.400001]);
    const walk = (from: number, k: number, n: number): number[] => {
      const at = [from];
      for (let i = 0; i < n; i++) at.push(land(MICRO, DENSE_KEYS, PtsLanding.step(MICRO[at[i] ?? 0] ?? 0, k, 0)).index);
      return at;
    };
    expect(walk(10, 1, 4)).toEqual([10, 11, 12, 13, 14]);
    expect(walk(14, -1, 4)).toEqual([14, 13, 12, 11, 10]);
    expect(walk(11, 2, 2)).toEqual([11, 13, 15]);
    expect(walk(15, -2, 2)).toEqual([15, 13, 11]);
  });

  it('covers the exact time of each of two pictures a microsecond apart with that picture, in a decode and in the queue', () => {
    const cover = (t: number) => land(MICRO, new Set([0]), PtsLanding.cover(t, 0)).index;
    expect([11, 12, 13, 14].map((i) => cover(MICRO[i] ?? 0))).toEqual([11, 12, 13, 14]);
    const queue = MICRO.slice(10, 16).map((t) => ({ t }));
    expect([12, 13].map((i) => pictureCovering(queue, MICRO[i] ?? 0)?.t)).toEqual([MICRO[12], MICRO[13]]);
    expect([11, 12, 13].map((i) => pictureAfter(queue, MICRO[i] ?? 0, 1)?.t)).toEqual([
      MICRO[12],
      MICRO[13],
      MICRO[14],
    ]);
  });

  it('a zero step covers the picture stepped from', () => {
    expect(PtsLanding.step(1.25, 0, 0).goal).toEqual({ kind: 'cover', t: 1.25 });
    expect(() => PtsLanding.step(1, 0.5, 0)).toThrow(RangeError);
  });

  it('finds the k-th queued picture after a time', () => {
    const queue = VFR.slice(40, 60).map((t) => ({ t }));
    expect(pictureAfter(queue, VFR[44] ?? 0, 1)?.t).toBe(VFR[45]);
    expect(pictureAfter(queue, (VFR[44] ?? 0) + 2 ** -40, 5)?.t).toBe(VFR[49]);
    expect(pictureAfter(queue, VFR[58] ?? 0, 2)).toBeUndefined();
    const dense = DENSE.slice(10, 16).map((t) => ({ t }));
    expect([11, 12, 13].map((i) => pictureAfter(dense, DENSE[i] ?? 0, 1)?.t)).toEqual([
      DENSE[12],
      DENSE[13],
      DENSE[14],
    ]);
  });

  it('finds the queued picture a time covers: its own, the one before, or the next when rounded down to a millisecond', () => {
    const queue = DENSE.slice(10, 16).map((t) => ({ t }));
    const at = (t: number) => DENSE.indexOf(pictureCovering(queue, t)?.t ?? Number.NaN);
    expect([10, 11, 12, 13, 14, 15].map((i) => at(DENSE[i] ?? 0))).toEqual([10, 11, 12, 13, 14, 15]);
    expect(at(((DENSE[10] ?? 0) + (DENSE[11] ?? 0)) / 2)).toBe(10);
    expect([DENSE[11], DENSE[14]].map((t) => Math.round((t ?? 0) * 1000) / 1000)).toEqual([0.367, 0.434]);
    expect([at(0.367), at(0.434), at(0.433)]).toEqual([11, 14, 14]);
    expect([at(0), at(9)]).toEqual([10, 15]);
    expect(pictureCovering([], 1)).toBeUndefined();
  });

  it.each([
    ['a step back', -1, 13],
    ['a longer step back than the pictures given', -20, 13],
    ['a step forward', 3, 16],
  ])('tells the picture that decides %s before it is decoded', (_name, steps, decidedBy) => {
    const landing = PtsLanding.step(DENSE[13] ?? 0, steps, 0);
    const decided = landing.rehearsal();
    expect(DENSE.slice(5).findIndex(decided) + 5).toBe(decidedBy);
    const verdicts = DENSE.slice(5, decidedBy + 1).map((t) => landing.offer(t).kind);
    expect(verdicts.findIndex((kind) => kind !== 'wait') + 5).toBe(decidedBy);
  });

  /** A decode of a step `first` pictures on that grows to `total` once `after` pictures were offered. */
  function landGrown(from: number, first: number, total: number, after: number): number | 'no growth' {
    const start = exact(VFR, KEYS, PtsLanding.step(VFR[from] ?? 0, first, 0).seekAt);
    const grownAt = start + after;
    let landing = PtsLanding.step(VFR[from] ?? 0, first, 0);
    const run: number[] = [];
    for (let i = start; i < VFR.length; i++) {
      if (i === grownAt) {
        const n = landing.lacking(total);
        const oldest = run[0] ?? i;
        const earlier = Array.from({ length: n }, (_, k) => oldest - n + k);
        const grown = landing.grown(
          total,
          earlier.map((x) => VFR[x] ?? Number.NaN),
        );
        if (!grown) return 'no growth';
        landing = grown;
        run.unshift(...earlier);
      }
      const v = landing.offer(VFR[i] ?? Number.NaN);
      if (v.kind === 'show') return v.picture === 'this' ? i : (run[0] ?? i);
      if (v.kind === 'extend') return land(VFR, KEYS, landing.extended(v.to)).index;
      if (v.kind === 'wait' && v.back) {
        run.push(i);
        if (run.length > landing.keep) run.shift();
      }
    }
    return run[0] ?? VFR.length - 1;
  }

  it('grows a step in the decode under way, wherever that is, and lands exactly as the whole step would', () => {
    const got: string[] = [];
    for (const from of [16, 30, 44, 46, 60, 74, 76, 90]) {
      for (const total of [-20, -5, -2, 2, 5]) {
        const want = Math.max(0, Math.min(VFR.length - 1, from + total));
        const first = Math.sign(total);
        const start = exact(VFR, KEYS, PtsLanding.step(VFR[from] ?? 0, first, 0).seekAt);
        for (let after = 0; after <= from - start; after++) {
          const at = landGrown(from, first, total, after);
          if (at !== want) got.push(`${from}${first} -> ${total} after ${after}: ${at}`);
        }
      }
    }
    expect(got).toEqual([]);
  });

  it('starts a decode that begins at the time asked for before every picture it still needs', () => {
    const pts = Array.from({ length: 60 }, (_, i) => i / 30);
    const anywhere = new Set(pts.keys());
    for (const [steps, index] of [
      [-1, 39],
      [-5, 35],
      [-40, 0],
      [-50, 0],
    ] as const) {
      expect(land(pts, anywhere, PtsLanding.step(40 / 30, steps, 0, 1 / 30))).toMatchObject({ index, seeks: 1 });
    }
    const grown = PtsLanding.step(40 / 30, -1, 0, 1 / 30).grown(-5, []);
    expect(grown && land(pts, anywhere, grown)).toMatchObject({ index: 35, seeks: 2 });
    expect(land(DENSE, new Set(DENSE.keys()), PtsLanding.step(DENSE[20] ?? 0, -9, 0, 1 / 30)).index).toBe(11);
  });

  it('refuses to grow the other way, a covered time, without the pictures it passed, or once it asked for more', () => {
    const back = PtsLanding.step(2, -1, 0);
    expect([back.grown(1, []), back.grown(0, [])]).toEqual([null, null]);
    expect(PtsLanding.cover(2, 0).grown(-1, [])).toBeNull();
    for (const t of [1.7, 1.8, 1.9]) back.offer(t);
    expect([back.lacking(-2), back.lacking(-9)]).toEqual([1, 2]);
    expect(back.grown(-2, [])).toBeNull();
    expect(back.grown(-2, [1.8])?.offer(2)).toEqual({ kind: 'show', picture: 'back' });
    const short = PtsLanding.step(2, -3, 0);
    short.offer(1.9);
    expect(short.offer(2).kind).toBe('extend');
    expect(short.grown(-4, [])).toBeNull();
  });

  it('stays open to growth for one decode only, so a held key cannot keep a slow decoder from landing', () => {
    const back = PtsLanding.step(2, -1, 0);
    expect(back.open).toBe(true);
    for (const t of [1.8, 1.9]) back.offer(t);
    expect(back.open).toBe(true);
    expect(back.extended(1.5).open).toBe(false);
    const forward = PtsLanding.step(2, 3, 0);
    for (const t of [1.9, 2]) forward.offer(t);
    expect(forward.open).toBe(true);
    forward.offer(2.1);
    expect(forward.open).toBe(false);
    expect(PtsLanding.cover(2, 0).open).toBe(false);
  });
});
