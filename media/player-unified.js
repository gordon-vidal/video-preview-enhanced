// @ts-check
'use strict';
(function (root) {
  const { timeline, transport, sync: syncApi, clock: clockApi, createPlayer: createPlayback, presented, decoderPort } = typeof module === 'object' && module.exports
    ? require('./dist/playback-core')
    : /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis)).VpePlayback;
  const pageModules = typeof module === 'object' && module.exports
    ? { subs: require('./player-subs'), tools: require('./player-tool-hosts'), probe: require('./player-probe') }
    : { subs: root.VpePlayerSubs, tools: root.VpePlayerToolHosts, probe: root.VpePlayerProbe };

  // checkJs: start
  /**
   * @typedef {import('./unified-contracts').EngineAdapter} EngineAdapter
   * @typedef {import('./unified-contracts').HostAdapter} HostAdapter
   * @typedef {import('./unified-contracts').UnifiedControllerApi} UnifiedControllerApi
   * @typedef {import('./unified-contracts').HostToPageMessage} HostToPageMessage
   * @typedef {import('./unified-contracts').ClipSpec & { [k: string]: any }} ClipSpec
   * @typedef {{ onAudioBlocked: (blocked: boolean) => void, onFrame: (frame: number) => void, onReady: () => void, onMeta: () => void,
   *   onEnded: (info?: { natural?: boolean, stopped?: boolean }) => void, post: (m: any) => void, log: (...a: any[]) => void,
   *   wake: () => void, showMessage: (msg?: string, hint?: string) => void,
   *   toast: (text: string, ms?: number) => void, getRate: () => number, getLoop: () => boolean,
   *   getMuted: () => boolean, getVolume: () => number, onTracks: (player: any) => void, isClock?: () => boolean,
   *   clock?: any }} PlayerHooks
   *   getMuted: true for every clip but the sound source. isClock: Live transcode keeps a host decoder only for it.
   * @typedef {(clip: ClipSpec, host: any, hooks: PlayerHooks) => any} CreatePlayer
   * @typedef {{ doc?: any, win?: any, vscode?: any, cfg?: any, createPlayer?: CreatePlayer | null, compositor?: any,
   *   sync?: any, widgets?: any, stateApi?: any, engineApi?: any, uiApi?: any, log?: (...a: any[]) => void,
   *   clock?: any }} BootEnv
   */

  /** @param {any} p @param {any} m */
  const toEngineHost = (p, m) => { if (p.engineHost) p.engineHost.receive(m); };
  /** @type {Record<string, (p: any, m: any) => void>} */
  const DECODER_ROUTES = {
    block: toEngineHost,
    resize: toEngineHost,
    nd: toEngineHost,
    ndv: toEngineHost,
    nda: toEngineHost,
    // The host adapter strips the envelope, so routeDecoder puts the page id back on thumb replies.
    thumb: toEngineHost,
    exactFrame: (p, m) => { if (typeof p.onExactFrame === 'function') p.onExactFrame(m); },
    stream: (p, m) => { if (typeof p.onStream === 'function') p.onStream(m); },
  };
  /** Each must be a HostToPageMessage type (tools/unified-contracts-check.js). */
  const DECODER_TYPES = /** @type {Array<'block' | 'resize' | 'nd' | 'ndv' | 'nda' | 'thumb' | 'exactFrame' | 'stream'>} */ (
    Object.keys(DECODER_ROUTES));

  /** @param {any} p @param {any} m */
  const deliverToDecoder = (p, m) => DECODER_ROUTES[m.type](p, m);

  /** @param {any} m */
  const keyOf = (m) => (typeof m.clipId === 'string' ? m.clipId : typeof m.key === 'string' ? m.key : null);

  /** @param {any} cfg @returns {ClipSpec[]} */
  function clipsOf(cfg) {
    const c = cfg || {};
    if (Array.isArray(c.clips) && c.clips.length) {
      return c.clips.filter((/** @type {any} */ x) => x && typeof x.id === 'string').map((/** @type {any} */ x) => ({ ...x }));
    }
    return [{ id: typeof c.clipId === 'string' ? c.clipId : 'A', name: typeof c.name === 'string' ? c.name : 'Video' }];
  }

  const CLIP_FIELDS = ['name', 'size', 'duration', 'fps', 'frames', 'width', 'height', 'hasAudio', 'native', 'codec',
    'kind', 'rotation', 'transcoded'];

  /** Not in DECODER_TYPES: unified-contracts.d.ts does not list them (tools/unified-contracts-check.js). */
  const LIFECYCLE_TYPES = ['frames', 'frame', 'wavPart', 'libav', 'originalTile'];

  /** @param {any} m @returns {Record<string, any>} */
  function descriptorOf(m) {
    if (!m || typeof m !== 'object') return {};
    /** @type {Record<string, any>} */
    const out = {};
    const src = m.clip && typeof m.clip === 'object' ? m.clip : m;
    for (const k of src === m ? CLIP_FIELDS : Object.keys(src)) if (src[k] !== undefined && k !== 'id') out[k] = src[k];
    return out;
  }

  /** @param {any} meta */
  function numbersOf(meta) {
    /** @type {Record<string, number>} */
    const out = {};
    if (!meta || typeof meta !== 'object') return out;
    for (const k of ['fps', 'frames', 'width', 'height', 'duration']) if (Number(meta[k]) > 0) out[k] = Number(meta[k]);
    return out;
  }

  /** @param {any} doc */
  function readCfg(doc) {
    const el = doc && typeof doc.getElementById === 'function' ? doc.getElementById('cfg') : null;
    if (!el) return {};
    try { const v = JSON.parse(el.textContent || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }

  /** @param {any} clip @param {any} cfg */
  const isSequence = (clip, cfg) => !!(clip && (clip.frameMeta || clip.kind === 'sequence')) || !!(cfg && cfg.sequence);

  /**
   * @param {any} G @param {any} win @param {any} doc @param {any} vscode @param {any} cfg
   * @param {any} [framesApi]
   * @returns {CreatePlayer | null}
   */
  function defaultCreatePlayer(G, win, doc, vscode, cfg, framesApi) {
    const createEngine = (win && win.createEngine) || (G && G.createEngine);
    const FP = framesApi && typeof framesApi.createFramePlayer === 'function' ? framesApi : null;
    const d = doc || (G && G.document);
    if ((typeof createEngine !== 'function' && !FP) || !d) return null;
    const C = (win && win.VpeCompareCompositor) || (G && G.VpeCompareCompositor);
    const Grid = (win && win.CompareGrid) || (G && G.CompareGrid);
    const Platform = (win && win.VpePlatform) || (G && G.VpePlatform);
    const tiles = C && typeof C.createTileRenderers === 'function' && Grid ? C.createTileRenderers({ doc: d, Grid }) : null;
    /** @type {CreatePlayer & { tileRenderers?: any }} */
    const create = (clip, _host, hooks) => {
      const cv = d.createElement('canvas');
      const envTag = {
        ...(cfg.page !== undefined ? { page: cfg.page } : {}),
        ...(cfg.boot !== undefined ? { boot: cfg.boot } : {}),
        key: clip.id, clipId: clip.id,
      };
      // Decoder traffic bypasses the controller: straight to the host, tagged with the clip.
      const tagged = { postMessage: (/** @type {any} */ m) => vscode.postMessage({ ...m, ...envTag }), getState: () => ({}), setState() {} };
      if (FP && isSequence(clip, cfg)) {
        const fps = Number(clip.fps) || 0;
        const frames = Number(clip.frames) || 0;
        const meta = clip.frameMeta || (fps > 0 && frames > 0
          ? { frames, fps, ...(clip.width ? { width: clip.width, height: clip.height } : {}) } : null);
        if (!meta) return null;
        const FramePlayer = FP.createFramePlayer({
          canvas: cv, vscode: tagged, log: hooks.log, clock: hooks.clock,
          showMessage: (/** @type {any} */ text) => hooks.showMessage(text),
          onAudioBlocked: hooks.onAudioBlocked,
          getRate: () => hooks.getRate(), getLoop: () => hooks.getLoop(),
          getMuted: () => hooks.getMuted(), getVolume: () => hooks.getVolume(),
          onEnded: (/** @type {any} */ _p, /** @type {any} */ info) => hooks.onEnded(info),
        });
        const fp = /** @type {any} */ (new FramePlayer(meta, clip.wav));
        fp.cv = cv;
        fp.key = clip.id;
        fp.cfg = { native: false };
        return fp;
      }
      if (typeof createEngine !== 'function' || !Platform) return null;
      const engineHost = new Platform.VsCodeEngineHost({ channel: tagged, page: cfg.page, log: hooks.log });
      const eng = createEngine({
        page: cfg.page, debug: !!cfg.debug, canvas: cv, clock: hooks.clock, host: engineHost,
        log: hooks.log,
        showMessage: (/** @type {any} */ msg, /** @type {any} */ hint) => hooks.showMessage(msg, hint),
        toast: (/** @type {any} */ text, /** @type {any} */ ms) => hooks.toast(text, ms),
        getState: () => ({}), setMuteUi: (blocked) => hooks.onAudioBlocked(blocked),
        onReady: () => hooks.onReady(), onMeta: () => hooks.onMeta(), wake: () => hooks.wake(),
        onEnded: (/** @type {any} */ _p, /** @type {any} */ info) => hooks.onEnded(info),
        onTracks: (/** @type {any} */ pl) => { if (typeof hooks.onTracks === 'function') hooks.onTracks(pl); },
        isClock: () => (typeof hooks.isClock === 'function' ? hooks.isClock() : true),
        ...(tiles ? { createRenderer: (/** @type {any} */ R) => tiles.create(R, cv) } : {}),
      });
      const meta = clip.meta && typeof clip.meta === 'object' ? clip.meta
        : { size: clip.size || 0, duration: clip.duration || 0, label: clip.name || '', native: !!clip.native };
      const p = new eng.LibavPlayer(meta, { ...(cfg.engine || {}), rotation: Number(clip.rotation) || 0 });
      p.engineHost = engineHost;
      p.cv = cv;
      p.key = clip.id;
      return p;
    };
    create.tileRenderers = tiles;
    return create;
  }

  /** @param {any} m @returns {string[]} */
  function sessionIds(m) {
    /** @type {string[]} */
    const ids = [];
    const clips = Array.isArray(m && m.clips) ? m.clips : [];
    const known = new Set(clips.map((/** @type {any} */ c) => (c && typeof c === 'object' ? c.clipId || c.id : c))
      .filter((/** @type {any} */ id) => typeof id === 'string'));
    for (const id of Array.isArray(m && m.order) ? m.order : []) if (known.has(id) && !ids.includes(id)) ids.push(id);
    for (const id of known) if (!ids.includes(id)) ids.push(id);
    return ids;
  }

  /**
   * Returns `ws` itself when nothing changes, so a page that booted with the host's clips changes nothing.
   * @param {any} S @param {any} ws @param {string[]} ids
   * @param {{ capture?: boolean, maxVideos?: number }} [o]
   */
  function applySessionState(S, ws, ids, o = {}) {
    if (!ids.length) return ws;
    let next = ws;
    const t0 = S.getTab(next);
    const max = o.maxVideos;
    if (typeof max === 'number' && Number.isInteger(max) && max >= Math.max(2, ids.length) && t0.maxVideos !== max) {
      next = { ...next, tabs: next.tabs.map((/** @type {any} */ t) => (t.id === t0.id ? { ...t, maxVideos: max } : t)) };
    }
    const capture0 = S.getTab(next).capture;
    // Add before removing (a tab never shows no video), with capture on so openVideo joins this tab.
    for (const id of ids) {
      if (S.getTab(next).tiles.includes(id)) continue;
      if (!S.getTab(next).capture) next = S.toggleCapture(next).state;
      next = S.openVideo(next, id).state;
    }
    for (const id of S.getTab(next).tiles.slice()) if (!ids.includes(id)) next = S.removeTile(next, id).state;
    ids.forEach((id, i) => {
      const from = S.getTab(next).tiles.indexOf(id);
      if (from >= 0 && from !== i) next = S.moveTile(next, from, i);
    });
    const capture = typeof o.capture === 'boolean' ? o.capture : capture0;
    if (S.getTab(next).capture !== capture) next = S.toggleCapture(next).state;
    const a = S.getTab(ws), b = S.getTab(next);
    const same = a.tiles.join('\n') === b.tiles.join('\n') && a.capture === b.capture && a.maxVideos === b.maxVideos;
    return same ? ws : next;
  }

  /** What a page made, released newest first; the stops run before any release, so no tick reaches a released part. */
  function createUndo() {
    /** @type {(() => void)[]} */
    const releases = [];
    /** @type {(() => void)[]} */
    const stops = [];
    /** @param {(() => void)[]} list @param {unknown[]} errors */
    const drain = (list, errors) => {
      for (let release = list.pop(); release; release = list.pop()) {
        try { release(); } catch (error) { errors.push(error); }
      }
      return errors;
    };
    return {
      /** @param {() => void} release */
      add(release) { releases.push(release); },
      /** @param {() => void} stop */
      onStop(stop) { stops.push(stop); },
      stop: () => drain(stops, []),
      release: () => drain(releases, drain(stops, [])),
    };
  }
  /** @typedef {ReturnType<typeof createUndo>} Undo */

  /** @param {BootEnv} env */
  function boot(env = {}) {
    const undo = createUndo();
    /** @type {{ dispose(): void } | null} */
    let platform = null;
    try {
      const ctx = openPage(env, undo);
      platform = ctx.platform;
      return startPage(ctx, undo);
    } catch (error) {
      undo.stop();
      // A page that never finished starting saves nothing: its platform goes before the view's last save.
      try { if (platform) platform.dispose(); } catch {}
      undo.release();
      throw error;
    }
  }

  /** @param {BootEnv} env @param {Undo} undo */
  function openPage(env, undo) {
    const G = /** @type {any} */ (globalThis);
    const win = env.win || G.window;
    const doc = env.doc || (win && win.document);
    if (!doc) throw new Error('VpeUnified.boot: a document is required');
    const vscode = env.vscode || (typeof G.acquireVsCodeApi === 'function' ? G.acquireVsCodeApi() : null);
    if (!vscode) throw new Error('VpeUnified.boot: the webview API (vscode) is required');
    const cfg = env.cfg || readCfg(doc);
    const S = env.stateApi || G.VpePlayerState;
    const EngineApi = env.engineApi || G.VpeEngineAdapter;
    const UiApi = env.uiApi || G.VpePlayerUi;
    const widgets = env.widgets || {};
    const W = (/** @type {string} */ k) => widgets[k] || (win && win[k]) || G[k];
    const Session = W('VpeSession');
    for (const [name, v] of [['VpePlayerState', S], ['VpeEngineAdapter', EngineApi], ['VpeSession', Session], ['VpePlayerUi', UiApi]]) {
      if (!v) throw new Error(`VpeUnified.boot: ${name} is missing`);
    }
    const clock = env.clock || clockApi.createSystemClock(win);
    const canFrame = !!env.clock || !!(win && typeof win.requestAnimationFrame === 'function');

    /** @type {HostAdapter & { post: (msg: any) => void }} */
    const host = new Session.VsCodeWebviewPort({ vscode, win: win || null, page: cfg.page, boot: cfg.boot });
    undo.add(() => host.dispose());
    const location = win && win.location ? win.location : null;
    /** @type {any} */
    const platform = new Session.VsCodePagePlatform({
      port: host, timers: win || G, win, doc, origin: location ? location.origin : undefined,
      goto: cfg.goto, fragment: location ? location.hash : null, folderCarry: cfg.railCarry,
    });
    undo.add(() => platform.dispose());
    return { env, G, win, doc, vscode, cfg, S, EngineApi, UiApi, widgets, W, clock, canFrame, host, platform };
  }

  /**
   * @param {ReturnType<typeof openPage>} ctx
   * @param {Undo} undo Every part is added as it is made: dispose and a throwing boot release the same list.
   */
  function startPage(ctx, undo) {
    const { env, G, win, doc, vscode, cfg, S, EngineApi, UiApi, widgets, W, clock, canFrame, host, platform } = ctx;
    // Layer-3 scenarios wait for host log lines such as "webview: first frame shown".
    const log = env.log || ((/** @type {any[]} */ ...a) => host.post({ type: 'log', msg: a.map(String).join(' ') }));
    const createPlayer = env.createPlayer !== undefined ? env.createPlayer
      : defaultCreatePlayer(G, win, doc, vscode, cfg, W('VpeFramePlayer'));
    const { compositor = null, sync = null } = env;

    /** @type {Map<string, ClipSpec>} */
    const specs = new Map(clipsOf(cfg).map((c) => [c.id, c]));
    /** @type {string[]} */
    let joined = clipsOf(cfg).map((c) => c.id);
    /** @param {string[]} tiles */
    const loadOrder = (tiles) => {
      const at = (/** @type {string} */ id) => { const i = joined.indexOf(id); return i < 0 ? joined.length + tiles.indexOf(id) : i; };
      const ranked = tiles.slice().sort((a, b) => at(a) - at(b));
      return tiles.map((id) => ranked.indexOf(id));
    };
    /** @type {Map<string, any>} */
    const players = new Map();
    let disposed = false;
    let tickPending = false;
    let raf = 0;
    undo.onStop(() => {
      disposed = true;
      if (raf) clock.cancelFrame(raf);
      raf = 0;
      tickPending = false;
    });
    undo.add(() => { for (const x of [sync, compositor]) if (x && typeof x.dispose === 'function') x.dispose(); });
    undo.add(() => {
      /** @type {unknown[]} */
      const errors = [];
      for (const id of [...players.keys()]) { try { disposePlayer(id); } catch (error) { errors.push(error); } }
      if (errors.length) throw errors[0];
    });
    let opened = false;

    /** @type {Map<string, any>} */
    const streams = new Map();
    /** @type {Map<string, any>} */
    const exacts = new Map();
    /** @param {string} id @param {any} p @param {{ notify?: boolean }} [opts] */
    function grabExact(id, p, opts) {
      const X = W('VpeExact');
      if (!X || disposed || !exactUsable(p)) return null;
      let ex = exacts.get(id);
      if (!ex) {
        ex = X.create({
          page: cfg.page, toast, log: (/** @type {string} */ s) => log(s),
          // clipId routes the reply back to this controller (routeDecoder).
          post: (/** @type {any} */ m) => host.post({ ...m, clipId: id }),
          onFail: (/** @type {any} */ _k, /** @type {any} */ error) => toast(X.failureText(players.get(id), error), 4500),
        });
        exacts.set(id, ex);
      }
      return ex.grab(exactKeyOf(p), X.shownTime(p), opts);
    }
    /** @param {any} p */
    const exactKeyOf = (p) => `${p.gen}|${p.currentFrame()}|${p.shownCount || 0}`;
    /** HDR transfers, libav numbers and ffprobe names: PQ, HLG. */
    const HDR_TRC = new Set([16, 18, 'smpte2084', 'arib-std-b67']);
    /** Not HDR: the host refuses it (src/exact_frame.js unsupported()). @param {any} p */
    function exactUsable(p) {
      const X = W('VpeExact');
      if (!X || !p || !X.available(p, cfg)) return false;
      const info = p.info || {};
      return !(info.transcode && info.transcode.hdrTonemap) && !(info.video && HDR_TRC.has(info.video.colorTrc));
    }
    const makeAdapter = () => EngineApi.create({
      clips: [...specs.values()], getPlayer: (/** @type {string} */ id) => players.get(id) || null, compositor,
      pictureApi: W('VpePicture'), controlsApi: W('VpeControls'), doc,
      streamInfo: (/** @type {string} */ id) => streams.get(id) || null, clock,
      grabExact: (/** @type {string} */ id, /** @type {any} */ p) => grabExact(id, p),
    });
    /** @type {EngineAdapter} */
    let adapter = makeAdapter();
    const live = () => typeof adapter.registerClip === 'function' && typeof adapter.unregisterClip === 'function';
    const registered = new Set(specs.keys());
    /** @param {ClipSpec} spec */
    function learnClip(spec) {
      if (!live()) { adapter = makeAdapter(); return; }
      try {
        adapter.registerClip(spec);
        registered.add(spec.id);
      } catch (err) { log(`registerClip ${spec.id}: ${err && /** @type {any} */ (err).message || err}`); }
    }
    /** @param {string} id */
    function forgetClip(id) {
      if (!live() || !registered.has(id)) return;
      registered.delete(id);
      specs.delete(id);
      openWith.delete(id);
      streams.delete(id);
      try { adapter.unregisterClip(id); } catch {}
    }
    const EXACT_TOOLS = new Set(['inspector', 'scopes', 'save', 'copy']);
    /** @type {Map<string, any>} */
    const statsMarks = new Map();
    /** @type {any} */
    const engine = new Proxy({}, {
      get: (_t, k) => {
        if (k === 'quality') return (/** @type {string} */ id) => streams.get(id) || null;
        if (k === 'statsText') {
          return (/** @type {string} */ id) => {
            const p = players.get(id);
            if (!p) return '';
            if (typeof p.statsText === 'function') return p.statsText();
            const I = W('VpeInspect');
            if (!I || typeof I.formatStats !== 'function') return '';
            const now = clock.now();
            const res = I.formatStats(p, now, p.cv || p.canvas, statsMarks.get(id) || null);
            statsMarks.set(id, res.mark);
            return res.text;
          };
        }
        if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(pageEngine, k)) return pageEngine[k];
        const v = adapter[/** @type {any} */ (k)];
        return typeof v === 'function' ? v.bind(adapter) : v;
      },
      has: (_t, k) => k === 'statsText' || (typeof k === 'string' && Object.prototype.hasOwnProperty.call(pageEngine, k)) || k in adapter,
    });
    /**
     * media/player-ui-tools.js reads these once, so each must always exist (null / [] while nothing applies).
     * @type {Record<string, (...a: any[]) => any>}
     */
    const pageEngine = {
      unlockAudio: () => {
        for (const player of players.values()) player.unlockAudio?.();
      },
      selectSubtitleStream: (/** @type {string} */ clipId, /** @type {any} */ trackId) => selectSubtitleStream(clipId, trackId),
      subtitleFrame: (/** @type {string} */ id) => {
        const p = players.get(id);
        let seconds = NaN;
        try { seconds = p ? Number(p.currentTime()) : NaN; } catch { seconds = NaN; }
        return { seconds, gen: p && typeof p.gen === 'number' ? p.gen : undefined };
      },
      subtitlePicture: () => pictureClientRect(),
      packetIndex: (/** @type {string} */ id) => xrayHost.packetIndex(id),
      chapters: (/** @type {string} */ id) => chaptersOf(id),
      exactFrames: (/** @type {string} */ id, /** @type {string} */ tool) =>
        EXACT_TOOLS.has(tool) && exactUsable(players.get(id)),
      snapshot: (/** @type {string} */ id, /** @type {number} */ frame) => {
        const p = players.get(id);
        if (!exactUsable(p)) return adapter.snapshot(id, frame);
        const key = exactKeyOf(p);
        return Promise.resolve(grabExact(id, p)).then((/** @type {any} */ r) => {
          if (r && r.png) return { clipId: id, frame, width: r.w, height: r.h, mimeType: 'image/png', data: r.png };
          if (!r || disposed || players.get(id) !== p || exactKeyOf(p) !== key) return null;
          return adapter.snapshot(id, frame);
        }, () => null);
      },
    };

    /** @param {any} m */
    function addSpec(m) {
      const id = m.clipId;
      if (typeof id !== 'string') return;
      const prev = specs.get(id);
      // Full descriptor: a decoder made from a bare { id, name } would boot at size 0.
      const next = { ...(prev || {}), ...descriptorOf(m), id };
      if (typeof m.label === 'string' && !next.name) next.name = m.label;
      if (!prev || JSON.stringify(prev) !== JSON.stringify(next) || (live() && !registered.has(id))) {
        specs.set(id, next);
        learnClip(next);
      }
    }

    function rateNow() {
      return Number(prefsNow()?.rate) || 1;
    }

    /** @type {Map<string, any>} */
    const openWith = new Map();
    const prefsNow = () => (ui && typeof ui.getPrefs === 'function' ? ui.getPrefs() || null : null);
    const loopPref = (/** @type {any} */ pr) => !!pr && (pr.onEnd !== undefined ? pr.onEnd === 'loop' : !!pr.loop);
    const effectiveLoop = (/** @type {any} */ t) =>
      transport.decoderLoop(t?.tiles?.length ?? 1, loopPref(prefsNow()) && !prefsNow()?.abSet);
    const loopRangeOf = (/** @type {any} */ t) => {
      const pr = prefsNow();
      const fps = Number(t?.fps) > 0 ? Number(t.fps) : 30;
      const dur = t && t.maxFrame > 0 ? t.maxFrame / fps : 0;
      if (pr?.abRange) {
        const start = pr.abRange.a ?? 0;
        const end = pr.abRange.b ?? dur;
        if (end > start) return { start: timeline.timelineSec(start), end: timeline.timelineSec(end) };
      }
      if (loopPref(pr) && dur > 0) return { start: timeline.timelineSec(0), end: timeline.timelineSec(dur) };
      return null;
    };
    /** Not before 'open': the host serves blocks only from then on. @param {string} id */
    function ensurePlayer(id, replacing = false) {
      if (players.has(id) || !opened || disposed || typeof createPlayer !== 'function') return players.get(id) || null;
      const spec = specs.get(id) || { id };
      let port = null;
      /** @type {PlayerHooks} */
      const hooks = {
        clock,
        onAudioBlocked: (blocked) => { if (port && players.get(id) === port) ui?.onAudioBlocked(id, blocked); },
        onFrame: (f) => { if (port && players.get(id) === port) playback.onFrame(id, f); markReady(); notePresented(id, f); },
        // media/engine.js says ready before a picture: the overlay waits for one (isReady).
        onReady: () => { if (isReady(players.get(id))) markReady(); if (ui) ui.render(); scheduleTick(); },
        onMeta: () => onPlayerMeta(id),
        onEnded: (info) => { if (port && players.get(id) === port) playback.onEnded(id, info); },
        post: (m) => { if (!disposed) host.post(m); },
        log: (...a) => decoderLog(id, a),
        wake: () => scheduleTick(),
        showMessage: (msg, hint) => showDecoderMessage(id, msg, hint),
        toast: (text, ms) => toast(text, ms),
        getRate: rateNow,
        getLoop: () => effectiveLoop(ui ? S.getTab(ui.getState()) : null),
        getMuted: () => {
          const s = typeof /** @type {any} */ (adapter).sound === 'function' ? /** @type {any} */ (adapter).sound() : null;
          return s ? s.soundSource !== id || !!s.muted : !!(prefsNow() || {}).muted;
        },
        getVolume: () => {
          const s = typeof /** @type {any} */ (adapter).sound === 'function' ? /** @type {any} */ (adapter).sound() : null;
          const v = s ? Number(s.volume) : Number((prefsNow() || {}).volume);
          return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1;
        },
        onTracks: (pl) => onPlayerTracks(id, pl),
        isClock: () => {
          const t = ui ? S.getTab(ui.getState()) : null;
          return !t || t.tiles.length < 2 || clockIdOf(t) === id;
        },
      };
      try {
        // openWith is kept, not taken once: a reopened or restarted clip opens with the host's meta again.
        const p = createPlayer({ ...spec, ...(openWith.get(id) || {}) }, host, hooks);
        if (p) {
          port = p;
          players.set(id, p);
          if (replacing) playback.restartTile(id, p);
          else playback.addTile({ id }, p);
          if (typeof p === 'object') p.onSubCue = (/** @type {any} */ c) => onSubCue(id, c);
          probes.syncLumaCapture();
        }
        if (p && isReady(p)) markReady();
        return p || null;
      } catch (err) {
        const msg = err && /** @type {any} */ (err).message || String(err);
        log(`decoder could not start for ${id}: ${msg}`);
        showDecoderMessage(id, 'The decoder failed to start.', msg);
        return null;
      }
    }

    /** A decoder that counts its pictures is ready only once one is shown; `ready` is for stubs. @param {any} p */
    const isReady = (p) => !!p && (presented(p)
      || (p.ready === true && !('firstShown' in p) && !('shownCount' in p) && typeof p.shown !== 'number'));
    let opening = true;
    let overlayClip = /** @type {string | null} */ (null);
    const overlayEl = () => doc.getElementById('overlay');
    const overlayPart = () => (ui && ui.parts && ui.parts.overlay) || null;
    function hideOverlay() {
      const o = overlayPart();
      if (o) o.hide();
      const el = overlayEl();
      if (el) el.hidden = true;
    }
    function markReady() {
      if (!opening || !opened || disposed) return;
      opening = false;
      if (overlayClip === null) hideOverlay();
    }
    /**
     * media/engine.js showMessage: '' takes this clip's message away again.
     * @param {string} id @param {any} msg @param {any} [hint]
     */
    function showDecoderMessage(id, msg, hint) {
      if (disposed) return;
      const text = String(msg || '');
      if (!text) {
        if (overlayClip !== id) return;
        overlayClip = null;
        if (!opening) hideOverlay();
        return;
      }
      overlayClip = id;
      const many = ui ? S.getTab(ui.getState()).tiles.length >= 2 : specs.size >= 2;
      const name = (specs.get(id) || {}).name || id;
      const message = many ? `${name}: ${text}` : text;
      const o = overlayPart();
      if (o) o.showError({ message, hint: hint ? String(hint) : '' });
      else {
        const el = overlayEl();
        if (el) { el.textContent = message; el.hidden = false; }
      }
    }
    /** @param {any} text @param {any} [ms] */
    function toast(text, ms) {
      if (!disposed && ui && text) playerSession.execute({ type: 'showToast', text: String(text), ...(Number(ms) > 0 ? { ms: Number(ms) } : {}) });
    }

    // Layer-3 scenarios wait for these start-up lines (test/vscode/cases/startup.js).
    let firstFrameLogged = false;
    let firstPicturesLogged = false;
    /** @param {string} id @param {any[]} a */
    function decoderLog(id, a) {
      const line = a.map(String).join(' ');
      // media/engine.js logs it itself: notePresented must not log it again.
      if (/^first frame shown/.test(line)) firstFrameLogged = true;
      if (players.size < 2) { log(line); return; }
      const i = ui ? S.getTab(ui.getState()).tiles.indexOf(id) : -1;
      const keys = String(S.TILE_KEYS || '');
      log(`[${i >= 0 && keys[i] ? keys[i] : id}] ${line}`);
    }
    /** @param {string} id @param {number} [frame] */
    function notePresented(id, frame) {
      if (disposed || !ui) return;
      const p = players.get(id);
      if (!firstFrameLogged && (frame !== undefined || presented(p))) {
        firstFrameLogged = true;
        let t = NaN;
        try { t = p && typeof p.currentTime === 'function' ? Number(p.currentTime()) : NaN; } catch {}
        if (!Number.isFinite(t)) {
          const c = engine.getClip(id);
          const f = frame !== undefined ? frame : p && typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : 0;
          t = c && c.fps > 0 ? (Number(f) || 0) / c.fps : 0;
        }
        log(`first frame shown at ${t.toFixed(3)} s`);
      }
      const t = S.getTab(ui.getState());
      if (!firstPicturesLogged && t.tiles.length >= 2 && t.tiles.every((/** @type {string} */ x) => presented(players.get(x)))) {
        firstPicturesLogged = true;
        log('first pictures shown');
      }
    }

    /** @type {Map<string, { frame: number, playing: boolean }>} */
    const debugRestored = new Map();
    let pendingAutoPlay = false;
    /** When the clock showed its first picture; the Autoplay wait counts from it. */
    let clockShownAt = /** @type {number | null} */ (null);
    /** @type {unknown} */
    let autoplayTimer = null;
    undo.add(() => { clock.clearTimer(autoplayTimer); autoplayTimer = null; });
    let lastPosAt = -Infinity;
    /** @param {boolean} [force] @param {boolean} [atEnd] */
    function reportPos(force = true, atEnd = false) {
      if (disposed || !ui) return;
      const now = clock.now();
      if (!force && now - lastPosAt < 2000) return;
      const t = S.getTab(ui.getState());
      const cid = clockIdOf(t);
      const c = cid ? engine.getClip(cid) : null;
      const fps = (c && c.fps) || t.fps || 0;
      const d = (c && c.duration) || (fps > 0 && t.maxFrame > 0 ? t.maxFrame / fps : 0);
      if (cid && fps > 0 && d > 0) {
        lastPosAt = now;
        host.post({ type: 'pos', clipId: cid, t: atEnd ? d : t.frame / fps, d });
      }
    }
    /** @param {string} id */
    function onPlayerMeta(id) {
      if (disposed) return;
      const p = players.get(id);
      const spec = specs.get(id);
      if (!live()) adapter = makeAdapter();
      else if (p && spec) {
        const meta = p.meta || {};
        const video = (p.info && p.info.video) || {};
        /** @type {Record<string, any>} */
        const learnt = {
          fps: Number(p.fps) > 0 ? Number(p.fps) : meta.fps, frames: Number(p.n) > 0 ? Number(p.n) : meta.frames,
          duration: meta.duration, width: video.sourceWidth || video.width, height: video.sourceHeight || video.height,
          size: meta.size,
        };
        const next = { ...spec };
        for (const [k, v] of Object.entries(learnt)) if (!(Number(next[k]) > 0) && Number(v) > 0) next[k] = Number(v);
        // Decoder-measured rate and length win over the probe: a container header can lie (AVI: 600 fps for 30).
        if (Number(p.fps) > 0) next.fps = Number(p.fps);
        if (Number(p.n) > 0) next.frames = Number(p.n);
        specs.set(id, next);
        learnClip(next);
      }
      if (!ui) return;
      const t = S.getTab(ui.getState());
      // Any tile, not just the clock: the session converts each tile's offset at that tile's own rate.
      if (typeof ui.syncClockMeta === 'function') ui.syncClockMeta();
      else if (clockIdOf(t) === id) {
        const c = engine.getClip(id);
        if (c) {
          const next = S.syncClockMeta(ui.getState(), { fps: c.fps, maxFrame: Math.max(1, c.frames - 1) });
          if (next !== ui.getState()) ui.setState(next);
        }
      }
      ui.render();
      scheduleTick();
    }
    /** @param {string} id */
    function disposePlayer(id) {
      const p = players.get(id);
      players.delete(id);
      if (p && !disposed) ui?.onAudioBlocked(id, false);
      playback.removeTile(id);
      lastShown.delete(id);
      if (cfg.debug) debugRestored.delete(id);
      const ex = exacts.get(id);
      if (ex) { exacts.delete(id); try { ex.invalidate(); } catch {} }
      // Picture cues carry this decoder's worker gen: a new decoder must read them again.
      subsSession()?.forgetCues(id);
      if (p && typeof p.dispose === 'function') { try { p.dispose(); } catch {} }
      try { p?.engineHost?.dispose(); } catch (err) { log(`engine host ${id}: ${err && /** @type {any} */ (err).message || err}`); }
    }
    /** @param {any} ws */
    function syncPlayers(ws) {
      const wanted = new Set();
      for (const t of ws.tabs) for (const id of t.tiles) wanted.add(id);
      for (const id of [...players.keys()]) if (!wanted.has(id)) disposePlayer(id);
      for (const id of [...registered]) if (!wanted.has(id)) forgetClip(id);
      for (const id of wanted) ensurePlayer(id);
    }

    const clockIdOf = (/** @type {any} */ t) => syncApi.clockIdOf(t.tiles, t.clockId);
    /** @param {any} t @param {string} id @param {number} frame */
    function sharedFrameOf(t, id, frame) {
      const off = S.getOffset ? S.getOffset(t, id) : null;
      if (typeof /** @type {any} */ (adapter).clockFrameFromDecoder === 'function') {
        return /** @type {any} */ (adapter).clockFrameFromDecoder(id, frame, off, t.fps);
      }
      const c = engine.getClip(id);
      const fps = (c && c.fps) || t.fps || 24;
      if (EngineApi && typeof EngineApi.sharedFrameAt === 'function') return EngineApi.sharedFrameAt(frame, fps, t.fps, off);
      return Math.round(frame) - Math.round(off ? (off.unit === 'ms' ? ((Number(off.v) || 0) / 1000) * fps : Number(off.v) || 0) : 0);
    }
    /** @param {string} id @param {number} frame */
    /** @type {Map<string, number>} */
    const lastShown = new Map();
    let painted = false;
    /** @type {import('./playback/player').Player} */
    const playback = /** @type {typeof import('./playback/player').createPlayer} */ (createPlayback)({
      clock, targetOf, sharedFrameOf, rateNow, effectiveLoop, loopRangeOf, scheduleTick, log,
      offsetOf: (t, id) => S.getOffset ? S.getOffset(t, id) : null,
      soundIdNow: () => soundIdNow(),
      onRestored: (id, t) => {
        if (cfg.debug) debugRestored.set(id, { frame: t.frame, playing: t.playing });
        painted = true;
      },
      afterTileTick: (id, p, shown) => {
        const isClock = id === clockIdOf(S.getTab(ui.getState()));
        if (!firstFrameLogged || !firstPicturesLogged) notePresented(id);
        if (shown) markReady();
        if (isClock && shown && !start.landed) landOn(() => start.land());
        if (isClock && shown && clockShownAt === null) clockShownAt = clock.now();
        const wait = pendingAutoPlay && clockShownAt !== null ? start.autoplayWait(clock.now() - clockShownAt) : 0;
        if (transport.autoplayReady(pendingAutoPlay && wait === 0, shown, isClock)) {
          pendingAutoPlay = false;
          const ws = ui.getState();
          if (!S.getTab(ws).playing) ui.setState(S.togglePlay(ws));
        } else if (wait > 0 && Number.isFinite(wait) && autoplayTimer === null) {
          // A paused page stops ticking: this tick asks again when the wait ends.
          autoplayTimer = clock.setTimer(() => { autoplayTimer = null; scheduleTick(); }, wait);
        }
        const count = decoderPort.factsOf(p).shownCount;
        if (count > 0 && count !== lastShown.get(id)) {
          lastShown.set(id, count);
          painted = true;
        }
      },
    });
    playback.on('intent', ({ id, frame }) => {
      const playing = S.getTab(ui.getState()).playing;
      if (typeof ui.onDecoderFrame === 'function') ui.onDecoderFrame(frame, id);
      else ui.setState(S.seekFrame(ui.getState(), frame), 'presentation');
      if (playing) reportPos(false);
    });
    playback.on('ended', ({ info }) => {
      const t = S.getTab(ui.getState());
      const onEnd = prefsNow()?.onEnd || 'off';
      if (info?.natural) {
        log(`end of file: ${onEnd}`);
        reportPos(true, true);
      }
      if (typeof ui.onDecoderEnded === 'function') {
        const stopped = transport.reportedReason(info) !== 'natural';
        ui.onDecoderEnded(stopped ? { natural: false, stopped: true } : { natural: !!info?.natural });
      } else if (t.playing) ui.setState(S.togglePlay(ui.getState()), 'presentation');
    });
    playback.on('error', ({ id, error }) => log(`decoder ${id} tick: ${String(error)}`));

    /** @param {number} now */
    function tick(now) {
      if (disposed || !ui) return { busy: false };
      painted = false;
      tickTime = now;
      const result = playback.tick(now);
      if (painted && !disposed) {
        ui.render();
        if (!S.getTab(ui.getState()).playing) pixelHost.refresh();
      }
      renderSubs();
      xrayHost.tick();
      scopesHost.tick(now);
      exactHost.tick(now);
      probes.check();
      return result;
    }
    /** @type {Set<string>} */
    const behindNotified = new Set();
    playback.on('state', (state) => {
      if (disposed) return;
      if (typeof ui?.setLoading === 'function') ui.setLoading(state.loading, tickTime);
      const behind = state.behind || [];
      if (!behind.length) behindNotified.clear();
      else {
        const fresh = behind.some((id) => !behindNotified.has(id));
        for (const id of behind) behindNotified.add(id);
        if (fresh && typeof ui?.onHostMessage === 'function') {
          ui.onHostMessage({ type: 'slowPlayback', variant: 'setupFfmpeg' });
        }
      }
    });
    let tickTime = 0;

    const loopStats = { frames: 0, rests: 0 };
    const frame = (/** @type {number} */ now) => {
      raf = 0;
      if (disposed || !ui) { tickPending = false; return; }
      // A wake from inside the tick asks for nothing more: the check below decides.
      let working;
      try { working = tick(Number.isFinite(now) ? now : clock.now()).busy; } finally { tickPending = false; }
      loopStats.frames++;
      if (disposed || !ui) return;
      // Open scopes keep the loop going: their GPU read finishes on a later frame.
      if (working || scopesHost.active() || exactHost.waiting()) scheduleTick();
      else loopStats.rests++;
    };
    function scheduleTick() {
      if (tickPending || disposed || !canFrame) return;
      tickPending = true;
      raf = /** @type {number} */ (clock.requestFrame(frame)) || 0;
    }

    /** @param {any} t @param {string} id @param {number} [frame] */
    function targetOf(t, id, frame = t.frame) {
      const s = adapter.shownFrame(id, frame, S.getOffset ? S.getOffset(t, id) : null, t.fps);
      return s && s.frame !== null && s.frame !== undefined ? s.frame : null;
    }
    /** @type {(...args: Parameters<typeof playback.setIntent>) => void} */
    const onIntent = (t, commit, kind) => {
      if (!ui || disposed) return;
      syncPlayers(ui.getState());
      playback.setIntent(t, commit, kind);
      if (kind === 'change' || kind === 'restart' || (kind === 'play' && !t.playing)) reportPos();
      if (t.playing) probes.wake();
    };

    /** @param {any} ws */
    function onChange(ws) {
      if (disposed) return;
      const t = S.getTab(ws);
      doc.body.classList.toggle('compare', t.tiles.length >= 2);
      if (cfg.debug) probes.syncLumaCapture();
      renderSubs();
      pixelHost.refresh();
      if (cfg.debug && ui) {
        probes.installCompareDebug();
        if (t.playing) probes.wake();
      }
    }

    // Not engine.getClip: it fills an unknown length with a made-up one (240 frames) that a resume would land in.
    function startClock() {
      if (disposed || !ui) return null;
      const cid = clockIdOf(S.getTab(ui.getState()));
      if (!cid) return null;
      const spec = /** @type {any} */ (specs.get(cid) || {});
      const p = players.get(cid);
      const pos = (/** @type {any} */ v) => (Number(v) > 0 ? Number(v) : 0);
      const fps = pos(spec.fps) || pos(p && p.fps);
      const duration = pos(spec.duration);
      const frames = pos(spec.frames) || pos(p && p.n) || (duration && fps ? Math.round(duration * fps) : 0);
      return { clipId: cid, fps, frames, ...(duration ? { duration } : {}), ...(spec.live ? { live: true } : {}) };
    }
    /**
     * A landing the session already stood on moves no decoder: a decoder that shows a picture must show that frame
     * (one still opening lands on its start anyway).
     * @param {() => import('./session/StartTarget').StartLanding | null} landFn
     */
    function landOn(landFn) {
      if (disposed || !ui) return;
      const before = S.getTab(ui.getState()).frame;
      const landing = landFn();
      if (!landing || landing.kind === 'start' || landing.frame !== before) return;
      const t = S.getTab(ui.getState());
      const p = players.get(clockIdOf(t));
      if (!p || !presented(p)) return;
      let shown = NaN;
      try { shown = p && typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : NaN; } catch { shown = NaN; }
      if (shown !== landing.frame) playback.reconcile(t, { force: true, frame: landing.frame });
    }

    const first = specs.values().next().value;
    const tileIds = Array.isArray(cfg.tiles) && cfg.tiles.length ? cfg.tiles.filter((/** @type {any} */ id) => specs.has(id)) : [first.id];
    const ws0 = S.createWorkspaceState({ tiles: tileIds.length ? tileIds : [first.id], capture: tileIds.length >= 2, frame: 0 });
    const meta0 = adapter.getClip(tileIds[0] || first.id);
    const initial = meta0
      ? { ...ws0, tabs: ws0.tabs.map((/** @type {any} */ t) => ({ ...t, fps: meta0.fps, maxFrame: Math.max(1, meta0.frames - 1) })) }
      : ws0;

    /** @type {UnifiedControllerApi} */
    let ui = /** @type {any} */ (null);
    const getUi = () => ui;
    const getAdapter = () => adapter;
    const isDisposed = () => disposed;
    const tools = pageModules.tools.create({
      G, S, W, cfg, doc, win, players, clockIdOf, toast, log, getUi, getAdapter, isDisposed,
      scheduleTick, grabExact, exactKeyOf, exactUsable,
    });
    const { exactHost, pixelHost, xrayHost, scopesHost, chaptersOf, pictureClientRect } = tools;
    for (const toolHost of [scopesHost, pixelHost, xrayHost]) undo.add(() => toolHost.dispose());
    const audioTracks = pageModules.subs.create({ S, win, players, syncApi, toast, log, getUi, getAdapter });
    const { soundIdNow, wrapControls } = audioTracks;

    const subsSession = () => /** @type {any} */ (ui && ui.parts ? ui.parts.subs : null);
    /** @param {any} p */
    const tracksOf = (p) => { try { return p && typeof p.tracks === 'function' ? p.tracks() || null : null; } catch { return null; } };
    const trackErr = (/** @type {string} */ what) => (/** @type {any} */ err) => {
      if (!err || !err.disposed) log(`${what} failed: ${err && err.message || err}`);
    };
    const renderSubs = () => { if (!disposed && ui && ui.parts && ui.parts.subsView) ui.parts.subsView.render(); };
    /** @type {WeakMap<object, { id: number | string | null }>} */
    const subtitleRequests = new WeakMap();
    /** @param {string} clipId @param {number | string | null} trackId */
    function selectSubtitleStream(clipId, trackId) {
      for (const [cid, p] of players) {
        if (!p || typeof p.selectSub !== 'function') continue;
        const tr = tracksOf(p);
        if (!tr) continue;
        const want = cid === clipId ? trackId : null;
        const pending = subtitleRequests.get(p);
        if (pending ? pending.id === want : (tr.subId ?? null) === want) continue;
        // The decoder serializes track changes: its reported selection can lag a queued request.
        const request = { id: want };
        subtitleRequests.set(p, request);
        const finish = () => { if (subtitleRequests.get(p) === request) subtitleRequests.delete(p); };
        try {
          Promise.resolve(p.selectSub(want)).catch(trackErr('selectSub')).finally(finish);
        } catch (err) {
          finish();
          trackErr('selectSub')(err);
        }
      }
    }
    /** @param {string} id @param {any} pl */
    function onPlayerTracks(id, pl) {
      if (disposed) return;
      const tr = tracksOf(pl);
      const s = subsSession();
      if (s && tr) s.onEmbeddedTracks(id, Array.isArray(tr.sub) ? tr.sub : []);
      audioTracks.onPlayerTracks(id, pl);
    }
    let subsRenderQueued = false;
    function onSubCue(/** @type {string} */ id, /** @type {any} */ c) {
      const s = subsSession();
      if (disposed || !s || !s.onEmbeddedCue(id, c) || subsRenderQueued) return;
      subsRenderQueued = true;
      Promise.resolve().then(() => { subsRenderQueued = false; renderSubs(); });
    }
    const Session = W('VpeSession');
    const playerSession = new Session.PageSession({
      host: new Session.VsCodeHostAdapter({ port: host, ready: 'page', capabilities: { maxVideos: Session.MAX_VIDEOS_LIMIT } }),
      audio: Session.pageAudioOf(engine), scheduler: Session.pageSchedulerOf(win || G),
    });
    undo.add(() => playerSession.dispose());
    const savedPage = platform.state.load();
    const start = new Session.StartTarget({
      link: platform.launch.link, hostSaved: cfg.savedPos, session: playerSession, clock: startClock,
      pageSaved: typeof savedPage.clipId === 'string' && typeof savedPage.time === 'number'
        ? { clipId: savedPage.clipId, seconds: savedPage.time } : null,
    });
    pendingAutoPlay = transport.initialAutoplay(start.linked, !!cfg.fromAutoNext, !!cfg.prefs?.autoplay);
    const probes = pageModules.probe.create({
      S, W, win, doc, cfg, host, engine, players, specs, streams, timeline, playerSession,
      clockIdOf, sharedFrameOf, targetOf, playbackState: playback.state, loadOrder, createPlayer, prefsNow, loopPref,
      log, scheduleTick, loopStats, tickPending: () => tickPending, debugRestored, getUi, getAdapter, isDisposed,
      ...tools,
    });
    undo.add(() => probes.dispose());
    const uiWidgets = W('VpeControls') ? { ...widgets, VpeControls: wrapControls(W('VpeControls')) } : widgets;
    const view = UiApi.mountDesktop({
      doc, win, stateApi: S, engine, host, transport, widgets: uiWidgets, initial,
      prefs: cfg.prefs, railCfg: cfg.rail || cfg.railCfg, platform, page: cfg.page,
      tickMs: 0, onChange, onIntent, playbackState: playback.state, session: playerSession,
      inspectWidgets: { scopes: scopesHost, inspector: pixelHost, xray: xrayHost },
    }, doc.body);
    undo.add(() => view.dispose());
    ui = view.mounted.api;
    start.begin();
    onIntent(S.getTab(ui.getState()), 0, 'prefs');
    onChange(ui.getState());

    /** @param {HostToPageMessage} msg */
    function onHostMessage(msg) {
      const m = /** @type {any} */ (msg);
      if (disposed || !m || typeof m.type !== 'string') return;
      if (DECODER_ROUTES[m.type]) { routeDecoder(m); return; }
      if (LIFECYCLE_TYPES.includes(m.type)) { onLifecycle(m); return; }
      if (m.type === 'open') { onOpen(m); return; }
      if (m.type === 'sessionState') { onSessionState(m); return; }
      if (m.type === 'openVideo' || m.type === 'replaceTile') {
        const id = m.type === 'replaceTile' ? m.newId : m.clipId;
        if (typeof id === 'string') {
          if (m.type === 'replaceTile' && joined.includes(m.oldId)) joined = joined.map((x) => (x === m.oldId ? id : x));
          else if (!joined.includes(id)) joined = [...joined, id];
          addSpec({ ...m, clipId: id });
          ensurePlayer(id);
        }
      }
      if (m.type === 'setVisible') {
        const hidden = m.visible === false;
        playback.setHidden(hidden);
        for (const p of players.values()) if (p && typeof p.setHidden === 'function' && typeof p.setWant !== 'function') p.setHidden(hidden);
      }
      UiApi.routeHostMessage(m, { platform, session: playerSession, view: ui });
      // A message the controller declined (a duplicate, a full view) must leave no decoder behind.
      syncPlayers(ui.getState());
    }

    /** @param {any} m */
    function routeDecoder(m) {
      const key = keyOf(m);
      /** @type {string[]} */
      let ids = [];
      if (key !== null) ids = [key];
      else if (m.type === 'resize' && Array.isArray(m.tiles)) {
        const shown = ui ? S.getTab(ui.getState()).tiles : [];
        ids = m.tiles.map((/** @type {any} */ i) => (typeof i === 'number' ? shown[i] : i));
      } else if (players.size === 1) ids = [...players.keys()];
      else if (m.type === 'exactFrame' && exacts.size === 1) ids = [...exacts.keys()];
      for (const id of ids) {
        const p = players.get(id);
        if (m.type === 'stream' && typeof id === 'string' && specs.has(id)) {
          if (m.quality && Array.isArray(m.quality.variants)) streams.set(id, m.quality);
          else streams.delete(id);
          if (ui) {
            ui.render();
            audioTracks.refreshControls();
          }
        }
        if (m.type === 'exactFrame' && !(p && typeof p.onExactFrame === 'function')) {
          const ex = exacts.get(id);
          if (ex) ex.onReply({ ...m, page: cfg.page }).then(() => scheduleTick(), () => {});
          continue;
        }
        if (!p) continue;
        const msg = m.type === 'thumb' ? { ...m, page: cfg.page } : m;
        try { deliverToDecoder(p, msg); } catch (err) { log(`${m.type}: ${err && /** @type {any} */ (err).message || err}`); }
      }
    }

    /** @param {any} m @returns {string | null} */
    function lifecycleClip(m) {
      const key = keyOf(m);
      if (key !== null) return specs.has(key) || players.has(key) ? key : null;
      const tiles = ui ? S.getTab(ui.getState()).tiles : [...specs.keys()];
      if (typeof m.index === 'number') {
        const id = tiles[m.index];
        if (typeof id === 'string') return id;
      }
      return tiles.length === 1 ? tiles[0] : null;
    }

    /** @param {string} id */
    function restartPlayer(id) {
      const replacing = players.has(id);
      disposePlayer(id);
      const p = ensurePlayer(id, replacing);
      if (!replacing) playback.applyIntent();
      return p;
    }

    /** @param {any} m */
    function onLifecycle(m) {
      const id = lifecycleClip(m);
      if (id === null) { log(`${m.type}: no clip for it`); return; }
      switch (m.type) {
        case 'wavPart': { // MJPEG AVI sound arrives in parts before 'frames'
          const w = openWith.get(id) || {};
          openWith.set(id, { ...w, wavParts: [...(w.wavParts || []), m.data] });
          return;
        }
        case 'frames': {
          const w = openWith.get(id) || {};
          const wav = m.wav || w.wavParts || null;
          openWith.set(id, { frameMeta: m.meta, ...(wav ? { wav } : {}) });
          addSpec({ clipId: id, clip: { kind: 'sequence', ...numbersOf(m.meta) } });
          restartPlayer(id);
          return;
        }
        case 'frame': {
          const p = players.get(id);
          if (p && typeof p.onFrame === 'function') p.onFrame(m.index, m.data, m.req);
          scheduleTick();
          return;
        }
        case 'libav': {
          const meta = m.meta && typeof m.meta === 'object' ? m.meta : null;
          openWith.set(id, meta ? { meta } : {});
          const spec = specs.get(id);
          if (spec && meta) {
            const patch = /** @type {any} */ ({ ...spec });
            if (typeof meta.native === 'boolean') patch.native = meta.native;
            if (meta.live !== undefined) patch.live = !!meta.live;
            if (meta.url) { patch.sourceKind = 'url'; patch.kind = 'url'; }
            if (typeof meta.host === 'string' && meta.host) patch.host = meta.host;
            specs.set(id, patch);
            learnClip(patch);
          }
          restartPlayer(id);
          return;
        }
        case 'originalTile': {
          const spec = specs.get(id);
          if (!spec) return;
          openWith.delete(id);
          streams.delete(id);
          specs.set(id, { ...spec, native: false, transcoded: false });
          learnClip(/** @type {ClipSpec} */ (specs.get(id)));
          restartPlayer(id);
          if (m.notice) {
            const many = ui ? S.getTab(ui.getState()).tiles.length >= 2 : specs.size >= 2;
            toast(many ? `${spec.name || id}: ${m.notice}` : String(m.notice));
          }
          if (ui) ui.render();
          return;
        }
        default: break;
      }
    }

    /** @param {any} m */
    function onOpen(m) {
      if (Array.isArray(m.clips)) for (const c of m.clips) if (c && typeof c.id === 'string') addSpec({ clipId: c.id, clip: c });
      opened = true;
      syncPlayers(ui.getState());
      if (typeof createPlayer !== 'function' || [...players.values()].some(isReady)) markReady();
      playback.reset();
    }

    /** @type {{ ids: string[], capture: boolean, maxVideos: number | null } | null} */
    let session = null;
    /** @param {any} m */
    function onSessionState(m) {
      const ids = sessionIds(m);
      for (const c of Array.isArray(m.clips) ? m.clips : []) {
        const id = c && typeof c === 'object' ? c.clipId || c.id : null;
        if (typeof id === 'string') addSpec({ clipId: id, label: c.label, clip: descriptorOf(c) });
      }
      const maxVideos = Number.isInteger(m.maxVideos) ? m.maxVideos : undefined;
      const capture = typeof m.capture === 'boolean' ? m.capture : undefined;
      session = { ids, capture: !!capture, maxVideos: maxVideos === undefined ? null : maxVideos };
      const ws = ui.getState();
      const next = applySessionState(S, ws, ids, { capture, maxVideos });
      // setState before onOpen: no decoder starts for a clip the session dropped.
      opened = true;
      if (next !== ws) ui.setState(next);
      start.offer({ goto: m.goto, savedPos: m.savedPos });
      onOpen({});
    }

    probes.start();

    host.connect(onHostMessage);

    function dispose() {
      if (disposed) return;
      // Before the stop (reportPos no-ops after): while playing it was sent at most every 2 s.
      try { reportPos(true); } catch {}
      const errors = undo.release();
      if (errors.length) throw errors[0];
    }
    undo.add(platform.subscribe((e) => {
      if (e.type === 'pageHide') dispose();
      else if (e.type === 'goto') landOn(() => start.follow(e.link));
      // A hidden webview may be discarded without a pagehide: report the position when it hides.
      else if (e.type === 'hidden' && !disposed) reportPos(true);
    }));
    function onResize() { if (!disposed) { renderSubs(); pixelHost.refresh(); } }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('resize', onResize);
      undo.add(() => win.removeEventListener('resize', onResize));
    }

    platform.ready();

    return {
      ui, view, playerSession, host, platform, engine, players, playback, onHostMessage, pump: playback.pump, tick, dispose,
      isDisposed: () => disposed,
      session: () => (session ? { ...session, ids: session.ids.slice() } : null),
    };
  }

  const api = { boot, clipsOf, readCfg, sessionIds, applySessionState, DECODER_TYPES, deliverToDecoder };
  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.VpeUnified = api;
    const G = /** @type {any} */ (globalThis);
    if (typeof G.acquireVsCodeApi === 'function' && root.document && root.document.getElementById('cfg')) {
      // Classic <script> top-level `const` widgets live in the global lexical scope, not on `window`.
      const browserWidgets = {
        VpeUi: typeof VpeUi !== 'undefined' ? VpeUi : undefined,
        VpeControls: typeof VpeControls !== 'undefined' ? VpeControls : undefined,
        VpeFolderRail: typeof VpeFolderRail !== 'undefined' ? VpeFolderRail : undefined,
        VpeCtxMenu: typeof VpeCtxMenu !== 'undefined' ? VpeCtxMenu : undefined,
        VpeAbLoop: typeof VpeAbLoop !== 'undefined' ? VpeAbLoop : undefined,
        VpeAutoplay: typeof VpeAutoplay !== 'undefined' ? VpeAutoplay : undefined,
        VpeTime: typeof VpeTime !== 'undefined' ? VpeTime : undefined,
        VpePicture: typeof VpePicture !== 'undefined' ? VpePicture : undefined,
        VpeModes: typeof VpeModes !== 'undefined' ? VpeModes : undefined,
        VpeRangeDrag: typeof VpeRangeDrag !== 'undefined' ? VpeRangeDrag : undefined,
        VpeReducedResNotice: typeof VpeReducedResNotice !== 'undefined' ? VpeReducedResNotice : undefined,
        VpeSlowNotice: typeof VpeSlowNotice !== 'undefined' ? VpeSlowNotice : undefined,
        VpeScopes: typeof VpeScopes !== 'undefined' ? VpeScopes : undefined,
        VpeInspect: typeof VpeInspect !== 'undefined' ? VpeInspect : undefined,
        createXray: typeof createXray !== 'undefined' ? createXray : undefined,
        VpeHdr: typeof VpeHdr !== 'undefined' ? VpeHdr : undefined,
        VpeExact: typeof VpeExact !== 'undefined' ? VpeExact : undefined,
        VpeFramePlayer: typeof VpeFramePlayer !== 'undefined' ? VpeFramePlayer : undefined,
        VpeDebugProbe: typeof VpeDebugProbe !== 'undefined' ? VpeDebugProbe : undefined,
        VpeCompareDebug: typeof VpeCompareDebug !== 'undefined' ? VpeCompareDebug : undefined,
        CompareGrid: typeof CompareGrid !== 'undefined' ? CompareGrid : undefined,
        VpePlayerUiTiles: typeof VpePlayerUiTiles !== 'undefined' ? VpePlayerUiTiles : undefined,
        VpePlayerUiInput: typeof VpePlayerUiInput !== 'undefined' ? VpePlayerUiInput : undefined,
        VpePlayerUiTools: typeof VpePlayerUiTools !== 'undefined' ? VpePlayerUiTools : undefined,
        VpePlayerUiLifecycle: typeof VpePlayerUiLifecycle !== 'undefined' ? VpePlayerUiLifecycle : undefined,
      };
      try { root.vpeUnified = boot({ widgets: browserWidgets }); }
      catch (err) {
        console.error('VpeUnified.boot failed', err);
        const msg = root.document.getElementById('message');
        if (msg) msg.textContent = `Unified viewer boot failed: ${err && err.message || err}`;
      }
    }
  }
}(typeof self !== 'undefined' ? self : /** @type {any} */ (this)));
