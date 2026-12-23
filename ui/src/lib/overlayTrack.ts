import type { ScreenBox } from '../../../media/playback/picture-geometry';
import { areaOnDisplay, type OverlayShape, type OverlayTone, type OverlayTrack } from '../../../media/ui/OverlayTrack';
import type { ShownPicture } from '../../../media/ui/PictureProvenance';

export { TimedOverlayTrack } from '../../../media/ui/OverlayTrack';
export type { OverlayEntry, OverlayShape, OverlaySource, OverlayTrack } from '../../../media/ui/OverlayTrack';
export type { PictureTiming, ShownPicture } from '../../../media/ui/PictureProvenance';

/** The chart tokens and, for a theme without them, the colours media/player.css falls back to. */
const TONES: Readonly<Record<OverlayTone, readonly [token: string, fallback: string]>> = {
  blue: ['--vpe-chart-blue', '#4493f8'],
  green: ['--vpe-chart-green', '#3fb950'],
  yellow: ['--vpe-chart-yellow', '#d29922'],
  red: ['--vpe-chart-red', '#e5534b'],
};
const INK = '#000';
const LINE = 2;
const LABEL = { font: 11, height: 16, pad: 4 } as const;

const labelOf = (shape: OverlayShape): string =>
  [shape.label, shape.confidence?.toFixed(2)].filter((part) => part !== undefined).join(' ');

function drawShape(
  ctx: CanvasRenderingContext2D,
  { left, top, width, height }: ScreenBox,
  shape: OverlayShape,
  { theme, dpr }: { theme: CSSStyleDeclaration; dpr: number },
): void {
  const [token, fallback] = TONES[shape.tone ?? 'green'];
  const tone = theme.getPropertyValue(token).trim() || fallback;
  ctx.strokeStyle = INK;
  ctx.lineWidth = (LINE + 2) * dpr;
  ctx.strokeRect(left, top, width, height);
  ctx.strokeStyle = tone;
  ctx.lineWidth = LINE * dpr;
  ctx.strokeRect(left, top, width, height);
  const text = labelOf(shape);
  if (!text) return;
  const high = LABEL.height * dpr;
  const x = Math.max(0, left);
  const y = top >= high ? top - high : Math.max(0, top);
  ctx.fillStyle = tone;
  ctx.fillRect(x, y, ctx.measureText(text).width + 2 * LABEL.pad * dpr, high);
  ctx.fillStyle = INK;
  ctx.fillText(text, x + LABEL.pad * dpr, y + high / 2);
}

/**
 * Clears `canvas` and draws the tracks' shapes for the picture `shown` lying at `rect` on screen (null: nothing to
 * draw). It draws at the canvas's device pixels, never through the picture's zoom, so lines keep their width.
 */
export function paintOverlay(
  canvas: HTMLCanvasElement,
  tracks: readonly OverlayTrack[],
  shown: ShownPicture | null,
  rect: ScreenBox | null,
): void {
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(canvas.clientWidth * dpr);
  const height = Math.round(canvas.clientHeight * dpr);
  if (canvas.width !== width) canvas.width = width;
  if (canvas.height !== height) canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, width, height);
  const frame = canvas.getBoundingClientRect();
  if (!shown || !rect || !(frame.width > 0 && frame.height > 0)) return;
  // Screen to canvas by the measured box: a dragged or moving tile scales both alike.
  const scale = width / frame.width;
  const theme = getComputedStyle(canvas);
  ctx.font = `600 ${LABEL.font * dpr}px ${theme.fontFamily}`;
  ctx.textBaseline = 'middle';
  for (const track of tracks) {
    for (const shape of track.at(shown.sourceTime) ?? []) {
      const area = areaOnDisplay(shape, track.space, shown.rotation ?? 0);
      const left = Math.round((rect.left - frame.left + area.u * rect.width) * scale);
      const top = Math.round((rect.top - frame.top + area.v * rect.height) * scale);
      const right = Math.round((rect.left - frame.left + (area.u + area.w) * rect.width) * scale);
      const bottom = Math.round((rect.top - frame.top + (area.v + area.h) * rect.height) * scale);
      if (right <= 0 || bottom <= 0 || left >= width || top >= height) continue;
      drawShape(ctx, { left, top, width: right - left, height: bottom - top }, shape, { theme, dpr });
    }
  }
}
