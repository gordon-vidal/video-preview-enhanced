// @ts-check
'use strict';

(function (root) {
  // checkJs: start
  /** @param {any} env */
  function create(env) {
    const {
      G, S, W, cfg, doc, win, players, clockIdOf, toast, log,
      getUi, getAdapter, isDisposed, scheduleTick, grabExact, exactKeyOf, exactUsable,
    } = env;

    /** An element of the page, or an inert stand-in (the unified page lacks a few of media/player.js's). @param {string} id */
    function elOf(id) {
      const e = doc.getElementById(id);
      if (e) return e;
      const none = () => null;
      return {
        id, hidden: true, disabled: false, textContent: '', innerText: '', value: '0', max: '0', min: '0', title: '',
        style: {}, dataset: {}, children: [], className: '', offsetWidth: 0, offsetHeight: 0,
        classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
        getAttribute: none, hasAttribute: () => false, setAttribute() {}, querySelector: none, querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 }),
        addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, click() {}, focus() {}, closest: none,
      };
    }
    /** The clock tile's decoder (the one the single-video tools read), or null. */
    function clockPlayerNow() { return getUi() ? players.get(clockIdOf(S.getTab(getUi().getState()))) || null : null; }
    /** The first tile's canvas in #cells (what the user sees), or null. */
    function visibleCellCanvas() {
      const cellsEl = doc.getElementById('cells');
      return (cellsEl && typeof cellsEl.querySelector === 'function' && cellsEl.querySelector('.cell canvas')) || null;
    }
    /**
     * The clock clip's picture as shown, in client px: its tile canvas's box with the controller's picture size,
     * zoom and pan (the adapter's pictureRect). null before a tile is laid out.
     * @returns {{ left: number, top: number, width: number, height: number } | null}
     */
    function pictureClientRect() {
      const adapter = getAdapter();
      if (!getUi()) return null;
      const cellCv = visibleCellCanvas();
      const base = cellCv && typeof cellCv.getBoundingClientRect === 'function' ? cellCv.getBoundingClientRect() : null;
      if (!base || !(base.width > 0 && base.height > 0) || typeof adapter.pictureRect !== 'function') return null;
      const t = S.getTab(getUi().getState());
      const r = adapter.pictureRect(clockIdOf(t), base.width, base.height, t.picMode, t.zoom, t.panX, t.panY);
      if (!r || !(r.w > 0 && r.h > 0)) return null;
      return { left: base.left + r.x, top: base.top + r.y, width: r.w, height: r.h };
    }
    /** @param {number} t seconds */
    const fmtClock = (t) => {
      const T = W('VpeTime');
      return T && typeof T.fmtClock === 'function' ? T.fmtClock(t) : `${(Number(t) || 0).toFixed(2)} s`;
    };

    function readBlock(/** @type {any} */ p, /** @type {any} */ cv, /** @type {number} */ x, /** @type {number} */ y, /** @type {number} */ n) {
      const h = n >> 1;
      const gl = p.gl && p.gl.gl;
      if (gl && typeof gl.readPixels === 'function') {
        const out = new Uint8ClampedArray(n * n * 4);
        const x0 = Math.max(0, x - h);
        const x1 = Math.min(cv.width, x + h + 1);
        const y0 = Math.max(0, y - h);
        const y1 = Math.min(cv.height, y + h + 1);
        if (x1 <= x0 || y1 <= y0) return out;
        const w = x1 - x0;
        const hh = y1 - y0;
        const buf = new Uint8Array(w * hh * 4);
        const prev = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        // GL rows start at the bottom.
        gl.readPixels(x0, cv.height - y1, w, hh, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev);
        for (let r = 0; r < hh; r++) {
          const src = (hh - 1 - r) * w * 4;
          out.set(buf.subarray(src, src + w * 4), ((y0 + r - (y - h)) * n + (x0 - (x - h))) * 4);
        }
        return out;
      }
      if (p.ctx && typeof p.ctx.getImageData === 'function') return p.ctx.getImageData(x - h, y - h, n, n).data;
      // Any other picture (a frame player's canvas, a bitmap): through an n×n scratch canvas.
      const src = typeof p.snapshotSource === 'function' ? p.snapshotSource() : cv;
      if (!src || typeof doc.createElement !== 'function') return null;
      const scratch = doc.createElement('canvas');
      scratch.width = n;
      scratch.height = n;
      const ctx = typeof scratch.getContext === 'function' ? scratch.getContext('2d') : null;
      if (!ctx || typeof ctx.getImageData !== 'function') return null;
      ctx.drawImage(src, x - h, y - h, n, n, 0, 0, n, n);
      return ctx.getImageData(0, 0, n, n).data;
    }
    /**
     * The source's code values under canvas pixel (x, y): CPU frames (the built-in decoder) at once, WebCodecs frames
     * through copyTo (a promise), as media/inspect.js; null when the decoder keeps neither.
     * @param {any} p @param {any} cv @param {number} x @param {number} y @param {number} rot
     */
    function yuvOf(p, cv, x, y, rot) {
      const I = W('VpeInspect');
      const shown = p.lastShown;
      if (!I || !shown || typeof I.displayToSource !== 'function') return null;
      try {
        if (shown.yuv && typeof I.yuvAt === 'function') {
          const [sx, sy] = I.displayToSource(x, y, cv.width, cv.height, rot, shown.yuv.width, shown.yuv.height);
          return I.yuvAt(shown.yuv, sx, sy) || null;
        }
        const vf = shown.vf;
        if (!vf || typeof I.vfSample !== 'function' || !vf.format || /^(RGBA|BGRA|RGBX|BGRX)$/.test(vf.format)) return null;
        const vr = vf.visibleRect || { x: 0, y: 0, width: vf.codedWidth, height: vf.codedHeight };
        const [sx, sy] = I.displayToSource(x, y, cv.width, cv.height, rot, vr.width, vr.height);
        const ax = vr.x + (sx & ~1);
        const ay = vr.y + (sy & ~1);
        const rect = { x: ax, y: ay, width: Math.min(2, vf.codedWidth - ax), height: Math.min(2, vf.codedHeight - ay) };
        const buf = new Uint8Array(vf.allocationSize({ rect }));
        return Promise.resolve(vf.copyTo(buf, { rect }))
          .then((layouts) => I.vfSample(vf.format, buf, layouts, vr.x + sx - ax, vr.y + sy - ay) || null, () => null);
      } catch { return null; } // a closed frame
    }
    /**
     * The exact (full-resolution) picture of the paused clock frame during Live transcode or lossy native playback
     * (grabExact, as media/player.js exactTick did): `{ key, w, h, img, matrix, png, ctx? }`. The pixel inspector and the
     * scopes read it instead of the decoded picture while it belongs to the shown frame (docs/PRODUCT.md "Exact frame").
     */
    const exactHost = (() => {
      /** @type {any} */
      let exact = null;
      let settle = { key: '', at: 0 };
      let asked = '';
      /** The exact picture of `p`'s shown frame, or null. @param {any} p */
      const of = (p) => (exact && p && exact.key === exactKeyOf(p) ? exact : null);
      /** A 2D context holding the exact picture (small getImageData reads), made once per picture. @param {any} e */
      const ctxOf = (e) => {
        if (!e.ctx) {
          const c = doc.createElement('canvas');
          c.width = e.w;
          c.height = e.h;
          e.ctx = c.getContext('2d', { willReadFrequently: true });
          e.ctx.drawImage(e.img, 0, 0);
        }
        return e.ctx;
      };
      /** The paused clock decoder whose shown frame an open inspector or scope still needs the exact picture of. */
      function wanting() {
        if (!getUi() || S.getTab(getUi().getState()).playing || !(pixelHost.inspecting() || scopesHost.active())) return null;
        const p = clockPlayerNow();
        if (!exactUsable(p) || (p.seekTarget !== null && p.seekTarget !== undefined)) return null;
        return of(p) || asked === exactKeyOf(p) ? null : p;
      }
      /**
       * From the frame loop: with the inspector or the scopes on and the clock clip paused on a frame that stayed for
       * 150 ms, ask the host once for that frame's exact picture (Live transcode keeps playing the encoded stream).
       * @param {number} now
       */
      function tick(now) {
        const p = wanting();
        if (!p) { settle = { key: '', at: 0 }; return; }
        const key = exactKeyOf(p);
        if (settle.key !== key) { settle = { key, at: now }; return; }
        if (now - settle.at < 150) return;
        asked = key;
        const frame = Number(p.currentFrame()) || 0;
        const got = grabExact(clockIdOf(S.getTab(getUi().getState())), p, { notify: false });
        if (!got) return;
        Promise.resolve(got).then((/** @type {any} */ r) => {
          if (isDisposed() || !r || !r.img || !(r.w > 0 && r.h > 0)) return;
          exact = { ...r, key };
          if (cfg.debug && r.png) log(`exact frame ${r.w}x${r.h} for frame ${frame + 1}`); // test hook (layer 3)
          pixelHost.refresh();
          scheduleTick(); // the scopes sample again with it (their key changes)
        }, () => {});
      }
      return {
        of, ctxOf, tick,
        /** The loop keeps running while the shown frame still waits for its exact-picture request. */
        waiting: () => !!wanting(),
      };
    })();
    const pixelHost = (() => {
      /** @type {any} */
      let inst = null;
      const exactOf = exactHost.of;
      const exactCtx = exactHost.ctxOf;
      const ensure = () => {
        if (inst || isDisposed()) return inst;
        const Tools = W('VpePlayerUiTools');
        const stage = doc.getElementById('stage');
        if (!Tools || typeof Tools.createPixelInspector !== 'function' || !stage) return null;
        const n = Number(Tools.LOUPE_PX) || 15;
        inst = Tools.createPixelInspector({
          doc, win, stageEl: stage,
          getTarget: () => {
            const p = clockPlayerNow();
            const cv = p && (p.cv || p.canvas);
            const rect = pictureClientRect();
            const ex = exactOf(p);
            if (rect && ex) return { rect, width: ex.w, height: ex.h };
            return rect && cv && cv.width > 0 && cv.height > 0 ? { rect, width: cv.width, height: cv.height } : null;
          },
          read: (/** @type {number} */ x, /** @type {number} */ y) => {
            const p = clockPlayerNow();
            const cv = p && (p.cv || p.canvas);
            if (!p || !cv) return null;
            const ex = exactOf(p);
            if (ex) {
              // The source's own pixels (RGB, already turned): no YUV code values to read.
              try { return { block: exactCtx(ex).getImageData(x - (n >> 1), y - (n >> 1), n, n).data, rgb: null, rot: 0, yuv: null }; } catch { /* decoded picture below */ }
            }
            let block = null;
            try { block = readBlock(p, cv, x, y, n); } catch { block = null; }
            /** @type {number[] | null} */
            let rgb = null;
            if (!block) {
              const px = /** @type {any} */ (getAdapter()).pixelAt(clockIdOf(S.getTab(getUi().getState())), x, y);
              if (px && Number.isFinite(px.r)) rgb = [px.r, px.g, px.b];
            }
            const rot = p.gl ? Number(p.gl.rot) || 0 : 0;
            return { block, rgb, rot, yuv: yuvOf(p, cv, x, y, rot) };
          },
          gridAllowed: () => !!getUi() && S.getTab(getUi().getState()).tiles.length === 1,
        });
        return inst;
      };
      return {
        /** Whether the pixel inspector is on (it then wants the exact picture of a paused frame). */
        inspecting: () => !!(inst && (inst.getState() || {}).mode),
        /** The inspection controller's inspector widget. @param {string | null} m */
        setMode: (m) => { const i = m ? ensure() : inst; if (i) i.setMode(m); },
        /** The picture moved or changed: the grid follows (made once the picture is zoomed), the read-out reads again. */
        refresh: () => {
          if (!inst && getUi()) {
            const t = S.getTab(getUi().getState());
            if (!(t.zoom > 1 || (t.picMode && t.picMode !== 'fit'))) return;
            ensure();
          }
          if (inst) { try { inst.refresh(); } catch (err) { log(`inspector: ${err && /** @type {any} */ (err).message || err}`); } }
        },
        state: () => (inst ? inst.getState() : null),
        dispose: () => { if (inst) inst.dispose(); inst = null; },
      };
    })();

    // ---- Codec X-ray (Shift+X): media/xray.js's strip, its index for the keyframe keys, chapters ----
    /**
     * Runs fn with document keydown listeners left out: media/xray.js listens for Shift+X, { } and PageUp / PageDown
     * itself, which the shared controller routes here already (they would run twice).
     * @param {() => any} fn
     */
    function withoutKeydown(fn) {
      const d = G.document;
      if (!d || typeof d.addEventListener !== 'function') return fn();
      const own = Object.prototype.hasOwnProperty.call(d, 'addEventListener');
      const orig = d.addEventListener;
      d.addEventListener = function (/** @type {string} */ type, /** @type {any[]} */ ...rest) {
        return type === 'keydown' ? undefined : orig.call(this, type, ...rest);
      };
      try { return fn(); } finally { if (own) d.addEventListener = orig; else delete d.addEventListener; }
    }
    const xrayHost = (() => {
      /** @type {any} */
      let xr = null;
      /** The live keyframe list per clip (the controller keeps the first answer). @type {Map<string, any[]>} */
      const keyLists = new Map();
      const make = () => {
        if (xr || isDisposed()) return xr;
        const create = W('createXray');
        const seek = elOf('seek');
        if (typeof create !== 'function' || !seek || !seek.parentElement) return null;
        try {
          xr = withoutKeydown(() => create({
            cfg, ui: { seek, tip: elOf('tip'), rate: elOf('rate') }, getPlayer: () => clockPlayerNow(), fmtTime: fmtClock,
            // The controller says on / off itself.
            toast: (/** @type {any} */ text, /** @type {any} */ ms) => { if (!/^Codec X-ray (on|off)\b/.test(String(text))) toast(text, ms); },
            log: (/** @type {any} */ s) => log(s),
          }));
        } catch (err) {
          log(`xray: ${err && /** @type {any} */ (err).message || err}`);
          xr = null;
        }
        return xr;
      };
      const state = () => { try { return xr && typeof xr._state === 'function' ? xr._state() : null; } catch { return null; } };
      return {
        show: () => { const x = make(); if (x && !x.isShown()) x.toggle(true); },
        hide: () => { if (xr && xr.isShown()) xr.toggle(false); },
        /**
         * The clip's keyframes as { key, t } (s from its start), read from the strip's index whenever the controller
         * looks (the index grows while the strip is open). null for a decoder without the built-in demuxer.
         * @param {string} id
         */
        packetIndex: (id) => {
          const p = players.get(id);
          if (!p || typeof p.onWorkerRead !== 'function' || !make()) return null;
          let list = keyLists.get(id);
          if (!list) {
            /** @type {any[]} */
            const arr = [];
            const refresh = () => {
              arr.length = 0;
              const st = state();
              if (!st || !st.n || st.p !== players.get(id)) return;
              const t0 = st.p.startT !== null && st.p.startT !== undefined ? Number(st.p.startT) : Number(st.base) || 0;
              for (let i = 0; i < st.n; i++) if (st.key[i]) arr.push({ key: true, t: st.pts[i] - t0 });
            };
            const READS = new Set(['filter', 'map', 'forEach', 'find', 'slice', Symbol.iterator]);
            list = new Proxy(arr, { get: (t, k, r) => { if (READS.has(k)) refresh(); return Reflect.get(t, k, r); } });
            keyLists.set(id, list);
          }
          return list;
        },
        /** The chapter ticks on the seek bar follow the clock decoder (media/xray.js chapterTicks). */
        tick: () => { if (xr && typeof xr.chapterTicks === 'function') { try { xr.chapterTicks(); } catch { /* no player */ } } },
        state,
        forget: (/** @type {string} */ id) => { keyLists.delete(id); },
        dispose: () => { if (xr && xr.isShown()) { try { xr.toggle(false); } catch { /* gone */ } } },
      };
    })();
    /**
     * The clip's chapters as { start (s from its start), title? }: the decoder's own, else the file's (media/engine.js
     * info), else what the X-ray index found.
     * @param {string} id
     */
    function chaptersOf(id) {
      const p = players.get(id);
      if (!p) return [];
      try { if (typeof p.chapters === 'function') return p.chapters() || []; } catch { return []; }
      const st = xrayHost.state();
      const ch = (p.info && Array.isArray(p.info.chapters) && p.info.chapters.length ? p.info.chapters
        : st && st.p === p && Array.isArray(st.chapters) ? st.chapters : []);
      const t0 = p.startT !== null && p.startT !== undefined ? Number(p.startT) || 0 : 0;
      return ch.map((/** @type {any} */ c) => ({ start: Number(c.start) - t0, ...(c.title ? { title: c.title } : {}) }))
        .filter((/** @type {any} */ c) => Number.isFinite(c.start));
    }

    /** The clock tile's decoder canvas (a real element, which drawImage and the scopes need), else the page's #canvas. */
    function realCanvas() {
      const p = getUi() ? players.get(clockIdOf(S.getTab(getUi().getState()))) : null;
      return (p && (p.cv || p.canvas)) || (doc && typeof doc.getElementById === 'function' ? doc.getElementById('canvas') : null) || null;
    }
    /**
     * The scopes (W, Inspection › Scopes) for the controller's inspection tools (inspectWidgets.scopes). media/scopes.js
     * samples one real canvas, so its panel is made again when the clock tile's decoder canvas changes (another video,
     * a rebuilt decoder). The controller toasts the mode; the panel's own toast stays quiet.
     */
    const scopesHost = (() => {
      /** @type {any} */
      let inst = null;
      /** @type {any} */
      let instCanvas = null;
      /** @type {string | null} */
      let want = null;
      const drop = () => {
        if (!inst) return;
        try { inst.setMode(null); } catch { /* ignore */ }
        const old = doc && typeof doc.getElementById === 'function' ? doc.getElementById('scopes') : null;
        if (old && typeof old.remove === 'function') old.remove();
        inst = null;
        instCanvas = null;
      };
      const ensure = () => {
        const VS = W('VpeScopes');
        const cv = realCanvas();
        const stage = doc && typeof doc.getElementById === 'function' ? doc.getElementById('stage') : null;
        if (!VS || typeof VS.create !== 'function' || !cv || !stage) return null;
        if (inst && instCanvas === cv) return inst;
        drop();
        try {
          inst = VS.create({
            stage, canvas: cv, getPlayer: () => (realCanvas() === cv ? clockPlayerNow() : null),
            // The exact picture of the paused frame under Live transcode (exactHost), else the decoded one.
            getExact: () => (realCanvas() === cv ? exactHost.of(clockPlayerNow()) : null),
            toast: () => {}, log, returnFocus: () => { const b = doc.getElementById('play'); if (b && b.focus) b.focus(); },
          });
          instCanvas = cv;
          if (want) inst.setMode(want);
        } catch (err) {
          log(`scopes: ${err && /** @type {any} */ (err).message || err}`);
          inst = null;
        }
        return inst;
      };
      /** @param {string} fn @param {any} dflt */
      const read = (fn, dflt) => { try { return inst && typeof inst[fn] === 'function' ? inst[fn]() : dflt; } catch { return dflt; } };
      return {
        /** @param {string | null} name */
        setMode: (name) => {
          want = name || null;
          const sc = want ? ensure() : inst;
          if (sc) sc.setMode(want);
          scheduleTick();
        },
        /** From the shared loop: follow the clock canvas, then sample (~10 Hz playing, once per paused frame). */
        tick: (/** @type {number} */ now) => {
          if (!want) return;
          const sc = ensure();
          if (sc && typeof sc.tick === 'function') { try { sc.tick(now); } catch (err) { log(`scopes tick: ${err && /** @type {any} */ (err).message || err}`); } }
        },
        active: () => !!want,
        mode: () => (want ? read('mode', null) : null),
        analysis: () => read('analysis', null),
        perf: () => read('perf', null),
        dispose: () => { want = null; drop(); },
      };
    })();

    return { elOf, visibleCellCanvas, pictureClientRect, exactHost, pixelHost, xrayHost, chaptersOf, realCanvas, scopesHost };
  }

  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else root.VpePlayerToolHosts = { create };
})(/** @type {any} */ (globalThis));
