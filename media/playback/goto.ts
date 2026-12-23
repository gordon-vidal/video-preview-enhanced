export type GotoTarget =
  | { readonly kind: 'frame' | 'delta'; readonly frame: number }
  | { readonly kind: 'time' | 'percent'; readonly time: number };

export interface GotoClip {
  readonly fps?: number;
  readonly duration?: number;
  readonly frames?: number;
  readonly current?: number;
}

/** Frames come back 0-based and clamped to the clip; times are clamped to the duration. */
export function parseGoto(raw: unknown, { duration = 0, frames = 0, current = 0 }: GotoClip = {}): GotoTarget | null {
  const s = String(raw == null ? '' : raw)
    .trim()
    .replace(/^#\s*/, '');
  const last = frames > 0 ? frames - 1 : Infinity;
  const clampFrame = (f: number) => Math.max(0, Math.min(last, f));
  const clampTime = (t: number) => Math.max(0, duration > 0 ? Math.min(duration, t) : t);
  let m: RegExpExecArray | null;
  if ((m = /^([+-])\s*(\d+)$/.exec(s)))
    return { kind: 'delta', frame: clampFrame(current + (m[1] === '-' ? -1 : 1) * Number(m[2])) };
  if (/^\d+$/.test(s)) return { kind: 'frame', frame: clampFrame(Number(s) - 1) };
  if ((m = /^(\d+(?:\.\d*)?|\.\d+)\s*%$/.exec(s))) {
    if (!(duration > 0)) return null;
    return { kind: 'percent', time: clampTime((Math.min(100, Number(m[1])) / 100) * duration) };
  }
  if ((m = /^(\d+(?:\.\d*)?|\.\d+)\s*s$/i.exec(s))) return { kind: 'time', time: clampTime(Number(m[1])) };
  if ((m = /^(?:(\d+):)?(\d+):(\d+(?:\.\d*)?)$/.exec(s))) {
    if ((m[1] !== undefined && Number(m[2]) >= 60) || Number(m[3]) >= 60) return null; // 1:75 is a typo
    return { kind: 'time', time: clampTime(Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) };
  }
  if ((m = /^(\d*\.\d+)$/.exec(s))) return { kind: 'time', time: clampTime(Number(m[1])) };
  return null;
}
