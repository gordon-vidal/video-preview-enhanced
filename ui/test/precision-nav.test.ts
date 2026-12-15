import { describe, expect, it } from 'vitest';
import { rulerKey } from '../src/lib/detailRuler';
import {
  canUndoSeek,
  EMPTY_HISTORY,
  formatPosition,
  HISTORY_LIMIT,
  jumpFrames,
  jumpTarget,
  parsePosition,
  recordSeek,
  type SeekHistory,
  undoSeek,
} from '../src/lib/precisionNav';

const T30 = { fps: 30, maxFrame: 119 };
const NTSC = { fps: 30000 / 1001, maxFrame: 899 };
const UNKNOWN = [
  { fps: 0, maxFrame: 119 },
  { fps: Number.NaN, maxFrame: 119 },
  { fps: 30, maxFrame: Number.NaN },
];

const frameOf = (text: string, unit: 'time' | 'frames' = 'time', t = T30) => {
  const r = parsePosition(text, t, unit);
  return r.ok ? r.frame : r.reason;
};

describe('position text', () => {
  it('reads frames as #45 or 45f in either unit, and a bare whole number as a frame in Frames', () => {
    expect([frameOf('#45'), frameOf('45f'), frameOf(' 45 F '), frameOf('45', 'frames')]).toEqual([45, 45, 45, 45]);
  });

  it('reads times as m:ss.fff, h:mm:ss, seconds and a bare number in Time, landing on the picture showing then', () => {
    expect(['0:02.00', '0:02', '2', '2s', '2.0', '.5', '0:00:02.000'].map((s) => frameOf(s))).toEqual([
      60, 60, 60, 60, 60, 15, 60,
    ]);
    expect([frameOf('0:02.03'), frameOf('0:02.034'), frameOf('2.5', 'frames')]).toEqual([60, 61, 75]);
  });

  it('holds anything past the ends at the first or last frame', () => {
    expect([frameOf('#500'), frameOf('9:00'), frameOf('0', 'frames'), frameOf('9999', 'frames')]).toEqual([
      119, 119, 0, 119,
    ]);
  });

  it('rejects text that is no position without inventing one', () => {
    for (const bad of ['', ' ', 'abc', '-5', '1:2:3:4', '0:75', '1:60:00', '#', '4.5f', '1e3', 'NaN', '#-2', '0x10']) {
      expect(parsePosition(bad, T30, 'time')).toMatchObject({ ok: false });
      expect(parsePosition(bad, T30, 'frames')).toMatchObject({ ok: false });
    }
  });

  it('reports unknown timing instead of guessing a rate', () => {
    for (const t of UNKNOWN) {
      expect(parsePosition('#5', t, 'frames')).toEqual({ ok: false, reason: 'Timing unknown' });
      expect(formatPosition(5, t, 'time')).toBe('');
    }
  });

  it('shows the frame or its start time, and the time typed back lands on the same frame at NTSC rates', () => {
    expect([
      formatPosition(45, T30, 'frames'),
      formatPosition(60, T30, 'time'),
      formatPosition(1, T30, 'time'),
    ]).toEqual(['45', '0:02.000', '0:00.034']);
    for (let f = 0; f <= NTSC.maxFrame; f++) expect(frameOf(formatPosition(f, NTSC, 'time'), 'time', NTSC)).toBe(f);
    for (let f = 0; f <= T30.maxFrame; f++) expect(frameOf(formatPosition(f, T30, 'time'))).toBe(f);
  });
});

describe('jumps', () => {
  it('moves 10 frames, or a second or five rounded to whole frames of the actual rate', () => {
    expect([jumpFrames('10f', T30), jumpFrames('1s', T30), jumpFrames('5s', T30)]).toEqual([10, 30, 150]);
    expect([jumpFrames('10f', NTSC), jumpFrames('1s', NTSC), jumpFrames('5s', NTSC)]).toEqual([10, 30, 150]);
    expect(jumpFrames('1s', { fps: 23.976, maxFrame: 99 })).toBe(24);
    expect(jumpFrames('1s', { fps: 0.5, maxFrame: 9 })).toBe(1);
  });

  it('lands on exact frames, back then forward returns, and the ends hold', () => {
    expect([jumpTarget(40, 1, '10f', T30), jumpTarget(40, -1, '1s', T30), jumpTarget(40, 1, '5s', T30)]).toEqual([
      50, 10, 119,
    ]);
    expect([jumpTarget(5, -1, '10f', T30), jumpTarget(115, 1, '10f', T30)]).toEqual([0, 119]);
    const out = jumpTarget(300, 1, '1s', NTSC)!;
    expect(jumpTarget(out, -1, '1s', NTSC)).toBe(300);
  });

  it('refuses to jump without known timing', () => {
    for (const t of UNKNOWN) expect([jumpFrames('1s', t), jumpTarget(5, 1, '10f', t)]).toEqual([null, null]);
  });

  it('Shift+arrows on the ruler use the chosen jump; single frame steps stay single and are not deliberate', () => {
    expect(rulerKey('ArrowRight', true, { frame: 40, maxFrame: 119, jump: 30 })).toEqual({
      kind: 'seek',
      frame: 70,
      deliberate: true,
    });
    expect(rulerKey('ArrowLeft', true, { frame: 40, maxFrame: 119, jump: 150 })).toEqual({
      kind: 'seek',
      frame: 0,
      deliberate: true,
    });
    expect(rulerKey('ArrowRight', false, { frame: 40, maxFrame: 119, jump: 150 })).toEqual({
      kind: 'seek',
      frame: 41,
      deliberate: false,
    });
    expect(rulerKey('Home', false, { frame: 40, maxFrame: 119 })).toEqual({ kind: 'seek', frame: 0, deliberate: true });
  });
});

describe('seek history', () => {
  it('undoes deliberate seeks newest first, then has nothing left', () => {
    let h: SeekHistory = EMPTY_HISTORY;
    expect(canUndoSeek(h, 'a')).toBe(false);
    h = recordSeek(h, 'a', 0, 40);
    h = recordSeek(h, 'a', 40, 40);
    h = recordSeek(h, 'a', 42, 90);
    const first = undoSeek(h, 'a');
    const second = undoSeek(first.history, 'a');
    expect([first.frame, second.frame, canUndoSeek(second.history, 'a')]).toEqual([42, 0, false]);
    expect(undoSeek(second.history, 'a').frame).toBeNull();
  });

  it('never returns to a frame of another clip', () => {
    let h = recordSeek(EMPTY_HISTORY, 'a', 10, 80);
    expect([canUndoSeek(h, 'b'), canUndoSeek(h, null)]).toEqual([false, false]);
    expect(undoSeek(h, 'b')).toEqual({ history: { clip: 'b', frames: [] }, frame: null });
    h = recordSeek(h, 'b', 3, 9);
    expect(h).toEqual({ clip: 'b', frames: [3] });
    expect(recordSeek(h, 'c', 5, 5)).toEqual({ clip: 'c', frames: [] });
  });

  it('keeps only the newest seeks', () => {
    let h: SeekHistory = EMPTY_HISTORY;
    for (let i = 0; i < HISTORY_LIMIT + 10; i++) h = recordSeek(h, 'a', i, i + 1000);
    expect(h.frames.length).toBe(HISTORY_LIMIT);
    expect(h.frames[0]).toBe(10);
  });
});
