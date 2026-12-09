/** The rate the engine, the playback core and the page assume while a clip's own rate is unknown. */
export const FALLBACK_FPS = 30;

/** `fps` when it is a usable rate, else FALLBACK_FPS. */
export function fpsOr(fps: unknown): number {
  const n = Number(fps);
  return n > 0 && Number.isFinite(n) ? n : FALLBACK_FPS;
}
