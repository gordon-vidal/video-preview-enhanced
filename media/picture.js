// @ts-check
// A view is { mode, zoom (1 = the mode's own size), cx, cy (the picture point, 0..1, at the area's middle) }.
// The pan is a picture point, not pixels, so Compare can apply one view to every tile.
'use strict';
(function (root) {
  const { pictureGeometry: geometry } = typeof module === 'object' && module.exports
    ? /** @type {typeof import('./playback/index')} */ (require('./dist/playback-core'))
    : /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis)).VpePlayback;
  const MODES = ['fit', 'fill', 'stretch', 'actual'];
  const NAMES = { fit: 'Fit', fill: 'Fill', stretch: 'Stretch', actual: '100%' };
  const WORDS = {
    fit: 'whole picture visible, bars where the shape differs',
    fill: 'no bars, the edges are cropped',
    stretch: 'fills the area, the picture is distorted',
    actual: 'one video pixel is one screen pixel; drag to move',
  };
  const SHORT = { fit: 'whole picture', fill: 'no bars, cropped', stretch: 'distorted', actual: 'pixel for pixel' };
  const STEP = 1.25;

  const isMode = (m) => MODES.includes(m);
  const parse = (m) => (isMode(m) ? m : 'fit');
  const next = (m) => MODES[(MODES.indexOf(parse(m)) + 1) % MODES.length];
  const name = (m) => NAMES[parse(m)];
  const fresh = (mode = 'fit') => ({ mode: parse(mode), zoom: 1, cx: 0.5, cy: 0.5 });
  const plain = (v) => v.zoom === 1 && v.cx === 0.5 && v.cy === 0.5;

  const geo = (nat, src, view, o) => ({ drawn: nat, source: src, viewport: view, dpr: o.dpr || 1 });
  const baseSize = (mode, nat, src, view, o = {}) => geometry.baseSize(/** @type {any} */ (mode), geo(nat, src, view, o));
  const limits = (mode, base, src, o = {}) => geometry.zoomLimits(/** @type {any} */ (mode), base, src, o.dpr || 1);
  const rectOf = (v, nat, src, view, o = {}) => geometry.rectOf(v, geo(nat, src, view, o));
  const clamp = (v, nat, src, view, o = {}) => geometry.clampView(v, geo(nat, src, view, o));
  const zoomAt = (v, zoom, px, py, nat, src, view, o = {}) => geometry.zoomAt(v, zoom, px, py, geo(nat, src, view, o));
  const panBy = (v, dx, dy, nat, src, view, o = {}) => geometry.panBy(v, dx, dy, geo(nat, src, view, o));

  function overflows(c) {
    return !c.add && (c.full.w > c.w + 0.5 || c.full.h > c.h + 0.5);
  }

  /**
   * A tile that fits ignores the pan and would swallow the drag, so follow the first cell that overflows.
   */
  function panCell(cells, hit) {
    if (hit && overflows(hit)) return hit;
    return cells.find(overflows) || null;
  }

  function cycle(v) {
    if (v.zoom !== 1 || v.cx !== 0.5 || v.cy !== 0.5) return fresh('fit');
    return fresh(next(v.mode));
  }

  function percent(rect, src, dpr = 1) {
    return src.w > 0 ? Math.round(((rect.w * dpr) / src.w) * 100) : 100;
  }

  function isZoomed(v) {
    return v.mode === 'actual' ? Math.abs(v.zoom - 1) > 0.001 : v.zoom > 1.001;
  }

  function pictureToast(mode, pct, zoomed) {
    const m = parse(mode);
    const has = typeof pct === 'number' && isFinite(pct);
    if (zoomed) return has ? `Zoom ${pct}%` : 'Zoom';
    if (m === 'actual' || !has) return NAMES[m];
    return `${NAMES[m]} (${pct}%)`;
  }

  function frameNeed(v, rect, nat) {
    if (v.mode === 'fit' && plain(v)) return null;
    if (!(rect.w > 0 && rect.h > 0 && nat.w > 0 && nat.h > 0)) return null;
    const a = nat.w / nat.h;
    return rect.w / rect.h > a ? { w: rect.w, h: rect.w / a } : { w: rect.h * a, h: rect.h };
  }

  /**
   * The file's size may be turned 90° against the canvas.
   */
  function sourceSize(canvas, meta) {
    const cw = canvas.w, ch = canvas.h;
    if (!(meta && meta.w > 0 && meta.h > 0)) return { w: cw, h: ch };
    const turned = Math.abs(meta.w / meta.h - cw / ch) > Math.abs(meta.h / meta.w - cw / ch);
    return turned ? { w: meta.h, h: meta.w } : { w: meta.w, h: meta.h };
  }

  const api = { MODES, NAMES, WORDS, SHORT, STEP, parse, isMode, next, name, fresh, plain, baseSize, limits, rectOf, clamp, zoomAt, panBy, overflows, panCell, cycle, percent, isZoomed, pictureToast, frameNeed, sourceSize };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VpePicture = api;
}(typeof self !== 'undefined' ? self : this));
