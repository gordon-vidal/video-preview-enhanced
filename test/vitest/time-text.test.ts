import { describe, expect, it } from 'vitest';
import { fmtDuration } from '../../media/session/FolderRailFormat';
import { FALLBACK_FPS, fpsOr } from '../../media/playback/frameRate';
import { formatClock, formatTimecode } from '../../media/session/timeText';
import { basicFacts } from '../../media/ui/playerText';

describe('formatClock: the one clock and toast formatter (time display policy)', () => {
  it('cuts the fraction, never rounding up to the next unit or second', () => {
    expect(formatClock(0.9999, 2)).toBe('0:00.99');
    expect(formatClock(59.9999, 2)).toBe('0:59.99');
    expect(formatClock(0.9999)).toBe('0:00.999');
    expect(formatClock(59.9999)).toBe('0:59.999');
    expect(formatClock(1.9999)).toBe('0:01.999');
    expect(formatClock(59.9999, 0)).toBe('0:59');
    expect(formatClock(3599.9999)).toBe('59:59.999');
    expect(formatClock(2 / 3)).toBe('0:00.666');
  });

  it('keeps exact values exact despite float error', () => {
    expect(formatClock(1.001)).toBe('0:01.001');
    expect(formatClock(0.29, 2)).toBe('0:00.29');
    expect(formatClock(0.57)).toBe('0:00.570');
    expect(formatClock(1.5)).toBe('0:01.500');
  });

  it('shows hours from an hour on, minutes and seconds padded', () => {
    expect(formatClock(3600)).toBe('1:00:00.000');
    expect(formatClock(3600 + 62.25)).toBe('1:01:02.250');
    expect(formatClock(7322.5)).toBe('2:02:02.500');
    expect(formatClock(36000 + 0.999, 2)).toBe('10:00:00.99');
    expect(formatClock(3725, 0)).toBe('1:02:05');
  });

  it('shows 0 for negative and non-finite times', () => {
    for (const t of [-1, -0.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(formatClock(t)).toBe('0:00.000');
      expect(formatClock(t, 2)).toBe('0:00.00');
      expect(formatClock(t, 0)).toBe('0:00');
    }
  });
});

describe('formatTimecode', () => {
  it('is non-drop-frame hh:mm:ss:ff at the rounded rate', () => {
    expect(formatTimecode(0, 30)).toBe('00:00:00:00');
    expect(formatTimecode(59, 30)).toBe('00:00:01:29');
    expect(formatTimecode(30 * 3661 + 5, 30000 / 1001)).toBe('01:01:01:05');
  });

  it('counts an unknown rate at FALLBACK_FPS and nonsense frames as 0', () => {
    expect(formatTimecode(FALLBACK_FPS - 1, 0)).toBe(`00:00:00:${FALLBACK_FPS - 1}`);
    expect(formatTimecode(FALLBACK_FPS, Number.NaN)).toBe('00:00:01:00');
    expect(formatTimecode(-5, 25)).toBe('00:00:00:00');
  });
});

describe('FALLBACK_FPS', () => {
  it('is the one rate assumed while a clip has none', () => {
    expect(FALLBACK_FPS).toBe(30);
    for (const fps of [0, -24, Number.NaN, Number.POSITIVE_INFINITY, undefined, null, 'x'])
      expect(fpsOr(fps)).toBe(FALLBACK_FPS);
    expect(fpsOr(25)).toBe(25);
    expect(fpsOr(30000 / 1001)).toBe(30000 / 1001);
  });
});

describe('the other displays share the policy', () => {
  it('the folder rail duration cuts to whole seconds', () => {
    expect(fmtDuration(59.9)).toBe('0:59');
    expect(fmtDuration(75.2)).toBe('1:15');
    expect(fmtDuration(3725)).toBe('1:02:05');
    expect(fmtDuration(0)).toBe('—');
    expect(fmtDuration(Number.NaN)).toBe('—');
  });

  it('an unknown frame rate is "? fps", never a guess', () => {
    expect(basicFacts({ name: 'a.mp4', codec: 'h264' }, 0, 1, String).sub).toBe('h264 · ? fps');
    expect(basicFacts({ name: 'a.mp4', fps: 0 }, 0, 1, String).sub).toBe('? fps');
    expect(basicFacts({ name: 'a.mp4', fps: 25 }, 0, 1, String).sub).toBe('25 fps');
  });
});
