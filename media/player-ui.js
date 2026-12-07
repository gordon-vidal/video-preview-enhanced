// @ts-check
'use strict';

(() => {
  // checkJs: start
  /**
   * @typedef {import('./unified-contracts').EngineAdapter} FullEngineAdapter
   * @typedef {Pick<FullEngineAdapter, 'clips' | 'getClip' | 'draw'> & Partial<FullEngineAdapter>} EngineAdapter
   * @typedef {Pick<import('./unified-contracts').HostAdapter, 'post' | 'storage'>} HostAdapter
   * @typedef {import('./unified-contracts').ClipMeta} ClipMeta
   * @typedef {import('./unified-contracts').UnifiedControllerApi} UnifiedControllerApi
   * @typedef {import('./session/PageSession').PageSession} PageSession
   */
  /**
   * @typedef {object} Prefs
   * @property {string} onEnd       'off' | 'loop' | 'next' ...
   * @property {number} rate
   * @property {boolean} autoplay
   * @property {boolean} muted
   * @property {number} volume
   * @property {string | null} stepSize  null: the setting stepButtons decides
   * @property {string} picMode     'fit' | 'fill' | 'stretch' | 'actual'
   * @property {number} picZoom
   * @property {string} transcodeMode
   * @property {number} transcodeMaxBitrate
   * @property {number} transcodeRes
   * @property {import('./session/contracts').TimeMode} timeMode    0 = clock, 1 = timecode, 2 = frame number
   * @property {number} subSize     percent, 50-250
   * @property {string} subBg       'outline' | 'box'
   */

  const HOST_COMMANDS = /** @type {const} */ ([
    'saveFrame', 'copyFrame', 'copyLink', 'external', 'openSettings', 'loadSubs', 'openUrl', 'fullscreen',
  ]);
  const PICTURE_MODES = /** @type {const} */ (['fit', 'fill', 'stretch', 'actual']);

  /** @returns {Prefs} */
  function defaultPrefs() {
    return {
      onEnd: 'off', autoplay: true, rate: 1, muted: false, volume: 0.85, stepSize: 'frame', picMode: 'fit', picZoom: 1,
      transcodeMode: 'auto', transcodeMaxBitrate: 0, transcodeRes: 0, timeMode: 0, subSize: 100, subBg: 'outline',
    };
  }

  /**
   * @param {'player' | 'compare' | 'unified'} surface
   * @param {{ t?: number, exclude?: string[] }} [ctx]
   * @returns {{ type: string, t?: number, exclude?: string[] } | null}
   */
  function pickVideoMessage(surface, ctx = {}) {
    if (surface === 'player') return { type: 'comparePick', t: ctx.t === undefined ? 0 : ctx.t };
    if (surface === 'unified') return { type: 'pickVideo', exclude: (ctx.exclude || []).slice() };
    return null;
  }

  const TIME_MODE_NAMES = /** @type {const} */ (['Time', 'Timecode', 'Frame number']);
  const nextTimeMode = (/** @type {number} */ m) => /** @type {import('./session/contracts').TimeMode} */ (((Number(m) || 0) + 1) % 3);

  /**
   * @param {number} frame
   * @param {number} fps
   * @param {number} mode
   * @param {((f: number, fps: number) => string) | null} [fmtTimecode]
   */
  function formatTime(frame, fps, mode, fmtTimecode) {
    const r = fps || 24;
    if (mode === 2) return `frame ${frame + 1}`;
    if (mode === 1 && fmtTimecode) return fmtTimecode(frame, r);
    const t = frame / r;
    const m = Math.floor(t / 60);
    return `${m}:${(t % 60).toFixed(2).padStart(5, '0')}`;
  }

  /** Cuts the milliseconds like timefmt.js fmtClock. @param {number} sec */
  function clockFallback(sec) {
    const t = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    const whole = Math.floor(s + 1e-6);
    const ms = Math.min(999, Math.floor((s - whole) * 1000 + 1e-6));
    return `${m}:${String(whole).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  /**
   * @param {any} text the step helpers of media/ui/playerText.ts
   * @param {any} prefs
   * @param {number} dir
   * @param {{ step: (frames: number) => void, skip: (seconds: number) => void }} go
   */
  function stepBy(text, prefs, dir, go) {
    const a = text.stepAmount(text.stepSizeOf(prefs));
    if (a.n) go.step(dir * a.n); else go.skip(dir * a.s);
  }

  /** @param {{ title: string, sub: string, rows: string[][] }} d */
  const copyInfoText = (d) => [d.title, d.sub, ...d.rows.map(([k, v]) => `${k}: ${v}`)].join('\n');

  /**
   * Null without the platform's folders or the page's rail markup (a URL, an image sequence).
   * The rail talks to the host through the platform's folder port: it asks through `requests` and hears the listing
   * through `subscribe` (`onEvent` runs after each event), until `signal` aborts.
   * @param {{ VpeSession?: any, VpeWebviewUi?: any }} W @param {any} doc
   * @param {import('./session/contracts').IFolderPort | null} folder
   * @param {{ toast: (t: string) => void, getOnEnd: () => string, setOnEnd: (m: string) => void, onEvent: () => void,
   *   label: (m: string) => string, time: () => number, cfg?: any, signal: AbortSignal }} o
   * @returns {{ go(d: 1 | -1, auto?: boolean): void, adopt(c: any): void, setCompare(on: boolean): void,
   *   refreshOnEnd(): void, isOpen(): boolean, open(): void, show(): void, close(): void, toggle(): void, snapshot(): unknown,
   *   readonly rail: unknown } | null}
   */
  function createFolderRail(W, doc, folder, o) {
    if (!folder || !doc.getElementById('rail')) return null;
    const S = W.VpeSession, U = W.VpeWebviewUi;
    if (typeof S?.FolderRail !== 'function' || typeof U?.FolderRailView !== 'function') {
      throw new Error('player-ui: the Folder Rail (media/dist/session-core.js, media/dist/webview-ui.js) is required');
    }
    const rail = new S.FolderRail({ port: folder.requests, toast: o.toast, onEnd: o.getOnEnd, time: o.time, config: o.cfg });
    const view = U.FolderRailView.mount({ doc, rail, signal: o.signal, onEnd: o.getOnEnd, setOnEnd: o.setOnEnd, label: o.label });
    const stop = folder.subscribe((e) => {
      if (o.signal.aborted) return;
      view.receive(e);
      o.onEvent();
    });
    o.signal.addEventListener('abort', stop, { once: true });
    return view;
  }

  /** @param {{ go(d: 1 | -1): void } | null} rail @param {{ folderRail: boolean }} caps @param {(m: any) => void} post @param {1 | -1} d */
  function goNeighbour(rail, caps, post, d) {
    if (rail) rail.go(d); else if (caps.folderRail) post({ type: 'neighbour', d });
  }

  /** @param {string} dock @param {number} px @param {number} py @param {number} w @param {number} h */
  function spotlightRatioAt(dock, px, py, w, h) {
    if (dock === 'top') return py / h;
    if (dock === 'bottom') return 1 - py / h;
    if (dock === 'left') return px / w;
    return 1 - px / w;
  }

  /**
   * @param {{ key: string, shiftKey?: boolean }} e
   * @param {string} dock
   * @param {number} ratio
   * @param {number} min
   * @param {number} max
   * @returns {number | null}
   */
  function spotlightKeyRatio(e, dock, ratio, min, max) {
    const delta = e.shiftKey ? 0.10 : 0.05;
    const horiz = dock === 'top' || dock === 'bottom';
    if (horiz && e.key === 'ArrowDown') return ratio + (dock === 'top' ? delta : -delta);
    if (horiz && e.key === 'ArrowUp') return ratio + (dock === 'top' ? -delta : delta);
    if (!horiz && e.key === 'ArrowRight') return ratio + (dock === 'left' ? delta : -delta);
    if (!horiz && e.key === 'ArrowLeft') return ratio + (dock === 'left' ? -delta : delta);
    if (e.key === 'Home') return min;
    if (e.key === 'End') return max;
    return null;
  }

  /** @param {{ key: string, shiftKey?: boolean }} e @param {number} split @returns {number | null} */
  function splitKeyRatio(e, split) {
    const big = e.shiftKey || e.key === 'PageUp' || e.key === 'PageDown' ? 0.1 : 0.01;
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowDown': case 'PageDown': return split - big;
      case 'ArrowRight': case 'ArrowUp': case 'PageUp': return split + big;
      case 'Home': return 0;
      case 'End': return 1;
      default: return null;
    }
  }

  /**
   * @param {number} clientX
   * @param {{ left: number }} stageRect
   * @param {{ x: number, w: number } | null} pic
   * @returns {number | null}
   */
  function splitRatioAt(clientX, stageRect, pic) {
    if (!pic || !(pic.w > 0)) return null;
    return Math.max(0, Math.min(1, (clientX - stageRect.left - pic.x) / pic.w));
  }

  /** @param {string[]} from @param {string[]} to @returns {[number, number][]} */
  function movesTo(from, to) {
    const same = (/** @type {string[]} */ a) => a.length === to.length && a.every((id, i) => id === to[i]);
    if (same(from)) return [];
    for (let i = 0; i < from.length; i++) {
      for (let j = 0; j < from.length; j++) {
        if (i === j) continue;
        const next = from.slice();
        next.splice(j, 0, ...next.splice(i, 1));
        if (same(next)) return [[i, j]];
      }
    }
    /** @type {[number, number][]} */
    const moves = [];
    const cur = from.slice();
    to.forEach((id, i) => {
      const k = cur.indexOf(id);
      if (k >= 0 && k !== i) { cur.splice(i, 0, ...cur.splice(k, 1)); moves.push([k, i]); }
    });
    return moves;
  }

  /**
   * The pure half of a Compare tile message: the next workspace and the toast that says so.
   * @param {any} S
   * @param {any} ws
   * @param {import('./session/contracts').TileMessage} msg
   * @param {(id: string) => ClipMeta} getClip
   * @returns {{ state: any, toast: string }}
   */
  function applyTileMessage(S, ws, msg, getClip) {
    const nameOf = (/** @type {string} */ id) => msg.type !== 'removeVideo' && msg.label
      || (getClip(id) || { name: id }).name;
    if (msg.type === 'removeVideo') {
      const r = S.removeTile(ws, msg.event.clipId);
      return { state: r.state, toast: r.state === ws ? '' : (r.toast || 'Removed from Compare') };
    }
    if (msg.type === 'replaceTile') {
      const { oldId, clip, autoPlay } = msg.event;
      let next = S.replaceTile(ws, oldId, clip.id);
      if (autoPlay && next !== ws) {
        next = S.seekFrame(next, 0);
        if (!S.getTab(next).playing) next = S.togglePlay(next);
      }
      return { state: next, toast: next === ws ? '' : `Replaced with ${nameOf(clip.id)}` };
    }
    const { clip, compare } = msg.event;
    if (msg.replace) {
      const tab = S.getTab(ws);
      if (tab.tiles.length === 1 && !tab.capture) return { state: S.replaceVideo(ws, clip.id), toast: '' };
    }
    let state = ws;
    const wasCapture = S.getTab(state).capture;
    if (compare && !wasCapture) state = S.toggleCapture(state).state;
    const res = S.openVideo(state, clip.id, { label: nameOf(clip.id), forceNewTab: msg.forceNewTab });
    let next = res.state;
    if (compare && !wasCapture && S.getTab(next).capture) next = S.toggleCapture(next).state;
    return { state: next, toast: res.toast };
  }

  /** @param {any} S @param {any} tab @param {(id: string) => ClipMeta} getClip */
  function compareRows(S, tab, getClip) {
    return tab.tiles.map((/** @type {string} */ id, /** @type {number} */ i) => {
      const off = S.getOffset(tab, id);
      const txt = S.formatOffset(off);
      return {
        id, letter: S.TILE_KEYS[i], name: (getClip(id) || { name: id }).name, offset: off,
        offText: txt.short, offLong: txt.long, clock: tab.clockId === id, sound: tab.soundId === id,
      };
    });
  }

  const esc = (/** @type {string} */ s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] || c);
  /** Must match compare-grid.js LARGE. */
  const DENSE_FROM = 5;
  const ZOOM_STEP = 1.25;

  /**
   * @param {{
   *   doc: Document,
   *   win?: Window & typeof globalThis,
   *   stateApi: any,
   *   engine: EngineAdapter,
   *   host: HostAdapter,
   *   transport?: typeof import('./playback/transport'),
   *   widgets?: { VpePanels?: any, VpeAbLoop?: any, VpeAutoplay?: any,
   *     VpeTime?: any, VpePicture?: any, VpeModes?: any, VpePlayerUiInput?: any, CompareGrid?: any,
   *     VpeRangeDrag?: any },
   *   inspectWidgets?: { scopes?: any, inspector?: any, stats?: any, xray?: any },
   *   platform: import('./session/contracts').IPagePlatform,
   *   page?: any,
   *   initial?: any,
   *   prefs?: Partial<Prefs>,
   *   railCfg?: { layout?: string, width?: number, column?: string, playable?: boolean },
   *   container?: HTMLElement,
   *   keyTarget?: EventTarget,
   *   inputAdapter?: import('./ui/DesktopInputAdapter').IInputAdapter,
   *   ownsKey?: (e: KeyboardEvent) => boolean,
   *   reducedMotion?: () => boolean,
   *   session: import('./session/contracts').ISessionController,
   *   plan: DesktopSessionPlan,
   *   signal?: AbortSignal,
   *   tickMs?: number,
   *   onChange?: (ws: any, ui: any) => void,
   *   playbackState?: () => import('./playback/player').PlayerState,
   *   onIntent?: import('./playback/player').Player['setIntent'],
   * }} env
   * `tickMs: 0` (default) hands the clock to a decoder; a page without one (the mock-up) must pass a tick.
   */
  function create(env) {
    if (!env || !env.doc) throw new Error('player-ui: env.doc is required');
    const S = env.stateApi;
    if (!S || typeof S.deriveUi !== 'function' || typeof S.getTab !== 'function') throw new Error('player-ui: env.stateApi must be media/player-state.js');
    const engine = env.engine;
    if (!engine || typeof engine.getClip !== 'function' || typeof engine.draw !== 'function') throw new Error('player-ui: env.engine must implement getClip() and draw()');
    const host = env.host;
    if (!host || typeof host.post !== 'function') throw new Error('player-ui: env.host must implement post()');

    const doc = env.doc;
    const win = /** @type {any} */ (env.win || doc.defaultView || globalThis);
    const transport = /** @type {typeof import('./playback/transport')} */ (env.transport ?? win.VpePlayback?.transport);
    const GLOBAL_WIDGETS = ['VpeUi', 'VpeAbLoop', 'VpeAutoplay', 'VpeTime', 'VpePicture',
      'VpeModes', 'VpePlayerUiInput', 'CompareGrid',
      'VpeRangeDrag', 'VpeSession', 'VpeWebviewUi'];
    const W = /** @type {any} */ ({ ...Object.fromEntries(GLOBAL_WIDGETS.map((k) => [k, win[k]])), ...(env.widgets || {}) });
    for (const k of ['VpeUi', 'VpeAbLoop', 'VpeAutoplay']) {
      if (!W[k]) throw new Error(`player-ui: widget ${k} is missing`);
    }
    const session = env.session;
    if (!session || typeof session.execute !== 'function' || typeof session.adoptTab !== 'function') {
      throw new Error('player-ui: env.session must be a session controller (ISessionController)');
    }
    const plan = env.plan;
    if (!plan || typeof plan.watchPlan !== 'function' || typeof plan.take !== 'function') {
      throw new Error("player-ui: env.plan must be the page session's plan (receive, watchPlan, expect, take)");
    }
    if (!env.inputAdapter && typeof W.VpeWebviewUi?.DesktopInputAdapter !== 'function') {
      throw new Error('player-ui: DesktopInputAdapter (media/dist/webview-ui.js) is required');
    }
    const UI = W.VpeWebviewUi;
    const Panels = W.VpePanels || UI.PlayerPanels;
    const ICONS = W.VpeUi.ICONS;
    const Grid = W.CompareGrid || null;
    const Input = W.VpePlayerUiInput || null;
    const $ = (/** @type {string} */ id) => /** @type {any} */ (doc.getElementById(id));
    const need = (/** @type {string} */ id) => { const x = $(id); if (!x) throw new Error(`player-ui: #${id} is missing`); return x; };

    const stageEl = need('stage'), barEl = need('bar');
    const cellsEl = $('cells') || stageEl.appendChild(Object.assign(doc.createElement('div'), { id: 'cells' }));
    const tileMenuEl = $('menu') || doc.body.appendChild(Object.assign(doc.createElement('div'), { id: 'menu', hidden: true }));

    /** @type {(() => void)[]} */
    const cleanups = [];
    const lifetime = new AbortController();
    const signal = lifetime.signal;
    cleanups.push(() => lifetime.abort());
    // Oldest first (the save goes before the platform); a cleanup that adds another still runs it.
    const releaseAll = () => {
      /** @type {unknown[]} */
      const errors = [];
      for (let c = cleanups.shift(); c; c = cleanups.shift()) {
        try { c(); } catch (error) { errors.push(error); }
      }
      return errors;
    };
    // A create() that threw half-way never returned dispose: the mount's end releases what it bound.
    const endWithMount = () => { releaseAll(); };
    if (env.signal?.aborted) lifetime.abort();
    else env.signal?.addEventListener('abort', endWithMount, { once: true });
    /** @type {import('./ui/DesktopInputAdapter').IInputAdapter} */
    const inputAdapter = env.inputAdapter || new W.VpeWebviewUi.DesktopInputAdapter();
    cleanups.push(() => inputAdapter.dispose());
    /** @type {Record<import('./ui/barView').BarButton, (button: HTMLElement) => void>} */
    const barPress = {
      capture: () => act.capture(), split: () => act.layout(tab().layout === 'split' ? 'grid' : 'split'),
      spotlight: () => act.layout('spotlight'), grid: () => act.layout('grid'), swap: () => act.swap(), sync: () => act.sync(),
      comparePanel: (b) => controls.toggle('cmp', b), play: () => act.playPause(), prev: () => act.stepButton(-1),
      next: () => act.stepButton(1), prevSize: (b) => controls.toggle('step', b), nextSize: (b) => controls.toggle('step', b),
      mute: () => act.mute(), time: () => act.cycleTime(), setA: () => act.setA(), setB: () => act.setB(),
      remoteLive: (b) => controls.toggle('transcode', b), tracks: (b) => controls.toggle('subs', b), info: () => act.info(),
      rate: (b) => controls.toggle('speed', b), rateReset: () => act.rateSet(1), settings: (b) => controls.toggle('main', b),
      picture: () => act.cyclePicture(), fullscreen: () => act.fullscreen(),
    };
    const bar = W.VpeWebviewUi.PlayerBar.mount({
      root: barEl, win, input: inputAdapter, picture: W.VpePicture,
      rangeDrag: W.VpeRangeDrag || null,
      format: {
        clock: (sec) => clockText(sec),
        timecode: (f, rate) => (W.VpeTime ? W.VpeTime.fmtTimecode(f, rate) : String(f)),
      },
      thumbnails: typeof engine.thumbnail === 'function' ? {
        show: (sec, canvas, scrubbing) => /** @type {any} */ (engine).thumbnail(tab().clockId || tab().tiles[0], sec, canvas, scrubbing),
        leave: (immediate) => { if (typeof engine.thumbnailLeave === 'function') engine.thumbnailLeave(immediate); },
      } : null,
      actions: {
        press: (name, button) => barPress[name](button),
        sibling: (dir) => (dir < 0 ? act.prevVideo() : act.nextVideo()),
        volume: (v) => act.volume(v),
        volumeWheel: (dir) => {
          if (!hasAudio(tab().soundId)) return false;
          act.volumeStep(dir * 0.05);
          return true;
        },
        rateWheel: (dir, fine) => {
          if (fine) setRate(prefs.rate + dir * UI.SPEED_STEP);
          else setRate(UI.presetRate(prefs.rate, dir));
          controls.peek('speed', bar.el.rate);
        },
        seek: (f) => act.seek(f),
        seekPreview: () => render({ skipCells: true }),
        seekFinish: () => render(),
        setMark: (which, f) => act.setMarkAt(which, f),
        markEnd: () => render(),
      },
    });
    cleanups.push(() => bar.dispose());
    const stage = UI.Stage.mount({
      root: cellsEl, win, reducedMotion: env.reducedMotion,
      surfaces: {
        attach: (clip, canvas) => ({ draw: (frame, picture) => engine.draw(canvas, clip, frame, picture), detach: () => {} }),
      },
      actions: {
        tile: (name, clip, step) => tileAct(name, clip, step),
        dismiss: () => dismissClick(),
        playPause: () => act.playPause(),
        enlarge: (clip) => act.enlarge(clip),
        addVideo: () => openPicker(),
      },
    });
    cleanups.push(() => stage.dispose());
    /** @param {import('./ui/stageView').TileAct} name @param {string} id @param {number} step */
    function tileAct(name, id, step) {
      if (!tab().tiles.includes(id)) return;
      if (name === 'enlarge') act.enlarge(id);
      else if (name === 'remove') act.removeClick(id);
      else if (name === 'nudge') act.nudge(id, step);
      else if (name === 'openVid') act.openTile(id);
      else if (name === 'info') act.toggleStats(id);
      else if (name === 'sound') act.setSound(id);
      else if (name === 'move') act.move(id, step);
    }
    const listen = (/** @type {any} */ target, /** @type {string} */ type, /** @type {any} */ fn, /** @type {any} */ opts) => {
      target.addEventListener(type, fn, opts);
      cleanups.push(() => target.removeEventListener(type, fn, opts));
    };
    // The session outlives this mount: a release registered later is lost when create() throws before it.
    const own = (/** @type {() => void} */ release) => { cleanups.push(release); };
    // Emptied first, written 50 ms later, so screen readers read a repeated text again.
    const liveEl = $('live');
    const live = Input && liveEl ? Input.createLiveAnnouncer({ liveEl, win }) : null;
    if (live) cleanups.push(live.dispose);
    const announce = (/** @type {string} */ t) => { if (live) live.announce(t); else if (liveEl) liveEl.textContent = t; };
    const rawToast = $('toast') ? UI.createToast($('toast'), announce, signal) : announce;
    const flashPlay = $('playFlash') ? UI.createPlayFlash($('playFlash'), stageEl) : () => {};

    let ws = env.initial && Array.isArray(env.initial.tabs) ? env.initial : S.createWorkspaceState(env.initial || {});
    const pagePlatform = env.platform;
    if (!pagePlatform || typeof pagePlatform.subscribe !== 'function' || !pagePlatform.state) {
      throw new Error('player-ui: env.platform must be the page platform (IPagePlatform)');
    }
    /** @type {(() => void) | null} */
    let flushPage = null;
    // The waiting save is flushed before the platform goes; the page's owner disposes its platform after this view.
    cleanups.push(() => { if (flushPage) flushPage(); });
    /** @type {any} */
    const saved = pagePlatform.state.load();
    /** @type {Prefs} */
    const prefs = { ...defaultPrefs(), ...(env.prefs || {}), ...W.VpeSession.sharedPrefsOf(saved) };
    if (env.prefs?.subSize !== undefined) prefs.subSize = env.prefs.subSize;
    if (env.prefs?.subBg !== undefined) prefs.subBg = env.prefs.subBg;
    /** @type {import('./session/NoticeCenter').IPageNotices | null} */ let notices = null;
    /** @type {{ handleEscape(): boolean } | null} */ let noticeBanner = null;
    /** @type {{ show(spec: any): void, close(): void } | null} */ let callout = null;
    /** @type {import('./ui/InspectionTools').InspectionTools | null} */ let insp = null;
    /** @type {any} */ let subs = null;
    /** @type {{ render(): void, toggleCaptions(): void, handleKey(e: KeyboardEvent): boolean } | null} */ let subsView = null;
    /** @type {any} */ let subsSettings = null;
    /** @type {import('./ui/FrameCapture').FrameCapture | null} */ let frameExport = null;
    /** The Svelte player's ports (svelteSources()); null while the legacy view is the one shown. */
    /** @type {{ transcode: import('./session/HostPorts').TranscodePort, tracks: import('./session/HostPorts').TrackPort,
     *   tools: import('./session/HostPorts').ToolListPort,
     *   quick: import('./session/HostPorts').QuickActionListPort,
     *   inspection: import('./session/HostPorts').InspectionStatePort, mediaInfo: import('./session/HostPorts').MediaInfoPort,
     *   quality: import('./session/HostPorts').QualityPort, source: import('./session/HostPorts').SourcePort,
     *   actions: import('./session/HostPorts').HostActions } | null} */ let ports = null;
    const refreshPorts = () => {
      if (!ports || disposed) return;
      for (const port of [ports.transcode, ports.tracks, ports.tools, ports.quick, ports.inspection, ports.mediaInfo, ports.quality, ports.source]) {
        port.refresh();
      }
    };
    /** @type {{ onStatus(text: string, ctx: { started?: boolean }): void, showError(e: { message: string, hint?: string, action?: any }): void,
     *   isShown(): boolean, hide(): void } | null} */ let overlay = null;
    /** @param {string} text @param {number} [ms] */
    const showToast = (text, ms) => {
      if (notices && notices.shouldSuppressToast(text, { liveChipVisible: !bar.el.remoteLive.hidden })) return;
      rawToast(text, ms);
    };
    /** @param {string} text @param {number} [ms] */
    const toast = (text, ms) => {
      session.execute({ type: 'showToast', text: String(text || ''), ...(ms ? { ms } : {}) });
    };
    let noticeContextKey = '';
    /** @param {any} t */
    const dropReducedRes = (t) => {
      if (!notices || (notices.kind() !== 'reducedRes' && !notices.pendingKinds().includes('reducedRes'))) return;
      const infos = t.tiles.map((/** @type {string} */ id) => engine.pictureInfo(id));
      if (infos.length && infos.every((/** @type {any} */ i) => i && !i.nativeLossy && !i.transcoded)) notices.hide('reducedRes');
    };
    const syncNoticeContext = () => {
      if (!notices || typeof engine.pictureInfo !== 'function') return;
      const t = tab();
      dropReducedRes(t);
      const id = t.clockId || t.tiles[0];
      const info = id ? engine.pictureInfo(id) : null;
      const c = { transcoded: !!(info && info.transcoded), streaming: !!(info && info.streaming) };
      const key = `${c.transcoded}|${c.streaming}`;
      if (key === noticeContextKey) return;
      noticeContextKey = key;
      notices.setContext(c);
    };
    const ab = W.VpeAbLoop.create();
    /** @type {Map<number, Record<string, { rel: number, synthetic: boolean } | null>>} */
    const abTileMarks = new Map();
    /** Returns seconds. @param {any} t @param {string} id */
    const offsetSecOf = (t, id) => {
      const o = S.getOffset(t, id);
      if (!o) return 0;
      return o.unit === 'ms' ? (Number(o.v) || 0) / 1000 : (Number(o.v) || 0) / clipFps(id);
    };
    /** @param {any} t @returns {string | undefined} */
    const clockOf = (t) => (t.clockId && t.tiles.includes(t.clockId) ? t.clockId : t.tiles[0]);
    /** @param {any} t */
    const captureMark = (t) => {
      if (typeof engine.markOf !== 'function') return null;
      const clockId = clockOf(t);
      if (!clockId) return null;
      return W.VpeSession.captureAbMark({
        clockId,
        tiles: t.tiles.map((/** @type {string} */ id) => ({
          clipId: id, offset: offsetSecOf(t, id), fps: clipFps(id), mark: /** @type {any} */ (engine).markOf(id),
        })),
      });
    };
    const clipRangesNow = () => {
      const t = tab();
      const span = ab.presentationRange();
      if (t.tiles.length < 2 || !span) return null;
      const atA = abTileMarks.get(/** @type {number} */ (ab.aPts)) || {};
      const atB = abTileMarks.get(/** @type {number} */ (ab.bPts)) || {};
      const lo = /** @type {number} */ (ab.aPts) <= /** @type {number} */ (ab.bPts);
      const clockId = clockOf(t);
      return W.VpeSession.compareClipRanges({
        a: span.a, b: span.b, synthetic: !!span.native, clockId,
        tiles: t.tiles.map((/** @type {string} */ id) => {
          const m = typeof (/** @type {any} */ (engine)).markOf === 'function' ? /** @type {any} */ (engine).markOf(id) : null;
          return {
            clipId: id, offset: offsetSecOf(t, id), fps: clipFps(id), synthetic: !!(m && m.synthetic),
            atA: (lo ? atA : atB)[id] || null, atB: (lo ? atB : atA)[id] || null,
          };
        }),
      });
    };
    let disposed = false;
    const tab = () => S.getTab(ws);
    const fps = () => tab().fps || 24;
    /** @type {import('./ui/SeekBarMapper').SeekBarMapper} */
    const seekMapper = new W.VpeWebviewUi.SeekBarMapper();
    const seekTimeline = () => {
      const t = tab();
      return { frames: t.maxFrame + 1, fps: fps(), duration: t.maxFrame / fps() };
    };
    const fmt = (/** @type {number} */ f) => formatTime(f, fps(), prefs.timeMode, W.VpeTime ? W.VpeTime.fmtTimecode : null);
    const clockText = (/** @type {number} */ sec) => (W.VpeTime && W.VpeTime.fmtClock
      ? W.VpeTime.fmtClock(sec) : clockFallback(sec));
    const single = () => tab().tiles.length === 1;
    /**
     * @type {{ arrow: number | string, shift: number | string, ctrl: number | string, wheel: number | string, wheelShift: number | string }}
     */
    const JUMP = { arrow: 5, shift: 1, ctrl: 'frame', wheel: 'frame', wheelShift: 1 };
    let stepButtons = /** @type {'frame' | 'jump'} */ ('frame');
    const initPrefs = /** @type {any} */ (env.prefs);
    if (initPrefs && initPrefs.jump) {
      for (const k of /** @type {const} */ (['arrow', 'shift', 'ctrl', 'wheel', 'wheelShift'])) {
        const v = initPrefs.jump[k];
        if (v === 'frame') JUMP[k] = 'frame';
        else if (Number(v) > 0) JUMP[k] = Number(v);
      }
    }
    if (initPrefs && (initPrefs.stepButtons === 'frame' || initPrefs.stepButtons === 'jump')) {
      stepButtons = initPrefs.stepButtons;
    }
    const stepPrefs = () => ({ stepSize: prefs.stepSize, stepButtons, jump: JUMP });
    const clipName = (/** @type {string} */ id) => (engine.getClip(id) || { name: id }).name;
    const letterOf = (/** @type {any} */ t, /** @type {string} */ id) => S.TILE_KEYS[Math.max(0, t.tiles.indexOf(id))];
    const hasAudio = (/** @type {string | null} */ id) => !id || typeof engine.hasAudio !== 'function' || !!engine.hasAudio(id);
    const clipFps = (/** @type {string} */ id) => (engine.getClip(id) || {}).fps || fps();

    /** @type {Map<string, number>} */
    const vidOf = new Map();
    /** @type {Map<number, string>} */
    const idOfVid = new Map();
    const vid = (/** @type {string} */ id) => {
      let v = vidOf.get(id);
      if (v === undefined) { v = vidOf.size; vidOf.set(id, v); idOfVid.set(v, id); }
      return v;
    };

    let commitNumber = 0;
    let committedState = null;
    /** @param {import('./playback/player').CommitKind} kind */
    function notifyIntent(kind = 'change') {
      if (!env.onIntent || disposed || (kind === 'change' && ws === committedState)) return;
      committedState = ws;
      env.onIntent(tab(), ++commitNumber, kind);
    }

    /** Not a seek: the transport keeps its time. Same clock: the tab's numbers stay (the host may know them better). */
    const syncClock = (/** @type {any} */ prev) => {
      const t = tab();
      if (!t.clockId) return;
      const c = /** @type {any} */ (engine.getClip(t.clockId) || {});
      /** @type {{ fps?: number, frames?: number }} */
      const meta = {};
      if (Number(c.fps) > 0) meta.fps = Number(c.fps);
      if (Number(c.frames) >= 1) meta.frames = Math.floor(Number(c.frames));
      if (prev && prev.id === t.id && prev.clockId === t.clockId) return;
      const stale = (meta.fps !== undefined && meta.fps !== t.fps) || (meta.frames !== undefined && meta.frames !== t.maxFrame + 1);
      if (!prev && !stale) return;
      ws = S.syncClockMeta(ws, meta);
    };

    const postHost = (/** @type {any} */ msg) => { if (!disposed) host.post(msg); };

    let seeding = false;
    let adopted = false;
    const onEndNow = () => session.transport.peek().onEnd;
    let sessionKey = '';
    let lastToastId = 0;
    let sessionDepth = 0;
    let pageReady = false;
    let mirroredKey = '';
    let onLoadingChange = () => {};
    /** @type {Map<number, { pts: number, synthetic: boolean }>} */
    const abPts = new Map();
    let fedClock = '';
    /** @type {Map<string, string>} */
    const fedClips = new Map();
    let fedViewport = '';
    const compareKey = (/** @type {any} */ t) => JSON.stringify([t.id, t.tiles, !!t.capture, t.layout, t.spotlightId, t.dock,
      t.heroRatio, t.split, t.tiles.map((/** @type {string} */ id) => S.getOffset(t, id)), t.clockId, t.soundId, t.statsOpen,
      t.removeConfirmId, t.syncMode, t.maxVideos]);
    /** 0 = not known yet. @param {string} id */
    const clipInput = (id) => {
      const c = /** @type {any} */ (engine.getClip(id) || {});
      const n = (/** @type {any} */ v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
      const nat = typeof engine.naturalSize === 'function' ? engine.naturalSize(id) : null;
      return {
        id, name: String(c.name || id), fps: n(c.fps), frames: n(c.frames), duration: n(c.duration),
        width: n(nat && nat.width) || n(c.width), height: n(nat && nat.height) || n(c.height),
        hasAudio: c.hasAudio !== false, codec: typeof c.codec === 'string' ? c.codec : '',
      };
    };
    const feedClock = () => {
      const t = tab();
      if (!t.clockId || seeding) return;
      const nat = clipInput(t.clockId);
      const key = `${t.clockId}|${fps()}|${t.maxFrame}|${nat.width}|${nat.height}`;
      if (key === fedClock) return;
      fedClock = key;
      session.handlePlaybackEvent({
        type: 'clipInfo', clip: { id: t.clockId, fps: fps(), frames: t.maxFrame + 1, width: nat.width, height: nat.height },
      });
    };
    const feedTiles = () => {
      const tiles = session.layout.peek().tiles;
      // A video that left and comes back is a new clip to the session.
      for (const id of [...fedClips.keys()]) if (!tiles.some((/** @type {any} */ x) => x.clipId === id)) fedClips.delete(id);
      for (const x of tiles) {
        const c = clipInput(x.clipId);
        const key = JSON.stringify(c);
        if (fedClips.get(x.clipId) === key) continue;
        fedClips.set(x.clipId, key);
        if (c.fps || c.frames || c.width) session.handlePlaybackEvent({ type: 'clipInfo', clip: c });
      }
    };
    const cellsNow = () => S.deriveUi(tab(), { width: stageEl.clientWidth || 680, height: stageEl.clientHeight || 370 }).cells;
    /** @param {any} c */
    const areaOf = (c) => (c ? { id: /** @type {string} */ (c.clipId), x: c.x, y: c.y, w: c.w, h: c.h } : null);
    const pictureArea = () => {
      const cells = cellsNow();
      return areaOf(cells.find((/** @type {any} */ c) => c.clipId === tab().clockId) || cells[0]);
    };
    /** @param {number} x @param {number} y */
    const areaAt = (x, y) => {
      const r = stageEl.getBoundingClientRect();
      const sx = x - r.left;
      const sy = y - r.top;
      return areaOf(cellsNow().find((/** @type {any} */ c) => sx >= c.x && sx < c.x + c.w && sy >= c.y && sy < c.y + c.h));
    };
    const dprNow = () => (Number(win.devicePixelRatio) > 0 ? Number(win.devicePixelRatio) : 1);
    /** @param {{ id: string, w: number, h: number }} a */
    const measureAt = (a) => {
      fedViewport = '';
      const n = clipInput(a.id);
      const source = a.id !== tab().clockId && n.width > 0 && n.height > 0 ? { source: { w: n.width, h: n.height } } : {};
      return { type: 'setViewport', size: { w: a.w, h: a.h }, dpr: dprNow(), ...source };
    };
    const centreOn = (/** @type {number} */ c, /** @type {number} */ size, /** @type {number} */ area) =>
      (size > area ? Math.max(area / (2 * size), Math.min(1 - area / (2 * size), c)) : 0.5);
    // To a millionth of a px: the round trip through 0..1 must not leave 1e-14 crumbs on a whole-px drag.
    const px6 = (/** @type {number} */ v) => Math.round(v * 1e6) / 1e6 + 0;
    /** @param {string} id @param {number} w @param {number} h @param {string} [mode] @param {number} [zoom] */
    const panFor = (id, w, h, mode = tab().picMode, zoom = tab().zoom) => {
      const r = typeof engine.pictureRect === 'function' ? engine.pictureRect(id, w, h, mode, zoom, 0, 0) : null;
      if (!r || !(r.w > 0 && r.h > 0)) return { panX: 0, panY: 0 };
      const P = session.layout.peek().picture;
      return { panX: px6((0.5 - centreOn(P.cx, r.w, w)) * r.w), panY: px6((0.5 - centreOn(P.cy, r.h, h)) * r.h) };
    };
    const picRect = (/** @type {string} */ id, /** @type {number} */ w, /** @type {number} */ h) => {
      const t = tab();
      const p = panFor(id, w, h);
      return engine.pictureRect(id, w, h, t.picMode, t.zoom, p.panX, p.panY);
    };
    /** @param {any} t */
    const viewOf = (t) => {
      const a = pictureArea();
      const r = a && typeof engine.pictureRect === 'function' ? engine.pictureRect(a.id, a.w, a.h, t.picMode, t.zoom, 0, 0) : null;
      const ok = r && r.w > 0 && r.h > 0;
      return { mode: t.picMode, zoom: t.zoom, cx: ok ? 0.5 - t.panX / r.w : 0.5, cy: ok ? 0.5 - t.panY / r.h : 0.5 };
    };
    /** @param {any} v */
    function mirrorAb(v) {
      const set = (/** @type {'a' | 'b'} */ end, /** @type {any} */ m) => {
        const p = abPts.get(m.frame);
        ab.reset(end, m.time, m.frame, p ? p.pts : m.time, p ? p.synthetic : false);
      };
      ab.clear();
      if (v.a) set('a', v.a);
      if (v.b) set('b', v.b);
      for (const f of [...abPts.keys()]) if (f !== (v.a && v.a.frame) && f !== (v.b && v.b.frame)) abPts.delete(f);
      for (const k of [...abTileMarks.keys()]) if (k !== ab.aPts && k !== ab.bPts) abTileMarks.delete(k);
    }
    function mirrorSession() {
      const T = session.transport.peek();
      const P = session.layout.peek().picture;
      const a = pictureArea();
      // Actual mode's CSS size is video px / DPR: the px pan follows the tile size and the display scale.
      const key = JSON.stringify([T.clockId, T.playing, T.frame, T.rate, T.volume, T.muted, T.audioBlocked, T.onEnd, T.ab, P, a && [a.id, a.w, a.h],
        dprNow(), a && clipInput(a.id)]);
      if (key === mirroredKey) return false;
      mirroredKey = key;
      prefs.rate = T.rate;
      prefs.volume = T.volume;
      prefs.muted = T.muted;
      prefs.picMode = P.mode;
      if (T.clockId !== null) {
        if (tab().playing !== T.playing) ws = S.togglePlay(ws);
        if (tab().frame !== T.frame) ws = S.seekFrame(ws, T.frame);
      }
      if (tab().picMode !== P.mode) ws = S.setPicMode(ws, P.mode);
      const { panX, panY } = a ? panFor(a.id, a.w, a.h, P.mode, P.zoom) : { panX: 0, panY: 0 };
      const t = tab();
      if (t.zoom !== P.zoom || t.panX !== panX || t.panY !== panY) ws = S.setZoom(ws, P.zoom, panX, panY);
      mirrorAb(T.ab);
      return true;
    }
    function adoptCompare() {
      const L = session.layout.peek();
      if (L.mode === 'empty') return false;
      const prev = tab();
      /** @type {Record<string, { unit: string, v: number }>} */
      const offsets = {};
      for (const x of L.tiles) offsets[x.clipId] = { unit: x.offset.unit, v: x.offset.value };
      const confirm = L.tiles.find((/** @type {any} */ x) => x.removeConfirm);
      const next = {
        ...prev, tiles: L.tiles.map((/** @type {any} */ x) => x.clipId), capture: session.chrome.peek().capture,
        layout: L.layout, spotlightId: L.spotlightId, dock: L.dock, heroRatio: L.heroRatio, split: L.split, offsets,
        clockId: L.clockId, soundId: L.soundId, statsOpen: L.tiles.filter((/** @type {any} */ x) => x.statsOpen).map((/** @type {any} */ x) => x.clipId),
        removeConfirmId: confirm ? confirm.clipId : null, syncMode: L.syncMode, maxVideos: L.maxVideos,
      };
      const key = compareKey(next);
      sessionKey = key;
      if (key === compareKey(prev)) return false;
      ws = { ...ws, tabs: ws.tabs.map((/** @type {any} */ x) => (x.id === prev.id ? next : x)) };
      syncClock(prev);
      return true;
    }
    /** @param {{ kind?: string, render?: { skipCells?: boolean } }} [o] */
    function landSession(o = {}) {
      if (seeding || disposed || !pageReady) return;
      const before = ws;
      let compared = false;
      let mirrored = false;
      sessionDepth++;
      try {
        compared = adoptCompare();
        // The session hears a new clock's rate and length first: they may move the position.
        feedClock();
        mirrored = mirrorSession();
      } finally {
        sessionDepth--;
      }
      const intent = plan.take();
      const kind = intent ? intent.kind : o.kind || (compared ? 'change' : ws !== before ? 'presentation' : undefined);
      if (!kind && !mirrored && !compared) return;
      render({ ...(o.render || {}), kind: /** @type {any} */ (kind) });
    }
    /** @param {() => void} fn @param {{ as?: string, kind?: string, render?: { skipCells?: boolean } }} [o] */
    function inSession(fn, o = {}) {
      sessionDepth++;
      try {
        feedClock();
        if (o.as) plan.expect(/** @type {any} */ (o.as));
        fn();
        if (sessionDepth === 1) feedTiles();
      } finally {
        sessionDepth--;
      }
      if (sessionDepth === 0) landSession(o);
    }
    /** @param {any[]} cmds @param {Parameters<typeof inSession>[1]} [o] */
    const run = (cmds, o) => inSession(() => { for (const c of cmds) session.execute(c); }, o);
    function syncViewport() {
      const a = pictureArea();
      if (!a || seeding) return;
      const key = `${a.w}|${a.h}|${dprNow()}`;
      if (key === fedViewport) return;
      fedViewport = key;
      sessionDepth++;
      try {
        feedClock();
        session.execute({ type: 'setViewport', size: { w: a.w, h: a.h }, dpr: dprNow() });
        mirrorSession();
      } finally {
        sessionDepth--;
      }
    }
    function seedSession() {
      const t = tab();
      const a = pictureArea();
      /** @type {Record<string, { unit: 'frames' | 'ms', value: number }>} */
      const offsets = {};
      for (const id of t.tiles) {
        const off = S.getOffset(t, id);
        offsets[id] = { unit: off.unit, value: off.v };
      }
      seeding = true;
      try {
        session.adoptTab({
          clips: t.tiles.map(clipInput), capture: !!t.capture, maxVideos: t.maxVideos, offsets, statsOpen: t.statsOpen.slice(),
          clockId: t.clockId, soundId: t.soundId, layout: t.layout, spotlightId: t.spotlightId, dock: t.dock,
          heroRatio: t.heroRatio, split: t.split, syncMode: !!t.syncMode, removeConfirmId: t.removeConfirmId,
          prefs: { rate: prefs.rate, volume: prefs.volume, muted: prefs.muted,
            ...(adopted ? {} : { onEnd: /** @type {any} */ (prefs.onEnd) }) },
          clock: t.clockId ? { fps: fps(), frames: t.maxFrame + 1 } : null, frame: t.frame, playing: t.playing,
          viewport: a ? { size: { w: a.w, h: a.h }, dpr: dprNow() } : null,
          // Read before anything copies the session's view over the tab's.
          picture: viewOf(t),
        });
        adopted = true;
        const toastNow = session.chrome.peek().toast;
        lastToastId = toastNow ? toastNow.id : lastToastId;
      } finally {
        seeding = false;
      }
      fedClock = '';
      fedViewport = a ? `${a.w}|${a.h}|${dprNow()}` : '';
      mirroredKey = '';
      fedClips.clear();
      sessionDepth++;
      try {
        feedTiles();
        adoptCompare();
        feedClock();
        mirrorSession();
      } finally {
        sessionDepth--;
      }
      plan.take();
    }
    own(plan.watchPlan(() => { if (!sessionDepth && !seeding && !disposed) landSession(); }));
    const landLater = () => { if (!sessionDepth) landSession(); };
    const fullscreenChrome = new W.VpeWebviewUi.FullscreenChrome(doc, win,
      () => run([{ type: 'toggleFullscreen' }]));
    own(() => fullscreenChrome.dispose());
    const syncFullscreen = () => fullscreenChrome.update(session.chrome.value.fullscreen, session.transport.value.playing);
    own(session.layout.subscribe(landLater));
    own(session.transport.subscribe(() => { landLater(); onLoadingChange(); syncFullscreen(); }));
    own(session.chrome.subscribe((/** @type {any} */ c) => {
      landLater();
      syncFullscreen();
      const t = c.toast;
      if (!t || t.id === lastToastId || seeding) return;
      lastToastId = t.id;
      showToast(t.text, t.ms);
    }));
    seedSession();

    const tp = {
      /** @param {number} f @param {{ pause?: boolean }} [o] */
      seek: (f, o = {}) => run([...(o.pause ? [{ type: 'pause' }] : []), { type: 'seekFrame', frame: f }]),
      /** @param {number} n */
      step: (n) => run([{ type: 'step', frames: n }]),
      /** @param {boolean} on */
      setPlaying: (on) => {
        if (tab().playing === on) return;
        run([{ type: on ? 'play' : 'pause' }]);
      },
    };

    /** @type {any} */
    let controls = null;
    /** @type {any} */
    let ctxMenu = null;
    /** @type {any} */
    let tileMenu = null;
    const setOnEnd = (/** @type {string} */ m, { silent = false } = {}) => {
      run([{ type: 'setOnEnd', mode: m }], { kind: 'prefs' });
      if (rail) rail.refreshOnEnd();
      if (controls) controls.refresh();
      if (!silent) toast(`Autoplay: ${W.VpeAutoplay.label(m)}`);
    };
    const rail = createFolderRail(W, doc, pagePlatform.folder, {
      signal,
      toast,
      onEvent: () => syncCapsule(tab().tiles.length >= 2),
      cfg: env.railCfg || { layout: 'dock', width: 200, column: 'duration', playable: true },
      getOnEnd: onEndNow,
      setOnEnd,
      label: W.VpeAutoplay.label,
      time: () => tab().frame / fps(),
    });

    const abLabel = () => {
      if (ab.a === null && ab.b === null) return 'Off';
      const a = ab.a !== null ? fmt(Math.round(ab.a * fps())) : '—';
      const b = ab.b !== null ? fmt(Math.round(ab.b * fps())) : '—';
      return `${a} → ${b}`;
    };
    let infoSel = 0;
    const facts = (/** @type {string} */ id) => {
      if (engine.facts) return engine.facts(id);
      const c = /** @type {Partial<ClipMeta> & { name: string }} */ (engine.getClip(id) || { id, name: id });
      const t = tab();
      return {
        title: c.name,
        sub: [c.codec, `${c.fps || 24} fps`].filter(Boolean).join(' · '),
        rows: [
          ['Video', [c.codec, `${c.fps || 24} fps`].filter(Boolean).join(', ')],
          ['Duration', `${fmt(t.maxFrame)} (${t.maxFrame + 1} frames)`],
          ['View', t.tiles.length > 1 ? `Compare (${t.tiles.length} videos)` : 'Single video'],
        ],
      };
    };
    const statsClip = (/** @type {string} */ id) => {
      const f = /** @type {any} */ (facts(id));
      const c = /** @type {any} */ (engine.getClip(id) || {});
      return { w: f.width || c.width || 0, h: f.height || c.height || 0, fps: f.fps || c.fps || 0, frames: f.frames || c.frames || 0, codec: f.codec || c.codec || '' };
    };
    let selId = /** @type {string | null} */ (null);
    const selected = () => { const t = tab(); return selId && t.tiles.includes(selId) ? selId : (t.clockId || t.tiles[0]); };
    const cmpViews = {
      cmp: {
        label: 'Compare', button: 'cmp',
        render: (/** @type {any} */ _s, /** @type {any} */ k) => {
          const t = tab();
          const multi = t.tiles.length >= 2;
          const ui = multi ? S.deriveUi(t) : null;
          return UI.h(UI.ComparePanel, {
            rows: compareRows(S, t, engine.getClip).map((r) => {
              const marks = [r.clock ? 'clock' : '', r.sound ? 'sound' : ''].filter(Boolean);
              return {
                id: r.id, letter: r.letter, name: r.name,
                value: `${r.clock ? '⏱ ' : ''}${r.sound && !prefs.muted ? '🔊 ' : ''}${r.offText}`,
                ariaLabel: `${r.letter}: ${r.name}, offset ${r.offLong}${marks.length ? `, ${marks.map((m) => (m === 'clock' ? 'sets the clock' : 'sound on')).join(', ')}` : ''}`,
              };
            }),
            addValue: t.tiles.length < t.maxVideos ? `${t.tiles.length} of ${t.maxVideos}` : null,
            capture: t.capture,
            multi,
            layoutModes: t.tiles.length === 2 ? [['spotlight', 'Spotlight'], ['grid', 'Grid'], ['split', 'Split']] : [['spotlight', 'Spotlight'], ['grid', 'Equal Grid']],
            layout: ui ? ui.effectiveLayout : '',
            showSwap: t.tiles.length === 2,
            syncMode: t.syncMode,
            keepLetter: letterOf(t, t.clockId || t.tiles[0]),
            onOpenVideo: (/** @type {string} */ id) => { selId = id; k.show('cmpVid'); },
            onAdd: () => { k.close(false); act.pickVideo(); },
            onCapture: () => { act.capture(); k.render(); },
            onLayout: (/** @type {string} */ m) => { act.layout(m); k.render(); },
            onSwap: () => { act.swap(); k.render(); },
            onSync: () => { act.sync(); k.render(); },
            onLeave: () => { k.close(false); act.leaveCompare(); },
          });
        },
      },
      cmpVid: {
        label: () => { const t = tab(); const id = selected(); return id ? `${letterOf(t, id)}: ${clipName(id)}` : 'Video'; },
        button: 'cmp', parent: 'cmp',
        render: (/** @type {any} */ _s, /** @type {any} */ k) => {
          const t = tab();
          const id = selected();
          const r = compareRows(S, t, engine.getClip).find((x) => x.id === id) || compareRows(S, t, engine.getClip)[0];
          return UI.h(UI.CompareVideoPanel, {
            letter: r.letter, name: r.name, offText: r.offText, offLong: r.offLong, unit: r.offset.unit,
            hasOffset: !!r.offset.v, clock: r.clock, sound: r.sound, hasAudio: hasAudio(r.id),
            showSwap: t.tiles.length === 2,
            enlargeLabel: t.layout === 'spotlight' && t.spotlightId === r.id ? 'Back to grid' : 'Enlarge tile',
            onBack: () => k.show('cmp'),
            onNudge: (/** @type {number} */ dir) => { act.nudge(r.id, dir); k.render(); },
            onUnit: (/** @type {string} */ u) => { act.offsetUnit(r.id, u); k.render(); },
            onReset: () => { act.resetOffset(r.id); k.render(); },
            onClock: () => { act.setClock(r.id); k.render(); },
            onSound: () => { act.setSound(r.id); k.render(); },
            onSwap: () => { act.swap(); k.render(); },
            onEnlarge: () => { act.enlarge(r.id); k.render(); },
            onReplace: () => { k.close(false); act.replace(r.id); },
            onRemove: () => { k.show('cmp'); act.removeTile(r.id); },
          });
        },
      },
      subs: {
        label: 'Subtitles',
        render: (/** @type {any} */ _s, /** @type {any} */ k) => {
          Promise.resolve().then(() => renderSubs());
          if (!subs) return null;
          return UI.h(UI.SubtitlePanel, {
            mode: k.popover() ? 'popover' : 'page',
            view: subs.state.peek(),
            onBack: () => k.show('main'),
            onSelect: (/** @type {string | null} */ key) => subs.select(key),
            onLoad: () => {
              const tiles = tab().tiles;
              if (tiles.length !== 1) return;
              k.close(false);
              postHost({ type: 'loadSubs', clipId: tiles[0] });
            },
            onSize: (/** @type {number} */ n) => subs.adjustSize(n),
            onSizeReset: () => subs.resetSize(),
            onBackground: (/** @type {string} */ b) => subs.setBackground(b),
            onDelay: (/** @type {number} */ n) => subs.adjustDelay(n),
            onDelayReset: () => subs.resetDelay(),
          });
        },
      },
    };

    const inspectTools = (/** @type {boolean} */ isMulti) => {
      const st = insp.getState();
      const tool = (/** @type {string} */ id, /** @type {string} */ label, /** @type {string} */ title, /** @type {string} */ key,
        /** @type {boolean} */ on, /** @type {() => void} */ run) => ({ id, label, title, key, group: 'inspect', on, run });
      return [
        tool('scopes', 'Scopes', 'Scopes', 'W', !!st.scopes, () => insp.cycleScopes()),
        ...(isMulti ? [] : [tool('pixel-inspector', 'Inspector', 'Pixel inspector', 'X', !!st.inspector, () => insp.cycleInspector())]),
        tool('stats', 'Stats', 'Stats', 'Shift+I', st.stats, () => insp.toggleStats()),
        tool('xray', 'Codec X-ray', 'Codec X-ray', 'Shift+X', st.xray, () => { void insp.toggleXray(); }),
      ];
    };
    /** The clock tile's Live transcode stream, or null when it plays its own pixels. */
    const transcodeInfoNow = () => {
      const t = tab();
      return typeof /** @type {any} */ (engine).transcodeInfo === 'function'
        ? /** @type {any} */ (engine).transcodeInfo(t.clockId || t.tiles[0]) : null;
    };
    /** The height picked under "This video"; kept apart from `prefs.transcodeRes`, the saved global default. */
    let pickedRes = { clipId: '', height: 0 };
    const transcodeClipId = () => tab().clockId || tab().tiles[0] || '';
    const transcodeView = () => {
      const tc = transcodeInfoNow();
      const c0 = /** @type {any} */ (engine.getClip(tab().tiles[0]) || {});
      return {
        mode: prefs.transcodeMode, maxBitrateMbps: prefs.transcodeMaxBitrate, active: !!tc,
        resolution: (tc && tc.transcode && Number(tc.transcode.locked)) || (pickedRes.clipId === transcodeClipId() ? pickedRes.height : 0) || prefs.transcodeRes || 0,
        defaultResolution: prefs.transcodeRes || 0,
        sourceHeight: (tc && tc.stream && Number(tc.stream.sourceHeight)) || (c0 && Number(c0.height)) || 2160,
      };
    };
    const transcodeAct = {
      setMaxBitrate: (/** @type {number} */ r) => { prefs.transcodeMaxBitrate = r; postHost({ type: 'transcodePref', maxBitrateMbps: r }); controls.refresh(); refreshPorts(); },
      setResolution: (/** @type {number} */ h) => { pickedRes = { clipId: transcodeClipId(), height: h }; postHost({ type: 'transcodeResolution', clipId: transcodeClipId(), height: h }); controls.refresh(); refreshPorts(); },
      saveResolution: (/** @type {number} */ h) => { prefs.transcodeRes = h; postHost({ type: 'transcodePref', resolution: h }); controls.refresh(); refreshPorts(); toast('Saved default resolution'); },
      useOriginal: (/** @type {string | undefined} */ id) => { if (id) postHost({ type: 'originalTile', clipId: id }); },
    };
    controls = Panels.create({
      signal,
      picture: W.VpePicture,
      rangeDrag: W.VpeRangeDrag || /** @type {any} */ (globalThis).VpeRangeDrag || null,
      panel: need('panel'),
      sheet: need('sheet'),
      bar: barEl,
      onShow: () => { if (ctxMenu) ctxMenu.close(false); if (tileMenu) tileMenu.close(); },
      onHide: () => { if (subs) subs.endPreview(); renderSubs(); },
      buttons: {
        cog: bar.el.settings, info: bar.el.info, rate: bar.el.rate, tracks: bar.el.tracks, cmp: bar.el.comparePanel,
        stepPrev: bar.el.prevSize, stepNext: bar.el.nextSize, remoteLive: bar.el.remoteLive,
      },
      markOpen: (el, open) => bar.setOpen(el, open),
      views: cmpViews,
      get: () => {
        const t = tab();
        const isMulti = t.tiles.length >= 2;
        const c0 = /** @type {any} */ (engine.getClip(t.tiles[0]) || {});
        const isUrl = !isMulti && (c0.sourceKind === 'url' || c0.kind === 'url');
        const sel = Math.min(infoSel, t.tiles.length - 1);
        return {
          compare: isMulti ? { soundLabel: `from ${letterOf(t, t.soundId || t.tiles[0])}` } : null,
          rate: prefs.rate,
          loop: onEndNow() === 'loop',
          autoplay: { onOpen: prefs.autoplay, mode: onEndNow(), label: W.VpeAutoplay.label(onEndNow()), next: !isMulti && !isUrl },
          jump: JUMP,
          stepButtons,
          stepSize: prefs.stepSize,
          abLabel: abLabel(),
          picture: { mode: t.picMode, pct: Math.round(t.zoom * 100), zoomed: t.zoom !== 1 },
          quality: !isMulti && typeof /** @type {any} */ (engine).quality === 'function' ? /** @type {any} */ (engine).quality(t.tiles[0]) : null,
          tools: [
            ...(isUrl ? [] : [
              isMulti
                ? { id: 'compare', label: 'Compare', note: `${t.tiles.length} videos`, on: true, keepOpen: true, run: () => controls.show('cmp', bar.el.comparePanel) }
                : { id: 'compare', label: t.capture ? 'Pause Compare capture' : 'Start Compare', key: 'Shift+D', on: t.capture, run: () => act.capture() },
            ]),
            ...(rail ? [{ id: 'rail', label: rail.isOpen() ? 'Close Folder Rail' : 'Open Folder Rail', on: rail.isOpen(), run: () => { rail.toggle(); render(); } }] : []),
            ...(insp ? inspectTools(isMulti) : []),
          ],
          ab: {
            items: [
              { label: 'Set Range Start (A)', key: 'A', run: () => act.setA() },
              { label: 'Set Range End (B)', key: 'B', run: () => act.setB() },
              { label: 'Clear A–B Range', key: 'Backspace', run: () => act.clearAB() },
              ...(frameExport ? [
                { label: 'Export frames A–B…', run: () => frameExport.exportAb('exportRange') },
                ...(isUrl ? [] : [
                  { label: 'Export A–B Clip…', ariaLabel: isMulti ? 'Export A–B video for all Compare tiles' : undefined, run: () => frameExport.exportAb('clipRange') },
                  { label: 'Copy ffmpeg command for A–B', run: () => frameExport.exportAb('ffmpegRange') },
                ]),
              ] : []),
            ],
          },
          subsLabel: subs ? subs.state.peek().ccLabel : 'Off',
          audioLabel: 'Default',
          hasSound: hasAudio(t.soundId),
          tracks: { audio: [] },
          facts: facts(t.tiles[sel]),
          infoTabs: isMulti ? { keys: t.tiles.map((/** @type {string} */ _id, /** @type {number} */ i) => S.TILE_KEYS[i]), sel, pick: (/** @type {number} */ i) => { infoSel = i; } } : null,
          canExternal: !isUrl && (!c0.kind || c0.kind === 'file'),
          canUseOriginal: !!(typeof engine.pictureInfo === 'function' && (engine.pictureInfo(t.tiles[sel]) || {}).transcoded),
          transcode: transcodeView(),
        };
      },
      act: {
        stepSize: (/** @type {string} */ v) => { prefs.stepSize = v; drawBar(); controls.refresh(); toast(`Step buttons: ${UI.stepName(v)}`); },
        loop: () => act.loop(),
        setPlayOnOpen: (/** @type {boolean} */ value) => {
          prefs.autoplay = value;
          postHost({ type: 'pref', key: 'autoplay', value });
          controls.refresh();
        },
        setAutoplay: (/** @type {string} */ m) => setOnEnd(m),
        cycleAB: () => markAB(null),
        copyFrame: () => act.copyFrame(),
        // The panel stays as it is while the slider owns the pointer: a redraw would end the drag.
        setRate: (/** @type {number} */ r) => setRate(r, false),
        pickRate: (/** @type {number} */ r) => setRate(r),
        stepRate: (/** @type {number} */ d) => setRate(prefs.rate + d * UI.SPEED_STEP),
        setTranscode: (/** @type {string} */ m) => { prefs.transcodeMode = m; postHost({ type: 'transcodePref', mode: m }); controls.refresh(); toast(`Live transcode: ${m}`); },
        setTranscodeMaxBitrate: transcodeAct.setMaxBitrate,
        setTranscodeResolution: transcodeAct.setResolution,
        saveTranscodeResolution: transcodeAct.saveResolution,
        setPicture: (/** @type {string} */ m) => setPicture(m),
        zoomPicture: (/** @type {number} */ d) => {
          const t = tab();
          const minZ = t.picMode === 'actual' ? S.ZOOM_MIN : 1;
          const z = Math.max(minZ, Math.min(S.ZOOM_MAX, +(t.zoom + d * 0.25).toFixed(2)));
          run([{ type: 'zoomBy', factor: z / t.zoom }]);
          controls.refresh();
        },
        resetPicture: () => { run([{ type: 'resetPicture' }]); controls.refresh(); },
        copyInfo: (/** @type {any} */ d) => { postHost({ type: 'copyText', text: copyInfoText(d) }); toast('Details copied'); },
        useOriginal: () => {
          const t = tab();
          transcodeAct.useOriginal(t.tiles[Math.min(infoSel, t.tiles.length - 1)]);
        },
        copyLink: () => act.copyLink(),
        external: () => postHost({ type: 'external' }),
        extSettings: () => postHost({ type: 'openSettings' }),
        openUrl: () => postHost({ type: 'openUrl' }),
        setQuality: (/** @type {any} */ pick) => postHost({ type: 'quality', clipId: tab().tiles[0], pick }),
      },
    });

    // PlayerMenu listens on the document itself: a second opener here would open the menu twice.
    /** @type {Record<string, () => void>} */
    const menuActions = {
      playPause: () => act.playPause(), loop: () => act.loop(), setA: () => markAB('a', true), setB: () => markAB('b', true),
      clearAB: () => act.clearAB(), copyFrame: () => act.copyFrame(), saveFrame: () => act.saveFrame(),
      copyTime: () => act.copyTime(), startCompare: () => act.capture(),
      addToCompare: () => { if (tab().capture) act.pickVideo(); else act.capture(); },
      keys: () => controls.openSheet(bar.el.settings), cog: () => controls.show('main', bar.el.settings),
    };
    /** The Svelte player draws the menus and sheet: the legacy ones stay shut, as they are hidden and would steal Esc. */
    const svelteUi = () => typeof env.ownsKey === 'function';
    ctxMenu = new W.VpeWebviewUi.PlayerMenu({
      signal,
      suppressed: svelteUi,
      menu: need('ctxmenu'),
      bar: barEl,
      stage: stageEl,
      run: (/** @type {string} */ a) => menuActions[a](),
      getState: () => {
        const t = tab();
        return { ready: true, playing: t.playing, loop: onEndNow() === 'loop', abSet: ab.isSet(), file: true, compareOpen: t.tiles.length >= 2 };
      },
      beforeOpen: () => { controls.closeAll(false); if (tileMenu) tileMenu.close(); },
    });

    if (Grid) {
      tileMenu = new W.VpeWebviewUi.TileMenu({
        menu: tileMenuEl, signal,
        onAction: (/** @type {string} */ a, /** @type {any} */ c) => {
          const id = idOfVid.get(c.tile);
          if (!id || !tab().tiles.includes(id)) return;
          switch (a) {
            case 'playPause': act.playPause(); break;
            case 'setClock': act.setClock(id); break;
            case 'setSound': act.setSound(id); break;
            case 'offset': act.openTile(id); break;
            // The host has no image clipboard: the page copies the tile's PNG itself.
            case 'copyFrame': if (frameExport && hasSnapshot) void frameExport.copyFrame(id); else pagePlatform.files.saveShownFrame(id); break;
            case 'copyTime': act.copyTileTime(id); break;
            case 'replace': act.replace(id); break;
            case 'remove': act.removeTile(id); break;
            case 'add': act.pickVideo(); break;
            case 'leave': act.leaveCompare(); break;
            case 'keys': controls.openSheet(bar.el.settings); break;
            case 'settings': controls.show('main', bar.el.settings); break;
            default: break;
          }
        },
      });
    }
    const openTileMenu = (/** @type {string} */ id, /** @type {number} */ x, /** @type {number} */ y) => {
      const t = tab();
      const off = S.getOffset(t, id);
      controls.closeAll(false);
      ctxMenu.close(false);
      tileMenu.open(x, y, {
        tile: vid(id), letter: letterOf(t, id), playing: t.playing, isClock: t.clockId === id, isSound: t.soundId === id,
        offsetHint: S.formatOffset(off).short, timeHint: fmt(shownOf(t, id).frame), dense: t.tiles.length >= DENSE_FROM,
        canAdd: t.tiles.length < t.maxVideos,
      });
    };

    function setRate(/** @type {number} */ r, refresh = true) {
      run([{ type: 'setRate', rate: UI.clampRate(r) }], { render: { skipCells: true } });
      if (refresh) controls.refresh();
    }
    function setPicture(/** @type {string} */ m) {
      run([{ type: 'setPicture', mode: m }]);
      controls.refresh();
      toast(pictureToastText(m));
    }
    function pictureToastText(/** @type {string} */ m) {
      const P = W.VpePicture;
      if (!P || typeof P.name !== 'function') return m;
      const t = tab();
      const id = t.tiles[0];
      let pct = null;
      try {
        const c = /** @type {any} */ (engine.getClip(id) || {});
        const nat = typeof engine.naturalSize === 'function' ? engine.naturalSize(id) : { width: c.width, height: c.height };
        if (typeof engine.pictureRect === 'function' && nat && nat.width > 0) {
          const { width, height } = stageSize();
          const cell = S.deriveUi(t, { width, height }).cells[0] || { w: width, h: height };
          const r = picRect(id, cell.w, cell.h);
          if (r && r.w > 0) pct = P.percent(r, { w: nat.width, h: nat.height }, Number(win.devicePixelRatio) || 1);
        }
      } catch {}
      return typeof P.pictureToast === 'function' ? P.pictureToast(m, pct, false) : P.name(m);
    }
    function markAB(/** @type {'a' | 'b' | null} */ which, reset = false) {
      const t = tab();
      const sec = t.frame / fps();
      // Cut at the pictures on screen (their own timestamps), not at the clock's slot.
      const cap = captureMark(t);
      const pts = cap ? cap.pts : sec;
      const synthetic = cap ? cap.synthetic : false;
      abPts.set(t.frame, { pts, synthetic });
      if (cap) abTileMarks.set(pts, cap.tiles);
      const v = session.transport.peek().ab;
      const end = which || (!v.a ? 'a' : !v.b ? 'b' : null);
      run([end ? { type: which && reset ? 'setAbMark' : 'toggleAbMark', end } : { type: 'clearAb' }], { kind: 'prefs' });
      controls.refresh();
    }
    function zoomAt(/** @type {number} */ factor, /** @type {number | null} */ cx, /** @type {number | null} */ cy) {
      const a = (cx !== null && cy !== null ? areaAt(cx, cy) : null) || pictureArea();
      if (!a) return;
      const r = stageEl.getBoundingClientRect();
      const at = cx !== null && cy !== null ? { x: cx - r.left - a.x, y: cy - r.top - a.y } : null;
      // The page draws at most S.ZOOM_MAX; the session's own limit (64 device px per video px) may be higher.
      const z = session.layout.peek().picture.zoom;
      run([measureAt(a), { type: 'zoomBy', factor: Math.min(factor, S.ZOOM_MAX / z), ...(at ? { at } : {}) }]);
      controls.refresh();
    }
    const jumpBy = (/** @type {number | string} */ v, /** @type {number} */ dir) => (v === 'frame' ? tp.step(dir) : act.skip(dir * Number(v)));
    const nudgeTarget = () => {
      const h = tileDrag ? tileDrag.hovered() : null;
      const id = h !== null && h !== undefined ? idOfVid.get(h) : null;
      return id && tab().tiles.includes(id) ? id : selected();
    };
    const act = {
      playPause: () => {
        if (vis) vis.forgetResume();
        // The decoders hear it before the N synchronous tile canvas redraws.
        run([{ type: 'togglePlay' }], { render: { skipCells: true } });
        const t = tab();
        paintBar();
        flashPlay(t.playing);
      },
      skip: (/** @type {number} */ sec) => tp.seek(tab().frame + Math.round(sec * fps())),
      skipKey: (/** @type {number} */ sec) => { act.skip(sec); toast(`${sec > 0 ? '+' : ''}${sec} s`); },
      jump: (/** @type {{ dir: number, shift?: boolean }} */ o) => jumpBy(o.shift ? JUMP.shift : JUMP.arrow, o.dir),
      stepButton: (/** @type {number} */ dir) => stepBy(UI, stepPrefs(), dir, { step: (n) => tp.step(n), skip: (sec) => act.skip(sec) }),
      home: () => tp.seek(0),
      end: () => tp.seek(tab().maxFrame, { pause: true }),
      seekTenth: (/** @type {number} */ n) => {
        const pt = seekMapper.fromFraction(n / 10, seekTimeline());
        if (pt && pt.frame !== undefined) tp.seek(pt.frame);
      },
      rateStep: (/** @type {number} */ d) => { setRate(prefs.rate + d * UI.SPEED_STEP); toast(UI.speedText(prefs.rate)); },
      rateSet: (/** @type {number} */ r) => { setRate(r); toast(UI.speedText(prefs.rate)); },
      volumeStep: (/** @type {number} */ d) => { act.volume(prefs.volume + d); toast(`Volume ${Math.round(prefs.volume * 100)}%`); },
      copyTime: () => { frameExport?.copyTimestamp(); },
      copyLink: () => { frameExport?.copyLink(); },
      copyTileTime: (/** @type {string} */ id) => {
        const t = tab();
        const text = `${letterOf(t, id)} ${fmt(shownOf(t, id).frame)}`;
        pagePlatform.files.copyText(text);
        toast(`Copied ${text}`);
      },
      saveFrame: () => { if (frameExport && hasSnapshot && single()) void frameExport.saveFrame(); else pagePlatform.files.saveShownFrame(); },
      prevFrame: () => tp.step(-1),
      nextFrame: () => tp.step(1),
      seek: (/** @type {number} */ f) => tp.seek(f),
      mute: () => {
        if (!hasAudio(tab().soundId)) { toast('No audio track'); return; }
        run([{ type: 'toggleMute' }]);
      },
      volume: (/** @type {number} */ v) => {
        const vol = Math.max(0, Math.min(1, v));
        run([{ type: 'setVolume', volume: vol }, ...(vol === 0 ? [{ type: 'setMuted', muted: true }] : [])]);
      },
      loop: () => {
        run([{ type: 'toggleLoop' }], { kind: 'prefs' });
        if (rail) rail.refreshOnEnd();
        controls.refresh();
      },
      setA: () => markAB('a'),
      setB: () => markAB('b'),
      setMarkAt: (/** @type {'a' | 'b'} */ which, /** @type {number} */ f) => {
        const sec = f / fps();
        abPts.set(f, { pts: sec, synthetic: false });
        run([{ type: 'setAbMark', end: which, frame: f }], { kind: 'prefs' });
        controls.refresh();
      },
      clearAB: () => {
        if (ab.isSet()) run([{ type: 'clearAb' }]);
        else { ab.clear(); abTileMarks.clear(); render(); toast('A–B range cleared'); }
        controls.refresh();
      },
      cycleTime: () => {
        const t = tab();
        if (t.tiles.length === 1 && /** @type {any} */ (engine.getClip(t.tiles[0]) || {}).live) return;
        prefs.timeMode = nextTimeMode(prefs.timeMode); render(); toast(TIME_MODE_NAMES[prefs.timeMode]);
      },
      cyclePicture: () => {
        const t = tab();
        if (t.zoom !== 1 || t.panX !== 0 || t.panY !== 0) { setPicture('fit'); return; }
        setPicture(PICTURE_MODES[(PICTURE_MODES.indexOf(/** @type {any} */ (t.picMode)) + 1) % PICTURE_MODES.length]);
      },
      copyFrame: () => {
        // The host has no image clipboard: the page copies the PNG itself.
        if (frameExport && hasSnapshot && single()) { void frameExport.copyFrame(); return; }
        pagePlatform.files.copyShownFrame(); toast(tab().tiles.length > 1 ? 'View copied' : 'Frame copied');
      },
      cc: () => {
        if (!subs || !single()) return false;
        subsToggle();
        return true;
      },
      scopes: () => { if (!insp) return false; insp.cycleScopes(); return true; },
      fullscreen: () => run([{ type: 'toggleFullscreen' }]),
      info: () => { if (svelteUi()) return false; return controls.toggle('info', bar.el.info); },
      keys: () => {
        if (svelteUi()) { run([{ type: 'toggleShortcuts' }]); return; }
        controls.toggleSheet();
      },
      gotoBox: () => { if (gotoBox) gotoBox.open(); else return false; return true; },
      /** Esc closes the innermost open thing; false when nothing is open, so the key goes to VS Code. */
      escape: () => {
        const t = tab();
        if (tileDrag && tileDrag.isDragging()) { tileDrag.cancel(); return true; }
        if (t.removeConfirmId) { act.disarmRemove(); return true; }
        if (tileMenu && tileMenu.isOpen()) { tileMenu.close(); return true; }
        if (controls.anyOpen()) { controls.closeAll(true); return true; }
        if (ctxMenu.isOpen()) { ctxMenu.close(true); return true; }
        if (noticeBanner && noticeBanner.handleEscape()) return true;
        if (insp && insp.handleEscape()) { controls.refresh(); return true; }
        if (t.syncMode) { act.sync(); return true; }
        if (t.layout === 'spotlight' && t.spotlightId) { act.enlarge(t.spotlightId); return true; }
        if (t.capture) { act.capture(); return true; }
        return false;
      },
      capture: () => run([{ type: 'toggleCapture' }]),
      split: () => run([{ type: 'toggleSplit' }]),
      sync: () => {
        run([{ type: 'toggleSyncMode' }]);
        toast(tab().syncMode ? 'Sync offsets: nudge each tile with − / +, Esc to finish' : 'Sync offsets off');
      },
      layout: (/** @type {string} */ m) => {
        const t = tab();
        const mode = S.normalizeLayout(m);
        if (!mode || mode === t.layout) return;
        run([{ type: 'setLayout', layout: mode }]);
        const ui = S.deriveUi(tab());
        if (ui.isMulti) announce(`Layout: ${ui.layoutLabel}`);
      },
      enlarge: (/** @type {string} */ id) => run([{ type: 'toggleEnlarge', clipId: id }]),
      swap: () => {
        const t = tab();
        if (t.tiles.length !== 2) return false;
        run([{ type: 'swapSides' }]);
        const n = tab();
        announce(`Swapped: ${clipName(n.tiles[0])} is A, ${clipName(n.tiles[1])} is B`);
        return true;
      },
      move: (/** @type {string} */ id, /** @type {number} */ d) => {
        const t = tab();
        const from = t.tiles.indexOf(id);
        const to = from + d;
        if (from < 0 || to < 0 || to >= t.tiles.length) return;
        run([{ type: 'moveTile', from, to }]);
        announce(`Moved ${clipName(id)} to ${S.TILE_KEYS[to]}`);
      },
      removeTile: (/** @type {string} */ id) => {
        const t = tab();
        if (t.tiles.length <= 1 || !t.tiles.includes(id)) return;
        run([{ type: 'removeClip', clipId: id }]);
        if (tab().tiles.length > 1 && !tab().tiles.includes(id)) toast(`Removed ${clipName(id)}`);
      },
      disarmRemove: () => run([{ type: 'setRemoveConfirm', clipId: null }]),
      offsetUnit: (/** @type {string} */ id, /** @type {string} */ u) => run([{ type: 'setOffsetUnit', clipId: id, unit: u }]),
      resetOffset: (/** @type {string} */ id) => {
        run([{ type: 'resetOffset', clipId: id }]);
        toast(`${letterOf(tab(), id)} in step`);
      },
      heroRatio: (/** @type {number} */ r) => run([{ type: 'setHeroRatio', ratio: r }]),
      removeClick: (/** @type {string} */ id) => {
        const t = tab();
        if (t.tiles.length > 2 && t.removeConfirmId !== id) { run([{ type: 'setRemoveConfirm', clipId: id }]); announce(`Remove ${clipName(id)}? Click again to remove`); return; }
        act.removeTile(id);
      },
      nudge: (/** @type {string} */ id, /** @type {number} */ d) => {
        run(Array.from({ length: Math.abs(Math.round(d)) }, () => ({ type: 'nudgeOffset', clipId: id, direction: d < 0 ? -1 : 1 })));
        const t = tab();
        announce(`${letterOf(t, id)} ${S.formatOffset(S.getOffset(t, id)).long}`);
      },
      setClock: (/** @type {string} */ id) => {
        if (tab().clockId === id || !tab().tiles.includes(id)) return;
        run([{ type: 'setClock', clipId: id }]);
        announce(`${letterOf(tab(), id)} sets the clock`);
      },
      setSound: (/** @type {string} */ id) => {
        if (!hasAudio(id)) { toast(`No audio track in ${letterOf(tab(), id)}`); return; }
        const was = tab().soundId;
        if (was === id) {
          run([{ type: 'toggleMute' }]);
          toast(prefs.muted ? 'Muted' : `Sound from ${letterOf(tab(), id)}`);
          return;
        }
        run([{ type: 'setMuted', muted: false }, { type: 'setSound', clipId: id }]);
        toast(`Sound from ${letterOf(tab(), id)}`);
      },
      toggleStats: (/** @type {string} */ id) => run([{ type: 'toggleTileStats', clipId: id }]),
      openTile: (/** @type {string} */ id) => { selId = id; controls.show('cmpVid', bar.el.comparePanel); },
      replace: (/** @type {string} */ id) => run([{ type: 'pickReplacement', clipId: id }]),
      leaveCompare: () => {
        const t = tab();
        if (t.tiles.length < 2) return;
        run([{ type: 'leaveCompare', keepId: t.clockId || t.tiles[0] }]);
      },
      minus: () => { if (tab().tiles.length >= 2) act.nudge(nudgeTarget(), -1); else zoomAt(1 / ZOOM_STEP, null, null); },
      plus: () => { if (tab().tiles.length >= 2) act.nudge(nudgeTarget(), 1); else zoomAt(ZOOM_STEP, null, null); },
      zoomAt: (/** @type {number} */ factor, /** @type {number} */ cx, /** @type {number} */ cy) => zoomAt(factor, cx, cy),
      resetView: () => run([{ type: 'resetPicture' }]),
      pickVideo: () => run([{ type: 'pickVideo' }]),
      nextVideo: () => goNeighbour(rail, pagePlatform.capabilities, postHost, 1),
      prevVideo: () => goNeighbour(rail, pagePlatform.capabilities, postHost, -1),
    };
    const openPicker = () => { if (rail) rail.open(); else act.pickVideo(); };
    /** @type {Record<string, (...a: any[]) => any>} */
    const dispatchTable = act;
    /** @type {Record<string, (arg: any, e: any) => any>} */
    const keyTable = {};
    for (const [name, f] of Object.entries(act)) {
      const fn = /** @type {(...a: any[]) => any} */ (f);
      keyTable[name] = (/** @type {any} */ arg) => (arg === undefined ? fn() : fn(arg));
    }
    keyTable.skip = (/** @type {number} */ sec) => act.skipKey(sec);
    keyTable.fullscreen = (/** @type {any} */ _arg, /** @type {any} */ e) => { if (!e || !e.repeat) act.fullscreen(); };

    /** @returns {import('./ui/input/TileGestures').SplitInfo | null} */
    const splitInfo = () => {
      const t = tab();
      const pic = stage.splitPicture();
      if (t.layout !== 'split' || t.tiles.length !== 2 || !pic) return null;
      return { tiles: [vid(t.tiles[0]), vid(t.tiles[1])], picX: pic.x, picW: pic.w, ratio: t.split };
    };

    /** @type {{ order: string[], dock: string, video: number, dx: number, dy: number } | null} */
    let preview = null;
    /** @type {{ rect: { x: number, y: number, w: number, h: number }, label: string } | null} */
    let skeleton = null;
    const dragOrder = () => {
      const t = tab();
      const ids = t.layout === 'spotlight' && t.spotlightId ? [t.spotlightId, ...t.tiles.filter((x) => x !== t.spotlightId)] : t.tiles;
      return ids.map(vid);
    };
    const tabFor = (/** @type {number[]} */ order, /** @type {string} */ dock) => {
      const t = tab();
      const ids = order.map((v) => /** @type {string} */ (idOfVid.get(v)));
      return { ...t, tiles: ids, dock, spotlightId: t.layout === 'spotlight' ? ids[0] : null };
    };
    const stageSize = () => ({ width: stageEl.clientWidth || 680, height: stageEl.clientHeight || 370 });
    const isZoomed = () => {
      const t = tab();
      if (t.zoom !== 1 || t.panX !== 0 || t.panY !== 0) return true;
      if (t.picMode === 'fit' || t.picMode === 'stretch' || typeof engine.pictureRect !== 'function') return false;
      const { width, height } = stageSize();
      const r = picRect(t.tiles[0], width, height);
      return !!r && (r.w > width + 0.5 || r.h > height + 0.5);
    };
    const tileDrag = Grid ? inputAdapter.bindTiles({ stage: stageEl, cells: cellsEl, win }, {
      layout: () => ({ mode: S.deriveUi(tab()).effectiveLayout, dock: tab().dock }),
      order: dragOrder,
      cellsFor: (/** @type {readonly number[]} */ order, /** @type {string} */ dock) => S.deriveUi(tabFor([...order], dock), stageSize()).cells
        .map((/** @type {any} */ c) => ({ x: c.x, y: c.y, w: c.w, h: c.h, tiles: [vid(c.clipId)] })),
      isZoomed,
      detectEdgeDock: (/** @type {number} */ px, /** @type {number} */ py, /** @type {number} */ w, /** @type {number} */ h) => Grid.detectEdgeDock(px, py, w, h),
      moveTile: (/** @type {readonly number[]} */ order, /** @type {number} */ from, /** @type {number} */ to) => Grid.moveTile([...order], from, to),
      split: splitInfo,
      hoverChange: (/** @type {number | null} */ _next, /** @type {number | null} */ prev) => {
        const t = tab();
        if (prev !== null && t.removeConfirmId && idOfVid.get(prev) === t.removeConfirmId) act.disarmRemove();
      },
      openMenu: (/** @type {number} */ tile, /** @type {number} */ x, /** @type {number} */ y) => {
        // One video: PlayerMenu's own document listener opens the player menu.
        if (!tileMenu || tab().tiles.length < 2) return false;
        const id = idOfVid.get(tile);
        if (!id) return false;
        openTileMenu(id, x, y);
        return true;
      },
      busy: (/** @type {boolean} */ busy) => {
        if (!busy) return;
        controls.closeAll(false);
        ctxMenu.close(false);
        if (tileMenu) tileMenu.close();
        if (tab().removeConfirmId) act.disarmRemove();
      },
      preview: (/** @type {any} */ p) => {
        preview = { order: p.order.map((/** @type {number} */ v) => /** @type {string} */ (idOfVid.get(v))), dock: p.dock, video: p.video, dx: p.dx, dy: p.dy };
        skeleton = p.skeleton ? { rect: p.skeleton.rect, label: p.skeleton.label } : null;
        render();
      },
      commitOrder: (/** @type {number[]} */ order) => {
        preview = null;
        skeleton = null;
        const ids = order.map((v) => /** @type {string} */ (idOfVid.get(v)));
        const t = tab();
        inSession(() => {
          for (const [from, to] of movesTo(t.tiles, ids)) session.execute({ type: 'moveTile', from, to });
          if (t.layout === 'spotlight' && session.layout.peek().spotlightId !== ids[0]) session.execute({ type: 'toggleEnlarge', clipId: ids[0] });
        });
        const moved = ids.find((id, i) => t.tiles[i] !== id);
        if (t.layout === 'spotlight' && t.spotlightId !== ids[0]) announce(`${clipName(ids[0])} in Spotlight`);
        else if (moved) announce(`Moved ${clipName(moved)} to ${letterOf(tab(), moved)}`);
      },
      commitDock: (/** @type {string} */ edge) => {
        preview = null;
        skeleton = null;
        run([{ type: 'setDock', dock: edge }]);
        announce(`Spotlight docked ${edge}`);
      },
      cancel: () => { preview = null; skeleton = null; render(); },
    }) : null;

    let panLast = { dx: 0, dy: 0 };
    /** @type {any} */
    let panArea = null;
    const ratioFrom = (/** @type {{ clientX: number, clientY: number }} */ ev) => {
      const r = stageEl.getBoundingClientRect();
      const w = Math.max(1, r.width - S.GAP), h = Math.max(1, r.height - S.GAP);
      return spotlightRatioAt(tab().dock, ev.clientX - r.left, ev.clientY - r.top, w, h);
    };
    const wheelPan = inputAdapter.bindStage({ stage: stageEl, splitter: stage.el.splitter, divider: stage.el.divider, win }, {
      isPlaying: () => tab().playing,
      isZoomed,
      isBlocked: () => !!(tileDrag && tileDrag.isDragging()),
      stepWheel: (/** @type {number} */ dir, /** @type {boolean} */ shift) => jumpBy(shift ? JUMP.wheelShift : JUMP.wheel, dir),
      zoomWheel: (/** @type {number} */ factor, /** @type {number} */ cx, /** @type {number} */ cy) => zoomAt(factor, cx, cy),
      panStart: (/** @type {{ clientX: number, clientY: number }} */ e) => {
        panLast = { dx: 0, dy: 0 };
        panArea = areaAt(e.clientX, e.clientY) || pictureArea();
        return true;
      },
      panMove: (/** @type {number} */ dx, /** @type {number} */ dy) => {
        const ddx = dx - panLast.dx, ddy = dy - panLast.dy;
        panLast = { dx, dy };
        run([...(panArea ? [measureAt(panArea)] : []), { type: 'panBy', dx: ddx, dy: ddy }]);
      },
      splitter: {
        canStart: () => tab().layout === 'spotlight',
        dragTo: (/** @type {{ clientX: number, clientY: number }} */ at) => act.heroRatio(ratioFrom(at)),
        key: (/** @type {KeyboardEvent} */ e) => {
          const next = spotlightKeyRatio(e, tab().dock, tab().heroRatio, 0.1, 0.9);
          if (next === null) return false;
          act.heroRatio(next);
          return true;
        },
        reset: () => act.heroRatio(S.HERO_DEFAULT),
      },
      divider: {
        dragTo: (/** @type {{ clientX: number }} */ at) => {
          const r = splitRatioAt(at.clientX, stageEl.getBoundingClientRect(), stage.splitPicture());
          if (r !== null) run([{ type: 'setSplit', ratio: r }]);
        },
        key: (/** @type {KeyboardEvent} */ e) => {
          const next = splitKeyRatio(e, tab().split);
          if (next === null) return false;
          run([{ type: 'setSplit', ratio: Math.max(0, Math.min(1, next)) }]);
          return true;
        },
      },
    });
    const consumeDragClick = () => (tileDrag && tileDrag.wasRecentDrag()) || (wheelPan && wheelPan.wasRecentDrag());

    const vis = Input ? Input.createVisibilityController({
      doc, win, playback: transport.createVisibilityPlayback(!doc.hidden),
      isPlaying: () => tab().playing,
      onAutoPause: () => tp.setPlaying(false),
      onAutoResume: () => tp.setPlaying(true),
      onHideCleanup: () => {
        if (bar.scrub) bar.scrub.cancel(true);
        if (tileDrag) tileDrag.cancel();
        if (wheelPan) wheelPan.cancel();
      },
    }) : null;
    if (vis) cleanups.push(() => vis.dispose());
    /** @type {any} */
    let gotoBox = null;
    if (Input) {
      const boxEl = doc.createElement('div');
      boxEl.id = 'goto';
      boxEl.hidden = true;
      boxEl.innerHTML = '<input id="gotoInput" type="text" autocomplete="off" spellcheck="false" aria-label="Go to frame, time or percent" placeholder="Frame, 1:23.4 or 50%">';
      stageEl.appendChild(boxEl);
      cleanups.push(() => { if (boxEl.parentNode) boxEl.parentNode.removeChild(boxEl); });
      gotoBox = Input.createGotoBox({
        doc, win, inputEl: boxEl.querySelector('input'), boxEl,
        getClipMeta: () => { const t = tab(); return { fps: fps(), duration: t.maxFrame / fps(), frames: t.maxFrame + 1, current: t.frame }; },
        onSeek: (/** @type {any} */ g) => tp.seek('frame' in g ? g.frame : Math.round(g.time * fps()), { pause: true }),
        onToast: toast,
        formatTime: clockText,
      });
      cleanups.push(() => gotoBox.dispose());
    }

    const hasSnapshot = typeof engine.snapshot === 'function';
    const engineFn = (/** @type {string} */ name) => {
      const e = /** @type {any} */ (engine);
      return typeof e[name] === 'function' ? (/** @type {any[]} */ ...a) => e[name](...a) : undefined;
    };
    const toolEngine = {
      statsText: engineFn('statsText'), packetIndex: engineFn('packetIndex'), chapters: engineFn('chapters'),
      pixelAt: engineFn('pixelAt'),
      snapshot: hasSnapshot ? (/** @type {string} */ id) => {
        const bytes = (/** @type {any} */ s) => (s && s.data !== undefined ? s.data : s);
        // Live transcode: the exact frame comes from the extension host, so the still is a promise.
        const s = /** @type {any} */ (engine).snapshot(id, shownOf(tab(), id).frame);
        return s && typeof s.then === 'function' ? s.then(bytes) : bytes(s);
      } : undefined,
      /** Waits for the frame the decoder really presented: VFR or gapped video can land on a neighbour. */
      showFrame: (/** @type {string} */ id, /** @type {number} */ k, /** @type {any} */ opts) => {
        if (typeof engine.showFrame !== 'function') {
          tp.seek(k, { pause: true });
          return shownOf(tab(), id).frame;
        }
        tp.setPlaying(false);
        const signal = opts && opts.signal;
        return Promise.resolve(/** @type {any} */ (engine).showFrame(id, k, { signal })).then((/** @type {any} */ f) => {
          if (typeof f !== 'number' || !Number.isFinite(f)) return null;
          const t = tab();
          if (!disposed && !(signal && signal.aborted) && t.tiles.includes(id)) {
            // The decoder is there already: nothing is told back.
            inSession(() => session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0], frame: clockFrameOf(t, id, f) }));
          }
          return f;
        });
      },
    };
    /** @param {string} [tool] */
    const exactTool = (tool) => {
      if (!notices || typeof engine.pictureInfo !== 'function') return;
      const id = tab().tiles[0];
      const own = /** @type {any} */ (engine).exactFrames;
      if (tool && typeof own === 'function' && own(id, tool)) return;
      const info = engine.pictureInfo(id);
      if (info) notices.maybeShowReducedRes(info);
    };
    const snapshotState = () => {
      const t = tab();
      return {
        ...pagePlatform.state.load(), ...playbackPrefsNow(), clipId: clockOf(t), time: t.frame / fps(),
        dismissals: notices ? notices.getDismissals() : saved.dismissals || {},
        subs: subs ? subs.saved() : saved.subs,
      };
    };
    const persist = () => { if (!disposed) pagePlatform.state.saveSoon(snapshotState()); };
    const playbackPrefsNow = () => ({
      volume: prefs.volume, rate: prefs.rate, muted: prefs.muted, timeMode: prefs.timeMode, stepSize: prefs.stepSize,
      subSize: prefs.subSize, subBg: prefs.subBg,
    });
    const stageEls = /** @type {any[]} */ ([]);
    const ownEl = (/** @type {string} */ tag, /** @type {string} */ cls) => {
      const x = doc.createElement(tag);
      x.id = cls;
      x.className = cls;
      x.hidden = true;
      stageEl.appendChild(x);
      stageEls.push(x);
      return x;
    };
    cleanups.push(() => { for (const x of stageEls.splice(0)) if (x.parentNode) x.parentNode.removeChild(x); });
    const noticeEl = $('notice');
    if (noticeEl) {
      const pageNotices = notices = plan.notices.open({ dismissals: saved.dismissals, onDismiss: () => persist() });
      own(() => pageNotices.dispose());
      noticeBanner = new UI.NoticeBanner({
        el: noticeEl, notices: pageNotices, returnFocus: () => bar.el.play, signal,
        announce: (/** @type {string} */ t) => (live ? live.announce(t) : announce(t)),
      });
    }
    const calloutEl = $('capCallout');
    if (calloutEl) {
      callout = new UI.Callout({
        el: calloutEl, signal, announce,
        place: (/** @type {HTMLElement} */ el) => {
          const r = bar.el.capture.getBoundingClientRect ? bar.el.capture.getBoundingClientRect() : null;
          if (r && r.width) {
            el.style.left = `${Math.max(8, r.right - el.offsetWidth)}px`;
            el.style.top = `${Math.max(8, r.top - el.offsetHeight - 8)}px`;
          }
          if (typeof UI.positionAnchored !== 'function') return undefined;
          UI.showTopLayer(el);
          const stop = UI.positionAnchored(bar.el.capture, el, { placement: 'top-end', offset: 8 });
          return () => { stop(); UI.hideTopLayer(el); };
        },
      });
    }
    const iw = env.inspectWidgets || {};
    insp = new UI.InspectionTools({
      engine: {
        statsText: toolEngine.statsText || null, packetIndex: toolEngine.packetIndex || null,
        chapters: toolEngine.chapters || null, pixelAt: toolEngine.pixelAt || null,
      },
      widgets: iw,
      statsEl: iw.stats || $('stats') || ownEl('pre', 'stats'),
      // The Svelte player's stats card hears the same text, once it asked for its ports.
      statsSink: { set: (/** @type {string} */ text) => ports?.inspection.set(text), hide: () => ports?.inspection.hide() },
      signal,
      activeClip: () => (single() ? tab().tiles[0] : nudgeTarget()) ?? null,
      time: () => tab().frame / fps(),
      toast,
      seek: (/** @type {number} */ sec) => tp.seek(Math.round(sec * fps())),
      copyText: (/** @type {string} */ text) => pagePlatform.files.copyText(text),
      beforeInspect: exactTool,
      isSingle: single,
      onChange: () => { if (ports && !disposed) { ports.tools.refresh(); ports.inspection.refresh(); } },
    });
    frameExport = new UI.FrameCapture({
      engine: { snapshot: toolEngine.snapshot || null, showFrame: toolEngine.showFrame },
      files: pagePlatform.files,
      clipboard: pagePlatform.clipboard,
      events: pagePlatform,
      signal,
      timers: win,
      context: (/** @type {string | undefined} */ clipId) => {
        const t = tab();
        const id = clipId !== undefined && t.tiles.includes(clipId) ? clipId : (t.clockId || t.tiles[0]);
        if (!id) return null;
        const f = shownOf(t, id).frame;
        const r = clipFps(id);
        return { clipId: id, frame: f, t: f / r, fps: r, compare: t.tiles.length > 1 };
      },
      tiles: () => tab().tiles,
      toast,
      pause: () => tp.setPlaying(false),
      beforeSnapshot: exactTool,
      range: (/** @type {string} */ kind) => (kind === 'clipRange' ? ab.presentationRange() : ab.exportRange(fps(), tab().maxFrame + 1)),
      clipRanges: clipRangesNow,
      refuse: () => { notices?.showClipRefusal(); },
    });
    {
      const Sess = W.VpeSession;
      const subsEl = $('subs');
      const settings = subsSettings = new Sess.SubtitleSettings({ sizePct: prefs.subSize, background: prefs.subBg },
        (/** @type {{ sizePct: number, background: string }} */ look) => { prefs.subSize = look.sizePct; prefs.subBg = look.background; });
      const selectStream = engineFn('selectSubtitleStream');
      subs = new Sess.SubtitleSession({
        settings,
        uiLocale: (win.navigator && win.navigator.language) || 'en',
        saved: saved.subs && saved.subs.clip === undefined
          ? { clip: saved.clipId, delayMs: saved.subs.delayMs }
          : saved.subs,
        decoders: { selectEmbedded: (/** @type {string} */ clipId, /** @type {any} */ id) => { if (selectStream) selectStream(clipId, id); } },
        feedback: { toast: (/** @type {string} */ t) => toast(t), log: () => {} },
      });
      own(() => subs.dispose());
      const layer = subsEl ? UI.createSubtitleOverlay(subsEl, { rgba: Sess.bitmapRgba, box: Sess.bitmapBox }) : null;
      if (layer) cleanups.push(() => layer.dispose());
      subsView = new UI.SubtitleView({
        subs, layer, signal,
        engine: { subtitleFrame: engineFn('subtitleFrame') || null, subtitlePicture: engineFn('subtitlePicture') || null },
        shot: () => {
          const t = tab();
          return t.tiles.length === 1 ? { clipId: t.tiles[0], seconds: t.frame / fps() } : null;
        },
        picture: (/** @type {string} */ id) => {
          const sr = stageEl.getBoundingClientRect();
          const { width, height } = stageSize();
          const r = typeof engine.pictureRect === 'function' ? picRect(id, width, height) : { x: 0, y: 0, w: width, h: height };
          return r && r.w > 0 && r.h > 0 ? { left: sr.left + r.x, top: sr.top + r.y, width: r.w, height: r.h } : null;
        },
        stage: () => stageEl.getBoundingClientRect(),
        covers: () => {
          const panelEl = $('panel');
          return [
            { rect: !doc.body.classList.contains('idle') && barEl.getBoundingClientRect ? barEl.getBoundingClientRect() : null, gap: 0 },
            {
              rect: controls && controls.view() === 'subs' && panelEl && panelEl.classList.contains('popover') && !panelEl.hidden
                && panelEl.getBoundingClientRect ? panelEl.getBoundingClientRect() : null,
              gap: 8,
            },
          ];
        },
        onInactive: () => { if (controls.view() === 'subs') controls.close(false); },
        toggleMenu: () => { if (controls.view() === 'subs') controls.close(true); else controls.show('subs', bar.el.settings); },
      });
      subs.setActive(single());
      subs.setClip(tab().tiles[0] || null);
      let firstState = true;
      own(subs.state.subscribe(() => {
        if (firstState) { firstState = false; return; }
        if (disposed) return;
        drawBar();
        controls.refresh();
        renderSubs();
        persist();
      }));
    }
    function subsToggle() { subsView?.toggleCaptions(); }
    function renderSubs() { if (!disposed) subsView?.render(); }
    const pickPixel = (/** @type {any} */ e, /** @type {string} */ id) => {
      const t = tab();
      const sr = stageEl.getBoundingClientRect();
      const { width, height } = stageSize();
      const pic = typeof engine.pictureRect === 'function'
        ? picRect(id, width, height) : { x: 0, y: 0, w: width, h: height };
      const c = /** @type {any} */ (engine.getClip(id) || {});
      const nat = typeof engine.naturalSize === 'function' ? engine.naturalSize(id) : { width: c.width || pic.w, height: c.height || pic.h };
      if (!(pic.w > 0 && pic.h > 0)) return false;
      const x = Math.floor(((e.clientX - sr.left - pic.x) / pic.w) * nat.width);
      const y = Math.floor(((e.clientY - sr.top - pic.y) / pic.h) * nat.height);
      return insp.pickAt(x, y);
    };

    /** @param {any} p */
    const applySharedPrefs = (p) => {
      if (p.timeMode !== undefined) prefs.timeMode = p.timeMode;
      if (p.stepSize !== undefined) prefs.stepSize = p.stepSize;
      if (p.subSize !== undefined) prefs.subSize = p.subSize;
      if (p.subBg !== undefined) prefs.subBg = p.subBg;
      /** @type {any} */
      const shared = {};
      if (p.volume !== undefined) shared.volume = p.volume;
      if (p.rate !== undefined) shared.rate = UI.clampRate(p.rate);
      inSession(() => session.handleHostEvent({ type: 'prefs', prefs: shared }), { kind: 'prefs' });
      // Order: the subtitle look redraws the bar, which reads the session rate and volume.
      if (subsSettings && (p.subSize !== undefined || p.subBg !== undefined)) {
        subsSettings.applyShared({ sizePct: p.subSize, background: p.subBg });
      }
      controls.refresh();
    };
    /** @param {any} p */
    const applyLivePrefs = (p) => {
      if (typeof p.autoplay === 'boolean') prefs.autoplay = p.autoplay;
      if (p.jump) {
        for (const k of /** @type {const} */ (['arrow', 'shift', 'ctrl', 'wheel', 'wheelShift'])) {
          const v = p.jump[k];
          if (v === 'frame') JUMP[k] = 'frame';
          else if (Number(v) > 0) JUMP[k] = Number(v);
        }
      }
      if (p.stepButtons) stepButtons = p.stepButtons;
      if (p.transcode) prefs.transcodeMode = p.transcode;
      if (p.transcodeMaxBitrate !== undefined) prefs.transcodeMaxBitrate = p.transcodeMaxBitrate;
      if (p.transcodeResolution !== undefined) prefs.transcodeRes = p.transcodeResolution;
      drawBar();
      controls.refresh();
    };
    /** @param {{ onEnd: string | null, rail: any } | null} carry @param {boolean} fromAutoNext */
    const adoptFolder = (carry, fromAutoNext) => {
      if (carry && carry.onEnd) setOnEnd(carry.onEnd, { silent: true });
      if (rail && carry && carry.rail) rail.adopt(carry.rail);
      if (fromAutoNext) run([{ type: 'seekFrame', frame: 0 }, { type: 'play' }]);
    };
    cleanups.push(pagePlatform.subscribe((e) => {
      switch (e.type) {
        case 'sharedPrefs': applySharedPrefs(e.prefs); return;
        case 'livePrefs': applyLivePrefs(e.prefs); return;
        case 'folderHandoff': adoptFolder(e.carry, e.fromAutoNext); return;
        case 'pauseForTest':
          if (tab().playing) { tp.setPlaying(false); toast('Paused while ffmpeg is tested', 3000); }
          return;
        case 'visibility': if (vis) vis.setVisible(e.visible, e.active); return;
        case 'fullscreenConfirm': confirmFullscreen(e.pending); return;
        case 'noticeDismissed':
          if (notices) { notices.markDismissed(e.kind); notices.hide(e.kind); }
          persist();
          return;
        case 'openStatus': if (overlay) overlay.onStatus(e.text, { started: false }); return;
        case 'openError': if (overlay) overlay.showError({ message: e.message, hint: e.hint, action: e.action }); return;
        case 'subtitleFiles': if (subs) subs.addFiles(e); return;
        default: return;
      }
    }));
    pagePlatform.seedPrefs(playbackPrefsNow());
    flushPage = () => { pagePlatform.state.saveNow(snapshotState()); };
    if (rail && pagePlatform.launch.folder) adoptFolder(pagePlatform.launch.folder, false);
    const overlayEl = $('overlay');
    if (overlayEl) {
      overlay = new UI.LifecycleOverlay({
        el: overlayEl, signal, announce, onAction: (/** @type {string} */ id) => postHost({ type: 'action', id }),
      });
    }
    let lastTileSizeKey = /** @type {string | null} */ (null);
    const tileNow = () => {
      const t = tab();
      const ui = S.deriveUi(t, stageSize());
      const c = ui.cells[0];
      if (!c) return null;
      const dpr = win.devicePixelRatio || 1;
      const pic = !ui.isMulti && typeof engine.pictureRect === 'function'
        ? picRect(c.clipId, c.w, c.h)
        : null;
      const w = Math.round((pic && pic.w > 0 ? pic.w : c.w) * dpr);
      const h = Math.round((pic && pic.h > 0 ? pic.h : c.h) * dpr);
      const tiles = ui.isMulti
        ? ui.cells.map((/** @type {any} */ x) => ({ clipId: x.clipId, w: Math.round(x.w * dpr), h: Math.round(x.h * dpr) }))
        : undefined;
      return { w, h, n: ui.n, layout: ui.effectiveLayout, zoom: t.zoom, rate: prefs.rate, actual: t.picMode === 'actual', ...(tiles ? { tiles } : {}) };
    };
    const checkTileSize = () => {
      const tile = tileNow();
      const key = tile ? JSON.stringify(tile) : '';
      if (key === lastTileSizeKey) return;
      lastTileSizeKey = key;
      if (tile) pagePlatform.reportTileSize(tileNow, prefs.transcodeMode !== 'always');
    };
    let lastSeedId = /** @type {string | null} */ (null);
    const seedClip = () => {
      const t = tab();
      if (t.tiles.length !== 1 || t.tiles[0] === lastSeedId) return;
      lastSeedId = t.tiles[0];
      if (insp) insp.refresh({ clipChanged: true });
      if (!pagePlatform.folder) return;
      const c = /** @type {any} */ (engine.getClip(lastSeedId) || {});
      const r = c.fps || fps();
      pagePlatform.folder.clipReady(rail
        ? { duration: (c.frames || t.maxFrame + 1) / r, width: c.width, height: c.height, codec: c.codec }
        : undefined);
    };

    const INSPECT_KEYS = new Set(['w', 'W', 'x', 'X', 'I', '{', '}', 'PageUp', 'PageDown']);
    const toolKey = (/** @type {any} */ e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) {
        // AltGr types { } on many layouts: the inspection controller accepts it.
        if (!(e.getModifierState && e.getModifierState('AltGraph'))) return false;
      }
      if (e.shiftKey && (e.key === 'C' || e.key === 'c') && !e.ctrlKey && !e.altKey) { act.copyLink(); return true; }
      if (insp && INSPECT_KEYS.has(e.key) && insp.handleKey(e)) { controls.refresh(); return true; }
      return !!subsView && subsView.handleKey(e);
    };

    const keyTarget = env.keyTarget || doc;
    /** @type {KeyboardEvent | null} */
    let unlockKey = null;
    inputAdapter.bindKeyboard(keyTarget, {
      ownsKey(e) {
        if (env.ownsKey && env.ownsKey(e)) return true;
        if (W.VpeModes?.ownsKey) return W.VpeModes.ownsKey(e);
        const target = /** @type {HTMLElement | null} */ (e.target);
        return !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      },
      handleToolKey: toolKey,
      dispatch(shortcut, event) {
        if (event === unlockKey && shortcut.action === 'mute') return true;
        if (shortcut.action === 'ctrlJump') { jumpBy(JUMP.ctrl, shortcut.arg); return true; }
        if (shortcut.action === 'copyFrame') { act.copyFrame(); return true; }
        const handler = keyTable[shortcut.action];
        return typeof handler === 'function' && handler('arg' in shortcut ? shortcut.arg : undefined, event) !== false;
      },
      onUnhandledEscape(e) { fullscreenChrome.onUnhandledEscape(e); },
    });

    const dropHintEl = $('dropHint');
    let dragDepth = 0;
    const hasDropUri = (/** @type {any} */ dt) => {
      const fileOnly = tab().tiles.every((/** @type {string} */ id) => {
        const c = /** @type {any} */ (engine.getClip(id) || {});
        return (c.sourceKind || c.kind || 'file') === 'file';
      });
      if (!fileOnly || !dt || !dt.types) return false;
      const types = Array.from(dt.types);
      return types.includes('text/uri-list') || types.includes('application/vnd.code.uri-list') || types.includes('resourceurls');
    };
    const dropUris = (/** @type {any} */ dt) => {
      if (!dt || typeof dt.getData !== 'function') return [];
      const out = /** @type {string[]} */ ([]);
      for (const k of ['application/vnd.code.uri-list', 'text/uri-list']) {
        const raw = dt.getData(k);
        if (!raw) continue;
        for (const line of String(raw).split(/\r?\n/)) {
          const s = line.trim();
          if (s && !s.startsWith('#') && !out.includes(s)) out.push(s);
        }
      }
      if (!out.length) {
        const raw = dt.getData('resourceurls');
        if (raw) {
          try {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) for (const u of arr) if (typeof u === 'string' && u && !out.includes(u)) out.push(u);
          } catch {}
        }
      }
      return out;
    };
    listen(doc, 'dragenter', (/** @type {any} */ e) => {
      if (!hasDropUri(e.dataTransfer)) return;
      dragDepth++;
      if (dropHintEl) dropHintEl.hidden = false;
      e.preventDefault();
    });
    listen(doc, 'dragover', (/** @type {any} */ e) => {
      if (!hasDropUri(e.dataTransfer)) return;
      if (dropHintEl) dropHintEl.hidden = false;
      e.preventDefault();
    });
    listen(doc, 'dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth && dropHintEl) dropHintEl.hidden = true;
    });
    listen(doc, 'drop', (/** @type {any} */ e) => {
      dragDepth = 0;
      if (dropHintEl) dropHintEl.hidden = true;
      if (!hasDropUri(e.dataTransfer)) return;
      const uris = dropUris(e.dataTransfer);
      if (!uris.length) return;
      e.preventDefault();
      postHost({ type: 'compareDrop', uris });
    });

    function dismissClick() {
      // Both are read (and reset) every time: a stale "dismissed" must not swallow a later click.
      const pressed = [controls, ctxMenu].map((x) => !!(x && typeof x.consumeDismiss === 'function' && x.consumeDismiss()));
      if (consumeDragClick()) return true;
      if (pressed.includes(true)) return true;
      if (controls.anyOpen() || ctxMenu.isOpen() || (tileMenu && tileMenu.isOpen())) {
        controls.closeAll(false); ctxMenu.close(false); if (tileMenu) tileMenu.close(); return true;
      }
      return false;
    }
    const NOT_THE_PICTURE = 'button, input, a, #notice, #goto, #splitter, #divider, #menu, #ctxmenu, .tile-stats';
    const unmutePill = $('unmutePill');
    const soundBlocked = () => {
      const t = session.transport.peek();
      return t.audioBlocked && !t.muted && hasAudio(tab().soundId);
    };
    let blockedAtGesture = false;
    let pointerUnlocked = false;
    /** @type {EventTarget | null} */ let keyboardButton = null;
    const unlock = () => session.execute({ type: 'unlockAudio' });
    listen(doc, 'pointerdown', (/** @type {PointerEvent} */ e) => {
      blockedAtGesture = soundBlocked();
      keyboardButton = null;
      pointerUnlocked = e.pointerType === 'mouse';
      if (pointerUnlocked) unlock();
    }, true);
    listen(doc, 'pointerup', (/** @type {PointerEvent} */ e) => {
      if (e.pointerType !== 'mouse' && !pointerUnlocked) {
        pointerUnlocked = true;
        unlock();
      }
    }, true);
    listen(keyTarget, 'keydown', (/** @type {KeyboardEvent} */ e) => {
      blockedAtGesture = soundBlocked();
      unlockKey = blockedAtGesture ? e : null;
      keyboardButton = e.key === 'Enter' || e.key === ' ' ? e.target : null;
      unlock();
    }, true);
    listen(doc, 'click', (/** @type {MouseEvent} */ e) => {
      const target = /** @type {Element | null} */ (e.target);
      const handled = e.detail ? pointerUnlocked : keyboardButton !== null && keyboardButton === target;
      const blocked = (handled && blockedAtGesture) || soundBlocked();
      blockedAtGesture = false;
      pointerUnlocked = false;
      keyboardButton = null;
      if (blocked && !handled) unlock();
      if (!target) return;
      const picture = tab().playing && stageEl.contains(target) && !target.closest(NOT_THE_PICTURE);
      const selectedSound = target.closest('.mute-mini[data-act="sound"]')?.getAttribute('data-i');
      const mute = target.closest('#mute')
        || (selectedSound != null && idOfVid.get(Number(selectedSound)) === tab().soundId);
      if ((blocked && (picture || mute)) || target.closest('#unmutePill')) {
        if (picture) dismissClick();
        e.preventDefault();
        e.stopPropagation();
      }
    }, true);

    listen(stageEl, 'click', (/** @type {any} */ e) => {
      if (!single()) return;
      if (e.target && e.target.closest && e.target.closest(NOT_THE_PICTURE)) return;
      if (dismissClick()) return;
      if (insp && insp.getState().inspector && pickPixel(e, tab().tiles[0])) return;
      act.playPause();
    });
    listen(stageEl, 'dblclick', (/** @type {any} */ e) => {
      if (!single()) return;
      if (e.target && e.target.closest && e.target.closest(NOT_THE_PICTURE)) return;
      act.fullscreen();
    });

    function clockFrameOf(/** @type {any} */ t, /** @type {string} */ id, /** @type {number} */ f) {
      const off = S.getOffset(t, id);
      const r = clipFps(id);
      const offFrames = off.unit === 'ms' ? (off.v / 1000) * r : off.v;
      return Math.round(((f - offFrames) / r) * (t.fps || fps()));
    }

    let realised = /** @type {import('./playback/player').PlayerState | undefined} */ (undefined);
    function shownOf(/** @type {any} */ t, /** @type {string} */ id) {
      if (realised && id in realised.outOfRange) {
        return { frame: realised.shown[id] ?? realised.target[id] ?? 0, out: realised.outOfRange[id] };
      }
      const off = S.getOffset(t, id);
      if (typeof engine.shownFrame === 'function') {
        const r = engine.shownFrame(id, t.frame, off, t.fps || fps());
        if (r && r.frame !== null) return { frame: r.frame, out: !!r.outOfRange };
        const f = t.frame + (off.unit === 'ms' ? Math.round((off.v / 1000) * clipFps(id)) : off.v);
        return { frame: Math.max(0, f), out: true };
      }
      const f = t.frame + (off.unit === 'ms' ? Math.round((off.v / 1000) * clipFps(id)) : off.v);
      return { frame: Math.max(0, f), out: f < 0 || f > t.maxFrame };
    }

    function tileSound(/** @type {any} */ t, /** @type {string} */ id) {
      const selected = hasAudio(id) && t.soundId === id && !prefs.muted;
      const blocked = selected && session.transport.peek().audioBlocked;
      return { heard: selected && !blocked, blocked };
    }

    const STAGE_ICONS = {
      close: ICONS.close, expand: ICONS.expand, collapse: ICONS.collapse, info: ICONS.info,
      sound: ICONS.sound, muted: ICONS.muted, noAudio: ICONS.noAudio, up: ICONS.up, down: ICONS.down,
    };
    /** One video draws no overlay: its tile needs none of it. */
    const NO_OVERLAY = {
      name: '', hasAudio: false, heard: false, blocked: false, isClock: false, offsetShort: '', offsetLong: '', stats: null,
    };
    /** @type {Map<string, { key: string, card: import('./ui/stageView').TileStatsCard }>} */
    /** @type {import('./ui/stageView').KeyedCache<import('./ui/stageView').TileStatsCard>} */
    const statsCards = new UI.KeyedCache();
    function statsCard(/** @type {any} */ t, /** @type {string} */ id) {
      const base = t.tiles[0];
      const isA = base === id;
      return statsCards.get(id, `${base}|${facts(id).title}`, () => UI.tileStatsCard({
        clip: statsClip(id), facts: facts(id), baseClip: isA ? null : statsClip(base), baseFacts: isA ? null : facts(base),
        gridRows: Grid.tileStatsRows,
      }));
    }

    /** @returns {import('./ui/stageView').StageFacts} */
    function stageFacts(/** @type {any} */ t, /** @type {any} */ ui) {
      const size = stageSize();
      const lay = preview && ui.effectiveLayout !== 'split'
        ? S.deriveUi({ ...t, tiles: preview.order, dock: preview.dock, spotlightId: t.layout === 'spotlight' ? preview.order[0] : null }, size)
        : ui;
      const liftedId = preview ? idOfVid.get(preview.video) || null : null;
      const pictured = typeof engine.pictureRect === 'function';
      const cells = lay.cells.map((/** @type {any} */ r) => {
        const real = ui.cells.find((/** @type {any} */ c) => c.clipId === r.clipId) || r;
        const at = r.clipId === liftedId ? real : r;
        const pan = panFor(r.clipId, at.w, at.h);
        return {
          clip: r.clipId, role: real.role, letter: real.letter, rect: { x: at.x, y: at.y, w: at.w, h: at.h },
          picture: pictured ? picRect(r.clipId, at.w, at.h) : null, pan: { x: pan.panX, y: pan.panY },
        };
      });
      /** @type {Record<string, import('./ui/stageView').StageClipInput>} */
      const clips = {};
      statsCards.keepOnly(ui.isMulti && Grid ? t.tiles.filter((/** @type {string} */ id) => t.statsOpen.includes(id)) : []);
      for (const id of t.tiles) {
        const shown = shownOf(t, id);
        const open = ui.isMulti && !!Grid && t.statsOpen.includes(id);
        if (!ui.isMulti) {
          clips[id] = { ...NO_OVERLAY, vid: vid(id), frame: shown.frame, out: shown.out };
          continue;
        }
        const off = S.formatOffset(S.getOffset(t, id));
        clips[id] = {
          vid: vid(id), name: clipName(id), hasAudio: hasAudio(id), ...tileSound(t, id), isClock: t.clockId === id,
          offsetShort: off.short, offsetLong: off.long, frame: shown.frame, out: shown.out, stats: open ? statsCard(t, id) : null,
        };
      }
      const sp = ui.showSplitter ? ui.splitter : null;
      const add = ui.addSlot ? lay.addSlot || ui.addSlot : null;
      return {
        size: { w: size.width, h: size.height }, multi: ui.isMulti, layout: ui.effectiveLayout, dense: ui.n >= DENSE_FROM,
        order: t.tiles, cells, clips,
        addSlot: add ? { x: add.x, y: add.y, w: add.w, h: add.h } : null,
        splitter: sp ? { x: sp.x, y: sp.y, w: sp.w, h: sp.h, orientation: sp.orientation } : null,
        heroRatio: t.heroRatio, split: t.split, removeConfirm: t.removeConfirmId || null,
        picture: { mode: t.picMode, zoom: t.zoom },
        lifted: liftedId && preview ? { clip: liftedId, dx: preview.dx, dy: preview.dy } : null,
        skeleton: preview ? skeleton : null, icons: STAGE_ICONS,
      };
    }

    /** @type {any} */
    let barUi = null;
    /** @returns {import('./ui/barView').BarFacts} */
    function barFacts() {
      const t = tab();
      const ui = barUi || (barUi = S.deriveUi(t, stageSize()));
      const multi = t.tiles.length > 1;
      const cc = subs ? subs.state.peek() : null;
      const tc = typeof /** @type {any} */ (engine).transcodeInfo === 'function'
        ? /** @type {any} */ (engine).transcodeInfo(t.clockId || t.tiles[0]) : null;
      return {
        playing: t.playing, tiles: t.tiles.length,
        clockLetter: multi ? letterOf(t, t.clockId) : undefined, soundLetter: multi ? letterOf(t, t.soundId) : undefined,
        frame: t.frame, maxFrame: t.maxFrame, fps: fps(), timeMode: prefs.timeMode,
        live: !multi && !!(/** @type {any} */ (engine.getClip(t.tiles[0]) || {}).live),
        rate: prefs.rate, picMode: t.picMode,
        subs: cc ? { visible: !!cc.ccVisible, on: !!cc.ccOn, label: cc.ccLabel } : null,
        hasAudio: hasAudio(t.soundId), muted: prefs.muted, audioBlocked: soundBlocked(), volume: prefs.volume,
        stepSize: UI.stepSizeOf(stepPrefs()), range: { a: ab.a !== null, b: ab.b !== null }, marks: ab.marks(t.maxFrame / fps()),
        remote: tc ? { remote: !!(tc.stream && tc.stream.linkAdaptive), active: true, height: tc.transcode && tc.transcode.h, transcode: tc.transcode } : null,
        layout: ui.effectiveLayout, showSplit: ui.showSplitBtn, showSync: ui.showSyncBtn, syncMode: t.syncMode,
        capture: t.capture, captureTitle: ui.captureTitle, captureLabel: ui.captureLabel,
      };
    }
    const paintBar = () => bar.update(barFacts());

    function drawBar() {
      paintBar();
      refreshPorts();
      if (unmutePill) unmutePill.hidden = !(tab().playing && soundBlocked());
      pagePlatform.publishPrefs(playbackPrefsNow());
      checkTileSize();
    }

    function syncCapsule(/** @type {boolean} */ isMulti) {
      const folderCap = $('folderCap');
      if (folderCap && isMulti) folderCap.hidden = true;
      if (rail) rail.setCompare(isMulti);
    }

    let capCalloutSeen = false;
    function syncCaptureCallout(/** @type {boolean} */ want) {
      if (!callout) return;
      if (!want) {
        capCalloutSeen = false;
        callout.close();
        return;
      }
      if (capCalloutSeen) return;
      capCalloutSeen = true;
      callout.show({
        title: 'Adding videos',
        text: rail ? 'Open a video from the Explorer to add it, or browse this folder.' : 'Open a video from the Explorer to add it, or choose one here.',
        action: rail
          ? { label: 'Browse folder', title: 'Show the videos of this folder beside the picture', run: () => openPicker(), close: true }
          : { label: 'Choose video…', title: 'Pick a video to add', run: () => openPicker(), close: true },
        // Not close: true: ending Add mode closes it through render.
        secondary: { label: 'Stop adding', title: 'Stop adding videos to Compare (Esc)', run: () => act.capture() },
      });
    }
    function render(/** @type {{ skipCells?: boolean, kind?: Parameters<typeof notifyIntent>[0] }} */ opts = {}) {
      if (disposed) return;
      // A new stage size moves the shared picture view: the session measures it before the cells are drawn.
      syncViewport();
      notifyIntent(opts.kind);
      frameExport?.syncClips();
      realised = env.playbackState?.();
      syncNoticeContext();
      const t = tab();
      const { width, height } = stageSize();
      const ui = S.deriveUi(t, { width, height });

      if (!opts.skipCells) stage.update(stageFacts(t, ui));
      const c0 = ui.cells[0];
      const pic0 = c0 && typeof engine.pictureRect === 'function'
        ? picRect(c0.clipId, c0.w, c0.h)
        : null;
      const pannable = t.zoom > 1 || t.panX !== 0 || t.panY !== 0
        || !!(c0 && pic0 && t.picMode !== 'fit' && t.picMode !== 'stretch' && (pic0.w > c0.w + 0.5 || pic0.h > c0.h + 0.5));
      stageEl.classList.toggle('pannable', pannable);
      stageEl.classList.toggle('sync-mode', !!t.syncMode && ui.isMulti);
      syncCaptureCallout(ui.showCaptureBanner);

      barUi = ui;
      drawBar();

      syncCapsule(ui.isMulti);
      renderSubs();
      seedClip();
      persist();
      if (controls && controls.view && (controls.view() === 'cmp' || controls.view() === 'cmpVid') && !ui.isMulti) controls.close(false);
      if (tileMenu && !ui.isMulti && tileMenu.isOpen()) tileMenu.close();
      if (env.onChange) env.onChange(ws, ui);
    }

    function decoderFrame(/** @type {number} */ frame) {
      if (disposed || !Number.isFinite(frame)) return;
      const t = tab();
      const wrap = transport.abWrap(ab, frame / fps(), t.playing);
      // Reaching B wraps to A: the decoder hears that seek as a restart.
      inSession(() => session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0], frame }), wrap !== null ? { as: 'restart' } : {});
    }
    function restartAt(/** @type {number} */ f) {
      run([{ type: 'seekFrame', frame: f }, { type: 'play' }], { as: 'restart' });
    }
    /** @param {{ natural?: boolean, stopped?: boolean, reason?: import('./playback/transport').EndReason }} [o] */
    function decoderEnded(o = {}) {
      if (disposed) return 'none';
      const t = tab();
      const clipId = t.clockId || t.tiles[0];
      const clip = /** @type {any} */ (engine.getClip(clipId) || {});
      const before = session.transport.peek().end;
      inSession(() => {
        session.handlePlaybackEvent({
          type: 'ended', clipId, natural: o.natural ?? true, reason: transport.reportedReason(o), frame: t.frame,
          hidden: !(vis ? vis.isVisible() : !doc.hidden), inFolder: !!rail && clip.sourceKind !== 'url' && clip.kind !== 'url',
        });
        const end = session.transport.peek().end;
        // A seek even onto the frame it is at: the decoder restarts.
        plan.expect(end && (end.action === 'range' || end.action === 'loop') ? 'restart' : 'presentation');
      });
      const end = session.transport.peek().end;
      if (!end || end === before) return 'none';
      if (end.action === 'stopped') showStopped(end.frame);
      if (end.action === 'next' && rail) rail.go(1, true);
      return end.action;
    }
    function showStopped(/** @type {number} */ f) {
      if (!notices) return;
      const sec = f / fps();
      const at = W.VpeTime && W.VpeTime.fmtClock ? W.VpeTime.fmtClock(sec, false) : clockFallback(sec);
      notices.show({
        kind: 'error', key: 'decodeStopped',
        text: `Playback stopped at ${at}: the video could not be played past this point. The file may be damaged or incomplete.`,
        action: { label: 'Retry', run: () => restartAt(f), close: true, title: `Try again to play from ${at}` },
      });
    }
    const tickMs = env.tickMs === undefined ? 0 : env.tickMs;
    if (tickMs > 0) {
      const timer = win.setInterval(() => {
        const t = tab();
        if (!t.playing) return;
        if (t.frame >= t.maxFrame || transport.abWrap(ab, t.frame / fps(), true) !== null) { decoderEnded(); return; }
        decoderFrame(t.frame + 1);
      }, tickMs);
      cleanups.push(() => win.clearInterval(timer));
    }
    if (typeof win.ResizeObserver === 'function') {
      const ro = new win.ResizeObserver(() => render());
      ro.observe(stageEl);
      cleanups.push(() => ro.disconnect());
    }
    listen(win, 'resize', render);

    /** @param {boolean} pending */
    function confirmFullscreen(pending) {
      if (disposed) return;
      if (!pending) { notices?.hide('fullscreen'); return; }
      const answer = (/** @type {'remember' | 'once' | 'cancel'} */ value) => {
        postHost({ type: 'fullscreenAnswer', answer: value });
      };
      notices?.show({
        kind: 'fullscreen',
        text: "Theater hides tabs and the status bar in all VS Code windows. "
          + "It closes this window's side bars and panel and adds a temporary entry to your settings.json. "
          + "Press F or Esc to exit fullscreen in all windows.",
        action: { label: 'Enter fullscreen', run: () => answer('remember'), close: true,
          title: 'Enter fullscreen and remember this choice' },
        settings: { label: 'Once', run: () => answer('once'), close: true,
          title: 'Enter fullscreen this time' },
        onClose: () => answer('cancel'),
      });
    }

    /**
     * A Compare tile message, decoded by the session's host route; the session hears its event after the view's
     * policy (a toast, a tab switch) has run.
     * @param {import('./session/contracts').TileMessage} msg
     */
    function onTileMessage(msg) {
      if (disposed) return;
      const r = applyTileMessage(S, ws, msg, engine.getClip);
      if (overlay && overlay.isShown()) overlay.hide();
      if (S.getTab(r.state).id !== tab().id) {
        // The session takes the incoming tab before the toast lets it copy its view into that tab.
        const prev = tab();
        ws = r.state;
        syncClock(prev);
        seedSession();
        render();
        if (r.toast) toast(r.toast);
        return;
      }
      inSession(() => { plan.handleHostEvent(msg.event); });
    }

    /** The page's decoders fell behind: the slow-playback notice, once, unless the clip transcodes now. */
    function slowPlayback(/** @type {import('./session/NoticeCenter').SlowNoticeRequest} */ request) {
      if (disposed) return;
      // The clip may have switched to Live transcode since the last render: the context first.
      syncNoticeContext();
      if (notices) notices.maybeShowSlowPlayback(request);
    }

    pageReady = true;
    sessionDepth++;
    try { adoptCompare(); mirrorSession(); } finally { sessionDepth--; }
    plan.take();

    /** @type {Set<string>} */
    let loadingShown = new Set();
    onLoadingChange = () => { if (!disposed) showLoading(new Set(session.transport.peek().loading)); };
    /**
     * Called every animation frame while a decoder is busy, and once with none when they all settle.
     * @param {string[]} ids @param {number} [now]
     */
    function setLoading(ids, now = win.performance ? win.performance.now() : Date.now()) {
      inSession(() => session.handlePlaybackEvent({ type: 'waiting', clipIds: ids.slice(), at: now }));
      showLoading(new Set(session.transport.peek().loading));
    }
    /** @param {Set<string>} shown */
    function showLoading(shown) {
      if (shown.size === loadingShown.size && [...shown].every((id) => loadingShown.has(id))) return;
      loadingShown = shown;
      stage.setLoading(shown);
      bar.setSeeking(shown.size > 0);
    }

    function disposeAll() {
      if (disposed) return;
      disposed = true;
      const errors = releaseAll();
      if (errors.length) throw errors[0];
    }

    /**
     * The Svelte player's controls over this view's own: built once, on the first ask, and refreshed with the bar.
     * @param {import('./session/HostPorts').AudioTrackSource | null} audio
     */
    function svelteSources(audio) {
      const Sess = W.VpeSession;
      if (!ports) {
        const transcode = new Sess.TranscodePort({
          status: () => {
            const v = transcodeView();
            const tc = transcodeInfoNow();
            const enc = tc && tc.transcode;
            return {
              active: v.active, height: (enc && Number(enc.h)) || 0, resolution: v.resolution, defaultResolution: v.defaultResolution,
              sourceHeight: v.sourceHeight, maxBitrateMbps: Number(v.maxBitrateMbps) || 0,
              ...(enc && typeof enc.label === 'string' && enc.label ? { pipeline: enc.label } : {}),
            };
          },
          setResolution: transcodeAct.setResolution,
          saveDefaultResolution: transcodeAct.saveResolution,
          setMaxBitrate: transcodeAct.setMaxBitrate,
          useOriginal: () => {
            const t = tab();
            const tc = transcodeInfoNow();
            transcodeAct.useOriginal((tc && tc.clipId) || t.clockId || t.soundId || t.tiles[0]);
          },
        });
        const tracks = new Sess.TrackPort({
          audio,
          subtitles: () => subs,
          loadSubtitleFile: () => {
            const tiles = tab().tiles;
            if (tiles.length === 1) postHost({ type: 'loadSubs', clipId: tiles[0] });
          },
        });
        own(() => tracks.dispose());
        const tools = new Sess.ToolListPort(() => (insp ? inspectTools(tab().tiles.length >= 2) : []).map((x) => ({
          id: x.id, label: x.title, shortcut: x.key, active: !!x.on, run: x.run,
        })));
        const quick = new Sess.QuickActionListPort(() => {
          const c0 = /** @type {any} */ (engine.getClip(tab().tiles[0]) || {});
          const isUrl = tab().tiles.length < 2 && (c0.sourceKind === 'url' || c0.kind === 'url');
          /** @type {import('./session/HostPorts').HostQuickAction[]} */
          return [
        { id: 'copy-frame', group: 'Frame', label: 'Copy frame', run: () => act.copyFrame() },
        { id: 'save-frame', group: 'Frame', label: 'Save frame as PNG…', shortcut: 'S', run: () => act.saveFrame() },
        { id: 'copy-time', group: 'Frame', label: 'Copy timestamp', shortcut: 'T', run: () => act.copyTime() },
        { id: 'copy-link', group: 'Frame', label: 'Copy link to this frame', shortcut: 'Shift+C', run: () => act.copyLink() },
        ...(frameExport ? [
          { id: 'export-frames-ab', group: 'A–B range', label: 'Export frames A–B…', run: () => { void frameExport?.exportAb('exportRange'); } },
          ...(isUrl ? [] : [
            { id: 'export-clip-ab', group: 'A–B range', label: 'Export A–B clip…', run: () => { void frameExport?.exportAb('clipRange'); } },
            { id: 'ffmpeg-ab', group: 'A–B range', label: 'Copy ffmpeg command for A–B', run: () => { void frameExport?.exportAb('ffmpegRange'); } },
          ]),
        ] : []),
          ];
        });
        /** @type {import('./session/HostPorts').HostActions} */
        const actions = {
          copyFrame: () => act.copyFrame(),
          saveFrame: () => act.saveFrame(),
          copyTimestamp: () => act.copyTime(),
          // The host has no image clipboard: the page copies the tile's PNG itself.
          copyTileFrame: (id) => { if (frameExport && hasSnapshot) void frameExport.copyFrame(id); else pagePlatform.files.saveShownFrame(id); },
          copyTileTime: (id) => act.copyTileTime(id),
          openExtensionSettings: () => postHost({ type: 'openSettings' }),
        };
        const inspection = new Sess.InspectionStatePort(() => {
          const tools = insp;
          if (!tools) return null;
          return {
            view: () => {
              const st = tools.getState();
              return {
                scopes: /** @type {any} */ (st.scopes), inspector: /** @type {any} */ (st.inspector), stats: st.stats, xray: st.xray,
                xrayAvailable: tools.available().xray, multi: tab().tiles.length >= 2,
              };
            },
            setScopes: (/** @type {string | null} */ m) => tools.setScopes(m),
            setInspector: (/** @type {string | null} */ m) => tools.setInspectorMode(m),
            toggleStats: () => tools.toggleStats(),
            toggleXray: () => { void tools.toggleXray(); },
            stepKey: (/** @type {1 | -1} */ d) => { void tools.stepKey(d); },
            pickAt: (/** @type {number} */ x, /** @type {number} */ y) => tools.pickAt(x, y),
          };
        });
        const infoTile = () => { const t = tab(); return t.tiles[Math.min(infoSel, t.tiles.length - 1)]; };
        const mediaInfo = new Sess.MediaInfoPort({
          read: () => {
            const t = tab();
            const sel = Math.min(infoSel, t.tiles.length - 1);
            const id = t.tiles[sel];
            return {
              facts: /** @type {import('./session/HostPorts').MediaFacts} */ (/** @type {unknown} */ (facts(id))),
              tabs: t.tiles.length >= 2 ? t.tiles.map((/** @type {string} */ _id, /** @type {number} */ i) => S.TILE_KEYS[i]) : null,
              sel,
              transcoded: !!(typeof engine.pictureInfo === 'function' && (engine.pictureInfo(id) || {}).transcoded),
            };
          },
          select: (/** @type {number} */ i) => { infoSel = i; },
          copy: (/** @type {any} */ d) => { postHost({ type: 'copyText', text: copyInfoText(d) }); toast('Details copied'); },
          useOriginal: () => transcodeAct.useOriginal(infoTile()),
        });
        const quality = new Sess.QualityPort({
          read: () => {
            const t = tab();
            const read = /** @type {any} */ (engine).quality;
            return t.tiles.length === 1 && typeof read === 'function' ? read(t.tiles[0]) || null : null;
          },
          pick: (/** @type {'auto' | number} */ pick) => postHost({ type: 'quality', clipId: tab().tiles[0], pick }),
        });
        const source = new Sess.SourcePort({
          canExternal: () => {
            const t = tab();
            const c0 = /** @type {any} */ (engine.getClip(t.tiles[0]) || {});
            return t.tiles.length === 1 && c0.sourceKind !== 'url' && (!c0.kind || c0.kind === 'file');
          },
          openUrl: () => postHost({ type: 'openUrl' }),
          openExternal: () => postHost({ type: 'external' }),
        });
        ports = { transcode, tracks, tools, quick, inspection, mediaInfo, quality, source, actions };
      }
      return {
        tracks: ports.tracks, transcode: ports.transcode, extraTools: ports.tools.state, extraQuickActions: ports.quick.state,
        inspection: ports.inspection, mediaInfo: ports.mediaInfo, quality: ports.quality, sourceActions: ports.source,
        actions: ports.actions, jump: { arrow: JUMP.arrow, shift: JUMP.shift, ctrl: JUMP.ctrl },
      };
    }

    const controller = {
      render,
      onTileMessage,
      slowPlayback,
      dispatch: (/** @type {string} */ name, /** @type {any[]} */ ...args) => {
        if (!dispatchTable[name]) throw new Error(`player-ui: unknown action ${name}`);
        return dispatchTable[name](...args);
      },
      actions: () => Object.keys(dispatchTable),
      getState: () => ws,
      setState: (/** @type {any} */ next, /** @type {'presentation' | 'prefs'} */ kind = 'prefs') => {
        const prevTab = tab();
        ws = next;
        if (compareKey(tab()) !== sessionKey) { seedSession(); render({ kind }); return; }
        const t = tab();
        const pictureSet = t.picMode !== prevTab.picMode || t.zoom !== prevTab.zoom || t.panX !== prevTab.panX || t.panY !== prevTab.panY;
        inSession(() => {
          const T = session.transport.peek();
          if (t.frame !== T.frame) {
            if (kind === 'presentation') session.handlePlaybackEvent({ type: 'frame', clipId: T.clockId || t.tiles[0], frame: t.frame });
            else session.execute({ type: 'seekFrame', frame: t.frame });
          }
          if (t.playing !== T.playing) session.execute({ type: t.playing ? 'play' : 'pause' });
          if (pictureSet) session.execute({ type: 'setPictureView', view: viewOf(t) });
        }, { as: kind, kind });
      },
      getPrefs: () => ({ ...prefs, onEnd: onEndNow(), picMode: tab().picMode, loop: onEndNow() === 'loop', abSet: ab.isSet(),
        abRange: ab.isSet() ? { a: ab.a, b: ab.b } : null }),
      dragState: () => bar.dragState(),
      syncClockMeta: () => {
        const before = ws;
        syncClock(null);
        inSession(() => { for (const id of tab().tiles) session.handlePlaybackEvent({ type: 'clipInfo', clip: clipInput(id) }); },
          ws !== before ? { kind: 'change' } : {});
      },
      onAudioBlocked: (/** @type {string} */ clipId, /** @type {boolean} */ blocked) =>
        session.handlePlaybackEvent({ type: 'audioBlocked', clipId, blocked }),
      setLoading,
      loading: () => [...loadingShown],
      onDecoderFrame: (/** @type {number} */ frame) => decoderFrame(frame),
      onDecoderEnded: (/** @type {{ natural?: boolean, stopped?: boolean, reason?: import('./session/contracts').EndReason }} */ o) => decoderEnded(o),
      rail,
      svelteSources: (/** @type {{ audio?: import('./session/HostPorts').AudioTrackSource | null }} */ lend = {}) => {
        const ported = svelteSources(lend.audio || null);
        return { folder: rail ? rail.rail : null, notices, subtitles: subsSettings, ...ported };
      },
      controls,
      ctxMenu,
      tileMenu,
      ab,
      parts: {
        stage, tileDrag, seekHover: bar.scrub, wheelPan, vis, gotoBox,
        notices, insp, subs, frameExport, overlay, platform: pagePlatform,
        subsView: { render: () => renderSubs() },
      },
      dispose: () => disposeAll(),
    };
    // Checked as a value, not a fresh literal: it has more than the contract.
    return /** @satisfies {UnifiedControllerApi} */ (controller);
  }

  /** @typedef {ReturnType<typeof create>} DesktopApi */
  /**
   * What the desktop view still needs beyond the page view context; the composition root builds it.
   * @typedef {Omit<Parameters<typeof create>[0], 'doc' | 'session' | 'platform' | 'signal'>} DesktopLegacyInputs
   */
  /**
   * The page session's desktop-only side, beside the context's ISessionController: the tile events the view hands on,
   * the playback plan the view lands and the notices each mount opens.
   * @typedef {Pick<PageSession, 'handleHostEvent' | 'watchPlan' | 'expect' | 'take' | 'notices'>} DesktopSessionPlan
   */
  /** @typedef {import('./ui/view-mount').PageViewHandle & { readonly api: DesktopApi }} DesktopViewHandle */

  /**
   * The desktop view's PageViewMount: `legacy` carries what the context does not; each call mounts once.
   * @param {DesktopLegacyInputs} legacy
   * @returns {(ctx: import('./ui/view-mount').PageViewContext) => DesktopViewHandle}
   */
  function mountDesktop(legacy) {
    return (ctx) => {
      const doc = ctx.root.ownerDocument;
      const stage = doc.getElementById('stage');
      if (!stage || !ctx.root.contains(stage)) throw new Error('player-ui: #stage is not under the mount root');
      const ui = create({ ...legacy, doc, session: ctx.session, platform: ctx.platform, signal: ctx.scope.signal });
      let mounted = true;
      return {
        api: ui,
        dispose() {
          if (!mounted) return;
          mounted = false;
          ui.dispose();
        },
      };
    };
  }

  const api = {
    HOST_COMMANDS, PICTURE_MODES, TIME_MODE_NAMES, pickVideoMessage, defaultPrefs, nextTimeMode,
    formatTime, stepBy, copyInfoText,
    createFolderRail, goNeighbour, spotlightRatioAt, spotlightKeyRatio, splitKeyRatio, splitRatioAt,
    applyTileMessage, compareRows, create, mountDesktop,
  };
  // checkJs: end

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else /** @type {any} */ (globalThis).VpePlayerUi = api;
})();
