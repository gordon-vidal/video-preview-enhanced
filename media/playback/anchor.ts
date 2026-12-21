/** A picture's presentation time relative to its clip's first one (receipt pts minus the decoder's startT). */
export interface PictureAnchor {
  readonly kind: 'picture';
  readonly pts: number;
}

/**
 * A time from elsewhere (another decoder, a saved anchor, a seek target): both the start PTS and the picture PTS can
 * be rounded to milliseconds.
 */
export const PICTURE_PTS_SLACK_S = 1e-3;

/**
 * Two timestamps one decoder gave its own pictures: only float rounding separates the same picture's. VFR pictures
 * can be closer than a millisecond, so PICTURE_PTS_SLACK_S would merge two of them.
 */
export const SAME_STREAM_PTS_S = 1e-6;

export function pictureAnchor(pts: number): PictureAnchor {
  if (!Number.isFinite(pts)) throw new RangeError('Invalid picture time');
  return { kind: 'picture', pts };
}

/** The anchor of a presented picture: independent of the decoder's origin and of any provisional frame rate. */
export function anchorOfReceipt(receipt: { readonly pts: number }, startT: number): PictureAnchor {
  return pictureAnchor(receipt.pts - startT);
}

export function samePicture(a: PictureAnchor, b: PictureAnchor): boolean {
  return Math.abs(a.pts - b.pts) <= PICTURE_PTS_SLACK_S;
}
