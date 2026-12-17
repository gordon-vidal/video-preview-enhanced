import type { TimelineSec } from './timeline';

declare const clipInstanceBrand: unique symbol;

/** One occupancy of a tile by a clip: a reopened or swapped clip is a new instance, so old replies never match. */
export type ClipInstance = number & { readonly [clipInstanceBrand]: true };

/** A picture's presentation time relative to its clip's first one (receipt pts minus the decoder's startT). */
export interface PictureAnchor {
  readonly kind: 'picture';
  readonly pts: number;
}

/** A point on the shared timeline (ADR 0007 Rule 1), resolved to a picture of each clip by its offset. */
export interface TimeAnchor {
  readonly kind: 'time';
  readonly sec: TimelineSec;
}

export type Anchor = TimeAnchor | PictureAnchor;

/** What a tile is asked to show: an anchor, then `steps` pictures from it, playing or paused. */
export interface TileTarget {
  readonly instance: ClipInstance;
  /** Rises with every request of the instance; a reply names the request it answers. */
  readonly request: number;
  readonly anchor: Anchor;
  readonly steps: number;
  readonly playing: boolean;
}

/** Both the start PTS and the picture PTS can be rounded to milliseconds. */
export const PICTURE_PTS_SLACK_S = 1e-3;

export function clipInstance(n: number): ClipInstance {
  if (!(Number.isSafeInteger(n) && n >= 0)) throw new RangeError('Invalid clip instance');
  return n as ClipInstance;
}

export function pictureAnchor(pts: number): PictureAnchor {
  if (!Number.isFinite(pts)) throw new RangeError('Invalid picture time');
  return { kind: 'picture', pts };
}

export function timeAnchor(sec: TimelineSec): TimeAnchor {
  if (!Number.isFinite(sec)) throw new RangeError('Invalid timeline time');
  return { kind: 'time', sec };
}

/** The anchor of a presented picture: independent of the decoder's origin and of any provisional frame rate. */
export function anchorOfReceipt(receipt: { readonly pts: number }, startT: number): PictureAnchor {
  return pictureAnchor(receipt.pts - startT);
}

export function samePicture(a: PictureAnchor, b: PictureAnchor): boolean {
  return Math.abs(a.pts - b.pts) <= PICTURE_PTS_SLACK_S;
}

export function tileTarget(t: TileTarget): TileTarget {
  if (!(Number.isSafeInteger(t.request) && t.request >= 0)) throw new RangeError('Invalid target request');
  if (!Number.isSafeInteger(t.steps)) throw new RangeError('Invalid target steps');
  const anchor = t.anchor.kind === 'picture' ? pictureAnchor(t.anchor.pts) : timeAnchor(t.anchor.sec);
  return Object.freeze({
    instance: clipInstance(t.instance),
    request: t.request,
    anchor,
    steps: t.steps,
    playing: t.playing,
  });
}
