/** The frame rate the host assumes when a probe reports none (the page's twin: media/playback/frameRate.ts). */
export const FALLBACK_FPS = 30;

/** `fps` when it is a usable rate, else FALLBACK_FPS. */
export function fpsOr(fps: number | null | undefined): number {
  return typeof fps === 'number' && fps > 0 && Number.isFinite(fps) ? fps : FALLBACK_FPS;
}
