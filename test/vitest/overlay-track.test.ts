import { describe, expect, it } from 'vitest';
import { areaOnDisplay, type OverlayEntry, TimedOverlayTrack } from '../../media/ui/OverlayTrack';

const entry = (time: number, label: string): OverlayEntry => ({ time, shapes: [{ label, u: 0, v: 0, w: 1, h: 1 }] });
const labelAt = (track: TimedOverlayTrack, time: number): string | undefined => track.at(time)?.[0]?.label;

describe('TimedOverlayTrack', () => {
  it('finds each picture by its own time, whatever order the log is in', () => {
    const track = new TimedOverlayTrack([entry(2, 'c'), entry(0, 'a'), entry(1, 'b')], 'stored');
    expect([0, 1, 2].map((t) => labelAt(track, t))).toEqual(['a', 'b', 'c']);
  });

  it('finds every picture of a 29.97 fps clip in a log rounded to milliseconds', () => {
    const times = Array.from({ length: 3000 }, (_, i) => (i * 1001) / 30000);
    const track = new TimedOverlayTrack(
      times.map((t, i) => entry(Math.round(t * 1000) / 1000, String(i))),
      'stored',
    );
    expect(times.map((t) => labelAt(track, t))).toEqual(times.map((_, i) => String(i)));
  });

  it('gives nothing for a picture the log leaves out, before its start and after its end', () => {
    const track = new TimedOverlayTrack([entry(1, 'a'), entry(1.08, 'c')], 'stored');
    expect([0.96, 1.04, 1.12].map((t) => track.at(t))).toEqual([null, null, null]);
    expect(new TimedOverlayTrack([], 'stored').at(0)).toBeNull();
  });

  it('tells an empty detection from a missing one', () => {
    expect(new TimedOverlayTrack([{ time: 0, shapes: [] }], 'stored').at(0)).toEqual([]);
  });

  it('gives two pictures less than a millisecond apart their own entries', () => {
    const track = new TimedOverlayTrack([entry(1, 'a'), entry(1.0004, 'b')], 'stored');
    expect([labelAt(track, 1), labelAt(track, 1.0004)]).toEqual(['a', 'b']);
  });
});

describe('areaOnDisplay', () => {
  const area = { u: 0.1, v: 0.2, w: 0.3, h: 0.1 };

  it.each([
    [0, { u: 0.1, v: 0.2, w: 0.3, h: 0.1 }],
    [90, { u: 0.7, v: 0.1, w: 0.1, h: 0.3 }],
    [180, { u: 0.6, v: 0.7, w: 0.3, h: 0.1 }],
    [270, { u: 0.2, v: 0.6, w: 0.1, h: 0.3 }],
  ])('turns a stored area with a picture shown turned %i degrees', (rotation, want) => {
    const got = areaOnDisplay(area, 'stored', rotation);
    for (const side of ['u', 'v', 'w', 'h'] as const) expect(got[side]).toBeCloseTo(want[side], 9);
  });

  it('leaves an area measured on the upright picture alone', () => {
    expect(areaOnDisplay(area, 'display', 90)).toEqual(area);
  });
});
