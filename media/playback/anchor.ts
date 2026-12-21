/** A picture's presentation time relative to its clip's first one (receipt pts minus the decoder's startT). */
export interface PictureAnchor {
  readonly kind: 'picture';
  readonly pts: number;
}

/**
 * A time from elsewhere (another decoder, a saved anchor, a seek target): both the start PTS and the picture PTS can
 * be rounded to milliseconds, so it names the nearest picture within this slack. Never for two times one decoder gave
 * its own pictures: those are compared exactly (VFR pictures can be a microsecond apart).
 */
export const PICTURE_PTS_SLACK_S = 1e-3;

export function pictureAnchor(pts: number): PictureAnchor {
  if (!Number.isFinite(pts)) throw new RangeError('Invalid picture time');
  return { kind: 'picture', pts };
}

/** The anchor of a presented picture: independent of the decoder's origin and of any provisional frame rate. */
export function anchorOfReceipt(receipt: { readonly pts: number }, startT: number): PictureAnchor {
  return pictureAnchor(receipt.pts - startT);
}

/** Two anchors from different decoders or sessions; pictures of one sink are told apart by their own times. */
export function samePicture(a: PictureAnchor, b: PictureAnchor): boolean {
  return Math.abs(a.pts - b.pts) <= PICTURE_PTS_SLACK_S;
}
