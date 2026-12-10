import type { ClipId } from './contracts';
import { FALLBACK_FPS, fpsOr } from '../playback/frameRate';

export interface AbMarkInfo {
  readonly shownRel: number;
  readonly markRel: number;
  readonly synthetic: boolean;
  readonly fps: number;
}

export interface AbTileInput {
  readonly clipId: ClipId;
  readonly offset: number;
  readonly fps: number;
  readonly mark: AbMarkInfo | null;
}

export interface AbTileMark {
  readonly rel: number;
  readonly synthetic: boolean;
}

export interface AbCapturedMark {
  readonly t: number;
  readonly pts: number;
  readonly synthetic: boolean;
  readonly tiles: Readonly<Record<ClipId, AbTileMark | null>>;
}

export type ClipRangeSpan = {
  readonly a: number;
  readonly b: number;
  readonly early: number;
  /** The times are not the file's own: an exact clip is refused for this tile. */
  readonly native?: boolean;
};

export interface ClipRange {
  readonly clipId: ClipId;
  readonly range: ClipRangeSpan;
}

export interface CompareRangeTile {
  readonly clipId: ClipId;
  readonly offset: number;
  readonly fps: number;
  readonly synthetic?: boolean;
  readonly atA?: AbTileMark | null;
  readonly atB?: AbTileMark | null;
}

/** `t` / `pts` are minus the clock's offset; a tile's own time counts only within 1.5 frames of the clock's moment. */
export function captureAbMark(o: {
  readonly clockId: ClipId;
  readonly tiles: readonly AbTileInput[];
}): AbCapturedMark | null {
  const clock = o.tiles.find((x) => x.clipId === o.clockId);
  if (!clock || !clock.mark) return null;
  const t = clock.mark.shownRel - clock.offset;
  const out: Record<ClipId, AbTileMark | null> = {};
  for (const x of o.tiles) {
    const m = x.mark;
    const fps = Number(x.fps) > 0 ? Number(x.fps) : (m && m.fps) || FALLBACK_FPS;
    out[x.clipId] =
      m &&
      Number.isFinite(m.shownRel) &&
      Number.isFinite(m.markRel) &&
      Math.abs(m.shownRel - (t + x.offset)) <= 1.5 / fps
        ? { rel: m.markRel, synthetic: !!m.synthetic }
        : null;
  }
  return { t, pts: clock.mark.markRel - clock.offset, synthetic: !!clock.mark.synthetic, tiles: out };
}

/** Each tile's own marks when both were captured, else the shared range moved by its offset. */
export function compareClipRanges(o: {
  readonly a: number;
  readonly b: number;
  readonly synthetic?: boolean;
  readonly clockId: ClipId | undefined;
  readonly tiles: readonly CompareRangeTile[];
}): ClipRange[] {
  return o.tiles.map((x) => {
    if (x.atA && x.atB) {
      const lo = Math.min(x.atA.rel, x.atB.rel);
      const hi = Math.max(x.atA.rel, x.atB.rel);
      const syn = x.atA.synthetic || x.atB.synthetic;
      return { clipId: x.clipId, range: { a: lo, b: hi, early: 0, ...(syn ? { native: true } : {}) } };
    }
    const fps = fpsOr(x.fps);
    const syn = !!o.synthetic || !!x.synthetic;
    return {
      clipId: x.clipId,
      range: {
        a: o.a + x.offset,
        b: o.b + x.offset,
        early: x.clipId === o.clockId ? 0 : 0.5 / fps,
        ...(syn ? { native: true } : {}),
      },
    };
  });
}
