import type { ClipId } from '../lib/session';
import { TimedOverlayTrack, type OverlayEntry, type OverlayTrack } from '../lib/overlayTrack';
import { DURATION, FPS, discAt } from './demo';

/** What a detector writes for a clip: pixel boxes on the stored picture, timed in whole milliseconds. */
interface DetectionLog {
  readonly size: readonly [width: number, height: number];
  readonly frames: readonly {
    readonly ms: number;
    readonly objects: readonly {
      readonly label: string;
      readonly score: number;
      readonly box: readonly [x: number, y: number, w: number, h: number];
    }[];
  }[];
}

const STORED = [640, 360] as const;
/** The detector found nothing to say about these frames of clip B: the overlay must leave them bare. */
const GAP = { from: 156, to: 168 } as const;

/** The disc as a detector would log it; `upright`: the clip is stored on its side, so its boxes lie on their side too. */
function detect(upright: boolean, gap?: { readonly from: number; readonly to: number }): DetectionLog {
  const [w, h] = STORED;
  const frames = Array.from({ length: DURATION * FPS }, (_, frame) => {
    const { x, y, r } = upright ? discAt(h, w, frame / FPS) : discAt(w, h, frame / FPS);
    const [cx, cy] = upright ? [y, h - x] : [x, y];
    const score = 0.86 + 0.1 * Math.sin(frame / 9);
    return {
      frame,
      ms: Math.round((frame / FPS) * 1000),
      objects: [{ label: 'buoy', score, box: [cx - r, cy - r, 2 * r, 2 * r] as const }],
    };
  });
  return { size: STORED, frames: frames.filter((f) => !gap || f.frame < gap.from || f.frame >= gap.to) };
}

function trackOf(log: DetectionLog): OverlayTrack {
  const [w, h] = log.size;
  const entries = log.frames.map(
    ({ ms, objects }): OverlayEntry => ({
      time: ms / 1000,
      shapes: objects.map(({ label, score, box: [x, y, bw, bh] }) => ({
        label,
        confidence: score,
        tone: score < 0.8 ? 'yellow' : 'green',
        u: x / w,
        v: y / h,
        w: bw / w,
        h: bh / h,
      })),
    }),
  );
  return new TimedOverlayTrack(entries, 'stored');
}

/** Detections over the two clips of the Vision QA scenario; clip-1 is the one stored on its side. */
export const demoDetections = (): ReadonlyMap<ClipId, readonly OverlayTrack[]> =>
  new Map([
    ['clip-0', [trackOf(detect(false))]],
    ['clip-1', [trackOf(detect(true, GAP))]],
  ]);
