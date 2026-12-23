// @ts-check
'use strict';

(function () {
  // checkJs: start
  const BACKWARD_CLOCK_TOLERANCE_SEC = 0.01; // float and audio-clock re-anchor jitter
  const BACKWARD_BEHIND_TOLERANCE_SEC = 0.3; // engine.js waitPic re-anchors the clock back up to 250 ms when behind
  const FORWARD_CLOCK_TOLERANCE_SEC = 0.5; // VSync-to-callback jitter and decode catch-up on busy hidden-desktop runners

  const DEBUG_PROBES = new Set([
    'state', 'thumb', 'pixels', 'scopesDump', 'dom', 'gotoText', 'track',
    'click', 'a11y', 'scrub', 'hdrcaps', 'hdrpixels', 'telemetry', 'trace', 'capture', 'thumbPass', 'previewDecoder',
  ]);

  /**
   * @typedef {{
   *   active: boolean,
   *   samples: number,
   *   segments: number,
   *   activeMs: number,
   *   maxRafGapMs: number,
   *   framesAdvanced: number,
   *   frameGaps: number,
   *   droppedFrames: number,
   *   maxFrameGap: number,
   *   backwardFrames: number,
   *   backwardClockJumps: number,
   *   maxBackwardSec: number,
   *   unexpectedClockJumps: number,
   *   maxClockJumpSec: number,
   *   pageErrors: string[],
   * }} ContinuityTelemetry
   */

  /**
   * @typedef {{
   *   prefs: any,
   *   volume: number,
   *   muted: boolean,
   *   loop: boolean,
   *   onEnd?: string,
   *   rail?: any,
   *   streamQ: any,
   *   playback?: {decision: string | null, restored: any, exactSize: number[] | null, nativeDepth?: number | null},
   *   loopStats: { frames: number, rests: number },
   *   loopBusy: string,
   *   picturePct: number | null,
   *   seekDragging: boolean,
   * }} PlayerUiSnapshot
   */

  /**
   * @typedef {{
   *   log: (...args: any[]) => void,
   *   getPlayer: () => any,
   *   isLibavPlayer?: (player: any) => boolean,
   *   stage: any,
   *   canvas: any,
   *   overlay: any,
   *   message: any,
   *   hint: any,
   *   actionBtn: any,
   *   dropHint: any,
   *   compareBackdrop: any,
   *   ui: Record<string, any>,
   *   controls: {
   *     view: () => string | null,
   *     sheetOpen: () => boolean,
   *     show: (view: string) => void,
   *     closeAll: () => void,
   *   },
   *   ctxMenu: {
   *     open: (x: number, y: number) => void,
   *     close: () => void,
   *     snapshot: () => any,
   *   },
   *   insp: {
   *     picture: () => any,
   *     zoomedSize: () => any,
   *   },
   *   scopes: {
   *     mode: () => string | null,
   *     analysis: () => any,
   *     perf: () => any,
   *     columnLevels: (plane: any, col: number, scale: number) => any,
   *     targets75: (matrix: any) => Array<{ name: string, x: number, y: number }>,
   *   },
   *   hdr: {
   *     debugPixels: (player: any, pts: Array<[number, number]>) => Promise<any>,
   *     probe: () => Promise<any>,
   *   },
   *   ab: {
   *     presentationRange: () => any,
   *   },
   *   frameText: (frame: number, totalFrames: number) => string,
   *   step: (delta: number) => void,
   *   setRate: (rate: number) => void,
   *   runTool: (label: string) => boolean,
   *   getToolCount: () => number,
   *   getState: () => PlayerUiSnapshot,
   *   snapshotSource?: () => any,
   *   seek?: (t: number) => void,
   *   play?: () => void,
   *   pause?: () => void,
   *   win?: any,
   *   doc?: any,
   *   perf?: { now: () => number },
   *   raf?: (cb: (now: number) => void) => any,
   *   caf?: (id: any) => void,
   *   setIntervalFn?: (cb: () => void, ms: number) => any,
   *   clearIntervalFn?: (id: any) => void,
   *   setTimeoutFn?: (cb: () => void, ms: number) => any,
   *   clearTimeoutFn?: (id: any) => void,
   * }} DebugProbeDeps
   */

  /**
   * Test hook (debug only).
   * @param {any} win
   * @param {any} doc
   * @param {Set<() => void>} [activeCleanups]
   */
  async function wcProbe(win, doc, activeCleanups) {
    const C = {
      h264: ['avc1.640033', 3840, 2160], hevc8: ['hvc1.1.6.L153.B0', 3840, 2160], hevc10: ['hvc1.2.4.L153.B0', 3840, 2160],
      vp8: ['vp8', 1920, 1080], vp9: ['vp09.00.51.08', 3840, 2160], vp9_10: ['vp09.02.51.10', 3840, 2160],
      av1: ['av01.0.12M.08', 3840, 2160], av1_10: ['av01.0.12M.10', 3840, 2160],
    };
    const A = { aac: 'mp4a.40.2', opus: 'opus', mp3: 'mp3', flac: 'flac', vorbis: 'vorbis', pcm: 'pcm-s16' };
    async function run() {
      const VD = /** @type {any} */ (globalThis).VideoDecoder;
      const AD = /** @type {any} */ (globalThis).AudioDecoder;
      /** @type {Record<string, any>} */
      const out = { VideoDecoder: typeof VD, AudioDecoder: typeof AD };
      for (const [k, [codec, w, h]] of Object.entries(C)) {
        let s = '';
        for (const hw of ['prefer-hardware', 'no-preference', 'prefer-software']) {
          try { s += (await VD.isConfigSupported({ codec, codedWidth: w, codedHeight: h, hardwareAcceleration: hw })).supported ? 'Y' : '-'; } catch { s += 'E'; }
        }
        out[k] = s;
      }
      out.audio = {};
      for (const [k, codec] of Object.entries(A)) {
        let s = '';
        for (const desc of [null, new Uint8Array(64)]) {
          /** @type {Record<string, any>} */
          const c = { codec, sampleRate: 48000, numberOfChannels: 2 };
          if (desc) c.description = desc;
          try { s += (await AD.isConfigSupported(c)).supported ? 'Y' : '-'; } catch { s += 'E'; }
        }
        out.audio[k] = s;
      }
      return out;
    }
    const src = `const C=${JSON.stringify(C)};const A=${JSON.stringify(A)};${run.toString()}`;
    const page = await run();
    /** @type {any} */
    let worker = null;
    /** @type {string | null} */
    let url = null;
    const UrlApi = (win && win.URL) || URL;
    const WorkerCtor = (win && win.Worker) || Worker;
    const BlobCtor = (win && win.Blob) || Blob;
    try {
      url = UrlApi.createObjectURL(new BlobCtor([`${src};run().then((r)=>postMessage(r),(e)=>postMessage(String(e)));`], { type: 'text/javascript' }));
      worker = await new Promise((res) => {
        const w = new WorkerCtor(url);
        let settled = false;
        /** @param {any} val */
        const finish = (val) => {
          if (settled) return;
          settled = true;
          if (activeCleanups) activeCleanups.delete(cancel);
          try { w.terminate(); } catch {}
          if (url) { try { UrlApi.revokeObjectURL(url); } catch {} url = null; }
          res(val);
        };
        const cancel = () => finish('cancelled');
        if (activeCleanups) activeCleanups.add(cancel);
        w.onmessage = (/** @type {any} */ e) => finish(e.data);
        w.onerror = (/** @type {any} */ e) => finish(`worker error ${e && e.message || e}`);
      });
    } catch (e) {
      if (url) { try { UrlApi.revokeObjectURL(url); } catch {} url = null; }
      worker = `no worker: ${e}`;
    }
    const T = {
      h264: 'video/mp4; codecs="avc1.640028"', hevc: 'video/mp4; codecs="hvc1.1.6.L120.90"', av1: 'video/mp4; codecs="av01.0.08M.08"',
      vp8: 'video/webm; codecs="vp8"', vp9: 'video/webm; codecs="vp9"', aac: 'audio/mp4; codecs="mp4a.40.2"', opus: 'audio/webm; codecs="opus"',
      mp3: 'audio/mpeg', flac: 'audio/flac', vorbis: 'audio/ogg; codecs="vorbis"',
    };
    /** @type {Record<string, string>} */
    const media = {};
    const el = doc.createElement('video');
    const MS = /** @type {any} */ (win).MediaSource;
    for (const [k, t] of Object.entries(T)) {
      media[k] = `${el.canPlayType(t) || '-'}/${typeof MS !== 'undefined' && MS.isTypeSupported(t) ? 'mse' : '-'}`;
    }
    const nav = win.navigator || globalThis.navigator;
    return { ua: nav ? nav.userAgent : '', isolated: win.crossOriginIsolated, sab: typeof SharedArrayBuffer, page, worker, media };
  }

  /**
   * @param {DebugProbeDeps} deps
   */
  function install(deps) {
    const win = deps.win || (typeof window !== 'undefined' ? window : globalThis);
    const doc = deps.doc || (typeof document !== 'undefined' ? document : null);
    const perf = deps.perf || (typeof performance !== 'undefined' ? performance : { now: () => Date.now() });
    const raf = deps.raf || (typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : (/** @type {(now: number) => void} */ cb) => setTimeout(() => cb(perf.now()), 16));
    const caf = deps.caf || (typeof win.cancelAnimationFrame === 'function' ? win.cancelAnimationFrame.bind(win) : (/** @type {any} */ id) => clearTimeout(id));
    const setIntervalFn = deps.setIntervalFn || setInterval;
    const clearIntervalFn = deps.clearIntervalFn || clearInterval;
    const setTimeoutFn = deps.setTimeoutFn || setTimeout;
    const clearTimeoutFn = deps.clearTimeoutFn || clearTimeout;
    const isLibav = deps.isLibavPlayer || ((/** @type {any} */ p) => !!(p && p.queue));
    const {
      log, getPlayer, stage, canvas, overlay, message, hint, actionBtn, dropHint,
      compareBackdrop, ui, controls, ctxMenu, insp, scopes, hdr, ab,
      frameText, step, setRate, runTool, getToolCount, getState,
    } = deps;
    // canvas may be a Proxy (unified page), and Chromium's drawImage takes only a real image source.
    const snapshotSource = () => (deps.snapshotSource && deps.snapshotSource()) || canvas;

    let disposed = false;
    /** @type {any} */
    let rafId = null;
    const pendingTimers = new Set();
    /** @type {Set<() => void>} */
    const activeProbeCleanups = new Set();

    const state = {
      samples: 0,
      segments: 0,
      activeMs: 0,
      maxRafGapMs: 0,
      framesAdvanced: 0,
      frameGaps: 0,
      droppedFrames: 0,
      maxFrameGap: 0,
      backwardFrames: 0,
      backwardClockJumps: 0,
      maxBackwardSec: 0,
      unexpectedClockJumps: 0,
      maxClockJumpSec: 0,
      pageErrors: /** @type {string[]} */ ([]),
    };

    /** @type {{ player: any, gen: any, at: number, t: number, frame: number, shownCount: number, reanchorCount: number } | null} */
    let prev = null;
    /** @type {any} */
    let trackedPlayer = null;
    /** @type {any} */
    let trackedGen = undefined;
    let awaitingGenFrame = false;
    let genBaseShownCount = -1;

    function resetTelemetry() {
      state.samples = 0;
      state.segments = 0;
      state.activeMs = 0;
      state.maxRafGapMs = 0;
      state.framesAdvanced = 0;
      state.frameGaps = 0;
      state.droppedFrames = 0;
      state.maxFrameGap = 0;
      state.backwardFrames = 0;
      state.backwardClockJumps = 0;
      state.maxBackwardSec = 0;
      state.unexpectedClockJumps = 0;
      state.maxClockJumpSec = 0;
      state.pageErrors.length = 0;
      prev = null;
    }

    /** @returns {ContinuityTelemetry} */
    function snapshotTelemetry() {
      return {
        active: rafId !== null,
        samples: state.samples,
        segments: state.segments,
        activeMs: Math.round(state.activeMs * 100) / 100,
        maxRafGapMs: Math.round(state.maxRafGapMs * 100) / 100,
        framesAdvanced: state.framesAdvanced,
        frameGaps: state.frameGaps,
        droppedFrames: state.droppedFrames,
        maxFrameGap: state.maxFrameGap,
        backwardFrames: state.backwardFrames,
        backwardClockJumps: state.backwardClockJumps,
        maxBackwardSec: Math.round(state.maxBackwardSec * 1e6) / 1e6,
        unexpectedClockJumps: state.unexpectedClockJumps,
        maxClockJumpSec: Math.round(state.maxClockJumpSec * 1e6) / 1e6,
        pageErrors: [...state.pageErrors],
      };
    }

    /** @param {any} p */
    function syncPausedBaseline(p) {
      if (!p || p.isPlaying()) return;
      const hasPic = !!(p.firstShown || (typeof p.shown === 'number' && p.shown >= 0) || (!('firstShown' in p) && !('shown' in p)));
      const seeking = p.seekTarget !== undefined && p.seekTarget !== null;
      if (!hasPic || seeking) return;
      const sc = typeof p.shownCount === 'number' ? p.shownCount : -1;
      if (p !== trackedPlayer) {
        trackedPlayer = p;
        trackedGen = p.gen;
        genBaseShownCount = sc;
        awaitingGenFrame = false;
      } else if (p.gen === trackedGen) {
        genBaseShownCount = sc;
      } else if (sc !== genBaseShownCount) {
        trackedGen = p.gen;
        genBaseShownCount = sc;
        awaitingGenFrame = false;
      }
    }

    /** @param {number} now */
    function sampleTick(now) {
      rafId = null;
      if (disposed) return;
      const p = getPlayer();
      if (!p || !p.isPlaying()) {
        prev = null;
        syncPausedBaseline(p);
        return;
      }
      rafId = raf(sampleTick);
      const hasPicture = !!(p.firstShown || (typeof p.shown === 'number' && p.shown >= 0) || (!('firstShown' in p) && !('shown' in p)));
      const seeking = p.seekTarget !== undefined && p.seekTarget !== null;
      const shownCount = typeof p.shownCount === 'number' ? p.shownCount : -1;
      const isEngine = isLibav(p);
      if (p !== trackedPlayer) {
        trackedPlayer = p;
        trackedGen = p.gen;
        awaitingGenFrame = false;
        genBaseShownCount = shownCount;
        prev = null;
      } else if (p.gen !== trackedGen) {
        trackedGen = p.gen;
        // Both LibavPlayer (shownT) and FramePlayer (shown) hold the pre-seek picture until shownCount advances.
        awaitingGenFrame = shownCount >= 0 && shownCount === genBaseShownCount;
        genBaseShownCount = shownCount;
        prev = null;
      }
      if (awaitingGenFrame && shownCount !== genBaseShownCount) awaitingGenFrame = false;
      genBaseShownCount = shownCount;
      if (!hasPicture || seeking || awaitingGenFrame) {
        prev = null;
        return;
      }
      const t = Number(p.currentTime());
      // For FramePlayer, sample the actually drawn frame (`shown`) rather than clock-derived `currentFrame()`.
      const frame = !isEngine && typeof p.shown === 'number' ? p.shown : Number(p.currentFrame());
      const reanchorCount = typeof p.reanchorCount === 'number' ? p.reanchorCount : 0;
      if (!Number.isFinite(t) || !Number.isFinite(frame) || frame < 0) return;
      state.samples++;
      if (!prev) {
        state.segments++;
        prev = { player: p, gen: p.gen, at: now, t, frame, shownCount, reanchorCount };
        return;
      }
      const dtMs = Math.max(0, now - prev.at);
      state.activeMs += dtMs;
      if (dtMs > state.maxRafGapMs) state.maxRafGapMs = dtMs;
      const df = frame - prev.frame;
      if (df < 0) {
        state.backwardFrames++;
      } else if (df > 0) {
        state.framesAdvanced += df;
        if (df > 1) {
          state.frameGaps++;
          state.droppedFrames += df - 1;
          if (df - 1 > state.maxFrameGap) state.maxFrameGap = df - 1;
        }
      }
      const dt = t - prev.t;
      const reanchored = reanchorCount !== prev.reanchorCount;
      const backTol = reanchored ? BACKWARD_BEHIND_TOLERANCE_SEC : BACKWARD_CLOCK_TOLERANCE_SEC;
      if (dt < -1e-6 && -dt > state.maxBackwardSec) state.maxBackwardSec = -dt;
      if (dt < -backTol) state.backwardClockJumps++;
      const rate = Number(p.rate) > 0 ? Number(p.rate) : 1;
      const expectedMax = (dtMs / 1000) * rate + FORWARD_CLOCK_TOLERANCE_SEC;
      if (dt > state.maxClockJumpSec) state.maxClockJumpSec = dt;
      if (dt > expectedMax) state.unexpectedClockJumps++;
      prev = { player: p, gen: p.gen, at: now, t, frame, shownCount, reanchorCount };
    }

    function wake() {
      if (disposed) return;
      const p = getPlayer();
      if (!p || !p.isPlaying()) {
        syncPausedBaseline(p);
        return;
      }
      if (rafId === null) rafId = raf(sampleTick);
    }

    /** @param {string} msg */
    function noteError(msg) {
      if (disposed) return;
      state.pageErrors.push(String(msg));
    }

    /** @param {any} e */
    function onError(e) {
      noteError(`error: ${e && e.message || e} ${e && e.filename ? `${e.filename}:${e.lineno || 0}` : ''}`.trim());
    }

    /** @param {any} e */
    function onRejection(e) {
      const r = e && e.reason;
      noteError(`unhandled rejection: ${r && r.stack || r}`);
    }

    let domPressed = false;
    const ctl = (/** @type {string} */ id) => { const e = ui[id]; return e && !e.standIn ? e : null; };
    const byId = (/** @type {string} */ id) => (doc && doc.getElementById ? doc.getElementById(id) : null) || ctl(id);
    const isSlider = () => { const e = ctl('seek'); return !!e && typeof e.getAttribute === 'function' && e.getAttribute('role') === 'slider'; };
    const seekValue = () => valueOf(ctl('seek'), 'value') || 0;
    const loadingRings = () => (doc && doc.querySelectorAll ? doc.querySelectorAll('[data-tile-loading], [data-lifecycle="loading"]').length : 0);
    const seekPulse = () => { const e = ctl('seek'); return !!e && typeof e.hasAttribute === 'function' && e.hasAttribute('data-seek-loading'); };
    const seekMax = () => valueOf(ctl('seek'), 'max') || 0;
    let scrubbing = false;
    const rect = (/** @type {any} */ e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; };
    const text = (/** @type {any} */ e) => (e ? (e.textContent || '').replace(/\s+/g, ' ').trim() : '');
    const REQUIRED = ['seek', 'play', 'prev', 'next', 'time', 'cog', 'live'];
    const missingControls = () => [...(!stage || stage.standIn ? ['stage'] : []), ...REQUIRED.filter((id) => !ctl(id))];
    const getComputedStyleFn = (/** @type {any} */ el) => (!el || typeof el.nodeType !== 'number' ? { display: 'none', visibility: 'hidden', outlineStyle: '', outlineWidth: '' }
      : typeof win.getComputedStyle === 'function' ? win.getComputedStyle(el) : typeof getComputedStyle === 'function' ? getComputedStyle(el) : { display: '', visibility: '', outlineStyle: '', outlineWidth: '' });
    const valueOf = (/** @type {any} */ e, /** @type {string} */ k) => Number(e && (e[k] !== undefined ? e[k] : e.getAttribute && e.getAttribute(`aria-value${k === 'value' ? 'now' : k}`)));
    const toastText = (/** @type {any} */ e) => text(e && (e.querySelector && e.querySelector(':scope > span')) || e);
    function panelOf() {
      const pn = ctl('panel');
      if (!pn || pn.hidden) return null;
      const slider = pn.querySelector('[role=slider]');
      return {
        view: controls.view() || pn.getAttribute('aria-label'), popover: pn.hasAttribute('data-popover-content'), rect: rect(pn),
        label: pn.getAttribute('aria-label'), text: text(pn),
        rows: Array.from(pn.querySelectorAll('button')).map((/** @type {any} */ b) => ({ label: b.getAttribute('aria-label') || text(b), disabled: b.disabled, pressed: b.getAttribute('aria-pressed'), checked: b.getAttribute('aria-checked'), state: b.getAttribute('data-state') })),
        sliderRect: slider ? rect(slider) : null,
        slider: slider ? [slider.getAttribute('aria-valuemin'), slider.getAttribute('aria-valuemax')] : null,
      };
    }
    function mediaInfo() {
      const sec = doc && doc.querySelector ? doc.querySelector('section[data-media-info]') : null;
      const body = sec && sec.querySelector('[data-media-info-body]');
      if (!body) return null;
      return { text: text(body), facts: Array.from(body.querySelectorAll('dt')).map((/** @type {any} */ dt) => [text(dt), text(dt.nextElementSibling)]) };
    }

    /**
     * Test hook for test/vscode/lib.js: reads state and dispatches user-like DOM events; changes nothing else.
     * @param {any} m
     */
    function debugProbe(m) {
      try {
        const player = getPlayer();
        switch (m.action) {
        case 'telemetry': {
          const snap = snapshotTelemetry();
          if (m.reset) resetTelemetry();
          log(`telemetry ${JSON.stringify({ id: m.id, ...snap })}`);
          break;
        }
        case 'state': {
          const p = player;
          const uiState = getState();
          const sp = doc && doc.querySelector ? doc.querySelector('.subs-pic') : null;
          const vw = (() => {
            const r = canvas.getBoundingClientRect();
            const k = Math.min(r.width / canvas.width, r.height / canvas.height);
            return [r.left + (r.width - canvas.width * k) / 2, r.top + (r.height - canvas.height * k) / 2, canvas.width * k, canvas.height * k];
          })();
          const noticeEl = byId('notice');
          const noticeTextEl = byId('noticeText');
          const messageEl = byId('message') || message;
          const hintEl = byId('hint') || hint;
          const actionEl = byId('action') || actionBtn;
          const pxgridEl = byId('pxgrid');
          const pxreadEl = byId('pxread');
          const gotoEl = byId('goto');
          const statsEl = byId('stats');
          const subsEl = byId('subs');
          const seek = ctl('seek');
          const toast = ctl('toast');
          const tip = ctl('tip');
          const rate = ctl('rate');
          const tracks = ctl('tracks');
          const cog = ctl('cog');
          const volume = ctl('volume');
          const chip = ctl('picBtn');
          const sheet = ctl('sheet');
          const panel = panelOf();
          /** @type {Record<string, any>} */
          const s = {
            id: m.id, missing: missingControls(),
            playback: uiState.playback || null,
            fullscreen: !!doc.body?.classList.contains('maxi'),
            toast: toast ? toastText(toast) : '', toastRect: toast ? rect(toast) : null,
            status: p && p.status ? ((p.status() || {}).text || '') : '',
            loading: loadingRings(), seekPulse: seekPulse(),
            notice: !noticeEl || noticeEl.hidden ? '' : (noticeTextEl ? noticeTextEl.textContent : ''),
            message: overlay.hidden ? '' : messageEl.textContent, hint: overlay.hidden ? '' : hintEl.textContent,
            action: overlay.hidden || actionEl.hidden ? '' : actionEl.textContent,
            seekDisabled: !!seek && (seek.disabled === true || seek.getAttribute('aria-disabled') === 'true'),
            frameText: p ? frameText(p.currentFrame(), p.n) : '', timeText: text(ctl('time')),
            panel, info: mediaInfo(),
            sheet: sheet ? text(sheet) : null,
            bar: {
              rate: rate ? text(rate) : null, rateReset: !!ctl('rateReset'), cc: tracks ? tracks.getAttribute('aria-label') : null, ccHidden: !tracks,
              settingsPressed: cog ? cog.getAttribute('aria-pressed') : null, rateExpanded: rate ? rate.getAttribute('aria-expanded') : null,
              ccExpanded: tracks ? tracks.getAttribute('aria-expanded') : null,
            },
            prefs: uiState.prefs, volume: uiState.volume, drag: { seek: uiState.seekDragging }, volumeRect: volume ? rect(volume) : null,
            canvas: [canvas.width, canvas.height], canvasHidden: canvas.hidden, canvasRect: rect(canvas), video: vw,
            stageClass: stage.className, stageRect: rect(stage),
            picture: { ...insp.picture(), pct: uiState.picturePct, chip: chip ? text(chip) : null, chipLabel: chip ? chip.getAttribute('aria-label') : null, need: insp.zoomedSize() },
            imageRendering: canvas.style.imageRendering,
            pxgrid: !!pxgridEl && !pxgridEl.hidden, pxread: pxgridEl && pxreadEl && !pxreadEl.hidden ? pxreadEl.innerText : (pxreadEl && !pxreadEl.hidden ? pxreadEl.innerText : ''),
            goto: !!gotoEl && !gotoEl.hidden, stats: statsEl && !statsEl.hidden ? statsEl.textContent : '',
            abRange: ab.presentationRange(), abMarks: { hidden: !ctl('abMarks') },
            subsText: subsEl && !subsEl.hidden ? Array.from(subsEl.querySelectorAll('.subs-cue')).map((cue) => cue.textContent).join('\n') : '', muted: !!uiState.muted,
            dpr: win.devicePixelRatio || globalThis.devicePixelRatio || 1, engine: !!(p && p.queue), loop: { ...uiState.loopStats, busy: uiState.loopBusy }, ctxMenu: ctxMenu.snapshot(), viewport: { w: doc && doc.documentElement ? doc.documentElement.clientWidth : 0, h: doc && doc.documentElement ? doc.documentElement.clientHeight : 0 }, playing: !!(p && p.isPlaying()),
            seekRect: seek ? rect(seek) : null, quality: uiState.streamQ, onEnd: uiState.onEnd, rail: uiState.rail || null,
            thumb: (() => { const b = byId('thumb'); const c = b && b.querySelector ? b.querySelector('canvas') : null; let sig = ''; if (c && c.width) { const u = c.toDataURL(); let x = 0; for (let i = 0; i < u.length; i += 7) x = (x * 31 + u.charCodeAt(i)) | 0; sig = `${u.length}:${x}`; } return { hidden: !b || b.hidden, w: c ? c.width : 0, sig, rect: b ? rect(b) : null }; })(),
            tip: { hidden: !tip, rect: tip ? rect(tip) : null, text: text(tip) },
            strip: p && p.thumbStrip ? p.thumbStrip() : null, engineHidden: !!(p && p.hidden), seekValue: valueOf(seek, 'value'), seekMax: valueOf(seek, 'max'),
            tracksMenu: (() => { const on = !!panel && /^(Subtitles|Audio track)$/.test(panel.label || ''); const pn = ctl('panel'); return { hidden: !on, items: on ? Array.from(pn.querySelectorAll('[role=radio]')).map((/** @type {any} */ x) => `${x.getAttribute('aria-checked') === 'true' ? '*' : ''}${text(x)}`) : [] }; })(),
            xray: (() => { const x = byId('xray'); const lg = byId('xrayLegend'); const tp = byId('xrayTip'); const ch = byId('xrayChapters'); return { shown: !!x && !x.hidden, legend: lg ? lg.textContent : '', tip: tp && !tp.hidden ? tp.textContent : '', ticks: ch ? ch.children.length : -1 }; })(),
            telemetry: snapshotTelemetry(),
          };
          if (p) {
            Object.assign(s, {
              vmode: p.vmode, amode: p.amode, fps: p.fps, n: p.n, duration: p.meta && p.meta.duration, shownCount: p.shownCount || p.shown || 0, dropped: p.dropped || 0, late: p.late || 0, eof: p.eof,
              loopWraps: p.loopWraps || 0,
              audioClock: p.ac ? {
                master: !!p.audioMaster?.(), state: p.ac.state, contextTime: p.ac.currentTime,
              } : null,
              audioMaster: p.audioMaster ? p.audioMaster() : null, ac: p.ac ? p.ac.state : null, sources: p.sources && p.sources.size !== undefined ? p.sources.size : null,
              t: p.currentTime(), frame: p.currentFrame(), label: p.meta && p.meta.label, firstShown: !!p.firstShown, gen: p.gen, playing: p.isPlaying(), rate: p.rate,
              hdr: p.gl ? p.gl.hdr : null, audioChunks: Array.isArray(p.audio) ? p.audio.length : null, audioChannels: Array.isArray(p.audio) && p.audio.length ? p.audio[0].buf.numberOfChannels : null,
              audioSeconds: Array.isArray(p.audio) ? p.audio.reduce((/** @type {number} */ x, /** @type {any} */ a) => x + a.dur, 0) : null,
              drift: p.audioMaster && p.audioMaster() && p.shownT !== null ? p.now() - p.shownT : null,
              tracks: p.tracks ? p.tracks() : null,
              lastSeekMs: p.lastSeekMs !== undefined ? Math.round(p.lastSeekMs) : null,
              sharp: p.sharpStats ? { ...p.sharpStats, pending: !!p.sharp } : null,
              quick: p.quickStats ? { ...p.quickStats } : null,
              play: p.playStats || null,
              seekPending: p.seekTarget !== null && p.seekTarget !== undefined,
              packets: p.packetCache ? { video: p.packetCache.spans(), sound: p.packetCache.soundSpans() } : null,
            });
            if (p.gl && p.gl.gl && p.gl.prog) { try { s.tf = p.gl.gl.getUniform(p.gl.prog, p.gl.uTf); } catch {} }
          }
          const cue = subsEl && !subsEl.hidden && subsEl.querySelector('.subs-cue');
          s.subsRect = cue ? rect(cue) : null;
          s.subpic = sp && !sp.hidden ? Array.from(sp.querySelectorAll('canvas.subs-bitmap')).map((/** @type {any} */ e) => {
            const b = e.getBoundingClientRect();
            const d = e.getContext('2d').getImageData(e.width >> 1, e.height >> 1, 1, 1).data;
            return { box: [b.left, b.top, b.width, b.height], size: [e.width, e.height], mid: [...d] };
          }) : [];
          log(`state ${JSON.stringify(s)}`);
          break;
        }
        case 'thumb': {
          // Area-averaged in two steps to match ffmpeg's scale flags=area.
          const w = m.w || 64, h = m.h || 36;
          const src = snapshotSource();
          if (!src || !src.width || !src.height) { log(`thumb ${JSON.stringify({ id: m.id, error: 'no picture' })}`); break; }
          const mid = doc.createElement('canvas'); mid.width = w * 4; mid.height = h * 4;
          const mc = mid.getContext('2d'); mc.imageSmoothingQuality = 'high'; mc.drawImage(src, 0, 0, mid.width, mid.height);
          const c = doc.createElement('canvas'); c.width = w; c.height = h;
          const cx = c.getContext('2d', { willReadFrequently: true }); cx.imageSmoothingQuality = 'high'; cx.drawImage(mid, 0, 0, w, h);
          const d = cx.getImageData(0, 0, w, h).data;
          let bin = '';
          for (let i = 0; i < w * h; i++) bin += String.fromCharCode(Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]));
          log(`thumb ${JSON.stringify({ id: m.id, frame: player ? player.currentFrame() : -1, w, h, y: btoa(bin) })}`);
          break;
        }
        case 'pixels': {
          const g = player && player.gl && player.gl.gl;
          if (!g) { log(`pixels ${JSON.stringify({ id: m.id, error: 'no WebGL canvas' })}`); break; }
          const H = g.drawingBufferHeight;
          const rgb = (m.pts || []).map((/** @type {[number, number]} */ [x, y]) => { const px = new Uint8Array(4); g.readPixels(x, H - 1 - y, 1, 1, g.RGBA, g.UNSIGNED_BYTE, px); return [px[0], px[1], px[2]]; });
          log(`pixels ${JSON.stringify({ id: m.id, rgb })}`);
          break;
        }
        case 'hdrpixels': hdr.debugPixels(player, m.pts || []).then((r) => log(`hdrpixels ${JSON.stringify({ id: m.id, ...r })}`), (e) => log(`hdrpixels ${JSON.stringify({ id: m.id, error: String(e) })}`)); break;
        case 'hdrcaps': hdr.probe().then((r) => log(`hdrcaps ${JSON.stringify({ id: m.id, ...r })}`), (e) => log(`hdrcaps ${JSON.stringify({ id: m.id, error: String(e) })}`)); break;
        case 'scopesDump': {
          const an = scopes.analysis();
          const scopesEl = byId('scopes');
          /** @type {Record<string, any>} */
          const out = { id: m.id, mode: scopes.mode() || 'off', hidden: scopesEl ? scopesEl.hidden : true, perf: scopes.perf() };
          if (an) {
            out.w = an.w; out.h = an.h; out.matrix = an.matrix;
            const cols = Array.from({ length: 8 }, (_, i) => Math.floor((i + 0.5) * an.w / 8));
            out.cols = cols;
            if (an.wave) { let n = 0; for (const v of an.wave) n += v; out.waveN = n; out.wave = cols.map((c) => scopes.columnLevels(an.wave, c, 0.5)); }
            if (an.parade) out.parade = [0, 1, 2].map((ch) => cols.map((c) => scopes.columnLevels(an.parade[ch], c, 0.5)));
            if (an.vec) {
              const near = (/** @type {number} */ x0, /** @type {number} */ y0, /** @type {number} */ rad) => { let n = 0; for (let y = Math.max(0, Math.floor(y0 - rad)); y <= Math.min(255, Math.ceil(y0 + rad)); y++) for (let x = Math.max(0, Math.floor(x0 - rad)); x <= Math.min(255, Math.ceil(x0 + rad)); x++) if (Math.hypot(x - x0, y - y0) <= rad) n += an.vec[y * 256 + x]; return n; };
              const total = an.w * an.h;
              out.vec = { targets: scopes.targets75(an.matrix).map((tg) => ({ name: tg.name, x: tg.x, y: tg.y, share: near(tg.x, tg.y, 6) / total })), centre: near(128, 128, 4) / total };
            }
          }
          log(`scopesDump ${JSON.stringify(out)}`);
          break;
        }
        case 'dom': {
          const target = m.target === 'document' ? doc : m.target ? byId(m.target) : doc.elementFromPoint(m.x, m.y);
          if (!target) { log(`dom ${JSON.stringify({ id: m.id, error: `no element at ${m.x},${m.y}` })}`); break; }
          if (m.ev === 'click' && target !== doc && !m.allowHidden) {
            const block = notActionable(/** @type {any} */ (target));
            if (block) { log(`dom ${JSON.stringify({ id: m.id, found: false, reason: block })}`); break; }
          }
          const init = { bubbles: true, cancelable: true, clientX: m.x, clientY: m.y, button: m.button || 0, ctrlKey: !!m.ctrl, shiftKey: !!m.shift, deltaY: m.deltaY || 0, buttons: m.buttons ?? (m.ev === 'pointerdown' || (domPressed && m.ev === 'pointermove') ? 1 : 0), pointerId: 1, isPrimary: true };
          if (m.ev === 'pointerdown' || m.ev === 'pointerup') domPressed = m.ev === 'pointerdown';
          const Ctor = /^wheel/.test(m.ev) ? WheelEvent : /^pointer/.test(m.ev) ? PointerEvent : MouseEvent;
          target.dispatchEvent(new Ctor(m.ev, init));
          break;
        }
        case 'scrub': {
          const frac = Math.max(0, Math.min(1, m.frac));
          const r = ui.seek.getBoundingClientRect();
          const at = { bubbles: true, cancelable: true, button: 0, pointerId: 1, isPrimary: true, clientX: r.left + frac * r.width, clientY: r.top + r.height / 2 };
          if (isSlider()) {
            ui.seek.dispatchEvent(new PointerEvent(scrubbing ? 'pointermove' : 'pointerdown', at));
            scrubbing = !m.end;
            if (m.end) {
              const upAt = { ...at, clientY: m.off ? r.top - 100 : at.clientY };
              ui.seek.dispatchEvent(new PointerEvent('pointerup', upAt));
              if (m.off) ui.seek.dispatchEvent(new PointerEvent('pointerleave', { ...upAt, bubbles: false }));
            }
            Promise.resolve().then(() => Promise.resolve().then(() => {
              if (!disposed) log(`scrub ${JSON.stringify({ id: m.id, value: seekValue() })}`);
            }));
          } else {
            ui.seek.value = String(Math.round(frac * seekMax()));
            ui.seek.dispatchEvent(new Event('input', { bubbles: true }));
            if (m.end) doc.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: at.clientX, clientY: m.off ? r.top - 100 : at.clientY }));
            log(`scrub ${JSON.stringify({ id: m.id, value: seekValue() })}`);
          }
          break;
        }
        case 'capture': {
          if (player) player.captureOff = !m.on;
          log(`capture ${JSON.stringify({ id: m.id, on: !!(player && !player.captureOff) })}`);
          break;
        }
        case 'thumbPass': {
          if (player) player.thumbPassOff = !m.on;
          log(`thumbPass ${JSON.stringify({ id: m.id, on: !!(player && !player.thumbPassOff) })}`);
          break;
        }
        case 'previewDecoder': {
          if (player) player.previewDecoderOff = !m.on;
          log(`previewDecoder ${JSON.stringify({ id: m.id, on: !!(player && !player.previewDecoderOff) })}`);
          break;
        }
        case 'gotoText': {
          doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', ctrlKey: true }));
          const input = doc.querySelector('#goto input');
          if (!input) { log(`gotoText ${JSON.stringify({ id: m.id, error: 'no go-to box' })}`); break; }
          input.value = m.text;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          break;
        }
        case 'track': {
          if (player && m.sub !== undefined && player.selectSub) Promise.resolve(player.selectSub(m.sub)).catch(() => {});
          if (player && m.audio !== undefined && player.selectAudio) Promise.resolve(player.selectAudio(m.audio)).catch(() => {});
          break;
        }
        case 'a11y': {
          if (m.focus) { const f = m.focus.startsWith('#') ? byId(m.focus.slice(1)) || doc.querySelector(m.focus) : doc.querySelector(m.focus); if (f) f.focus(); }
          const uiState = getState();
          const ATTRS = ['role', 'aria-label', 'aria-pressed', 'aria-expanded', 'aria-haspopup', 'aria-checked', 'aria-valuetext', 'aria-keyshortcuts', 'tabindex'];
          const attrs = (/** @type {any} */ e) => (e ? Object.fromEntries(ATTRS.filter((a) => e.hasAttribute(a)).map((a) => [a, e.getAttribute(a)])) : null);
          const a = doc.activeElement;
          const pn = ctl('panel');
          const sheet = ctl('sheet');
          const dialog = sheet && (sheet.matches('[role=dialog]') ? sheet : sheet.querySelector('[role=dialog]'));
          // Empty buttons are unused placeholders, not unnamed ones.
          const unnamed = Array.from(doc.querySelectorAll('button')).filter((/** @type {any} */ b) => (b.textContent || b.getAttribute('aria-label')) && !/[A-Za-z]/.test(b.getAttribute('aria-label') || b.textContent || '')).map((/** @type {any} */ b) => b.id || b.className || b.textContent);
          const cs = a && a !== doc.body ? getComputedStyleFn(a) : null;
          let fv = false; try { fv = !!a && a.matches(':focus-visible'); } catch {}
          const ids = ['play', 'prev', 'next', 'seek', 'mute', 'volume', 'time', 'tracks', 'rate', 'rateReset', 'cog', 'full', 'picBtn', 'stage'];
          const live = ctl('live');
          log(`a11y ${JSON.stringify({
            id: m.id, missing: missingControls(),
            controls: Object.fromEntries(ids.map((k) => [k, attrs(ctl(k))])),
            live: live ? { text: toastText(live.querySelector('[data-toast]')), role: live.getAttribute('role'), polite: live.getAttribute('aria-live') } : null,
            active: a ? (a.getAttribute('aria-label') || a.id || (a.textContent || '').trim().slice(0, 40) || a.tagName) : '',
            activeRole: a ? a.getAttribute('role') || a.tagName.toLowerCase() : '',
            focusVisible: fv, outline: cs ? `${cs.outlineStyle} ${cs.outlineWidth}` : '',
            panel: pn ? {
              hidden: false, view: controls.view(), role: pn.getAttribute('role'), label: pn.getAttribute('aria-label'),
              items: Array.from(pn.querySelectorAll('button')).map((/** @type {any} */ b) => ({ role: b.getAttribute('role'), label: b.getAttribute('aria-label') || text(b), checked: b.getAttribute('aria-checked') })),
              radios: Array.from(pn.querySelectorAll('[role=radio], [role=switch]')).map((/** @type {any} */ b) => ({ role: b.getAttribute('role'), checked: b.getAttribute('aria-checked') })),
            } : { hidden: true, view: controls.view() },
            sheet: { hidden: !sheet, dialog: dialog ? { label: dialog.getAttribute('aria-label'), modal: dialog.getAttribute('aria-modal'), groups: Array.from(dialog.querySelectorAll('[role=group], section[aria-label]')).map((/** @type {any} */ g) => g.getAttribute('aria-label')) } : null },
            unnamed, playing: player ? player.isPlaying() : null, muted: uiState.muted, loop: uiState.loop,
          })}`);
          break;
        }
        case 'trace': {
          const t0 = perf.now();
          /** @type {any[]} */
          const rows = [];
          let last = '';
          let prevAt = t0;
          let maxGap = 0;
          const sample = (again = true) => {
            const p = getPlayer();
            const now = perf.now();
            maxGap = Math.max(maxGap, now - prevAt);
            prevAt = now;
            const row = [seekValue(), (ui.time.textContent || '').replace(/\s+/g, ' ').trim(),
              loadingRings(), seekPulse(),
              p ? p.currentFrame() : -1, !!(p && p.seekTarget !== undefined && p.seekTarget !== null)];
            const key = JSON.stringify(row);
            if (key !== last) { last = key; rows.push([Math.round(now - t0), ...row]); }
            if (!again) return;
            if (now - t0 < (m.ms || 3000)) raf(() => sample());
            else log(`trace ${JSON.stringify({ id: m.id, maxGapMs: Math.round(maxGap), rows })}`);
          };
          sample(false);
          const fire = (/** @type {any} */ x) => {
            const r = ui.seek.getBoundingClientRect();
            const at = x.frac !== undefined ? { x: r.left + x.frac * r.width, y: r.top + r.height / 2, target: x.ev === 'pointerdown' || isSlider() ? 'seek' : 'document' } : {};
            onMessage({ data: { type: 'debug', name: m.name, ...x, ...at } });
          };
          for (const x of m.inputs || (m.input ? [m.input] : [])) { if (x.at) scheduleTimeout(() => fire(x), x.at); else fire(x); }
          sample();
          break;
        }
        case 'click': {
          const pool = m.target ? [ctl(m.target)].filter(Boolean) : Array.from(doc.querySelectorAll(m.sel));
          const e = pool.find((/** @type {any} */ x) => !m.text || (x.textContent || '').includes(m.text) || (x.getAttribute('aria-label') || '').includes(m.text));
          const block = e && !m.allowHidden ? notActionable(e) : null;
          log(`click ${JSON.stringify(block ? { id: m.id, found: false, reason: block, sel: m.sel || m.target } : { id: m.id, found: !!e, disabled: !!(e && e.disabled) })}`);
          if (e && !block) e.click();
          break;
        }
        }
      } catch (e) { log(`${m.action} ${JSON.stringify({ id: m.id, error: String(e && e.stack || e) })}`); }
    }

    /**
     * Why a user could not click `el` ('hidden' | 'occluded'), or null when they could: no ancestor is styled invisible,
     * a non-empty on-screen box, and the centre of its visible part hits it or a descendant.
     * @param {any} el
     * @returns {'hidden' | 'occluded' | null}
     */
    function notActionable(el) {
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cs = getComputedStyleFn(cur);
        if (Number(cs.opacity) === 0 || cs.visibility === 'hidden' || cs.display === 'none') return 'hidden';
      }
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && (r.width <= 0 || r.height <= 0)) return 'hidden';
      if (r && typeof doc.elementFromPoint === 'function') {
        const vw = Number(win.innerWidth);
        const vh = Number(win.innerHeight);
        const left = Math.max(r.left, 0);
        const top = Math.max(r.top, 0);
        const right = Math.min(r.left + r.width, vw > 0 ? vw : Infinity);
        const bottom = Math.min(r.top + r.height, vh > 0 ? vh : Infinity);
        if (right <= left || bottom <= top) return 'hidden';
        const hit = doc.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        if (!hit || !(typeof el.contains === 'function' ? el.contains(hit) : hit === el)) return 'occluded';
      }
      return null;
    }

    /** @param {() => void} fn @param {number} ms */
    function scheduleTimeout(fn, ms) {
      const id = setTimeoutFn(() => {
        pendingTimers.delete(id);
        if (!disposed) fn();
      }, ms);
      pendingTimers.add(id);
    }

    /** @param {any} e */
    function onMessage(e) {
      if (disposed) return;
      const m = e && e.data;
      if (!m || m.type !== 'debug') return;
      if (DEBUG_PROBES.has(m.action)) { debugProbe(m); return; } // also before a player exists (error messages)
      const player = getPlayer();
      if (!player) return;
      if (m.action === 'remoteStreamRate' && player.remoteStream) player.debugRemoteRate = m.bytesPerSecond;
      if (m.action === 'packetCache' && player.remoteStream) {
        const E = /** @type {any} */ (globalThis).VpeEngine;
        const tc = player.info && player.info.transcode;
        const order = tc && tc.lossy === true ? 'monotonic' : 'unknown';
        if (m.mb !== undefined) player.packetCache = m.mb > 0 && E ? new E.PacketCache({ cap: m.mb * 1e6, order }) : null;
        // Only whether the held sound is used: it is kept either way.
        if (m.sound !== undefined) player.soundCacheOff = !m.sound;
      }
      if (m.action === 'pausedSharp' && player.remoteStream) {
        if (m.sharp !== undefined) { player.sharpOff = !m.sharp; if (!m.sharp && player.cancelSharp) player.cancelSharp(); }
        if (m.fastFirst !== undefined) player.fastFirstHook = !!m.fastFirst;
        // quick: true for any encoder, false never, null as the link and encoder decide.
        if (m.quick !== undefined) player.quickHook = m.quick;
      }
      if (m.action === 'warmDecoder' && player.remoteStream) player.warmHook = m.on === undefined ? undefined : !!m.on;
      if (m.action === 'sharpThumb') log(`sharpThumb ${JSON.stringify({ id: m.id, ...(player.sharpThumb || { error: 'no sharp frame yet' }) })}`);
      // Seek / play through the page's controller when it has one, so every decoder follows.
      if (m.action === 'seek') {
        // force: past every frame in memory straight to the decoder (skip deps.seek so one gen/target owns the seek).
        if (m.force) player.seekTime(Number(m.t) || 0, false, true);
        else if (deps.seek) deps.seek(Number(m.t) || 0);
        else player.seekTime(m.t);
        wake();
      }
      if (m.action === 'step') step(m.d);
      if (m.action === 'pause') { if (deps.pause) deps.pause(); else player.pause(); }
      if (m.action === 'stageSize') { stage.style.flex = m.h ? 'none' : ''; stage.style.width = m.w ? `${m.w}px` : ''; stage.style.height = m.h ? `${m.h}px` : ''; }
      if (m.action === 'wheel') stage.dispatchEvent(new WheelEvent('wheel', { deltaY: Number(m.deltaY) || 0, ctrlKey: !!m.ctrl, clientX: stage.getBoundingClientRect().width / 2, clientY: stage.getBoundingClientRect().height / 2, bubbles: true, cancelable: true }));
      if (m.action === 'drop') {
        const dt = new DataTransfer();
        for (const [k, v] of Object.entries(m.data || {})) dt.setData(k, v);
        doc.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }));
        log(`debug dropHint ${!dropHint.hidden}`);
        doc.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      }
      if (m.action === 'key') ((m.target && (ctl(m.target) || doc.querySelector(m.target))) || doc).dispatchEvent(new KeyboardEvent('keydown', { key: m.key, shiftKey: !!m.shift, ctrlKey: !!m.ctrl, bubbles: true }));
      if (m.action === 'ctxOpen') ctxMenu.open(m.x ?? 40, m.y ?? 40);
      if (m.action === 'stageClick') { const o = { bubbles: true, cancelable: true, button: 0 }; const on = ctl('cells') || stage; on.dispatchEvent(new PointerEvent('pointerdown', o)); on.dispatchEvent(new PointerEvent('pointerup', o)); on.dispatchEvent(new MouseEvent('click', o)); }
      if (m.action === 'ctxClose') ctxMenu.close();
      if (m.action === 'ctxPick') {
        const menu = ctl('ctxmenu');
        const b = menu && Array.from(menu.querySelectorAll('button')).find((/** @type {any} */ x) => text(x.querySelector('span') || x).replace(/^✓ /, '') === m.label);
        if (b) b.click(); else log(`ctxmenu item not found: ${m.label}`);
      }
      if (m.action === 'play') { if (deps.play) deps.play(); else player.play(); wake(); }
      if (m.action === 'rate') setRate(m.r);
      if (m.action === 'panel') { if (m.view) controls.show(m.view); else controls.closeAll(); }
      if (m.action === 'tool') { if (m.open) controls.show('settings'); else if (!runTool(m.label)) log(`tool not found: ${m.label}`); }
      if (m.action === 'modesReport') {
        scheduleTimeout(() => {
          const p = getPlayer();
          if (!p) return;
          const vis = (/** @type {any} */ el) => !!el && el.offsetWidth > 0 && el.offsetHeight > 0 && getComputedStyleFn(el).visibility !== 'hidden';
          const sc = byId('scopes');
          const xr = byId('xray');
          log(`modes report panel=${controls.view() || 'none'} sheet=${controls.sheetOpen()} tools=${getToolCount()} ` +
            `bar=${['play', 'prev', 'next', 'seek', 'mute', 'volume', 'time', 'tracks', 'rate', 'cog', 'picBtn', 'full'].map((k) => `${k}:${vis(ctl(k)) ? 1 : 0}`).join(',')} ` +
            `scopes=${scopes.mode() || 'off'} scopesVisible=${vis(sc)} info=${controls.view() === 'info'} xray=${vis(xr)} zoomed=${stage.classList.contains('zoom')} picture=${insp.picture().mode} ` +
            `frame=${p.currentFrame() + 1} t=${p.currentTime().toFixed(3)} playing=${p.isPlaying()}`);
        }, m.delay || 300);
      }
      if (m.action === 'wcprobe') {
        wcProbe(win, doc, activeProbeCleanups).then(
          (r) => { if (!disposed) log(`wcprobe ${JSON.stringify({ id: m.id, ...r })}`); },
          (err) => { if (!disposed) log(`wcprobe failed: ${err}`); },
        );
      }
      if (m.action === 'report') {
        scheduleTimeout(() => {
          const p = getPlayer();
          if (!p) return;
          log(`report frame=${p.currentFrame() + 1} frames=${p.n || '-'} t=${p.currentTime().toFixed(3)} playing=${p.isPlaying()} rate=${p.rate} sources=${p.sources ? p.sources.size : '-'} master=${p.audioMaster ? p.audioMaster() : '-'} ac=${p.ac ? p.ac.state : '-'} amode=${p.amode}`);
        }, m.delay || 300);
      }
    }

    const nav = win.navigator || globalThis.navigator;
    log(`webview env: crossOriginIsolated=${win.crossOriginIsolated} SharedArrayBuffer=${typeof SharedArrayBuffer} cores=${nav ? nav.hardwareConcurrency : undefined}`);

    const statusTimer = setIntervalFn(() => {
      if (disposed) return;
      const player = getPlayer();
      if (!player) return;
      let s = `status frame=${player.currentFrame()} t=${player.currentTime().toFixed(2)} playing=${player.isPlaying()}`;
      if (isLibav(player)) {
        const q = player.queue;
        const shownNow = player.shownCount || 0;
        const fpsShown = ((shownNow - (player.__lastShown || 0)) / 2).toFixed(1);
        player.__lastShown = shownNow;
        const g = player.gl;
        if (player.cfg.native && g && !g.__timed) {
          g.__timed = { ms: 0, n: 0 };
          const draw = g.drawYuv.bind(g);
          g.drawYuv = (/** @type {any} */ f) => { const t0 = perf.now(); draw(f); g.__timed.ms += perf.now() - t0; g.__timed.n++; };
        }
        if (player.cfg.native && player.ndvStats) {
          const d = player.ndvStats;
          const tm = g && g.__timed;
          s += ` ndv=${(d.n / 2).toFixed(1)}fps/${(d.bytes / 2e6).toFixed(0)}MB/s draw=${tm && tm.n ? (tm.ms / tm.n).toFixed(1) : '-'}ms`;
          player.ndvStats = { n: 0, bytes: 0 };
          if (tm) { tm.ms = 0; tm.n = 0; }
        }
        s += ` shownFps=${fpsShown} v=${player.vmode} a=${player.amode} fps=${player.fps} queued=${q.length}${q.length ? `(${player.rel(q[0].t).toFixed(2)}-${player.rel(q[q.length - 1].t).toFixed(2)})` : ''} audio=${player.audio.length} playingSources=${player.sources.size} eof=${player.eof} ac=${player.ac ? player.ac.state : '-'} clock=${player.audioMaster() ? 'audio' : 'timer'} drift=${player.audioMaster() && player.shownT !== null ? ((player.now() - player.shownT) * 1000).toFixed(0) + 'ms' : '-'} canvas=${canvas.width}x${canvas.height}`;
      } else {
        s += ` shown=${player.shown} cached=${player.bitmaps.size} canvas=${canvas.width}x${canvas.height}`;
      }
      log(s);
    }, 2000);

    if (win.addEventListener) {
      win.addEventListener('message', onMessage);
      win.addEventListener('error', onError);
      win.addEventListener('unhandledrejection', onRejection);
    }
    wake();

    function dispose() {
      if (disposed) return;
      disposed = true;
      if (rafId !== null) {
        caf(rafId);
        rafId = null;
      }
      clearIntervalFn(statusTimer);
      for (const id of pendingTimers) clearTimeoutFn(id);
      pendingTimers.clear();
      for (const cancel of Array.from(activeProbeCleanups)) cancel();
      activeProbeCleanups.clear();
      prev = null;
      if (win.removeEventListener) {
        win.removeEventListener('message', onMessage);
        win.removeEventListener('error', onError);
        win.removeEventListener('unhandledrejection', onRejection);
      }
    }

    return {
      wake,
      noteError,
      telemetry: snapshotTelemetry,
      resetTelemetry,
      dispose,
    };
  }

  const api = {
    install,
    DEBUG_PROBES,
    BACKWARD_CLOCK_TOLERANCE_SEC,
    BACKWARD_BEHIND_TOLERANCE_SEC,
    FORWARD_CLOCK_TOLERANCE_SEC,
  };

  const commonJs = /** @type {{ exports?: typeof api } | undefined} */ (
    // @ts-ignore The webview has no CommonJS globals.
    typeof module === 'undefined' ? undefined : module
  );
  if (commonJs) commonJs.exports = api;
  else /** @type {typeof globalThis & { VpeDebugProbe?: typeof api }} */ (globalThis).VpeDebugProbe = api;
  // checkJs: end
})();
