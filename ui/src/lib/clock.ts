/**
 * What the bar shows of the clock clip. The page publishes it on playback events and display frames, never on a
 * timer of its own.
 */
export interface PlaybackClockSnapshot {
  readonly time: number;
  readonly frame: number;
  readonly duration: number;
  readonly frames: number;
  readonly fps: number;
  readonly playing: boolean;
  /** Seconds buffered from the start; 0 when unknown. */
  readonly bufferedEnd: number;
}

export const EMPTY_CLOCK: PlaybackClockSnapshot = {
  time: 0, frame: 0, duration: 0, frames: 0, fps: 0, playing: false, bufferedEnd: 0,
};

/** Duration in seconds, falling back to `frames / fps` when `duration` is missing or non-finite. */
export function effectiveDuration(snap: PlaybackClockSnapshot): number {
  if (Number.isFinite(snap.duration) && snap.duration > 0) return snap.duration;
  if (Number.isFinite(snap.frames) && snap.frames > 0 && Number.isFinite(snap.fps) && snap.fps > 0) {
    return Math.floor(snap.frames) / snap.fps;
  }
  return 0;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** `m:ss.cc`, or `h:mm:ss.cc` from an hour, at centisecond precision. */
export function formatClock(seconds: number): string {
  const cs = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds * 100 + 1e-6) : 0;
  const h = Math.floor(cs / 360000);
  const m = Math.floor(cs / 6000) % 60;
  const s = Math.floor(cs / 100) % 60;
  const tail = `${pad2(s)}.${pad2(cs % 100)}`;
  return h ? `${h}:${pad2(m)}:${tail}` : `${m}:${tail}`;
}

/** Non-drop-frame `hh:mm:ss:ff` at the rounded frame rate, like media/timefmt.js. */
export function formatTimecode(frame: number, fps: number): string {
  const rate = Number.isFinite(fps) && fps > 0 ? Math.max(1, Math.round(fps)) : 30;
  const f = Number.isFinite(frame) && frame > 0 ? Math.floor(frame) : 0;
  const secs = Math.floor(f / rate);
  return `${pad2(Math.floor(secs / 3600))}:${pad2(Math.floor(secs / 60) % 60)}:${pad2(secs % 60)}:${pad2(f % rate)}`;
}
