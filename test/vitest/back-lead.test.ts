import { describe, expect, it } from 'vitest';
import { LeadResampler, backFrames, leadStart, slotTime } from '../../src/ts/back-lead';

describe('leadStart', () => {
  it.each([
    { idx: 10, frames: 4, fps: 25, index: 6, t: 0.24 },
    { idx: 2, frames: 5, fps: 30, index: 0, t: 0 },
    { idx: 10.7, frames: 2.9, fps: 0, index: 8, t: 8 / 30 },
    { idx: 5, frames: Number.NaN, fps: 25, index: 5, t: 0.2 },
  ])('starts $frames frames before $idx at $fps fps on frame $index', ({ idx, frames, fps, index, t }) => {
    expect(leadStart(idx, frames, fps)).toEqual({ index, t });
  });
});

describe('backFrames', () => {
  it.each([
    [undefined, 0],
    ['4', 0],
    [0.5, 0],
    [Number.POSITIVE_INFINITY, 0],
    [3.9, 3],
    [1000, 256],
  ])('reads %s as %d frames of lead', (back, frames) => {
    expect(backFrames(back)).toBe(frames);
  });

  it('honours a custom cap', () => {
    expect(backFrames(50, 16)).toBe(16);
  });
});

describe('slotTime', () => {
  it('labels slots exactly from a base on the frame grid', () => {
    expect(slotTime(1, 2, 25)).toBe(27 / 25);
  });

  it('adds whole frames to a base off the grid', () => {
    expect(slotTime(0.013, 1, 25)).toBeCloseTo(0.053, 9);
  });
});

describe('LeadResampler', () => {
  it('puts lead pictures on the grid counted back from the target, which takes slot leadSlots', () => {
    const r = new LeadResampler(25, 2, 1);
    expect(r.place(0.92, 0.92)).toEqual({ hold: 0 });
    expect(r.place(0.96, 0.96)).toEqual({ hold: 0 });
    expect(r.place(1, 1)).toEqual({ hold: 0 });
    expect(r.place(1.08, 1.08)).toEqual({ hold: 1 });
  });

  it('holds the previous picture over a missing lead slot', () => {
    const r = new LeadResampler(25, 2, 1);
    expect(r.place(0.96, 0.96)).toEqual({ hold: 1 });
    expect(r.place(1, 1)).toEqual({ hold: 0 });
  });

  it('drops a picture whose slot is already taken', () => {
    const r = new LeadResampler(25, 2, 1);
    r.place(1, 1);
    expect(r.place(1.01, 1.01)).toBeNull();
  });

  it('counts from the first picture without source times, and skips a slot for an untimed picture', () => {
    const r = new LeadResampler(25, 3, Number.NaN);
    expect(r.place(5, Number.NaN)).toEqual({ hold: 0 });
    expect(r.place(Number.NaN, Number.NaN)).toEqual({ hold: 0 });
    expect(r.place(5.08, Number.NaN)).toEqual({ hold: 0 });
  });
});
