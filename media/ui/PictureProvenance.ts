import { storedToDisplay } from '../playback/picture-geometry';
import type { ClipId } from '../session/contracts';

/**
 * display-rgb: the canvas as drawn (scaled, colour-converted, possibly a transcode); decoded-planes: the decoder's own
 * YUV; host-original: the host's exact picture decoded from the file.
 */
export type PictureKind = 'display-rgb' | 'decoded-planes' | 'host-original';

/**
 * Which picture of which sink: the sink's lifetime and the time its decoder gave the picture. A sharp still of a
 * picture names it in `replaces`; two VFR pictures that share a nominal frame number never share a time.
 */
export interface PictureIdentity {
  readonly sink: number;
  readonly pts: number;
  /** The `pts` of the picture this one refines (media/engine/video-sink.ts PresentationReceipt). */
  readonly replaces?: number | null;
}

/** A sink's receipt of the picture on screen (media/engine/video-sink.ts PresentationReceipt, or the frame player's). */
export interface CommittedPicture extends PictureIdentity {
  readonly revision: number;
  /** Seconds from the clip's first picture in its source: what the host's exact frame of this picture is asked for. */
  readonly sourceTime: number;
  /** The source's own timestamp, where the decoder has one. */
  readonly srcPts?: number | null;
  /** A nominal label for display: never an identity. */
  readonly frame: number | null;
  readonly quality: string;
  readonly width?: number;
  readonly height?: number;
  readonly sourceWidth?: number;
  readonly sourceHeight?: number;
  readonly rotation?: number;
  /** A lossy Live transcode or native picture: its planes are the decoder's, never the file's own values. */
  readonly lossy?: boolean;
}

/**
 * source: the picture carries its source's own timestamp; resampled: its time lies on a constant-rate grid of the
 * source (Live transcode), so what is timed by the source matches it only approximately.
 */
export type PictureTiming = 'source' | 'resampled';

/** The committed picture of a clip, for what draws over it. */
export interface ShownPicture extends CommittedPicture {
  readonly timing: PictureTiming;
}

export type Rotation = 0 | 90 | 180 | 270;

/** Which committed picture a read came from, and what its values are. */
export interface PictureProvenance extends PictureIdentity {
  readonly replaces: number | null;
  readonly clip: ClipId;
  readonly revision: number;
  readonly sourceTime: number;
  readonly frame: number | null;
  /** A quick still while a seek is on its way: its picture is named, its pixels are not the frame's yet. */
  readonly provisional: boolean;
  readonly rotation: Rotation;
  readonly kind: PictureKind;
  /** The file's own values: a host-original picture, or lossless full-quality decoded planes at the source's size. */
  readonly original: boolean;
  /** `sink:revision`: equal keys name the same committed picture. */
  readonly key: string;
}

export const rotationOf = (deg: number | undefined): Rotation => (deg === 90 || deg === 180 || deg === 270 ? deg : 0);

const scaled = (c: CommittedPicture): boolean =>
  !!(c.width && c.height && c.sourceWidth && c.sourceHeight) && c.width * c.height !== c.sourceWidth * c.sourceHeight;

export function provenanceOf(clip: ClipId, c: CommittedPicture, kind: PictureKind): PictureProvenance {
  const original =
    kind === 'host-original' || (kind === 'decoded-planes' && c.quality === 'full' && !c.lossy && !scaled(c));
  return Object.freeze({
    clip,
    sink: c.sink,
    pts: c.pts,
    replaces: c.replaces ?? null,
    revision: c.revision,
    sourceTime: c.sourceTime,
    frame: c.frame,
    provisional: c.quality === 'quick',
    rotation: rotationOf(c.rotation),
    kind,
    original,
    key: `${c.sink}:${c.revision}`,
  });
}

/** The same committed picture: clip, sink lifetime and revision (frame numbers repeat across clips and sinks). */
export const sameCommit = (a: PictureProvenance, b: PictureProvenance): boolean =>
  a.clip === b.clip && a.sink === b.sink && a.revision === b.revision;

/** The time of the logical picture a receipt shows: the picture it refines, else its own. */
const pictureTime = (p: PictureIdentity): number => p.replaces ?? p.pts;

/**
 * The same logical picture of the same sink, whatever its revision: a redraw, or a sharp still that names it. One
 * sink's times are one decoder's own and are compared exactly, so a VFR picture a microsecond on is another picture.
 */
export const samePicture = (a: PictureIdentity, b: PictureIdentity): boolean =>
  a.sink === b.sink && pictureTime(a) === pictureTime(b);

/** The same clip and sink: a later picture of it, not a replacement. */
export const sameSource = (a: PictureProvenance, b: PictureProvenance): boolean =>
  a.clip === b.clip && a.sink === b.sink;

export interface PictureBoundary {
  /** The committed picture of `clip` now, stamped for a read of `kind`; null before its first picture. */
  stamp(clip: ClipId, kind: PictureKind): PictureProvenance | null;
  /** True while `p`'s picture is still the one on screen: a late answer checks this before it is shown or sent. */
  holds(p: PictureProvenance): boolean;
  /** True while `p`'s clip still shows from the same sink (a newer picture of it is fine). */
  sameSource(p: PictureProvenance): boolean;
  /** `later`'s answer while `p` holds, else null: an async read never lands on a newer or replaced picture. */
  guard<T>(p: PictureProvenance, later: Promise<T | null>): Promise<T | null>;
}

/** The one read boundary of FrameCapture, the pixel inspector and the scopes: every read is stamped and checked here. */
export class PictureReads implements PictureBoundary {
  constructor(private readonly committed: (clip: ClipId) => CommittedPicture | null) {}

  stamp(clip: ClipId, kind: PictureKind): PictureProvenance | null {
    const c = this.committed(clip);
    return c ? provenanceOf(clip, c, kind) : null;
  }

  holds(p: PictureProvenance): boolean {
    const now = this.stamp(p.clip, p.kind);
    return !!now && sameCommit(now, p);
  }

  sameSource(p: PictureProvenance): boolean {
    const now = this.stamp(p.clip, p.kind);
    return !!now && sameSource(now, p);
  }

  guard<T>(p: PictureProvenance, later: Promise<T | null>): Promise<T | null> {
    return later.then(
      (v) => (this.holds(p) ? v : null),
      () => null,
    );
  }
}

/** The source pixel under display pixel (x, y) of a picture turned `display.rot`: GLRenderer's shader rotation. */
export function displayToSource(
  x: number,
  y: number,
  display: { readonly width: number; readonly height: number; readonly rot: number },
  source: { readonly width: number; readonly height: number },
): [number, number] {
  const dx = (x + 0.5) / display.width;
  const dy = (y + 0.5) / display.height;
  const r = rotationOf(display.rot);
  const [u, v] = storedToDisplay(dx, dy, 360 - r);
  const sw = source.width;
  const sh = source.height;
  return [Math.min(sw - 1, Math.floor(u * sw)), Math.min(sh - 1, Math.floor(v * sh))];
}
