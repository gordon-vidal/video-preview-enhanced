import type { AbCapturedMark, AbTileInput, ClipRange, ClipRangeSpan } from '../session/AbClipRanges';
import type { AbMarkView, AbRangeView, ClipId } from '../session/contracts';
import type { PageEngine, Session } from './types';

/** What the pictures on screen said when a frame was marked, minus the clock's offset. */
type Provenance = Pick<AbCapturedMark, 'pts' | 'synthetic' | 'tiles'>;

export type AbExportRange = {
  readonly fa: number;
  readonly fb: number;
  readonly fps: number;
  readonly n: number;
  readonly a: number;
  readonly b: number;
};

export interface AbGroup {
  readonly clockId: ClipId | undefined;
  readonly tiles: readonly Omit<AbTileInput, 'mark'>[];
}

export interface AbProvenanceDeps {
  readonly sessionApi: Pick<Session, 'captureAbMark' | 'compareClipRanges'>;
  readonly engine: Pick<PageEngine, 'markOf'>;
  /** The session's marks: the only owner of which frames A and B are. */
  marks(): Pick<AbRangeView, 'a' | 'b'>;
  /** The tiles on screen, each with its sync offset in seconds. */
  group(): AbGroup;
}

/**
 * The files' own timestamps behind the session's A–B marks, for exports. A mark no picture was captured for (a dragged
 * pin, a retimed clock) counts at its frame's time.
 */
export class AbProvenance {
  private readonly byFrame = new Map<number, Provenance>();

  constructor(private readonly deps: AbProvenanceDeps) {}

  /** Call before the session marks `frame`, while its pictures are still on screen. */
  capture(frame: number): void {
    const { clockId, tiles } = this.deps.group();
    const seen =
      clockId === undefined
        ? null
        : this.deps.sessionApi.captureAbMark({
            clockId,
            tiles: tiles.map((x) => ({ ...x, mark: this.deps.engine.markOf(x.clipId) })),
          });
    if (seen) this.byFrame.set(frame, seen);
    else this.byFrame.delete(frame);
  }

  /** Call when the marks change: a frame marked again later must not find what an earlier mark saw. */
  prune(): void {
    const { a, b } = this.deps.marks();
    for (const f of [...this.byFrame.keys()]) if (f !== a?.frame && f !== b?.frame) this.byFrame.delete(f);
  }

  exportRange(fps: number, frames: number): AbExportRange | null {
    const { a, b } = this.deps.marks();
    return a && b ? { fa: a.frame, fb: b.frame, fps, n: frames || 0, a: a.time, b: b.time } : null;
  }

  presentationRange(): ClipRangeSpan | null {
    const ends = this.ends();
    if (!ends) return null;
    const [lo, hi] = ends;
    return { a: lo.pts, b: hi.pts, early: 0, ...(lo.synthetic || hi.synthetic ? { native: true } : {}) };
  }

  /** One range per Compare tile, or null outside Compare. */
  clipRanges(): ClipRange[] | null {
    const ends = this.ends();
    const { clockId, tiles } = this.deps.group();
    if (!ends || tiles.length < 2) return null;
    const [lo, hi] = ends;
    return this.deps.sessionApi.compareClipRanges({
      a: lo.pts,
      b: hi.pts,
      synthetic: lo.synthetic || hi.synthetic,
      clockId,
      tiles: tiles.map((x) => ({
        ...x,
        synthetic: !!this.deps.engine.markOf(x.clipId)?.synthetic,
        atA: lo.tiles[x.clipId] ?? null,
        atB: hi.tiles[x.clipId] ?? null,
      })),
    });
  }

  /** Earlier timestamp first: a mark set before a seek landed saw an older picture, so frame order can differ. */
  private ends(): readonly [Provenance, Provenance] | null {
    const { a, b } = this.deps.marks();
    if (!a || !b) return null;
    const pa = this.of(a);
    const pb = this.of(b);
    return pa.pts <= pb.pts ? [pa, pb] : [pb, pa];
  }

  private of(mark: AbMarkView): Provenance {
    return this.byFrame.get(mark.frame) ?? { pts: mark.time, synthetic: false, tiles: {} };
  }
}
