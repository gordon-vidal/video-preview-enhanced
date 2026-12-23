import type { ReadonlySignal } from '@preact/signals-core';
import { storedToDisplay } from '../playback/picture-geometry';
import type { ClipId } from '../session/contracts';

export type OverlayTone = 'blue' | 'green' | 'yellow' | 'red';

/** Top-left corner and size as fractions (0..1) of the picture, so a scaled picture needs no conversion. */
export interface OverlayArea {
  readonly u: number;
  readonly v: number;
  readonly w: number;
  readonly h: number;
}

/** One detection: a box with its label. */
export interface OverlayShape extends OverlayArea {
  readonly label?: string;
  /** 0..1 */
  readonly confidence?: number;
  readonly tone?: OverlayTone;
}

/** What to draw over a clip's picture, by the time its source gives that picture. */
export interface OverlayTrack {
  /** stored: measured on the coded picture, before its rotation is applied; display: on the upright one. */
  readonly space: 'stored' | 'display';
  /** The shapes of the picture at `sourceTime` (seconds from the clip's first picture); null where it has no entry. */
  at(sourceTime: number): readonly OverlayShape[] | null;
}

/** The tracks drawn over each clip; a clip without an entry gets no overlay. */
export type OverlaySource = ReadonlySignal<ReadonlyMap<ClipId, readonly OverlayTrack[]>>;

export interface OverlayEntry {
  readonly time: number;
  readonly shapes: readonly OverlayShape[];
}

/** Half a millisecond and float noise: a log written in whole milliseconds still names its own picture. */
const ROUNDING = 0.00051;

/** A track over entries timed one per picture. A picture without an entry has none: the one before is never held. */
export class TimedOverlayTrack implements OverlayTrack {
  private readonly entries: readonly OverlayEntry[];

  constructor(
    entries: readonly OverlayEntry[],
    readonly space: OverlayTrack['space'],
  ) {
    this.entries = [...entries].sort((a, b) => a.time - b.time);
  }

  at(sourceTime: number): readonly OverlayShape[] | null {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((this.entries[mid]?.time ?? Infinity) < sourceTime) lo = mid + 1;
      else hi = mid;
    }
    const off = (entry: OverlayEntry | undefined): number => (entry ? Math.abs(entry.time - sourceTime) : Infinity);
    const [before, after] = [this.entries[lo - 1], this.entries[lo]];
    const nearest = off(before) < off(after) ? before : after;
    return nearest && off(nearest) <= ROUNDING ? nearest.shapes : null;
  }
}

/** Where `area` lies on the picture as shown turned `rotation` clockwise. */
export function areaOnDisplay(area: OverlayArea, space: OverlayTrack['space'], rotation: number): OverlayArea {
  if (space === 'display') return area;
  const [u0, v0] = storedToDisplay(area.u, area.v, rotation);
  const [u1, v1] = storedToDisplay(area.u + area.w, area.v + area.h, rotation);
  return { u: Math.min(u0, u1), v: Math.min(v0, v1), w: Math.abs(u1 - u0), h: Math.abs(v1 - v0) };
}
