// @ts-check
'use strict';

(function (root) {
  const Sess = typeof module === 'object' && module.exports ? require('./dist/session-core') : root.VpeSession;
  const fmtClock = /** @type {(t: number) => string} */ (Sess.formatClock);
  const BAR = '[data-player-bar]';
  /** @type {Readonly<Record<string, string>>} */
  const SVELTE_CONTROLS = Object.freeze({
    stage: 'main[aria-label="Video"]',
    cells: '[data-stage]',
    bar: BAR,
    seek: '[role="slider"][aria-label="Seek"]',
    tip: '[data-seek-preview]',
    abMarks: '[data-seek-ab], [data-seek-a], [data-seek-b]',
    play: `${BAR} [data-testid="play"]`,
    prev: `${BAR} [data-testid="prev"]`,
    next: `${BAR} [data-testid="next"]`,
    mute: `${BAR} [data-testid="mute"]`,
    volume: `${BAR} [role="slider"][aria-label="Volume level"], ${BAR} button[aria-label="Volume"]`,
    time: `${BAR} [data-timecode]`,
    tracks: `${BAR} button[aria-label="Subtitles"]`,
    rate: `${BAR} [data-opt="speed"] button[aria-label="Playback speed"]`,
    rateReset: `${BAR} [data-opt="speed"] button[aria-label="Reset speed to 1×"]`,
    cog: `${BAR} button[aria-label="Settings"]`,
    full: `${BAR} [data-opt="full"] button`,
    picBtn: `${BAR} [data-picture-chip]`,
    cmpBtn: `${BAR} [data-active-tool="compare"]`,
    toast: '[data-toast]',
    live: '[data-testid="toast-live"]',
    ctxmenu: '[data-stage] [role="menu"]',
    menu: '[data-stage] [role="menu"]',
  });
  const SVELTE_PORTALED = Object.freeze({
    panel: '[data-popover-content]',
    sheet: '[data-shortcuts]',
    speedSlider: '[role="slider"][aria-label="Playback speed slider"]',
  });
  // checkJs: start
  /** @param {any} env */
  function create(env) {
    const {
      G, S, W, cfg, doc, win, players, clockIdOf, toast, log,
      getUi, getAdapter, isDisposed, scheduleTick, grabExact, exactKeyOf, exactUsable,
    } = env;

    function svelteElOf(/** @type {string} */ id) {
      const root = doc.getElementById('vpe-svelte');
      if (!root || typeof root.querySelector !== 'function') return null;
      if (id === 'panel') return root.querySelector('[data-vpe-panel]') || doc.querySelector(SVELTE_PORTALED.panel);
      if (Object.prototype.hasOwnProperty.call(SVELTE_PORTALED, id)) return doc.querySelector(SVELTE_PORTALED[id]);
      const sel = Object.prototype.hasOwnProperty.call(SVELTE_CONTROLS, id) ? SVELTE_CONTROLS[id] : null;
      return sel ? root.querySelector(sel) : null;
    }

    /** @param {string} id */
    function elOf(id) {
      const e = doc.getElementById(id) || svelteElOf(id);
      if (e) return e;
      const none = () => null;
      return {
        id, standIn: true, hidden: true, disabled: false, textContent: '', innerText: '', value: '0', max: '0', min: '0', title: '',
        style: {}, dataset: {}, children: [], className: '', offsetWidth: 0, offsetHeight: 0,
        classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
        getAttribute: none, hasAttribute: () => false, setAttribute() {}, querySelector: none, querySelectorAll: () => [],
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 }),
        addEventListener() {}, removeEventListener() {}, dispatchEvent: () => true, click() {}, focus() {}, closest: none,
      };
    }
    function clockPlayerNow() { return getUi() ? players.get(clockIdOf(S.getTab(getUi().getState()))) || null : null; }
    /** The Svelte player moves each decoder canvas out of #cells into its own tile: the clock's, else the first. */
    function svelteTile() {
      const root = doc.getElementById('vpe-svelte');
      if (!root || typeof root.querySelectorAll !== 'function') return null;
      const ui = getUi();
      const clockId = ui ? clockIdOf(S.getTab(ui.getState())) : null;
      const tiles = Array.from(root.querySelectorAll('[data-tile]'));
      return tiles.find((el) => /** @type {any} */ (el).dataset.tile === clockId) || tiles[0] || null;
    }
    function visibleCellCanvas() {
      const tile = svelteTile();
      return (tile && tile.querySelector('canvas')) || null;
    }
    /** The box the picture is laid out in: the Svelte tile, not its canvas (a zoom scales that one). */
    function layoutBoxOf(/** @type {any} */ canvas) {
      const tile = canvas && typeof canvas.closest === 'function' ? canvas.closest('#vpe-svelte [data-tile]') : null;
      return tile || canvas;
    }
    /** @returns {{ left: number, top: number, width: number, height: number } | null} */
    function pictureClientRect() {
      const adapter = getAdapter();
      if (!getUi()) return null;
      const cellCv = visibleCellCanvas();
      const box = layoutBoxOf(cellCv);
      const base = box && typeof box.getBoundingClientRect === 'function' ? box.getBoundingClientRect() : null;
      if (!base || !(base.width > 0 && base.height > 0) || typeof adapter.pictureRect !== 'function') return null;
      const t = S.getTab(getUi().getState());
      const r = adapter.pictureRect(clockIdOf(t), base.width, base.height, t.picMode, t.zoom, t.panX, t.panY);
      if (!r || !(r.w > 0 && r.h > 0)) return null;
      return { left: base.left + r.x, top: base.top + r.y, width: r.w, height: r.h };
    }

    /** media/ui/PixelProbe.ts, as the webview UI bundle publishes it. */
    const probeApi = () => /** @type {any} */ (W('VpeWebviewUi'));
    /** @param {any} p @param {any} cv @param {number} x @param {number} y @param {number} n */
    function readBlock(p, cv, x, y, n) {
      const P = probeApi();
      return P && typeof P.readBlock === 'function' ? P.readBlock(p, cv, x, y, n, doc) : null;
    }
    /** @param {any} p @param {any} cv @param {number} x @param {number} y @param {number} rot */
    function yuvOf(p, cv, x, y, rot) {
      const P = probeApi();
      return P && typeof P.yuvOf === 'function' ? P.yuvOf(W('VpeInspect'), p, cv, x, y, rot) : null;
    }
    const exactHost = (() => {
      /** @type {any} */
      let exact = null;
      let settle = { key: '', at: 0 };
      let asked = '';
      /** @param {any} p */
      const of = (p) => (exact && p && exact.key === exactKeyOf(p) ? exact : null);
      /** @param {any} e */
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
      function wanting() {
        if (!getUi() || S.getTab(getUi().getState()).playing || !(pixelHost.inspecting() || scopesHost.active())) return null;
        const p = clockPlayerNow();
        if (!exactUsable(p) || (p.seekTarget !== null && p.seekTarget !== undefined)) return null;
        return of(p) || asked === exactKeyOf(p) ? null : p;
      }
      /** @param {number} now */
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
          if (cfg.debug && r.png) log(`exact frame ${r.w}x${r.h} for frame ${frame + 1}`); // test hook (layer 4)
          pixelHost.refresh();
          scheduleTick();
        }, () => {});
      }
      return {
        of, ctxOf, tick,
        waiting: () => !!wanting(),
      };
    })();
    /**
     * The clock tile's pixels around (x, y): the exact frame's when one is held, else the decoder's own.
     * @param {number} x @param {number} y
     */
    function pixelRead(x, y) {
      const Ui = W('VpeWebviewUi');
      const n = (Ui && Number(Ui.LOUPE_PX)) || 15;
      const p = clockPlayerNow();
      const cv = p && (p.cv || p.canvas);
      const clipId = clockIdOf(S.getTab(getUi().getState()));
      if (!p || !cv || !getAdapter().hasPicture(clipId)) return null;
      const ex = exactHost.of(p);
      if (ex) {
        try { return { block: exactHost.ctxOf(ex).getImageData(x - (n >> 1), y - (n >> 1), n, n).data, rgb: null, rot: 0, yuv: null }; } catch {}
      }
      let block = null;
      try { block = readBlock(p, cv, x, y, n); } catch { block = null; }
      /** @type {number[] | null} */
      let rgb = null;
      if (!block) {
        const px = /** @type {any} */ (getAdapter()).pixelAt(clipId, x, y);
        if (px && Number.isFinite(px.r)) rgb = [px.r, px.g, px.b];
      }
      const rot = p.gl ? Number(p.gl.rot) || 0 : 0;
      return { block, rgb, rot, yuv: yuvOf(p, cv, x, y, rot) };
    }
    /** The exact frame's size when one is held for the clock tile, else its canvas size. */
    function pixelSize() {
      const p = clockPlayerNow();
      const cv = p && (p.cv || p.canvas);
      const ex = exactHost.of(p);
      if (ex) return { width: ex.w, height: ex.h };
      return cv && cv.width > 0 && cv.height > 0 ? { width: cv.width, height: cv.height } : null;
    }
    const pixelHost = (() => {
      /** The Svelte player's own pixel overlay: it says when it inspects and hears when the exact frame lands. @type {{ active(): boolean, changed(): void } | null} */
      let external = null;
      return {
        inspecting: () => !!(external && external.active()),
        /** @param {{ active(): boolean, changed(): void }} o */
        useExternal: (o) => { external = o; },
        /** @param {string | null} m */
        setMode: (m) => { if (external && m) scheduleTick(); },
        refresh: () => { if (external) { try { external.changed(); } catch {} } },
        dispose: () => { external = null; },
      };
    })();

    const xrayToast = (/** @type {any} */ text, /** @type {any} */ ms) => {
      // The controller toasts on / off itself.
      if (!/^Codec X-ray (on|off)\b/.test(String(text))) toast(text, ms);
    };
    const xrayHost = (() => {
      /** @type {any} */
      let xr = null;
      /** The Svelte player lends the strip: no strip of our own then, only the one it adopts. */
      let external = false;
      let want = false;
      /** The controller keeps the first answer: each list grows in place. @type {Map<string, any[]>} */
      const keyLists = new Map();
      const make = () => {
        if (xr || isDisposed() || external) return xr;
        const create = W('createXray');
        const seek = elOf('seek');
        if (typeof create !== 'function' || !seek || !seek.parentElement) return null;
        try {
          // The controller routes Shift+X, { } and the chapter keys here: xray.js must not hear them again.
          xr = create({
            cfg, ui: { seek, tip: elOf('tip'), rate: elOf('rate') }, getPlayer: () => clockPlayerNow(), fmtTime: fmtClock,
            toast: xrayToast, log: (/** @type {any} */ s) => log(s), keys: false,
          });
        } catch (err) {
          log(`xray: ${err && /** @type {any} */ (err).message || err}`);
          xr = null;
        }
        return xr;
      };
      /** With the Svelte strip off: an index of its own, on detached elements, until a strip is adopted. */
      const makeHeadless = () => {
        const create = W('createXray');
        if (xr || isDisposed() || typeof create !== 'function' || !doc || typeof doc.createElement !== 'function') return xr;
        const el = (/** @type {string} */ tag) => doc.createElement(tag);
        try {
          xr = create({
            cfg, parts: { hoverTarget: el('div'), canvas: el('canvas'), legend: el('div'), tip: el('div') }, keys: false,
            getPlayer: () => clockPlayerNow(), fmtTime: fmtClock, toast: xrayToast, log: (/** @type {any} */ s) => log(s),
          });
        } catch (err) {
          log(`xray: ${err && /** @type {any} */ (err).message || err}`);
          xr = null;
        }
        return xr;
      };
      const state = () => { try { return xr && typeof xr._state === 'function' ? xr._state() : null; } catch { return null; } };
      const drop = () => {
        try { if (xr && typeof xr.dispose === 'function') xr.dispose(); } catch {}
        xr = null;
      };
      return {
        show: () => { want = true; const x = make(); if (x && !x.isShown()) x.toggle(true); },
        hide: () => { want = false; if (xr && xr.isShown()) xr.toggle(false); },
        /** From here on only adopted strips draw; a strip already made goes. */
        useExternal: () => { if (!external) { external = true; drop(); } },
        /**
         * `parts` (canvas, legend, tip, hoverTarget) become the strip; returns its release, which ends it.
         * @param {any} parts @param {(list: any[]) => void} [onChapters]
         */
        adopt: (parts, onChapters) => {
          const create = W('createXray');
          if (typeof create !== 'function' || isDisposed()) return () => {};
          drop();
          let mine = null;
          try {
            mine = xr = create({
              cfg, parts, keys: false, getPlayer: () => clockPlayerNow(), fmtTime: fmtClock, toast: xrayToast,
              log: (/** @type {any} */ s) => log(s), ...(onChapters ? { onChapters } : {}),
            });
          } catch (err) {
            log(`xray: ${err && /** @type {any} */ (err).message || err}`);
            xr = null;
            return () => {};
          }
          if (want && !mine.isShown()) mine.toggle(true);
          return () => { if (xr === mine) drop(); else { try { mine.dispose(); } catch {} } };
        },
        /** @param {string} id */
        packetIndex: (id) => {
          const p = players.get(id);
          if (!p || typeof p.onWorkerRead !== 'function' || (!external && !make())) return null;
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
        /**
         * Indexes the keyframe before (-1) or after (1) the shown picture, X-ray on or off; packetIndex then lists it.
         * @param {string} id @param {number} dir
         */
        indexKeys: (id, dir) => {
          const p = players.get(id);
          if (!p || typeof p.onWorkerRead !== 'function') return Promise.resolve(false);
          const x = xr || (external ? makeHeadless() : make());
          if (!x || typeof x.indexKeys !== 'function') return Promise.resolve(false);
          try { return Promise.resolve(x.indexKeys(dir)); } catch { return Promise.resolve(false); }
        },
        tick: () => { if (xr && typeof xr.chapterTicks === 'function') { try { xr.chapterTicks(); } catch {} } },
        state,
        forget: (/** @type {string} */ id) => { keyLists.delete(id); },
        dispose: () => {
          drop();
          want = false;
          keyLists.clear();
        },
      };
    })();
    /** @param {string} id */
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

    // A real element: drawImage and the scopes need one.
    function realCanvas() {
      const p = getUi() ? players.get(clockIdOf(S.getTab(getUi().getState()))) : null;
      return (p && (p.cv || p.canvas)) || (doc && typeof doc.getElementById === 'function' ? doc.getElementById('canvas') : null) || null;
    }
    // media/scopes.js samples one real canvas: rebuild the panel when the clock tile's decoder canvas changes.
    const scopesHost = (() => {
      /** @type {any} */
      let inst = null;
      /** @type {any} */
      let instCanvas = null;
      /** @type {string | null} */
      let want = null;
      /** The Svelte player draws the scopes into its own card and ticks them: only its instance counts then. */
      let external = false;
      /** @type {any} */
      let adopted = null;
      const drop = () => {
        if (!inst) return;
        try { inst.setMode(null); } catch {}
        const old = doc && typeof doc.getElementById === 'function' ? doc.getElementById('scopes') : null;
        if (old && typeof old.remove === 'function') old.remove();
        inst = null;
        instCanvas = null;
      };
      const ensure = () => {
        if (external) return adopted;
        const VS = W('VpeScopes');
        const cv = realCanvas();
        const stage = doc && typeof doc.getElementById === 'function' ? doc.getElementById('stage') : null;
        if (!VS || typeof VS.create !== 'function' || !cv || !stage) return null;
        if (inst && instCanvas === cv) return inst;
        drop();
        try {
          inst = VS.create({
            stage, canvas: cv, getPlayer: () => (realCanvas() === cv ? clockPlayerNow() : null),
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
      const read = (fn, dflt) => {
        const sc = external ? adopted : inst;
        try { return sc && typeof sc[fn] === 'function' ? sc[fn]() : dflt; } catch { return dflt; }
      };
      return {
        /** @param {string | null} name */
        setMode: (name) => {
          want = name || null;
          const sc = want ? ensure() : external ? adopted : inst;
          if (sc) sc.setMode(want);
          scheduleTick();
        },
        tick: (/** @type {number} */ now) => {
          if (!want || external) return;
          const sc = ensure();
          if (sc && typeof sc.tick === 'function') { try { sc.tick(now); } catch (err) { log(`scopes tick: ${err && /** @type {any} */ (err).message || err}`); } }
        },
        active: () => !!want,
        mode: () => (want ? read('mode', null) : null),
        analysis: () => read('analysis', null),
        perf: () => read('perf', null),
        useExternal: () => { if (!external) { external = true; drop(); } },
        /**
         * Scopes over `source` drawn into `view`, in the wanted mode; null without media/scopes.js.
         * @param {HTMLCanvasElement} view @param {HTMLCanvasElement} source
         */
        adopt: (view, source) => {
          const VS = W('VpeScopes');
          if (!VS || typeof VS.create !== 'function' || isDisposed()) return null;
          const playerOf = () => {
            const p = clockPlayerNow();
            return p && (p.cv || p.canvas) === source ? p : null;
          };
          /** @type {any} */
          let sc = null;
          try {
            sc = VS.create({
              canvas: source, view, panel: null, getPlayer: playerOf, getExact: () => exactHost.of(playerOf()), log,
            });
          } catch (err) {
            log(`scopes: ${err && /** @type {any} */ (err).message || err}`);
            return null;
          }
          adopted = sc;
          if (want) sc.setMode(want);
          const mine = sc;
          return {
            /** @param {number} now */
            tick: (now) => { if (adopted === mine && want) { try { mine.tick(now); } catch (err) { log(`scopes tick: ${err && /** @type {any} */ (err).message || err}`); } } },
            dispose: () => {
              if (adopted === mine) adopted = null;
              try { mine.dispose(); } catch {}
            },
          };
        },
        dispose: () => { want = null; drop(); if (adopted) { try { adopted.dispose(); } catch {} adopted = null; } },
      };
    })();

    return {
      elOf, visibleCellCanvas, pictureClientRect, exactHost, pixelHost, xrayHost, chaptersOf, realCanvas, scopesHost,
      pixelRead, pixelSize, clockPlayer: clockPlayerNow,
    };
  }

  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = { create, SVELTE_CONTROLS, SVELTE_PORTALED };
  else root.VpePlayerToolHosts = { create };
})(/** @type {any} */ (globalThis));
