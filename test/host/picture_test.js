'use strict';
// node test/host/picture_test.js: picture size maths (media/playback/picture-geometry.ts, as the page hands it to the
// engine adapter): the rectangles of Fit, Fill, Stretch and 100 %, zoom around a point, pan and zoom limits.
const { finish } = require('../lib/finish');
const assert = require('assert');
const G = require('../../media/dist/playback-core').pictureGeometry;
const { pictureApi } = require('../../media/dist/page-entry');

const geo = (drawn, source, viewport, o = {}) => ({ drawn, source, viewport, dpr: o.dpr || 1 });
const P = {
  fresh: (mode) => ({ mode, zoom: 1, cx: 0.5, cy: 0.5 }),
  rectOf: (v, nat, src, view, o = {}) => pictureApi.rectOf(v, nat, src, view, o),
  baseSize: (mode, nat, src, view, o) => G.baseSize(mode, geo(nat, src, view, o)),
  clamp: (v, nat, src, view, o) => G.clampView(v, geo(nat, src, view, o)),
  zoomAt: (v, zoom, px, py, nat, src, view, o) => G.zoomAt(v, zoom, px, py, geo(nat, src, view, o)),
  panBy: (v, dx, dy, nat, src, view, o) => G.panBy(v, dx, dy, geo(nat, src, view, o)),
};

const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-6, `${m || ''} ${a} vs ${b}`);
const rect = (r, x, y, w, h, m) => { near(r.x, x, `${m} x`); near(r.y, y, `${m} y`); near(r.w, w, `${m} w`); near(r.h, h, `${m} h`); };

const vid = { w: 1920, h: 1080 };
const view = { w: 1000, h: 800 };

// Fit: the whole picture, bars on the short side (a 16:9 picture in a 1000x800 area: 1000x562.5).
rect(P.rectOf(P.fresh('fit'), vid, vid, view), 0, 118.75, 1000, 562.5, 'fit');
// Fit enlarges a small picture as far as the area allows (object-fit: contain), in the player and in compare.
const small = { w: 320, h: 240 };
rect(P.rectOf(P.fresh('fit'), small, small, view), 0, 25, 1000, 750, 'small fit enlarged');
rect(P.rectOf(P.fresh('fit'), { w: 640, h: 360 }, { w: 640, h: 360 }, { w: 1700, h: 1100 }), 0, 71.875, 1700, 956.25, 'a 640x360 clip fills the width of a 1700x1100 panel');
// ... a downscaled native frame of a larger file gets the same rectangle.
rect(P.rectOf(P.fresh('fit'), { w: 960, h: 540 }, { w: 3840, h: 2160 }, { w: 1700, h: 1100 }), 0, 71.875, 1700, 956.25, 'native frame in Fit');
// A portrait picture in a wide area.
rect(P.rectOf(P.fresh('fit'), { w: 1080, h: 1920 }, { w: 1080, h: 1920 }, view), 275, 0, 450, 800, 'portrait fit');

// Fill: covers the area, centred, the long side cropped.
rect(P.rectOf(P.fresh('fill'), vid, vid, view), -(1422.2222222 - 1000) / 2, 0, 1422.2222222, 800, 'fill');
const f = P.rectOf(P.fresh('fill'), vid, vid, view);
assert.ok(f.w >= view.w && f.h >= view.h - 1e-9 && Math.abs(f.w / f.h - 16 / 9) < 1e-9, 'fill keeps the shape');
// Stretch: exactly the area, shape ignored.
rect(P.rectOf(P.fresh('stretch'), vid, vid, view), 0, 0, 1000, 800, 'stretch');
// 100 %: one video pixel per device pixel (dpr 1: CSS px), half the CSS size at dpr 2.
rect(P.rectOf(P.fresh('actual'), vid, vid, view), (1000 - 1920) / 2, (800 - 1080) / 2, 1920, 1080, 'actual');
rect(P.rectOf(P.fresh('actual'), vid, vid, view, { dpr: 2 }), (1000 - 960) / 2, (800 - 540) / 2, 960, 540, 'actual dpr 2');
// ... also when the canvas holds a smaller native frame (1280x720 of a 4K file): the source decides.
rect(P.rectOf(P.fresh('actual'), { w: 1280, h: 720 }, { w: 3840, h: 2160 }, { w: 5000, h: 3000 }), 580, 420, 3840, 2160, 'actual from a downscaled frame');
// A smaller video than the area at 100 % sits centred.
rect(P.rectOf(P.fresh('actual'), small, small, view), 340, 280, 320, 240, 'actual small');
// An empty area or picture gives nothing (no divide by zero).
assert.deepStrictEqual(P.baseSize('fit', { w: 0, h: 0 }, vid, view), { w: 0, h: 0 });
assert.deepStrictEqual(P.baseSize('fill', vid, vid, { w: 0, h: 0 }), { w: 0, h: 0 });

// Zoom and pan clamp: the picture's edges never come inside the area; smaller than the area stays centred.
let v = { ...P.fresh('fit'), zoom: 3, cx: 0, cy: 0 };
const nat = vid;
let r = P.rectOf(v, nat, vid, view);
near(r.x, 0, 'left edge pinned'); near(r.w, 3000, 'zoomed width');
v = { ...v, cx: 1, cy: 1 };
r = P.rectOf(v, nat, vid, view);
near(r.x + r.w, view.w, 'right edge pinned'); near(r.y + r.h, view.h, 'bottom edge pinned');
r = P.rectOf({ ...P.fresh('fit'), cx: 0.1 }, nat, vid, view);
near(r.x, 0, 'a picture that fits cannot be panned');
// Zoom limits: not below the mode's size (except 100 %), not above 64 device pixels per video pixel.
const o = {};
assert.strictEqual(P.zoomAt(P.fresh('fit'), 0.2, 500, 400, nat, vid, view, o).zoom, 1);
near(P.zoomAt(P.fresh('actual'), 0.01, 500, 400, nat, vid, view, o).zoom, 1 / 16, 'actual min');
near(P.zoomAt(P.fresh('actual'), 1000, 500, 400, nat, vid, view, o).zoom, 64, 'actual max 64x the video');
const fitBase = P.baseSize('fit', nat, vid, view, o);
near(P.zoomAt(P.fresh('fit'), 1e6, 500, 400, nat, vid, view, o).zoom, (64 * 1920) / fitBase.w, 'fit max');
// Zoom around a point keeps that picture point under it.
const before = P.rectOf(P.fresh('fit'), nat, vid, view, o);
const px = 700, py = 300;
const u = (px - before.x) / before.w, t = (py - before.y) / before.h;
const z1 = P.zoomAt(P.fresh('fit'), 4, px, py, nat, vid, view, o);
const after = P.rectOf(z1, nat, vid, view, o);
near(after.x + u * after.w, px, 'x stays under the cursor');
// (y: the fitted picture is 562 high and the zoomed one 2250, so it can stay under the cursor)
near(after.y + t * after.h, py, 'y stays under the cursor');
// Zooming again from there keeps the point too.
const z2 = P.zoomAt(z1, 8, px, py, nat, vid, view, o);
const a2 = P.rectOf(z2, nat, vid, view, o);
near(a2.x + u * a2.w, px, 'x stays (second zoom)');
// Zooming in at a corner of the picture, the edge cannot come inside.
const corner = P.zoomAt(P.fresh('fit'), 4, 0, 0, nat, vid, view, o);
near(P.rectOf(corner, nat, vid, view, o).x, 0, 'corner zoom keeps the left edge');
// Pan by dragging: dragging right moves the picture right (the middle point moves left), clamped at the edge.
const pz = P.zoomAt(P.fresh('fit'), 4, 500, 400, nat, vid, view, o);
const r0 = P.rectOf(pz, nat, vid, view, o);
const r1 = P.rectOf(P.panBy(pz, 100, 50, nat, vid, view, o), nat, vid, view, o);
near(r1.x, r0.x + 100, 'dragged right'); near(r1.y, r0.y + 50, 'dragged down');
const far = P.rectOf(P.panBy(pz, 1e6, 1e6, nat, vid, view, o), nat, vid, view, o);
near(far.x, 0, 'drag clamped'); near(far.y, 0, 'drag clamped');
// Fill can be panned along the cropped side only.
const fp = P.panBy(P.fresh('fill'), 100, 100, nat, vid, view);
const fr = P.rectOf(fp, nat, vid, view);
near(fr.y, 0, 'fill: nothing to pan vertically'); near(fr.x, -(1422.2222222 - 1000) / 2 + 100, 'fill: panned along the crop');
// 100 % of a large picture pans; the pan survives a resize through clamp().
const big = P.panBy(P.fresh('actual'), 5000, 0, nat, vid, view);
near(P.rectOf(big, nat, vid, view).x, 0, '100 %: left edge pinned');
const kept = P.clamp({ mode: 'actual', zoom: 1, cx: 0.9, cy: 0.5 }, nat, vid, { w: 2500, h: 1500 });
near(kept.cx, 0.5, 'a view that now holds the picture is centred again');

// Lockstep: the same view in two tiles of different shapes shows the same part of each picture.
const tileA = { nat: { w: 1920, h: 1080 }, view: { w: 600, h: 400 } };
const tileB = { nat: { w: 1280, h: 960 }, view: { w: 600, h: 400 } };
const shared = P.zoomAt(P.fresh('fit'), 5, 450, 120, tileA.nat, tileA.nat, tileA.view, o);
const mid = (tile) => { const rr = P.rectOf(shared, tile.nat, tile.nat, tile.view, o); return [(tile.view.w / 2 - rr.x) / rr.w, (tile.view.h / 2 - rr.y) / rr.h]; };
const ma = mid(tileA), mb = mid(tileB);
near(ma[0], mb[0], 'same relative x'); near(ma[1], mb[1], 'same relative y');
near(P.rectOf(shared, tileB.nat, tileB.nat, tileB.view, o).w / P.baseSize('fit', tileB.nat, tileB.nat, tileB.view, o).w, 5, 'same relative zoom');

finish('picture_test: ok');
