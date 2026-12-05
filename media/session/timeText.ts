/** `m:ss.mmm`, or `h:mm:ss.mmm` from an hour: the session's toasts. */
export function formatTime(t: number): string {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  const frac = String(ms % 1000).padStart(3, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}.${frac}` : `${m}:${s}.${frac}`;
}
