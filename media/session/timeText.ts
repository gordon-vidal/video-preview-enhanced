import { fpsOr } from '../playback/frameRate';

export type ClockDigits = 0 | 2 | 3;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * `m:ss.fff`, or `h:mm:ss.fff` from an hour, with `digits` (0, 2 or 3) fraction digits: every clock and toast.
 * The fraction is cut, never rounded up to the next second; negative and non-finite times show 0.
 */
export function formatClock(seconds: number, digits: ClockDigits = 3): string {
  const scale = 10 ** digits;
  // 1e-6 of a unit absorbs float error (1.001 * 1000 = 1000.9999…) without ever reaching the next unit.
  const units = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * scale + 1e-6) : 0;
  const whole = Math.floor(units / scale);
  const h = Math.floor(whole / 3600);
  const m = Math.floor(whole / 60) % 60;
  const s = pad2(whole % 60);
  const frac = digits ? `.${String(units % scale).padStart(digits, '0')}` : '';
  return h ? `${h}:${pad2(m)}:${s}${frac}` : `${m}:${s}${frac}`;
}

/** Non-drop-frame `hh:mm:ss:ff` at the rounded frame rate (29.97 counts as 30). */
export function formatTimecode(frame: number, fps: number): string {
  const rate = Math.max(1, Math.round(fpsOr(fps)));
  const f = Number.isFinite(frame) && frame > 0 ? Math.floor(frame) : 0;
  const secs = Math.floor(f / rate);
  return `${pad2(Math.floor(secs / 3600))}:${pad2(Math.floor(secs / 60) % 60)}:${pad2(secs % 60)}:${pad2(f % rate)}`;
}
