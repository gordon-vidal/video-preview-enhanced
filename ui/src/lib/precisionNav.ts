import { formatClock } from '../../../media/session/timeText';
import { frameAt } from '../../../media/playback/timeline';
import { knownTiming, type RulerTiming, type RulerUnit } from './detailRuler';

export type JumpSize = '10f' | '1s' | '5s';

export const JUMP_SIZES = [
  { value: '10f', label: '10 f' },
  { value: '1s', label: '1 s' },
  { value: '5s', label: '5 s' },
] as const satisfies readonly { readonly value: JumpSize; readonly label: string }[];

export const DEFAULT_JUMP: JumpSize = '10f';
export const HISTORY_LIMIT = 50;

export type ParsedPosition =
  | { readonly ok: true; readonly frame: number }
  | { readonly ok: false; readonly reason: string };

export interface SeekHistory {
  readonly clip: string | null;
  readonly frames: readonly number[];
}

export const EMPTY_HISTORY: SeekHistory = { clip: null, frames: [] };

const clampFrame = (frame: number, maxFrame: number): number => Math.min(Math.floor(maxFrame), Math.max(0, frame));

/** Frames in one jump: whole frames as is, seconds rounded to the nearest frame so back then forward returns exactly. */
export function jumpFrames(size: JumpSize, t: RulerTiming): number | null {
  if (!knownTiming(t)) return null;
  if (size === '10f') return 10;
  return Math.max(1, Math.round((size === '1s' ? 1 : 5) * t.fps));
}

export function jumpTarget(frame: number, direction: 1 | -1, size: JumpSize, t: RulerTiming): number | null {
  const by = jumpFrames(size, t);
  return by === null ? null : clampFrame(Math.round(frame) + direction * by, t.maxFrame);
}

/**
 * A frame's start time, rounded up to the millisecond, so typing the text back lands on the same frame
 * (a truncated time would fall in the frame before).
 */
export function formatPosition(frame: number, t: RulerTiming, unit: RulerUnit): string {
  if (!knownTiming(t)) return '';
  if (unit === 'frames') return String(frame);
  return formatClock(Math.ceil((frame / t.fps) * 1000 - 1e-6) / 1000, 3);
}

const FRAME = /^(?:#\s*(\d+)|(\d+)\s*f)$/i;
const SECONDS = /^(\d+(?:\.\d*)?|\.\d+)\s*s?$/i;
const CLOCK = /^(?:(\d+):)?(\d+):(\d{1,2}(?:\.\d*)?)$/;

function secondsOf(text: string): number | null {
  const clock = CLOCK.exec(text);
  if (clock) {
    const [, h, m, s] = clock;
    if (Number(s) >= 60 || (h !== undefined && Number(m) >= 60)) return null;
    return Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s);
  }
  const plain = SECONDS.exec(text);
  return plain ? Number(plain[1]) : null;
}

/**
 * `#45` and `45f` are frames, `1:02.250`, `2.5` and `2.5s` are times; a bare whole number follows the unit shown.
 * A time lands on the picture showing at that time; anything past either end holds at it.
 */
export function parsePosition(text: string, t: RulerTiming, unit: RulerUnit): ParsedPosition {
  if (!knownTiming(t)) return { ok: false, reason: 'Timing unknown' };
  const s = text.trim();
  const frame = FRAME.exec(s);
  const whole = /^\d+$/.test(s);
  if (frame || (whole && unit === 'frames')) {
    return { ok: true, frame: clampFrame(Number(frame ? (frame[1] ?? frame[2]) : s), t.maxFrame) };
  }
  const seconds = secondsOf(s);
  if (seconds === null || !Number.isFinite(seconds)) {
    return { ok: false, reason: 'Type a time like 1:02.250 or 2.5, or a frame like #45' };
  }
  return {
    ok: true,
    frame: frameAt(seconds, { fps: t.fps, frames: Math.floor(t.maxFrame) + 1 }, { rounding: 'plain' }),
  };
}

/** Remembers where a deliberate seek left from; a seek on another clip starts the history over. */
export function recordSeek(h: SeekHistory, clip: string, from: number, to: number): SeekHistory {
  const frames = h.clip === clip ? h.frames : [];
  if (from === to) return frames === h.frames ? h : { clip, frames };
  return { clip, frames: [...frames, from].slice(-HISTORY_LIMIT) };
}

export const canUndoSeek = (h: SeekHistory, clip: string | null): boolean =>
  clip !== null && h.clip === clip && h.frames.length > 0;

export function undoSeek(
  h: SeekHistory,
  clip: string,
): { readonly history: SeekHistory; readonly frame: number | null } {
  if (!canUndoSeek(h, clip)) return { history: { clip, frames: [] }, frame: null };
  return { history: { clip, frames: h.frames.slice(0, -1) }, frame: h.frames.at(-1) ?? null };
}
