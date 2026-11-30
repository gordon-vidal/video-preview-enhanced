// @ts-check
'use strict';

(() => {
  // checkJs: start
  /** Engine keys are these letters; the scan's 'sA' / 'sB' end in one. */
  const TILE_KEYS = 'ABCDEFGHIJKLMNOP';
  const MAX_VIDEOS = TILE_KEYS.length;
  const DEFAULT_MAX = 8;
  const LARGE = 5;

  function clampMax(v) {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.max(2, Math.min(MAX_VIDEOS, n)) : DEFAULT_MAX;
  }

  const isLarge = (n) => n >= LARGE;

  const SPOTLIGHT_MIN = 0.10;
  const SPOTLIGHT_MAX = 0.90;
  const SPOTLIGHT_DEFAULT = 0.72;
  const DOCKS = ['top', 'bottom', 'left', 'right'];

  function clampHeroRatio(r) {
    const n = Number(r);
    return Number.isFinite(n) ? Math.max(SPOTLIGHT_MIN, Math.min(SPOTLIGHT_MAX, n)) : SPOTLIGHT_DEFAULT;
  }

  function clampDock(d) {
    return DOCKS.includes(d) ? d : 'top';
  }

  function detectEdgeDock(px, py, W, H) {
    if (!(W > 0 && H > 0)) return null;
    const mX = W * 0.22, mY = H * 0.24;
    const dists = [
      { edge: 'top', d: py / mY },
      { edge: 'bottom', d: (H - py) / mY },
      { edge: 'left', d: px / mX },
      { edge: 'right', d: (W - px) / mX },
    ].sort((a, b) => a.d - b.d);
    return dists[0].d <= 1 ? dists[0].edge : null;
  }

  function gridFor(n, mode) {
    if (mode === 'split' || mode === 'spotlight') return { cols: 1, rows: 1 };
    if (mode === 'side' || n <= 2) return { cols: 2, rows: 1 };
    if (n <= 4) return { cols: 2, rows: 2 };
    const cols = Math.ceil(Math.sqrt(n));
    return { cols, rows: Math.ceil(n / cols) };
  }

  const gridCellCount = (n, max, cols, rows) => n + Number(n < max && n < cols * rows);

  /** `swap`: the old saved pair-swap flag, still read. */
  function tileOrder(n, saved, swap = false) {
    const indices = Array.from({ length: n }, (_, i) => i);
    const order = Array.isArray(saved) ? saved : swap && n >= 2 ? [1, 0] : [];
    return [...new Set([...order.filter((i) => Number.isInteger(i) && i >= 0 && i < n), ...indices])];
  }

  function moveTile(order, from, to) {
    if (!Number.isInteger(from) || !Number.isInteger(to) ||
        from < 0 || to < 0 || from >= order.length || to >= order.length || from === to) return order;
    const next = order.slice();
    next.splice(to, 0, next.splice(from, 1)[0]);
    return next;
  }

  const orderAfterRemoval = (order, i) => order.filter((j) => j !== i).map((j) => j > i ? j - 1 : j);

  /**
   * @param {Record<string, number> | null | undefined} mem
   * @param {number} n
   */
  function tileMemory(mem, n) {
    n = Math.max(1, n);
    const scale = mem && mem.frames > 0 ? Math.min(1, mem.frames / 400e6) : 1;
    const large = isLarge(n);
    const frames = (n <= 2 ? 250e6 : large ? 480e6 / n : 120e6) * scale;
    if (!mem) return { frames, scale, engine: undefined };
    /** @type {Record<string, number>} */
    const engine = {
      ...mem, frames: mem.frames / n, pool: mem.pool / n, thumbs: mem.thumbs / n,
      workers: large ? Math.floor(mem.workers / n) : Math.max(1, Math.floor(mem.workers / n)),
      blocks: large ? mem.blocks / n : Math.max(16e6, mem.blocks / n),
    };
    if (large) {
      engine.batch = mem.batch / n;
      engine.freeBufs = mem.freeBufs / n;
    }
    return { frames, scale, engine };
  }

  /** All tiles of a large grid together hold one 4K picture (33 MB at 4 bytes per pixel); 0: no cap. */
  const GRID_PIXELS = 3840 * 2160;
  const texturePixels = (n) => (isLarge(n) ? Math.floor(GRID_PIXELS / n) : 0);

  function capSize(w, h, max) {
    if (!(max > 0) || w * h <= max) return { w, h };
    const s = Math.sqrt(max / (w * h));
    return { w: Math.max(1, Math.floor(w * s)), h: Math.max(1, Math.floor(h * s)) };
  }

  /** Fewer per tile in a large grid: frames queue in every tile's socket and page. */
  const nativeCredits = (large) => (large ? { batch: 2, cap: 4 } : { batch: 8, cap: 16 });

  const nativeQueuePerTile = (queue, n) => Math.max(1, Math.floor(queue / Math.max(1, n)));

  function compareVisibility(apply) {
    let panelVisible = true;
    return (documentHidden, visible = panelVisible) => {
      panelVisible = visible;
      apply(panelVisible && !documentHidden);
    };
  }

  function reorderSession(order, from) {
    let preview = order;
    return {
      get preview() { return preview; },
      over(to) { preview = to < 0 ? order : moveTile(order, from, to); return preview; },
      commit() { return preview; },
      cancel() { preview = order; return order; },
    };
  }

  const canRemoveTile = (n) => n > 2;
  /** `name` must already be HTML-escaped. */
  function removeButtonHtml(n, i, name, icon, confirming = false) {
    if (!canRemoveTile(n)) return '';
    const label = confirming ? `Confirm remove ${name} from Compare` : `Remove ${name} from Compare`;
    const cls = confirming ? 'tbtn rm confirm' : 'tbtn rm';
    return `<button class="${cls}" data-act="remove" data-i="${i}" aria-label="${label}" title="${confirming ? 'Click again to remove' : 'Remove from Compare'}">${confirming ? 'Remove?' : icon}</button>`;
  }

  /** Reuses the pill's 'info' action so closing toggles the same statsIds state as the ⓘ button. */
  function statsCloseHtml(i, letter, icon) {
    const label = `Close details for ${letter}`;
    return `<button class="tile-stats-close" type="button" data-act="info" data-i="${i}" aria-label="${label}" title="Close details">${icon}</button>`;
  }

  function toggleStats(ids, i) {
    if (ids.has(i)) { ids.delete(i); return false; }
    ids.add(i);
    return true;
  }

  function easeStandard(p) {
    if (!(p > 0)) return 0;
    if (p >= 1) return 1;
    const bez = (t, a, b) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
    let lo = 0, hi = 1, t = p;
    for (let k = 0; k < 24; k++) {
      t = (lo + hi) / 2;
      if (bez(t, 0.2, 0) < p) lo = t; else hi = t;
    }
    return bez(t, 0, 1);
  }

  /**
   * `duration` in ms, or a function read on each retarget; 0 = jump.
   * @param {number | (() => number)} duration
   */
  function createGlide(duration = 200) {
    /** @type {Map<number, {dx: number, dy: number, dw: number, dh: number, t0: number, ms: number}>} */
    const moving = new Map();
    function offset(v, now) {
      const m = moving.get(v);
      if (!m) return { dx: 0, dy: 0, dw: 0, dh: 0 };
      const p = m.ms > 0 ? (now - m.t0) / m.ms : 1;
      if (p >= 1) { moving.delete(v); return { dx: 0, dy: 0, dw: 0, dh: 0 }; }
      const k = 1 - easeStandard(p);
      return { dx: m.dx * k, dy: m.dy * k, dw: m.dw * k, dh: m.dh * k };
    }
    return {
      offset,
      retarget(shown, next, now, skip = -1) {
        const ms = typeof duration === 'function' ? duration() : duration;
        for (const key of Object.keys(next)) {
          const v = Number(key), a = shown[key], b = next[key];
          if (v === skip || !a || ms <= 0) { moving.delete(v); continue; }
          const dx = a.x - b.x, dy = a.y - b.y;
          const dw = (a.w ?? 0) - (b.w ?? 0), dh = (a.h ?? 0) - (b.h ?? 0);
          if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dw) < 0.5 && Math.abs(dh) < 0.5) moving.delete(v);
          else moving.set(v, { dx, dy, dw, dh, t0: now, ms });
        }
      },
      active(now) {
        for (const v of [...moving.keys()]) offset(v, now);
        return moving.size > 0;
      },
      clear() { moving.clear(); },
    };
  }

  function spotlightLayout({ order, dock = 'top', heroRatio = SPOTLIGHT_DEFAULT, width: W, height: H, gap = GAP, pad = 0 }) {
    const n = order.length;
    const dk = clampDock(dock);
    const ratio = clampHeroRatio(heroRatio);
    const innerW = Math.max(0, W - pad * 2);
    const innerH = Math.max(0, H - pad * 2);
    /** @type {Record<number, {x: number, y: number, w: number, h: number, hero: boolean, slot: number}>} */
    const rects = {};
    if (n <= 1) {
      if (n === 1) rects[order[0]] = { x: pad, y: pad, w: innerW, h: innerH, hero: true, slot: 0 };
      return { rects, splitter: null, stripBounds: null };
    }
    const subN = n - 1;
    const horizontal = dk === 'top' || dk === 'bottom';
    if (horizontal) {
      const heroH = Math.round(Math.max(0, innerH - gap) * ratio);
      const stripH = Math.max(0, innerH - gap - heroH);
      const heroY = dk === 'top' ? pad : pad + stripH + gap;
      const stripY = dk === 'top' ? pad + heroH + gap : pad;
      rects[order[0]] = { x: pad, y: heroY, w: innerW, h: heroH, hero: true, slot: 0 };
      const subW = Math.max(0, innerW - gap * (subN - 1)) / subN;
      for (let k = 0; k < subN; k++) {
        rects[order[k + 1]] = { x: pad + k * (subW + gap), y: stripY, w: subW, h: stripH, hero: false, slot: k + 1 };
      }
      const splitY = dk === 'top' ? heroY + heroH : stripY + stripH;
      return {
        rects,
        splitter: { dir: 'h', x: pad, y: splitY - 4, w: innerW, h: gap + 8 },
        stripBounds: { x: pad, y: stripY, w: innerW, h: stripH },
      };
    }
    const heroW = Math.round(Math.max(0, innerW - gap) * ratio);
    const stripW = Math.max(0, innerW - gap - heroW);
    const heroX = dk === 'left' ? pad : pad + stripW + gap;
    const stripX = dk === 'left' ? pad + heroW + gap : pad;
    rects[order[0]] = { x: heroX, y: pad, w: heroW, h: innerH, hero: true, slot: 0 };
    const subH = Math.max(0, innerH - gap * (subN - 1)) / subN;
    for (let k = 0; k < subN; k++) {
      rects[order[k + 1]] = { x: stripX, y: pad + k * (subH + gap), w: stripW, h: subH, hero: false, slot: k + 1 };
    }
    const splitX = dk === 'left' ? heroX + heroW : stripX + stripW;
    return {
      rects,
      splitter: { dir: 'v', x: splitX - 4, y: pad, w: gap + 8, h: innerH },
      stripBounds: { x: stripX, y: pad, w: stripW, h: innerH },
    };
  }

  function tileStatsRows(clip, ref) {
    const fmtSize = (c) => (c && c.w > 0 && c.h > 0 ? `${c.w}×${c.h}` : '—');
    const fmtFps = (c) => (c && c.fps > 0 ? Number(c.fps).toFixed(2) : '—');
    const fmtFrames = (c) => (c && c.frames > 0 ? `${c.frames} f` : '—');
    const fmtCodec = (c) => (c && c.codec ? String(c.codec) : '—');
    const a = { size: fmtSize(clip), fps: fmtFps(clip), frames: fmtFrames(clip), codec: fmtCodec(clip) };
    const r = ref ? { size: fmtSize(ref), fps: fmtFps(ref), frames: fmtFrames(ref), codec: fmtCodec(ref) } : a;
    const diff = (k) => !!ref && a[k] !== '—' && r[k] !== '—' && a[k] !== r[k];
    return [
      { key: 'Size', value: a.size, diff: diff('size') },
      { key: 'FPS', value: a.fps, diff: diff('fps') },
      { key: 'Frames', value: a.frames, diff: diff('frames') },
      { key: 'Codec', value: a.codec, diff: diff('codec') },
    ];
  }

  function aspectOf(p) {
    const { w, h } = tileNat(p);
    return w / h;
  }
  const fitRect = (x, y, w, h, a) => {
    let fw = w, fh = w / a;
    if (fh > h) { fh = h; fw = h * a; }
    return { x: x + (w - fw) / 2, y: y + (h - fh) / 2, w: fw, h: fh };
  };
  const GAP = 2;
  function tileNat(p) {
    if (p && p.cv && p.cv.width && p.cv.height) return { w: p.cv.width, h: p.cv.height };
    if (p && p.meta && p.meta.width && p.meta.height) return { w: p.meta.width, h: p.meta.height };
    return { w: 1600, h: 900 };
  }
  const tileSrc = (p, Pic) => {
    const stream = p?.info?.remoteStream;
    return Pic.sourceSize(tileNat(p), stream
      ? { w: stream.sourceWidth, h: stream.sourceHeight }
      : { w: p?.meta?.width, h: p?.meta?.height });
  };
  function placed(r, x, y, w, h) {
    const full = { x: x + r.x, y: y + r.y, w: r.w, h: r.h };
    const x0 = Math.max(x, full.x), y0 = Math.max(y, full.y), x1 = Math.min(x + w, full.x + full.w), y1 = Math.min(y + h, full.y + full.h);
    return { full, pic: { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) } };
  }
  function computeCells({ order, mode, dock = 'top', heroRatio = SPOTLIGHT_DEFAULT, width: W, height: H, maxTiles, pictureRect }) {
    const n = order.length;
    const place = (i, x, y, w, h) => placed(pictureRect(i, w, h), x, y, w, h);
    if (mode === 'split' && n === 2) {
      const [l, r] = order;
      return [{ x: 0, y: 0, w: W, h: H, tiles: [l, r], split: true, ...place(l, 0, 0, W, H) }];
    }
    if (mode === 'spotlight' && n >= 2) {
      const { rects } = spotlightLayout({ order, dock, heroRatio, width: W, height: H, gap: GAP, pad: 0 });
      return order.map((i, k) => {
        const r = rects[i];
        return { x: r.x, y: r.y, w: r.w, h: r.h, tiles: [i], hero: k === 0, ...place(i, r.x, r.y, r.w, r.h) };
      });
    }
    if (mode === 'side' && n === 2) {
      const w = (W - GAP) / 2;
      return order.map((i, k) => ({ x: k * (w + GAP), y: 0, w, h: H, tiles: [i], ...place(i, k * (w + GAP), 0, w, H) }));
    }
    const { cols, rows } = gridFor(n, 'grid');
    const w = (W - GAP * (cols - 1)) / cols, h = (H - GAP * (rows - 1)) / rows;
    const out = [];
    for (let k = 0, count = gridCellCount(n, maxTiles, cols, rows); k < count; k++) {
      const x = (k % cols) * (w + GAP), y = Math.floor(k / cols) * (h + GAP);
      if (k < n) out.push({ x, y, w, h, tiles: [order[k]], ...place(order[k], x, y, w, h) });
      else out.push({ x, y, w, h, tiles: [], add: true, pic: { x, y, w, h }, full: { x, y, w, h } });
    }
    return out;
  }

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function offText(o, long = false) {
    if (!o || !o.v) return long ? 'In step' : '0';
    const sg = o.v > 0 ? '+' : '−';
    const a = Math.abs(o.v);
    if (o.unit === 'ms') return `${sg}${Math.round(a * 10) / 10} ms`;
    return `${sg}${a}${long ? (a === 1 ? ' frame' : ' frames') : ' f'}`;
  }

  function frameFactor(cells, fitRectFor) {
    let f = 0;
    for (const c of cells) {
      if (c.add) continue;
      const fit = fitRectFor(c.tiles[0], c.w, c.h);
      if (fit.w > 0 && fit.h > 0) f = Math.max(f, c.full.w / fit.w, c.full.h / fit.h);
    }
    return Math.round(Math.max(0.1, Math.min(64, f || 1)) * 100) / 100;
  }

  const api = {
    aspectOf, fitRect, tileNat, tileSrc, placed, computeCells, frameFactor, offText, esc,
    TILE_KEYS, MAX_VIDEOS, DEFAULT_MAX, LARGE, GRID_PIXELS, GAP,
    SPOTLIGHT_MIN, SPOTLIGHT_MAX, SPOTLIGHT_DEFAULT, DOCKS,
    clampMax, clampHeroRatio, clampDock, detectEdgeDock, spotlightLayout, tileStatsRows,
    isLarge, gridFor, gridCellCount,
    tileOrder, moveTile, orderAfterRemoval, tileMemory, texturePixels, capSize, nativeCredits, nativeQueuePerTile,
    compareVisibility, reorderSession, canRemoveTile, removeButtonHtml, statsCloseHtml, toggleStats, easeStandard,
    createGlide,
  };
  const commonJs = /** @type {{ exports?: typeof api } | undefined} */ (
    // @ts-ignore The webview has no CommonJS globals.
    typeof module === 'undefined' ? undefined : module
  );
  if (commonJs) commonJs.exports = api;
  else /** @type {typeof globalThis & { CompareGrid?: typeof api }} */ (globalThis).CompareGrid = api;
  // checkJs: end
})();
