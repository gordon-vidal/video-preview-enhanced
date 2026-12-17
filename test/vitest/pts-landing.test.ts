import { describe, expect, it } from 'vitest';
import { PICTURE_PTS_SLACK_S as PTS_SLACK_S } from '../../media/playback/anchor';
import { PtsLanding, pictureAfter } from '../../media/playback/pts-landing';

/** 15 -> 30 -> 60 fps on a 60 Hz clock, as test/media/make_heavy_media.js makes vfr.mp4: one second of each. */
const VFR = [
  ...Array.from({ length: 15 }, (_, i) => (4 * i) / 60),
  ...Array.from({ length: 30 }, (_, i) => (60 + 2 * i) / 60),
  ...Array.from({ length: 60 }, (_, i) => (120 + i) / 60),
];
const KEYS = new Set([0, 15, 45, 75]);

/**
 * A decoder over `pts` (presentation order) with keyframes at the `keys` indexes: a seek starts at the last keyframe at
 * or before the time, every picture is offered until the landing shows one, extends (a new seek) or the file ends.
 */
function land(pts: readonly number[], keys: Set<number>, first: PtsLanding): { index: number; seeks: number } {
  let landing = first;
  for (let seeks = 1; seeks < 10; seeks++) {
    let start = 0;
    for (let i = 0; i < pts.length; i++) if (keys.has(i) && (pts[i] ?? 0) <= landing.seekAt) start = i;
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
  throw new Error('no landing after 10 seeks');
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
    for (const t of [pts, Math.round(pts * 1000) / 1000, pts - 2 ** -48, pts + 2 ** -48, pts - 0.9 * PTS_SLACK_S]) {
      const l = PtsLanding.cover(t, 0);
      expect(l.offer(pts - 1001 / 60000)).toEqual({ kind: 'wait' });
      expect(l.offer(pts)).toEqual({ kind: 'show', picture: 'this', clockTo: pts });
    }
    expect(PtsLanding.cover(pts, 0).offer(next)).toEqual({ kind: 'show', picture: 'this', clockTo: next });
  });

  it('counts pictures in presentation order from a decode that starts before the picture stepped from', () => {
    const l = PtsLanding.step(1, 2, 0);
    expect(l.seekAt).toBe(1);
    expect([0.9, 1, 1 + 5e-4, 1.1, 1.2].map((t) => l.offer(t))).toEqual([
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'wait' },
      { kind: 'show', picture: 'this', clockTo: 1.2 },
    ]);
  });

  it('a step back seeks just before its picture and keeps only the run it needs', () => {
    const l = PtsLanding.step(2, -2, 0);
    expect(l.seekAt).toBeLessThan(2);
    expect(l.keep).toBe(2);
    expect([1.7, 1.8, 1.9, 2 - 5e-4].map((t) => l.offer(t))).toEqual([
      { kind: 'wait', back: true },
      { kind: 'wait', back: true },
      { kind: 'wait', back: true },
      { kind: 'show', picture: 'back' },
    ]);
  });

  it('lands rather than seeking again when a decoder cannot start any earlier', () => {
    const l = PtsLanding.step(2, -3, 0).extended(1.5);
    expect(l.offer(1.5)).toEqual({ kind: 'wait', back: true });
    expect(l.offer(2)).toEqual({ kind: 'show', picture: 'back' });
    const none = PtsLanding.step(2, -1, 0);
    expect(none.offer(2)).toEqual({ kind: 'show', picture: 'this', clockTo: 2 });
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

  it('a zero step covers the picture stepped from', () => {
    expect(PtsLanding.step(1.25, 0, 0).goal).toEqual({ kind: 'cover', t: 1.25 });
    expect(() => PtsLanding.step(1, 0.5, 0)).toThrow(RangeError);
  });

  it('finds the k-th queued picture after a time', () => {
    const queue = VFR.slice(40, 60).map((t) => ({ t }));
    expect(pictureAfter(queue, VFR[44] ?? 0, 1)?.t).toBe(VFR[45]);
    expect(pictureAfter(queue, (VFR[44] ?? 0) + 5e-4, 5)?.t).toBe(VFR[49]);
    expect(pictureAfter(queue, VFR[58] ?? 0, 2)).toBeUndefined();
  });
});
