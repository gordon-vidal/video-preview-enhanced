import { type PictureGeometry, type PanZoom, rectOf } from '../playback/picture-geometry';

type Size = PictureGeometry['drawn'];
type RectArgs = [view: PanZoom, drawn: Size, source: Size, viewport: Size, options: { readonly dpr?: number }];

/** The positional shape media/player-engine-adapter.js calls. */
export const pictureApi = {
  rectOf: (...[view, drawn, source, viewport, { dpr }]: RectArgs) =>
    rectOf(view, { drawn, source, viewport, dpr: dpr || 1 }),
};
