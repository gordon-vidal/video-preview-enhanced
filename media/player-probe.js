// @ts-check
'use strict';

(function (root) {
  // checkJs: start
  /** @param {any} env */
  function create(env) {
    const {
      S, W, win, doc, cfg, host, engine, players, specs, streams, timeline,
      clockIdOf, sharedFrameOf, targetOf, busy, loadOrder, createPlayer, prefsNow, loopPref,
      log, scheduleTick, loopStats, tickPending, debugRestored, getUi, getAdapter, isDisposed,
      exactHost, scopesHost, pictureClientRect, visibleCellCanvas, realCanvas, elOf,
    } = env;

    // ---- Compare metrics (media/compare-metrics.js): debug builds only, logged, never shown ----
    /** media/compare-metrics.js's runner: the paused pair's PSNR / SSIM and the first-difference search. */
    let debugMetrics = /** @type {any} */ (null);
    /** Decoders whose drawn frames are kept for the metrics' exact luma (VpeCompareMetrics.captureLuma). */
    const lumaCaptured = new Set();
    /**
     * Debug builds keep each drawn frame of a Compare with 2-4 tiles for exact metrics (media/compare.js did so
     * outside a large grid: cloning every frame of 5+ tiles is expensive); a larger grid lets them go.
     */
    function syncLumaCapture() {
      const M = W('VpeCompareMetrics');
      if (!cfg.debug || !M || typeof M.captureLuma !== 'function') return;
      const n = getUi() ? S.getTab(getUi().getState()).tiles.length : players.size;
      const keep = n <= 4;
      const R = W('VpeGlRenderer');
      for (const p of players.values()) {
        if (!p || typeof p !== 'object' || !p.gl) continue;
        if (keep && !lumaCaptured.has(p)) {
          try { M.captureLuma(p, R); lumaCaptured.add(p); } catch (err) { log(`luma capture: ${err && /** @type {any} */ (err).message || err}`); }
        } else if (!keep && lumaCaptured.has(p)) {
          lumaCaptured.delete(p);
          if (typeof M.releaseLuma === 'function') M.releaseLuma(p, R);
        }
      }
      for (const p of [...lumaCaptured]) if (![...players.values()].includes(p)) lumaCaptured.delete(p);
    }
    /** The two tiles of a two-video Compare, in display order, or null. */
    function metricsPair() {
      if (!getUi()) return null;
      const t = S.getTab(getUi().getState());
      if (t.tiles.length !== 2) return null;
      const ps = t.tiles.map((/** @type {string} */ id) => players.get(id));
      return ps.every(Boolean) ? ps : null;
    }
    /**
     * Every tile of the active tab shows the frame it was last sent to and has no work in flight (a tile outside its
     * clip, target null, counts as there).
     */
    function tilesSettled() {
      if (!getUi()) return false;
      const t = S.getTab(getUi().getState());
      return t.tiles.every((/** @type {string} */ id) => {
        const p = players.get(id);
        if (!p) return false;
        const want = targetOf(t, id);
        if (want === null) return true;
        if (busy(p)) return false;
        return typeof p.currentFrame !== 'function' || Number(p.currentFrame()) === want;
      });
    }
    // ---- test hooks: window.vpe / window.vpeCompare and the debug probes the layer-3 scenarios talk to ----
    /** The controller with its extras (rail, controls, ctxMenu, ab), beyond UnifiedControllerApi. */
    const ux = () => /** @type {any} */ (getUi());
    const tabNow = () => S.getTab(getUi().getState());
    /**
     * The shared timeline frame at which the clock video shows the frame holding its own time `sec` (a decoder's
     * seekTime picks it: 1.35 s at 30 fps is frame 40). The clock's sync offset is taken off, so a clock shifted by
     * -500 ms seeked to 0.5 s shows 0.5 s and an unshifted tile 1.0 s, not the other way round.
     * @param {number} sec
     */
    const clockTimeFrame = (sec) => {
      const t = tabNow();
      const fps = Number(t.fps) || Number((clockPlayer() || {}).fps) || 30;
      const own = timeline.frameAt(Number(sec) || 0, { fps }, { rounding: 'plain' });
      const max = Number(t.maxFrame) > 0 ? Number(t.maxFrame) : Infinity;
      return Math.max(0, Math.min(max, t.tiles.length >= 2 ? sharedFrameOf(t, clockIdOf(t), own) : own));
    };
    const clockPlayer = () => (getUi() ? players.get(clockIdOf(tabNow())) || null : null);
    const compareActive = () => !!getUi() && tabNow().tiles.length >= 2;
    /** The adapter with its extras (transcodeInfo, sound), beyond EngineAdapter; read late (it may be rebuilt). */
    const ax = () => /** @type {any} */ (getAdapter());
    /** Apply a pure state step to the controller's state. @param {(ws: any) => any} f */
    const update = (f) => getUi().setState(f(getUi().getState()));
    /**
     * Runs a controller action; false when the controller has no such action (or it failed).
     * @param {string} name @param {any[]} a
     */
    const act = (name, ...a) => {
      try { getUi().dispatch(name, ...a); return true; } catch (err) {
        log(`debug ${name}: ${err && /** @type {any} */ (err).message || err}`);
        return false;
      }
    };
    /** @param {number} d frames, + or - */
    const stepBy = (d) => {
      const n = Math.round(Number(d) || 0);
      for (let i = 0; i < Math.abs(n); i++) act(n < 0 ? 'prevFrame' : 'nextFrame');
    };
    const ratePrefs = () => Number((prefsNow() || {}).rate) || 1;
    /** @param {number} r */
    const setRateTo = (r) => {
      const Ctl = W('VpeControls');
      const step = Ctl && Number(Ctl.SPEED_STEP) > 0 ? Number(Ctl.SPEED_STEP) : 0.25;
      if (Number(r) > 0) act('rateStep', (Number(r) - ratePrefs()) / step);
    };
    const playTo = (/** @type {boolean} */ on) => { if (tabNow().playing !== on) act('playPause'); };
    /** The tile id at a Compare index (a number, or a clip id), else the first tile. @param {any} i */
    const tileId = (i) => {
      const tiles = tabNow().tiles;
      return typeof i === 'string' && tiles.includes(i) ? i : tiles[Number(i)] || tiles[0];
    };
    const tileOr0 = (/** @type {any} */ i) => {
      const n = Number(i);
      return Number.isInteger(n) && n >= 0 && n < tabNow().tiles.length ? n : 0;
    };
    const debugApi = {
      get ui() { return getUi(); }, host, engine, players, specs, streams,
      get clock() { return clockPlayer(); },
      get tiles() { return tabNow().tiles.map((/** @type {string} */ id) => players.get(id)).filter(Boolean); },
      state: () => getUi().getState(),
      tab: () => tabNow(),
      step: stepBy, play: () => playTo(true), pause: () => playTo(false),
      seekFrame: (/** @type {number} */ f) => act('seek', Math.round(Number(f) || 0)),
      // The frame holding time s of the clock video (media/compare.js seekClock): 1.35 s at 30 fps is frame 40.
      seekClock: (/** @type {number} */ s) => act('seek', clockTimeFrame(s)),
      setRate: setRateTo,
      pictureInfo: (/** @type {string} */ id) => (typeof ax().pictureInfo === 'function'
        ? ax().pictureInfo(id || clockIdOf(tabNow())) : null),
      transcodeInfo: (/** @type {string} */ id) => (typeof ax().transcodeInfo === 'function' ? ax().transcodeInfo(id) : null),
    };
    /** media/compare.js window.vpeCompare, over the unified state (tiles by their index in the active tab). */
    const compareApi = {
      get tiles() { return debugApi.tiles; }, get clock() { return clockPlayer(); },
      get A() { return debugApi.tiles[0]; }, get B() { return debugApi.tiles[1]; },
      step: stepBy, seekClock: debugApi.seekClock, seekA: debugApi.seekClock, play: debugApi.play, pause: debugApi.pause,
      setMode: (/** @type {string} */ m) => act('layout', m),
      setDock: (/** @type {string} */ d) => { if (typeof S.setDock === 'function') update((ws) => S.setDock(ws, d)); },
      setHeroRatio: (/** @type {number} */ r) => {
        if (typeof S.setHeroRatio === 'function') update((ws) => S.setHeroRatio(ws, Number(r)));
      },
      setSyncMode: (/** @type {boolean} */ on) => { if (tabNow().syncMode !== !!on) act('sync'); },
      setOffset: (/** @type {any} */ i, /** @type {number} */ v, /** @type {string} */ unit) => {
        const id = tileId(i);
        let ws = getUi().getState();
        const u = unit === 'ms' ? 'ms' : 'frames';
        const cur = S.getOffset ? S.getOffset(S.getTab(ws), id) : null;
        if (cur && cur.unit !== u && typeof S.setOffsetUnit === 'function') {
          ws = S.setOffsetUnit(ws, id, u, (engine.getClip(id) || {}).fps || tabNow().fps);
        }
        if (typeof S.setOffset === 'function') getUi().setState(S.setOffset(ws, id, Number(v) || 0));
      },
      setClock: (/** @type {any} */ i) => act('setClock', tileId(i)),
      setSound: (/** @type {any} */ i) => act('setSound', tileId(i)),
      removeTile: (/** @type {any} */ i) => act('removeTile', tileId(i)),
      setSplit: (/** @type {number} */ x) => {
        if (typeof S.setSplitRatio === 'function') update((ws) => S.setSplitRatio(ws, Number(x)));
      },
      swapSides: () => act('swap'),
      nudge: (/** @type {any} */ i, /** @type {number} */ d) => act('nudge', tileId(i), Number(d) || 1),
      leave: () => act('leaveCompare'),
      railState: () => (ux().rail && typeof ux().rail.snapshot === 'function' ? ux().rail.snapshot() : null),
    };
    let compareDebugTiles = 0;
    let compareDebugGen = 0;

    /** The page's elements by id, for the probes' `ui.<id>` reads. */
    const uiEls = new Proxy({}, { get: (_t, k) => (typeof k === 'string' ? elOf(k) : undefined) });
    /**
     * Layout properties read from the visible tile canvas in #cells (its style: the nearest-neighbour drawing at high
     * zoom); pixel buffer props read from the decoder canvas.
     */
    const LAYOUT_PROPS = new Set(['getBoundingClientRect', 'offsetWidth', 'offsetHeight', 'clientWidth', 'clientHeight', 'hidden', 'style']);
    /** The clock tile's canvas (its decoder's own), else the page's #canvas: what the probe measures and reads. */
    const liveCanvas = new Proxy({}, {
      get: (_t, k) => {
        if (k === 'getBoundingClientRect') {
          return () => {
            const r = pictureClientRect();
            if (r) return { left: r.left, top: r.top, x: r.left, y: r.top, width: r.width, height: r.height, right: r.left + r.width, bottom: r.top + r.height };
            const cellCv = visibleCellCanvas();
            return cellCv && typeof cellCv.getBoundingClientRect === 'function'
              ? cellCv.getBoundingClientRect()
              : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 };
          };
        }
        const p = clockPlayer();
        const cv = (typeof k === 'string' && LAYOUT_PROPS.has(k) && visibleCellCanvas())
          || (p && (p.cv || p.canvas)) || elOf('canvas');
        const v = cv[k];
        return typeof v === 'function' ? v.bind(cv) : v;
      },
      set: (_t, k, v) => {
        const p = clockPlayer();
        const cv = (p && (p.cv || p.canvas)) || elOf('canvas');
        cv[k] = v;
        return true;
      },
    });
    const safe = (/** @type {any} */ o, /** @type {string} */ k, /** @type {any} */ dflt) => (/** @type {any[]} */ ...a) => {
      try { return o && typeof o[k] === 'function' ? o[k](...a) : dflt; } catch { return dflt; }
    };

    /**
     * media/debug-probe.js (window.VpeDebugProbe) over the unified page, as media/player.js installs it: the probe
     * reads the clock tile's decoder. With 2+ tiles the Compare probe answers instead (one handler per message).
     */
    function installDebugProbe() {
      const Probe = W('VpeDebugProbe');
      if (!Probe || typeof Probe.install !== 'function' || !win) return null;
      const VS = W('VpeScopes') || {};
      const H = W('VpeHdr') || null;
      const T = W('VpeTime') || {};
      /** @type {Map<any, any>} the probe's message listeners, wrapped to stay quiet while Compare answers */
      const wrapped = new Map();
      const probeWin = new Proxy(win, {
        get: (t, k) => {
          if (k === 'addEventListener' || k === 'removeEventListener') {
            return (/** @type {string} */ type, /** @type {any} */ fn, /** @type {any} */ o) => {
              let f = fn;
              if (type === 'message') {
                if (k === 'addEventListener') {
                  f = (/** @type {any} */ e) => { if (!compareActive()) fn(e); };
                  wrapped.set(fn, f);
                } else { f = wrapped.get(fn) || fn; wrapped.delete(fn); }
              }
              return t[k](type, f, o);
            };
          }
          const v = t[k];
          return typeof v === 'function' && !/^[A-Z]/.test(String(k)) ? v.bind(t) : v;
        },
      });
      const panelButtons = () => Array.from(elOf('panel').querySelectorAll('button') || []);
      /**
       * The seek-bar thumbnail as the probe reads it (`#thumb` holding a canvas, media/player.js): the unified page's
       * one canvas.seek-thumb in #seekRow (media/player-ui.js), wrapped.
       */
      const thumbView = () => {
        const c = typeof doc.querySelector === 'function' ? doc.querySelector('canvas.seek-thumb') : null;
        if (!c) return null;
        return {
          id: 'thumb', get hidden() { return !!c.hidden; },
          querySelector: () => c, getBoundingClientRect: () => c.getBoundingClientRect(),
        };
      };
      const probeDoc = new Proxy(doc, {
        get: (t, k) => {
          if (k === 'getElementById') return (/** @type {string} */ id) => t.getElementById(id) || (id === 'thumb' ? thumbView() : null);
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        },
      });
      try {
        return Probe.install({
          log, win: probeWin, doc: probeDoc,
          getPlayer: () => clockPlayer(),
          isLibavPlayer: (/** @type {any} */ p) => !!(p && p.queue),
          stage: elOf('stage'), canvas: liveCanvas, snapshotSource: realCanvas,
          overlay: elOf('overlay'), message: elOf('message'), hint: elOf('hint'),
          actionBtn: elOf('action'), dropHint: elOf('dropHint'), compareBackdrop: elOf('compareBackdrop'),
          ui: uiEls,
          controls: {
            view: safe(ux().controls, 'view', null), sheetOpen: safe(ux().controls, 'sheetOpen', false),
            show: safe(ux().controls, 'show', undefined), closeAll: safe(ux().controls, 'closeAll', undefined),
          },
          ctxMenu: {
            open: safe(ux().ctxMenu, 'open', undefined), close: safe(ux().ctxMenu, 'close', undefined),
            snapshot: safe(ux().ctxMenu, 'snapshot', null),
          },
          insp: {
            picture: () => { const t = tabNow(); return { mode: t.picMode, zoom: t.zoom, panX: t.panX, panY: t.panY }; },
            zoomedSize: () => null,
          },
          scopes: {
            mode: scopesHost.mode, analysis: scopesHost.analysis, perf: scopesHost.perf,
            columnLevels: typeof VS.columnLevels === 'function' ? VS.columnLevels : () => [],
            targets75: typeof VS.targets75 === 'function' ? VS.targets75 : () => [],
          },
          hdr: {
            debugPixels: H && typeof H.debugPixels === 'function' ? H.debugPixels : () => Promise.reject(new Error('no VpeHdr on this page')),
            probe: H && typeof H.probe === 'function' ? H.probe : () => Promise.reject(new Error('no VpeHdr on this page')),
          },
          // Read late: the controller's A-B marks, whatever object holds them now.
          ab: { presentationRange: () => safe(ux().ab, 'presentationRange', null)() },
          frameText: typeof T.frameText === 'function' ? T.frameText : (/** @type {number} */ f, /** @type {number} */ n) => `${f + 1} / ${n}`,
          step: stepBy,
          setRate: setRateTo,
          // Through the controller, so its frame, the seek bar and every decoder move (a decoder seeked alone is put
          // back by the controller's next drive). The frame holding t, as a decoder's seekTime picks it.
          seek: (/** @type {number} */ sec) => {
            act('seek', clockTimeFrame(sec));
            scheduleTick();
          },
          play: debugApi.play,
          pause: debugApi.pause,
          runTool: (/** @type {string} */ label) => {
            if (label === 'Details') { act('info'); return true; }
            if (label === 'Scopes') { act('scopes'); return true; }
            const b = panelButtons().find((x) => ((x.getAttribute && x.getAttribute('aria-label')) || x.textContent || '').trim().startsWith(label));
            if (b) b.click();
            return !!b;
          },
          getToolCount: () => (tabNow().tiles.length >= 2 ? 4 : 5),
          getState: () => {
            const pr = prefsNow() || {};
            const id = clockIdOf(tabNow());
            const p = clockPlayer();
            const exact = exactHost.of(p);
            return {
              playback: {
                decision: p?.cfg?.native ? 'native' : p?.vmode || null,
                restored: debugRestored.get(id) || null,
                exactSize: exact ? [exact.w, exact.h] : null,
                nativeDepth: p?.nativeColour?.depth || null,
              },
              prefs: pr, volume: Number(pr.volume) || 0, muted: !!pr.muted, loop: loopPref(pr), onEnd: pr.onEnd,
              rail: ux().rail && typeof ux().rail.snapshot === 'function' ? ux().rail.snapshot() : null,
              streamQ: streams.get(clockIdOf(tabNow())) || null, loopStats: { ...loopStats },
              loopBusy: tickPending() ? 'busy' : 'rest',
              picturePct: (() => {
                const cellCv = visibleCellCanvas();
                const base = cellCv && typeof cellCv.getBoundingClientRect === 'function' ? cellCv.getBoundingClientRect() : null;
                if (!getUi() || !base || !(base.width > 0 && base.height > 0) || typeof engine.pictureRect !== 'function') return null;
                const t = tabNow();
                const cid = clockIdOf(t);
                const c = cid ? engine.getClip(cid) : null;
                const natW = (c && c.width) || 0;
                if (!(natW > 0)) return null;
                const r = engine.pictureRect(cid, base.width, base.height, t.picMode, t.zoom, t.panX, t.panY);
                const dpr = (win && Number(win.devicePixelRatio) > 0) ? Number(win.devicePixelRatio) : 1;
                return r && r.w > 0 ? Math.round((r.w * dpr / natW) * 100) : null;
              })(),
              seekDragging: !!(getUi() && typeof /** @type {any} */ (getUi()).dragState === 'function' && /** @type {any} */ (getUi()).dragState().seek),
              volumeDragging: !!(getUi() && typeof /** @type {any} */ (getUi()).dragState === 'function' && /** @type {any} */ (getUi()).dragState().volume),
            };
          },
        });
      } catch (err) {
        log(`debug probe could not start: ${err && /** @type {any} */ (err).message || err}`);
        return null;
      }
    }

    /**
     * media/compare-metrics.js's runner over this page's two tiles (createDebugMetrics), its pictures read back by a
     * VpeCompareMetrics.install over the compositor's GL helpers; null when the page lacks either module.
     */
    function makeDebugMetrics() {
      const M = W('VpeCompareMetrics');
      const C = W('VpeCompareCompositor');
      if (!M || typeof M.createDebugMetrics !== 'function') return null;
      let readback = /** @type {any} */ (null);
      const pairMetrics = (/** @type {any} */ pa, /** @type {any} */ pb, /** @type {any} */ o) => {
        if (!readback) {
          if (!C || typeof M.install !== 'function') return Promise.reject(new Error('no WebGL helpers for the metrics'));
          readback = M.install({ glProgram: C.glProgram, glTexture: C.glTexture, log });
        }
        return readback.pairMetrics(pa, pb, o);
      };
      try {
        const dm = M.createDebugMetrics({
          pairMetrics, log: (/** @type {string} */ s) => log(s),
          pair: metricsPair,
          paused: () => !!getUi() && !S.getTab(getUi().getState()).playing,
          settled: tilesSettled,
          outOfRange: () => !!getUi() && S.getTab(getUi().getState()).tiles.some((/** @type {string} */ id) => targetOf(S.getTab(getUi().getState()), id) === null),
          offsetKey: () => (getUi() ? JSON.stringify(S.getTab(getUi().getState()).tiles.map((/** @type {string} */ id) => (S.getOffset ? S.getOffset(S.getTab(getUi().getState()), id) : null))) : ''),
          frameOf: (/** @type {any} */ p) => (p && typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : 0),
          seekFrame: (/** @type {number} */ f) => { if (getUi()) getUi().dispatch('seek', f); },
          maxFrame: () => (getUi() ? S.getTab(getUi().getState()).maxFrame : 0),
          pause: () => { if (getUi() && S.getTab(getUi().getState()).playing) getUi().dispatch('playPause'); },
          setTimer: (/** @type {() => void} */ fn, /** @type {number} */ ms) => (win && typeof win.setTimeout === 'function' ? win.setTimeout(fn, ms) : setTimeout(fn, ms)),
          clearTimer: (/** @type {any} */ h) => (win && typeof win.clearTimeout === 'function' ? win.clearTimeout(h) : clearTimeout(h)),
        });
        const stop = dm.dispose;
        // The read-back canvas's WebGL context goes with the page, not at garbage collection.
        dm.dispose = () => { stop(); if (readback) readback.resetReadback(); readback = null; };
        return dm;
      } catch (err) {
        log(`compare metrics could not start: ${err && /** @type {any} */ (err).message || err}`);
        return null;
      }
    }

    /**
     * media/compare-debug.js (VpeCompareDebug) over the unified page, as media/compare.js installs it. It reads the
     * tile count once (N), so it is installed again when the count changes; an older install keeps its listener but
     * no longer matches the page (its `cfg.page` is a value no message carries), as does every install while the tab
     * shows one video.
     */
    let started = false;
    function installCompareDebug() {
      if (!started) return;
      const CD = W('VpeCompareDebug');
      if (!CD || typeof CD.install !== 'function' || !cfg.debug || isDisposed()) return;
      const n = tabNow().tiles.length;
      if (n < 2 || n === compareDebugTiles) return;
      compareDebugTiles = n;
      const gen = ++compareDebugGen;
      const off = {};
      const Grid = W('CompareGrid');
      const t = () => tabNow();
      /** Display index of the clip, -1 when it is not shown. @param {any} id */
      const indexOf = (id) => t().tiles.indexOf(id);
      let sel = 0;
      const scanner = debugMetrics ? debugMetrics.scanner
        : { start: () => log('scan: no metrics on this page'), running: false, found: null, thresh: 40 };
      const st = {
        get mode() { return t().layout; }, get dock() { return t().dock; }, get heroRatio() { return t().heroRatio; },
        get clock() { return Math.max(0, indexOf(clockIdOf(t()))); }, get sound() { return indexOf(t().soundId); },
        get muted() { return !!(prefsNow() || {}).muted; }, get split() { return t().split; },
        // Each shown tile's place in the order the videos joined (media/compare.js kept its tiles in that order and
        // reordered a separate list): Swap or a move shows as order[0] !== 0 (the report's `swap`).
        get order() { return loadOrder(t().tiles); },
        get offsets() { return t().tiles.map((/** @type {string} */ id) => (S.getOffset ? S.getOffset(t(), id) : { v: 0, unit: 'frames' })); },
        get pic() { return { mode: t().picMode, zoom: t().zoom, cx: 0.5, cy: 0.5 }; },
        get rate() { return ratePrefs(); }, get loop() { return loopPref(prefsNow()); },
        get sel() { return sel; }, set sel(v) { sel = Number(v) || 0; },
        // The scan's PSNR threshold (the debug 'scan' action sets it, then starts the scan).
        get thresh() { return scanner.thresh; }, set thresh(v) { if (Number(v) > 0) scanner.thresh = Number(v); },
      };
      const cellsEl = elOf('cells');
      const picRectFor = (/** @type {string | undefined} */ cid, /** @type {{ x: number, y: number, w: number, h: number }} */ box) => {
        if (!cid || typeof engine.pictureRect !== 'function') return { ...box };
        const tab = t();
        const r = engine.pictureRect(cid, box.w, box.h, tab.picMode, tab.zoom, tab.panX, tab.panY);
        return r && r.w > 0 ? { x: box.x + r.x, y: box.y + r.y, w: r.w, h: r.h } : { ...box };
      };
      // The cells as shown (layout order; Split Wipe's halves as one), the same grouping as the debug `ui` answer.
      const groups = () => (typeof CD.cellGroups === 'function' ? CD.cellGroups(cellsEl.children)
        : Array.from(cellsEl.children || []).map((/** @type {any} */ d) => [d]));
      const cells = () => {
        const o = cellsEl.getBoundingClientRect();
        const tab = t();
        if (tab.layout === 'split' && tab.tiles.length === 2) {
          const first = (groups()[0] || [])[0];
          const r = first ? first.getBoundingClientRect() : o;
          const clampPic = (/** @type {any} */ box, /** @type {any} */ full) => {
            const x0 = Math.max(box.x, full.x), y0 = Math.max(box.y, full.y);
            const x1 = Math.min(box.x + box.w, full.x + full.w), y1 = Math.min(box.y + box.h, full.y + full.h);
            return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
          };
          const box = { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
          const full = picRectFor(tab.tiles[0], box);
          return [/** @type {any} */ ({ ...box, tiles: [0, 1], full, pic: clampPic(box, full) })];
        }
        return groups().map(([/** @type {any} */ d]) => {
          const r = d.getBoundingClientRect();
          const box = { x: r.left - o.left, y: r.top - o.top, w: r.width, h: r.height };
          const add = !!(d.classList && d.classList.contains('add'));
          const i = add ? -1 : tab.tiles.indexOf(d.dataset && d.dataset.clip);
          const full = add || i < 0 ? { ...box } : picRectFor(tab.tiles[i], box);
          const x0 = Math.max(box.x, full.x), y0 = Math.max(box.y, full.y);
          const x1 = Math.min(box.x + box.w, full.x + full.w), y1 = Math.min(box.y + box.h, full.y + full.h);
          const pic = { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
          return /** @type {any} */ ({ ...box, ...(add ? { add: true } : { tiles: [i] }), full, pic });
        });
      };
      try {
        CD.install({
          cfg: { debug: true, get page() { return gen === compareDebugGen && compareActive() ? cfg.page : off; } },
          log, N: n, maxTiles: () => t().maxVideos,
          Grid: Grid && typeof Grid.gridFor === 'function' ? Grid : { gridFor: () => ({ cols: n, rows: 1 }) },
          st, canvas: liveCanvas, stage: elOf('stage'), cellsEl, ui: uiEls,
          controls: {
            show: safe(ux().controls, 'show', undefined), closeAll: safe(ux().controls, 'closeAll', undefined),
            view: safe(ux().controls, 'view', null),
          },
          scanner,
          $: (/** @type {string} */ id) => doc.getElementById(id),
          getState: () => ({
            tiles: debugApi.tiles, clock: clockPlayer(), cells: cells(), hover: null, syncMode: !!t().syncMode,
            statsIds: new Set(t().statsOpen.map(indexOf)),
          }),
          contextCount: () => {
            const tr = createPlayer && /** @type {any} */ (createPlayer).tileRenderers;
            return tr ? tr.sharedContexts : 0;
          },
          // The pointer over a tile, as the hover tracker (media/player-ui-tiles.js) hears it: a pointermove at the
          // tile's centre (Split Wipe: the middle of its side of the divider); null: the pointer leaves the tiles.
          setHover: (/** @type {number | null} */ i) => {
            const Ev = win && (win.PointerEvent || win.MouseEvent);
            if (!Ev) return;
            if (i === null || i === undefined) { cellsEl.dispatchEvent(new Ev('pointerleave', { bubbles: false })); return; }
            const tab = t();
            const id = tileId(i);
            const split = tab.layout === 'split' && tab.tiles.length === 2;
            const el = Array.from(cellsEl.children || []).find((/** @type {any} */ d) => (split
              ? d.classList && d.classList.contains('split') : d.dataset && d.dataset.clip === id));
            if (!el) return;
            const r = el.getBoundingClientRect();
            const s = Math.max(0, Math.min(1, Number(tab.split) || 0.5));
            const fx = !split ? 0.5 : tab.tiles.indexOf(id) === 0 ? s / 2 : s + (1 - s) / 2;
            el.dispatchEvent(new Ev('pointermove', {
              bubbles: true, cancelable: true, clientX: r.left + r.width * fx, clientY: r.top + r.height / 2, pointerId: 1, isPrimary: true,
            }));
          },
          frameOf: (/** @type {any} */ p) => (p && typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : 0),
          fpsOf: (/** @type {any} */ p) => Number(p && p.fps) || t().fps,
          synced: () => t().tiles.every((/** @type {string} */ id) => {
            const p = players.get(id);
            const want = targetOf(t(), id);
            return !p || want === null || want === undefined || typeof p.currentFrame !== 'function' || Number(p.currentFrame()) === want;
          }),
          // The report's `stage`: the whole picture area in device pixels, as media/compare.js tileSize() (the
          // scenarios fit each tile's picture into its share of it).
          tileSize: () => {
            const r = elOf('stage').getBoundingClientRect();
            const dpr = (win && Number(win.devicePixelRatio) > 0) ? Number(win.devicePixelRatio) : 1;
            return { w: Math.floor(r.width * dpr), h: Math.floor(r.height * dpr) };
          },
          frameFactor: () => {
            const tab = t();
            const c = cells().find((x) => !x.add);
            if (!c || !tab.tiles[0] || typeof engine.pictureRect !== 'function') return 1;
            const fit = engine.pictureRect(tab.tiles[0], c.w, c.h, 'fit', 1, 0, 0);
            if (!fit || !(fit.w > 0 && fit.h > 0)) return 1;
            return Math.max(1, c.full.w / fit.w, c.full.h / fit.h);
          },
          picState: () => {
            const tab = t();
            const c = cells().find((x) => !x.add);
            const cid = tab.tiles[0];
            const clip = cid ? engine.getClip(cid) : null;
            if (!c || !clip || !(clip.width > 0)) return { pct: null };
            const dpr = (win && Number(win.devicePixelRatio) > 0) ? Number(win.devicePixelRatio) : 1;
            return { pct: Math.round((c.full.w * dpr / clip.width) * 100) };
          },
          setMode: compareApi.setMode, setDock: compareApi.setDock, setHeroRatio: compareApi.setHeroRatio,
          setSyncMode: compareApi.setSyncMode, setOffset: compareApi.setOffset, setClock: compareApi.setClock,
          removeTile: compareApi.removeTile, setSound: compareApi.setSound,
          step: stepBy, play: debugApi.play, pause: debugApi.pause, seekClock: debugApi.seekClock, setRate: setRateTo,
          setSplit: compareApi.setSplit, tileOr0, leave: compareApi.leave,
        });
      } catch (err) { log(`compare debug could not start: ${err && /** @type {any} */ (err).message || err}`); }
    }


    let debugProbe = /** @type {{ dispose: () => void, wake: () => void } | null} */ (null);
    function start() {
      if (win) {
        win.vpe = debugApi;
        win.vpeCompare = compareApi;
      }
      if (!cfg.debug) return;
      debugMetrics = makeDebugMetrics();
      debugProbe = installDebugProbe();
      started = true;
      installCompareDebug();
    }

    function dispose() {
      compareDebugGen++;
      debugProbe?.dispose();
      debugMetrics?.dispose();
    }

    return { start, dispose, syncLumaCapture, installCompareDebug,
      wake: () => debugProbe?.wake(), check: () => debugMetrics?.check() };
  }

  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else root.VpePlayerProbe = { create };
})(/** @type {any} */ (globalThis));
