// @ts-check
'use strict';
// The unified page's entry script (docs/notes/player-ui-controller.md, "Production wiring"): the one browser
// script src/unified-html.js loads last (`entryScript`). It owns decoder creation and host routing, and wires
// the playback core to VpePlayerUi through the production adapters. The same page hosts one or many videos.
//
//   VpeUnified.boot({ doc, win, vscode, cfg, createPlayer, compositor, sync, widgets })   // all optional in a webview
//
// Auto-boots in a webview (a window, #cfg and acquireVsCodeApi); Node tests (test/host/player_unified_test.js) call
// boot() with the fake DOM, a stub vscode and a stub createPlayer.
(function (root) {
  const { timeline, seekPlanner, transport, sync: syncApi, clock: clockApi, createPlayer: createPlayback, presented, decoderPort } = typeof module === 'object' && module.exports
    ? require('./dist/playback-core')
    : /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis)).VpePlayback;
  const pageModules = typeof module === 'object' && module.exports
    ? { subs: require('./player-subs'), tools: require('./player-tool-hosts'), probe: require('./player-probe') }
    : { subs: root.VpePlayerSubs, tools: root.VpePlayerToolHosts, probe: root.VpePlayerProbe };

  // checkJs: start
  /**
   * The shared contracts (media/unified-contracts.d.ts): the adapters, the controller and both message unions.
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
   *   getRate / getLoop / getMuted / getVolume: the page's live settings for a decoder that reads them on demand
   *   (media/frame-player.js); getMuted is true for every clip but the sound source. onTracks: media/engine.js's
   *   track list or a track selection changed (the page reads player.tracks()). isClock: this decoder's video sets the
   *   clock (a single video, or Compare's clock tile): Live transcode keeps a decoder running on the host only for it.
   * @typedef {(clip: ClipSpec, host: any, hooks: PlayerHooks) => any} CreatePlayer
   * @typedef {{ doc?: any, win?: any, vscode?: any, cfg?: any, createPlayer?: CreatePlayer | null, compositor?: any,
   *   sync?: any, widgets?: any, stateApi?: any, engineApi?: any, hostApi?: any, uiApi?: any, log?: (...a: any[]) => void,
   *   clock?: any }} BootEnv
   */

  /**
   * Host -> page messages only a decoder reads, and the player method each one goes to (media/player.js and
   * media/compare.js route the same ones). The target is the message's clipId (or Compare's `key`); with one video an
   * untagged message goes to it.
   * @type {Record<string, (p: any, m: any) => void>}
   */
  const DECODER_ROUTES = {
    block: (p, m) => { if (typeof p.onBlock === 'function') p.onBlock(m.pos, m.data, m.error); },
    resize: (p, m) => {
      if (typeof p.onResize === 'function') p.onResize(m);
      else if (typeof p.refreshNativeFrame === 'function') p.refreshNativeFrame(false);
    },
    nd: (p, m) => {
      if (typeof p.onNd === 'function') { p.onNd(m.m); return; }
      // Compare's native tiles learn their decoded size this way (media/compare.js 'nd').
      if (m.m && m.m.type === 'size' && p.info && p.info.video && typeof p.updateNativeSize === 'function') {
        Object.assign(p.info.video, { width: m.m.width, height: m.m.height });
        p.updateNativeSize();
      } else if (typeof p.onWorker === 'function') p.onWorker(m.m);
    },
    ndv: (p, m) => { if (typeof p.onNativeVideo === 'function') p.onNativeVideo(m); },
    nda: (p, m) => { if (typeof p.onNativeAudio === 'function') p.onNativeAudio(m); },
    // media/engine.js onHostThumb answers only its own page's replies; the host adapter takes the envelope off, so
    // routeDecoder puts the page id back on.
    thumb: (p, m) => { if (typeof p.onHostThumb === 'function') p.onHostThumb(m); },
    exactFrame: (p, m) => { if (typeof p.onExactFrame === 'function') p.onExactFrame(m); },
    stream: (p, m) => { if (typeof p.onStream === 'function') p.onStream(m); },
  };
  /** The decoder message types, each one a HostToPageMessage type (tools/unified-contracts-check.js). */
  const DECODER_TYPES = /** @type {Array<'block' | 'resize' | 'nd' | 'ndv' | 'nda' | 'thumb' | 'exactFrame' | 'stream'>} */ (
    Object.keys(DECODER_ROUTES));

  /** One decoder message to the decoder its clip names (routeDecoder found it). @param {any} p @param {any} m */
  const deliverToDecoder = (p, m) => DECODER_ROUTES[m.type](p, m);

  /** The clip a decoder message is for: clipId, else `key` (what the default factory tags a decoder's posts with). @param {any} m */
  const keyOf = (m) => (typeof m.clipId === 'string' ? m.clipId : typeof m.key === 'string' ? m.key : null);

  /**
   * The page's clips from its config: `clips` (unified host), else one clip from clipId / name (single player).
   * @param {any} cfg @returns {ClipSpec[]}
   */
  function clipsOf(cfg) {
    const c = cfg || {};
    if (Array.isArray(c.clips) && c.clips.length) {
      return c.clips.filter((/** @type {any} */ x) => x && typeof x.id === 'string').map((/** @type {any} */ x) => ({ ...x }));
    }
    return [{ id: typeof c.clipId === 'string' ? c.clipId : 'A', name: typeof c.name === 'string' ? c.name : 'Video' }];
  }

  /** The page-safe clip descriptor fields the host may send (src/unified-session.js), besides the clip's id. */
  const CLIP_FIELDS = ['name', 'size', 'duration', 'fps', 'frames', 'width', 'height', 'hasAudio', 'native', 'codec',
    'kind', 'rotation', 'transcoded'];

  /**
   * Host -> page messages about a clip's decoder as a whole (media/player.js and media/compare.js read them too), handled
   * by the page rather than by a decoder method: 'frames' starts a frame player (MJPEG AVI, image sequences) with its
   * meta and the sound sent ahead in 'wavPart's, 'frame' is one of its pictures, 'libav' restarts the built-in
   * decoder with the host's meta, 'originalTile' leaves Live transcode for the built-in decoder. Not in DECODER_TYPES:
   * media/unified-contracts.d.ts does not list them yet (tools/unified-contracts-check.js).
   */
  const LIFECYCLE_TYPES = ['frames', 'frame', 'wavPart', 'libav', 'originalTile'];

  /**
   * The clip descriptor a host message carries: its `clip` object, else the descriptor fields on the message (or
   * sessionState entry) itself. Never its id (the message's clipId / newId names the clip).
   * @param {any} m @returns {Record<string, any>}
   */
  function descriptorOf(m) {
    if (!m || typeof m !== 'object') return {};
    /** @type {Record<string, any>} */
    const out = {};
    const src = m.clip && typeof m.clip === 'object' ? m.clip : m;
    for (const k of src === m ? CLIP_FIELDS : Object.keys(src)) if (src[k] !== undefined && k !== 'id') out[k] = src[k];
    return out;
  }

  /** The positive numbers of a decoder's meta a clip spec keeps (fps, frames, width, height, duration). @param {any} meta */
  function numbersOf(meta) {
    /** @type {Record<string, number>} */
    const out = {};
    if (!meta || typeof meta !== 'object') return out;
    for (const k of ['fps', 'frames', 'width', 'height', 'duration']) if (Number(meta[k]) > 0) out[k] = Number(meta[k]);
    return out;
  }

  /** #cfg's JSON, or {} if the page has none or it does not parse. @param {any} doc */
  function readCfg(doc) {
    const el = doc && typeof doc.getElementById === 'function' ? doc.getElementById('cfg') : null;
    if (!el) return {};
    try { const v = JSON.parse(el.textContent || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
  }

  /**
   * A clip played as separate pictures (media/frame-player.js): an image sequence, or the host's 'frames' meta.
   * @param {any} clip @param {any} cfg
   */
  const isSequence = (clip, cfg) => !!(clip && (clip.frameMeta || clip.kind === 'sequence')) || !!(cfg && cfg.sequence);

  /**
   * The production decoder factory over media/engine.js (the page global createEngine), as media/compare.js
   * makeEngine builds a tile: one LibavPlayer per clip, its host messages tagged with the clip; an image sequence (or
   * a clip the host sent 'frames' for) gets a FramePlayer (media/frame-player.js, VpeFramePlayer) instead, as
   * media/player.js does. A LibavPlayer opens with the host's 'libav' meta when the clip carries it (`meta`). A
   * sequence whose length is not known yet makes no decoder: the host's 'frames' brings it. null when the page has
   * neither decoder (Node, or a page without engine.js).
   * @param {any} G the page's globals @param {any} win @param {any} doc @param {any} vscode @param {any} cfg
   * @param {any} [framesApi] media/frame-player.js (VpeFramePlayer)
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
      // Decoder traffic (blocks, native frames, picture requests) is not the controller's: straight to the host, tagged.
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
      const engineHost = new Platform.VsCodeEngineHost({ channel: tagged, page: cfg.page });
      const eng = createEngine({
        page: cfg.page, debug: !!cfg.debug, canvas: cv, clock: hooks.clock, host: engineHost,
        log: hooks.log,
        showMessage: (/** @type {any} */ msg, /** @type {any} */ hint) => hooks.showMessage(msg, hint),
        toast: (/** @type {any} */ text, /** @type {any} */ ms) => hooks.toast(text, ms),
        getState: () => ({}), setMuteUi: (blocked) => hooks.onAudioBlocked(blocked),
        // The decoder's wake (a worker message, a decoded frame) runs the page's shared tick loop.
        onReady: () => hooks.onReady(), onMeta: () => hooks.onMeta(), wake: () => hooks.wake(),
        onEnded: (/** @type {any} */ _p, /** @type {any} */ info) => hooks.onEnded(info),
        // The sound and subtitle streams (tracks-streams): the page lists them in the CC and Audio track panels.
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

  /**
   * The clip ids src/unified-session.js lists in a 'sessionState' (display order first, then its other clips), each once.
   * @param {any} m @returns {string[]}
   */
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
   * The workspace state after the host's 'sessionState': the active tab shows exactly `ids` in that order, with the
   * host's capture and limit. Pure, in player-state steps (offsets, clock and Spotlight follow their clips); returns
   * `ws` itself when the page already matches, so a page that booted with the host's clips changes nothing.
   * @param {any} S media/player-state.js @param {any} ws @param {string[]} ids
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
    // Added first (a tab never shows no video), with capture on so openVideo joins this tab.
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

  /** @param {BootEnv} env */
  function boot(env = {}) {
    const G = /** @type {any} */ (globalThis);
    const win = env.win || G.window;
    const doc = env.doc || (win && win.document);
    if (!doc) throw new Error('VpeUnified.boot: a document is required');
    const vscode = env.vscode || (typeof G.acquireVsCodeApi === 'function' ? G.acquireVsCodeApi() : null);
    if (!vscode) throw new Error('VpeUnified.boot: the webview API (vscode) is required');
    const cfg = env.cfg || readCfg(doc);
    const S = env.stateApi || G.VpePlayerState;
    const EngineApi = env.engineApi || G.VpeEngineAdapter;
    const HostApi = env.hostApi || G.VpeHostAdapter;
    const UiApi = env.uiApi || G.VpePlayerUi;
    for (const [name, v] of [['VpePlayerState', S], ['VpeEngineAdapter', EngineApi], ['VpeHostAdapter', HostApi], ['VpePlayerUi', UiApi]]) {
      if (!v) throw new Error(`VpeUnified.boot: ${name} is missing`);
    }
    const widgets = env.widgets || {};
    const W = (/** @type {string} */ k) => widgets[k] || (win && win[k]) || G[k];
    const clock = env.clock || clockApi.createSystemClock(win);
    // A host without animation frames has no loop, unless the injected clock brings its own.
    const canFrame = !!env.clock || !!(win && typeof win.requestAnimationFrame === 'function');

    /** @type {HostAdapter & { slots: () => string[] }} */
    const host = HostApi.create({ vscode, win, page: cfg.page, boot: cfg.boot });
    // The page's log goes to the host's output channel as "webview: ..." (src/unified-viewer.js), as media/player.js
    // posts it: the layer-3 scenarios wait for lines such as "webview: first frame shown".
    const log = env.log || ((/** @type {any[]} */ ...a) => host.post({ type: 'log', msg: a.map(String).join(' ') }));
    const createPlayer = env.createPlayer !== undefined ? env.createPlayer
      : defaultCreatePlayer(G, win, doc, vscode, cfg, W('VpeFramePlayer'));
    const { compositor = null, sync = null } = env;

    // ---- clips and their decoders ----
    /** @type {Map<string, ClipSpec>} */
    const specs = new Map(clipsOf(cfg).map((c) => [c.id, c]));
    /**
     * Clip ids in the order the videos joined this page (a replaced video keeps its place): the debug report's
     * `swap` compares the shown order with it. @type {string[]}
     */
    let joined = clipsOf(cfg).map((c) => c.id);
    /** Each of `tiles`' place in the joining order (0-based, ranks among `tiles`). @param {string[]} tiles */
    const loadOrder = (tiles) => {
      const at = (/** @type {string} */ id) => { const i = joined.indexOf(id); return i < 0 ? joined.length + tiles.indexOf(id) : i; };
      const ranked = tiles.slice().sort((a, b) => at(a) - at(b));
      return tiles.map((id) => ranked.indexOf(id));
    };
    /** @type {Map<string, any>} */
    const players = new Map();
    let disposed = false;
    let opened = false;

    /**
     * An adapter with registerClip / unregisterClip learns clips in place; one without them reads its clips once, so
     * it is rebuilt when a clip arrives. Either way the controller keeps the facade below.
     */
    /** The host's 'stream' report per clip (URL / HLS: the variants of the Quality page). @type {Map<string, any>} */
    const streams = new Map();
    /** media/exactframe.js controllers per clip, made on the first exact-frame request. @type {Map<string, any>} */
    const exacts = new Map();
    /**
     * The exact picture of the clip's shown frame from the host (Live transcode, lossy native), as media/player.js
     * asks for it: null when VpeExact is missing or the shown picture is exact already. `opts`: VpeExact grab's
     * ({ notify: false } fetches without the "Fetching exact frame…" toast).
     * @param {string} id @param {any} p @param {{ notify?: boolean }} [opts]
     */
    function grabExact(id, p, opts) {
      const X = W('VpeExact');
      if (!X || disposed || !exactUsable(p)) return null;
      let ex = exacts.get(id);
      if (!ex) {
        ex = X.create({
          page: cfg.page, toast, log: (/** @type {string} */ s) => log(s),
          // The reply names the clip, so it reaches this controller (routeDecoder).
          post: (/** @type {any} */ m) => host.post({ ...m, clipId: id }),
          onFail: (/** @type {any} */ _k, /** @type {any} */ error) => toast(X.failureText(players.get(id), error), 4500),
        });
        exacts.set(id, ex);
      }
      return ex.grab(exactKeyOf(p), X.shownTime(p), opts);
    }
    /** The shown frame of a decoder as exact-frame requests key it: seek generation, frame, picture count. @param {any} p */
    const exactKeyOf = (p) => `${p.gen}|${p.currentFrame()}|${p.shownCount || 0}`;
    /** Transfers of HDR video (libav numbers and ffprobe names): PQ, HLG. */
    const HDR_TRC = new Set([16, 18, 'smpte2084', 'arib-std-b67']);
    /**
     * Whether the host can give exact frames of the clip's decoder: Live transcode or lossy native, and not HDR (the
     * host refuses it, src/exact_frame.js unsupported(): the picture is shown tone-mapped, so the "Use full
     * resolution" offer stays for it). @param {any} p
     */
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
    /** Clip ids the adapter knows (the config's from create, then each registerClip). */
    const registered = new Set(specs.keys());
    /** @param {ClipSpec} spec */
    function learnClip(spec) {
      if (!live()) { adapter = makeAdapter(); return; }
      try {
        adapter.registerClip(spec);
        registered.add(spec.id);
      } catch (err) { log(`registerClip ${spec.id}: ${err && /** @type {any} */ (err).message || err}`); }
    }
    /** No tab shows the clip any more: the adapter forgets it (a rebuilt adapter keeps its spec instead). @param {string} id */
    function forgetClip(id) {
      if (!live() || !registered.has(id)) return;
      registered.delete(id);
      specs.delete(id);
      openWith.delete(id);
      streams.delete(id);
      try { adapter.unregisterClip(id); } catch { /* already gone */ }
    }
    /** The tools that read the exact frame from the host when the shown picture is not (pageEngine.exactFrames). */
    const EXACT_TOOLS = new Set(['inspector', 'scopes', 'save', 'copy']);
    /** @type {Map<string, any>} shown-fps mark per clip for Shift+I stats overlay */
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
        // Page-owned tools over the decoders (the adapter knows none of them): subtitles, the X-ray, chapters.
        if (typeof k === 'string' && Object.prototype.hasOwnProperty.call(pageEngine, k)) return pageEngine[k];
        const v = adapter[/** @type {any} */ (k)];
        return typeof v === 'function' ? v.bind(adapter) : v;
      },
      has: (_t, k) => k === 'statsText' || (typeof k === 'string' && Object.prototype.hasOwnProperty.call(pageEngine, k)) || k in adapter,
    });
    /**
     * The tool controllers' engine methods only the page can answer (media/player-ui-tools.js reads them once, so
     * they always exist; each answers null / [] while nothing applies).
     * @type {Record<string, (...a: any[]) => any>}
     */
    const pageEngine = {
      unlockAudio: () => {
        for (const player of players.values()) player.unlockAudio?.();
      },
      /** The subtitle session's port: clip `clipId`'s decoder demuxes stream `trackId`, every other one none. */
      selectSubtitleStream: (/** @type {string} */ clipId, /** @type {any} */ trackId) => selectSubtitleStream(clipId, trackId),
      /** Picture subtitles follow the decoder's own time and generation. */
      subtitleFrame: (/** @type {string} */ id) => {
        const p = players.get(id);
        let seconds = NaN;
        try { seconds = p ? Number(p.currentTime()) : NaN; } catch { seconds = NaN; }
        return { seconds, gen: p && typeof p.gen === 'number' ? p.gen : undefined };
      },
      subtitlePicture: () => pictureClientRect(),
      packetIndex: (/** @type {string} */ id) => xrayHost.packetIndex(id),
      chapters: (/** @type {string} */ id) => chaptersOf(id),
      /**
       * Whether the page fetches exact frames from the host for this clip's tool (Live transcode, lossy native; not
       * HDR): the inspector and the scopes (exactHost), Save Frame and Copy Frame (snapshot). An A-B export is a clip.
       */
      exactFrames: (/** @type {string} */ id, /** @type {string} */ tool) =>
        EXACT_TOOLS.has(tool) && exactUsable(players.get(id)),
      /**
       * A still of the clip's shown frame as PNG bytes (media/player-ui-tools.js Save / Copy Frame): the host's exact
       * frame when it can give one (as media/player.js frameBlob did), else the decoded picture (the adapter). The
       * host failing falls back to the decoded picture (its notice says so); the frame changing meanwhile gives null.
       */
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

    /** A clip the host named: known from now on (its name and numbers win over the decoder's). @param {any} m */
    function addSpec(m) {
      const id = m.clipId;
      if (typeof id !== 'string') return;
      const prev = specs.get(id);
      // The full descriptor (size, native, fps ...): a decoder made from a bare { id, name } would boot at size 0.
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

    /** What the decoder of a clip opens with (the host's 'frames' / 'libav' meta and the sound sent ahead). @type {Map<string, any>} */
    const openWith = new Map();
    /** The prefs the controller has now (null before it exists). */
    const prefsNow = () => (ui && typeof ui.getPrefs === 'function' ? ui.getPrefs() || null : null);
    /** Loop on in the controller's prefs: its end policy (onEnd 'loop'); a bare `loop` flag where there is none. */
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
    /** The decoder for `id`, made on first need (after 'open': the host serves blocks from then on). @param {string} id */
    function ensurePlayer(id, replacing = false) {
      if (players.has(id) || !opened || disposed || typeof createPlayer !== 'function') return players.get(id) || null;
      const spec = specs.get(id) || { id };
      let port = null;
      /** @type {PlayerHooks} */
      const hooks = {
        clock,
        onAudioBlocked: (blocked) => { if (port && players.get(id) === port) ui?.onAudioBlocked(id, blocked); },
        onFrame: (f) => { if (port && players.get(id) === port) playback.onFrame(id, f); markReady(); notePresented(id, f); },
        // media/engine.js says ready once its file is open, before a picture: the overlay waits for one (isReady).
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
        // Kept (not taken once): a clip closed and opened again, or restarted, opens with the host's meta again.
        const p = createPlayer({ ...spec, ...(openWith.get(id) || {}) }, host, hooks);
        if (p) {
          port = p;
          players.set(id, p);
          if (replacing) playback.restartTile(id, p);
          else playback.addTile({ id }, p);
          // Embedded subtitle cues (media/engine.js emitCue): the text and picture cues of the selected track.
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

    // ---- the decoders' own messages and the "Opening…" overlay ----
    /**
     * True once a decoder has a picture on screen (presented). A decoder that counts its pictures (media/engine.js
     * firstShown / shownCount, media/frame-player.js shown) is ready only then, not when it opened its file; `ready`
     * counts only for a stub with no such counter.
     * @param {any} p
     */
    const isReady = (p) => !!p && (presented(p)
      || (p.ready === true && !('firstShown' in p) && !('shownCount' in p) && typeof p.shown !== 'number'));
    /** The opening overlay waits for the first decoder to be ready; false once one was (or with no decoders). */
    let opening = true;
    /** The clip whose decoder message the overlay shows now (null: the opening status, or nothing). */
    let overlayClip = /** @type {string | null} */ (null);
    const overlayEl = () => doc.getElementById('overlay');
    const overlayPart = () => (ui && ui.parts && ui.parts.overlay) || null;
    function hideOverlay() {
      const o = overlayPart();
      if (o) o.hide();
      const el = overlayEl();
      if (el) el.hidden = true;
    }
    /** A decoder is ready (or showed its first frame): the opening overlay goes, a decoder's error stays. */
    function markReady() {
      if (!opening || !opened || disposed) return;
      opening = false;
      if (overlayClip === null) hideOverlay();
    }
    /**
     * media/engine.js showMessage(msg, hint): a decoder's error on the overlay ('' takes its own message away again).
     * With several videos the overlay names the clip it is about.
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
    /** A toast on the controller (a decoder's, a notice of the host's). @param {any} text @param {any} [ms] */
    function toast(text, ms) {
      if (!disposed && ui && text) ui.onHostMessage({ type: 'toast', text: String(text), ...(Number(ms) > 0 ? { ms: Number(ms) } : {}) });
    }

    // ---- the start-up lines the layer-3 scenarios wait for (test/vscode/cases/startup.js and others) ----
    let firstFrameLogged = false;
    let firstPicturesLogged = false;
    /**
     * A decoder's log line: as it is with one decoder (media/player.js: "first frame shown at ..."), with its tile's
     * letter in front once several decode ("[A] loop: replaying ...", as media/compare.js said it; the clip's id
     * when it is not in the active tab).
     * @param {string} id @param {any[]} a
     */
    function decoderLog(id, a) {
      const line = a.map(String).join(' ');
      // media/engine.js says it itself: the page does not say it again (notePresented).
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
        try { t = p && typeof p.currentTime === 'function' ? Number(p.currentTime()) : NaN; } catch { /* closing */ }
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

    /** Extract resume seconds from SavedPos `{ t, d }` or a plain number. @param {any} v */
    const resumeSecOf = (v) => {
      const n = typeof v === 'number' ? v : v && typeof v === 'object' && typeof v.t === 'number' ? v.t : NaN;
      return Number.isFinite(n) && n > 0.5 ? n : null;
    };
    /** Pending resume time (seconds) from cfg.savedPos or sessionState.savedPos, applied once the clock clip's fps & duration arrive. */
    let pendingResumeSec = !cfg.goto ? resumeSecOf(cfg.savedPos) : null;
    /** Pending { frame, playing } to restore after restartPlayer (e.g. HLS quality switch) once the new decoder opens. @type {Map<string, { frame: number, playing: boolean }>} */
    const debugRestored = new Map();
    /** Autoplay on open (setting videoPreviewEnhanced.autoplay, or Autoplay "Play next in folder"): start playing once firstShown. */
    let pendingAutoPlay = transport.initialAutoplay(!!cfg.goto, !!cfg.fromAutoNext, !!cfg.prefs?.autoplay);
    let lastPosAt = -Infinity;
    /** Report the clock clip's position to the host so it can persist resume position across reopen. @param {boolean} [force] @param {boolean} [atEnd] */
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
    /** Apply pendingResumeSec once the clock clip has real fps and duration (wins only when no goto link). */
    function tryApplyResume() {
      if (pendingResumeSec === null || disposed || !ui) return;
      const t = S.getTab(ui.getState());
      const cid = clockIdOf(t);
      const c = cid ? engine.getClip(cid) : null;
      const fps = (c && c.fps) || 0;
      const frames = (c && c.frames) || 0;
      const dur = (c && c.duration) || (fps > 0 && frames > 0 ? frames / fps : 0);
      if (!(fps > 0 && frames > 1 && dur > 0)) return;
      const sec = pendingResumeSec;
      pendingResumeSec = null;
      const targetFrame = seekPlanner.resumeFrame(sec, { fps, frames, duration: dur });
      if (targetFrame === null) return;
      ui.dispatch('seek', targetFrame);
      const fmt = W('VpeTime') && typeof W('VpeTime').fmtClock === 'function' ? W('VpeTime').fmtClock(sec) : `${sec.toFixed(2)}s`;
      ui.onHostMessage({ type: 'toast', text: `Resumed at ${fmt} (Home: start)`, ms: 2500 });
    }
    /**
     * The decoder learned its numbers (fps, length, size): the adapter's spec takes the ones the host did not give,
     * and the clock's fps and length follow at once, even when the clock tile did not change.
     * @param {string} id
     */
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
        // The rate and length the decoder measured (media/engine.js from the packets' timestamps) win over the
        // host's probe: a container header can lie (an AVI saying 600 fps and 1800 frames for 30 fps and 90), and
        // the seek bar, stepping and Compare's mapping must count the frames the decoder actually shows.
        if (Number(p.fps) > 0) next.fps = Number(p.fps);
        if (Number(p.n) > 0) next.frames = Number(p.n);
        specs.set(id, next);
        learnClip(next);
      }
      if (!ui) return;
      const t = S.getTab(ui.getState());
      // Any tile: the session converts each tile's offset at that tile's own rate.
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
      if (ex) { exacts.delete(id); try { ex.invalidate(); } catch { /* nothing pending */ } }
      // The cues were this decoder's reads (picture cues carry its worker's gen): a new decoder reads them again.
      subsSession()?.forgetCues(id);
      if (p && typeof p.dispose === 'function') { try { p.dispose(); } catch { /* already closed */ } }
      p?.engineHost?.dispose();
    }
    /** Every clip of every tab has a decoder; one no tab shows any more is closed. @param {any} ws */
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
        if (isClock && shown) {
          tryApplyResume();
          tryApplyGoto(id, p);
        }
        if (transport.autoplayReady(pendingAutoPlay, shown, isClock)) {
          pendingAutoPlay = false;
          const ws = ui.getState();
          if (!S.getTab(ws).playing) ui.setState(S.togglePlay(ws));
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

    /** The shared loop's work, for the debug probe's state: animation frames that ticked, and the times it rested. */
    const loopStats = { frames: 0, rests: 0 };
    let tickPending = false;
    let raf = 0;
    /** One animation frame: tick, then another while a visible decoder is busy or the tab plays; else rest. */
    const frame = (/** @type {number} */ now) => {
      raf = 0;
      if (disposed || !ui) { tickPending = false; return; }
      // A wake from inside the tick (onReady, a frame, the end) asks for nothing more: the check below decides.
      let working;
      try { working = tick(Number.isFinite(now) ? now : clock.now()).busy; } finally { tickPending = false; }
      loopStats.frames++;
      if (disposed || !ui) return;
      // Open scopes keep the loop going: their GPU read finishes on a later frame, and a paused frame change is sampled.
      if (working || scopesHost.active() || exactHost.waiting()) scheduleTick();
      else loopStats.rests++;
    };
    /** Wake the loop (a decoder's wake, a seek, play): one animation frame is asked for at a time. */
    function scheduleTick() {
      if (tickPending || disposed || !canFrame) return;
      tickPending = true;
      raf = /** @type {number} */ (clock.requestFrame(frame)) || 0;
    }

    // ---- one idempotent step puts every decoder in line with the tab (reconcile) ----
    /**
     * The frame `id`'s decoder shows at shared frame `frame` of tab `t` (its offset, the clock's rate), or null when
     * that is outside its clip.
     * @param {any} t @param {string} id @param {number} [frame]
     */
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

    // ---- a frame link (cfg.goto, or the session's): the controller lands on it once the decoder knows its frames ----
    /** @type {{ frame?: number, t?: number } | null} */
    let pendingGoto = cfg.goto && typeof cfg.goto === 'object' ? cfg.goto : null;
    /**
     * The controller seeked to the link when it was made, before the clip's length was known (its frame may have
     * been clamped): once the clock decoder showed its first picture, the link's frame is shown, paused, and the
     * controller's frame is that frame.
     * @param {string} id @param {any} p
     */
    function tryApplyGoto(id, p) {
      if (pendingGoto === null || disposed || !ui) return;
      const c = engine.getClip(id);
      const fps = (c && c.fps) || Number(p.fps) || 0;
      const frames = (c && c.frames) || Number(p.n) || 0;
      if (!(fps > 0 && frames > 1)) return;
      const g = pendingGoto;
      pendingGoto = null;
      const f = seekPlanner.gotoFrame(g, { fps, frames });
      if (f === null) return;
      if (S.getTab(ui.getState()).playing) ui.setState(S.togglePlay(ui.getState()));
      if (S.getTab(ui.getState()).frame !== f) { ui.dispatch('seek', f); return; }
      let shown = NaN;
      try { shown = typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : NaN; } catch { shown = NaN; }
      if (shown !== f) playback.reconcile(S.getTab(ui.getState()), { force: true, frame: f });
    }

    // ---- the initial state: the config's clips in one tab, at the clip's own fps and length ----
    const first = specs.values().next().value;
    const tileIds = Array.isArray(cfg.tiles) && cfg.tiles.length ? cfg.tiles.filter((/** @type {any} */ id) => specs.has(id)) : [first.id];
    const ws0 = S.createWorkspaceState({ tiles: tileIds.length ? tileIds : [first.id], capture: tileIds.length >= 2, frame: 0 });
    const meta0 = adapter.getClip(tileIds[0] || first.id);
    const initial = meta0
      ? { ...ws0, tabs: ws0.tabs.map((/** @type {any} */ t) => ({ ...t, fps: meta0.fps, maxFrame: Math.max(1, meta0.frames - 1) })) }
      : ws0;


    /** @type {UnifiedControllerApi} the controller; null only until create() below returns */
    let ui = /** @type {any} */ (null);
    const getUi = () => ui;
    const getAdapter = () => adapter;
    const isDisposed = () => disposed;
    const tools = pageModules.tools.create({
      G, S, W, cfg, doc, win, players, clockIdOf, toast, log, getUi, getAdapter, isDisposed,
      scheduleTick, grabExact, exactKeyOf, exactUsable,
    });
    const { exactHost, pixelHost, xrayHost, scopesHost, chaptersOf, pictureClientRect } = tools;
    const audioTracks = pageModules.subs.create({ S, win, players, syncApi, toast, log, getUi, getAdapter });
    const { soundIdNow, wrapControls } = audioTracks;

    // ---- subtitles: the controller's SubtitleSession (parts.subs) hears the decoders' streams and cues ----
    const subsSession = () => /** @type {any} */ (ui && ui.parts ? ui.parts.subs : null);
    /** A decoder's tracks() (media/engine.js), or null. @param {any} p */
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
        // The decoder serializes track changes. Its reported selection can still precede a queued request.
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
    /** media/engine.js's onTracks: the streams are known or a selection changed. @param {string} id @param {any} pl */
    function onPlayerTracks(id, pl) {
      if (disposed) return;
      const tr = tracksOf(pl);
      const s = subsSession();
      if (s && tr) s.onEmbeddedTracks(id, Array.isArray(tr.sub) ? tr.sub : []);
      audioTracks.onPlayerTracks(id, pl);
    }
    let subsRenderQueued = false;
    /** A decoder's cue (text, or a picture with its span and gen); one that arrived after its frame draws again. */
    function onSubCue(/** @type {string} */ id, /** @type {any} */ c) {
      const s = subsSession();
      if (disposed || !s || !s.onEmbeddedCue(id, c) || subsRenderQueued) return;
      subsRenderQueued = true;
      Promise.resolve().then(() => { subsRenderQueued = false; renderSubs(); });
    }
    const probes = pageModules.probe.create({
      S, W, win, doc, cfg, host, engine, players, specs, streams, timeline,
      clockIdOf, sharedFrameOf, targetOf, playbackState: playback.state, loadOrder, createPlayer, prefsNow, loopPref,
      log, scheduleTick, loopStats, tickPending: () => tickPending, debugRestored, getUi, getAdapter, isDisposed,
      ...tools,
    });
    const uiWidgets = W('VpeControls') ? { ...widgets, VpeControls: wrapControls(W('VpeControls')) } : widgets;
    ui = UiApi.create({
      doc, win, stateApi: S, engine, host, transport, widgets: uiWidgets, initial,
      prefs: cfg.prefs, railCfg: cfg.rail || cfg.railCfg, storage: host.storage, goto: cfg.goto,
      fragment: win && win.location ? win.location.hash : null, railCarry: cfg.railCarry, page: cfg.page,
      tickMs: 0, onChange, onIntent, playbackState: playback.state,
      inspectWidgets: { scopes: scopesHost, inspector: pixelHost, xray: xrayHost },
    });
    onIntent(S.getTab(ui.getState()), 0, 'prefs');
    onChange(ui.getState());

    // ---- host -> page ----
    /** @param {HostToPageMessage} msg */
    function onHostMessage(msg) {
      // Read loosely: the host's message is checked field by field at run time.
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
      ui.onHostMessage(m);
      // A message the controller declined (a duplicate, a full view) leaves no decoder behind.
      syncPlayers(ui.getState());
    }

    /** @param {any} m */
    function routeDecoder(m) {
      const key = keyOf(m);
      /** @type {string[]} */
      let ids = [];
      if (key !== null) ids = [key];
      else if (m.type === 'resize' && Array.isArray(m.tiles)) {
        // A tile may be named by its display index in the active tab instead of its clip id.
        const shown = ui ? S.getTab(ui.getState()).tiles : [];
        ids = m.tiles.map((/** @type {any} */ i) => (typeof i === 'number' ? shown[i] : i));
      } else if (players.size === 1) ids = [...players.keys()];
      else if (m.type === 'exactFrame' && exacts.size === 1) ids = [...exacts.keys()];
      for (const id of ids) {
        const p = players.get(id);
        // HLS: the Quality page's variants (media/player.js streamQ), what pictureInfo / transcodeInfo report.
        if (m.type === 'stream' && typeof id === 'string' && specs.has(id)) {
          if (m.quality && Array.isArray(m.quality.variants)) streams.set(id, m.quality);
          else streams.delete(id);
          if (ui) {
            ui.render();
            audioTracks.refreshControls();
          }
        }
        // An exact frame the page asked for (grabExact): the reply goes to that clip's request, with this page's id.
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

    /**
     * The clip a lifecycle message is for: clipId / key, else the tile `index` (display order of the active tab),
     * else the one clip the active tab shows.
     * @param {any} m @returns {string | null}
     */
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

    /**
     * The clip's decoder starts over (another decoder kind, the host's new meta): the old one closes, the new one is
     * sought to the clip's place and given the tab's play state, rate and loop.
     * @param {string} id
     */
    function restartPlayer(id) {
      const replacing = players.has(id);
      disposePlayer(id);
      const p = ensurePlayer(id, replacing);
      if (!replacing) playback.applyIntent();
      return p;
    }

    /** 'frames', 'frame', 'wavPart', 'libav', 'originalTile' (LIFECYCLE_TYPES). @param {any} m */
    function onLifecycle(m) {
      const id = lifecycleClip(m);
      if (id === null) { log(`${m.type}: no clip for it`); return; }
      switch (m.type) {
        case 'wavPart': { // MJPEG AVI sound, in parts before its 'frames' message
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
          // Live transcode gave way to the built-in decoder (media/compare.js useOriginalTile).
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

    /**
     * The host is ready to serve the clips: start their decoders. "Opening…" stays until the first decoder is ready
     * (onReady or its first frame), at once when one already is or the page has no decoders.
     * @param {any} m
     */
    function onOpen(m) {
      if (Array.isArray(m.clips)) for (const c of m.clips) if (c && typeof c.id === 'string') addSpec({ clipId: c.id, clip: c });
      opened = true;
      syncPlayers(ui.getState());
      if (typeof createPlayer !== 'function' || [...players.values()].some(isReady)) markReady();
      playback.reset();
    }

    /** @type {{ ids: string[], capture: boolean, maxVideos: number | null } | null} the host's last 'sessionState' */
    let session = null;
    /**
     * src/unified-session.js answers 'ready' with the panel's clips, their order, capture and the limit: the page
     * shows exactly those (a clip it booted with is not opened again) and starts their decoders, as 'open' does.
     * @param {any} m
     */
    function onSessionState(m) {
      const rSec = !m.goto && !cfg.goto ? resumeSecOf(m.savedPos) : null;
      if (rSec !== null) pendingResumeSec = rSec;
      // A frame link the session carries (the page booted without it): it opens paused on that frame.
      if (!cfg.goto && m.goto && typeof m.goto === 'object' && pendingGoto === null) {
        pendingGoto = m.goto;
        pendingResumeSec = null;
        pendingAutoPlay = false;
      }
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
      // Decoders start with the state that names their clips: no decoder for a clip the session dropped.
      opened = true;
      if (next !== ws) ui.setState(next);
      onOpen({});
    }

    probes.start();

    host.connect(onHostMessage);

    // ---- teardown: the page goes away (pagehide) or the caller disposes ----
    function dispose() {
      if (disposed) return;
      // The last position reaches the host now: playing on, it was sent at most every 2 s.
      try { reportPos(true); } catch { /* the host is gone */ }
      disposed = true;
      if (raf) clock.cancelFrame(raf);
      raf = 0;
      tickPending = false;
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('pagehide', dispose);
        win.removeEventListener('resize', onResize);
      }
      if (doc && typeof doc.removeEventListener === 'function') doc.removeEventListener('visibilitychange', onVisibility);
      try { probes.dispose(); } catch { /* closing */ }
      scopesHost.dispose();
      pixelHost.dispose();
      xrayHost.dispose();
      for (const id of [...players.keys()]) disposePlayer(id);
      for (const x of [sync, compositor]) if (x && typeof x.dispose === 'function') { try { x.dispose(); } catch { /* ignore */ } }
      try { ui.dispose(); } catch { /* ignore */ }
      host.dispose();
    }
    if (win && typeof win.addEventListener === 'function') win.addEventListener('pagehide', dispose, { once: true });
    /** A hidden webview may be thrown away without a pagehide: its position is sent when it hides. */
    function onVisibility() { if (!disposed && doc.visibilityState === 'hidden') reportPos(true); }
    if (doc && typeof doc.addEventListener === 'function') doc.addEventListener('visibilitychange', onVisibility);
    // Subtitles and the pixel grid are placed in client px: a resized view places them again.
    function onResize() { if (!disposed) { renderSubs(); pixelHost.refresh(); } }
    if (win && typeof win.addEventListener === 'function') win.addEventListener('resize', onResize);

    // The host learns the page is up (src/extension.js answers with 'open').
    const bridge = ui.parts && ui.parts.bridge;
    if (bridge) bridge.sendReady({ origin: win && win.location ? win.location.origin : undefined });
    else host.post({ type: 'ready' });

    return {
      ui, host, engine, players, playback, onHostMessage, pump: playback.pump, tick, dispose, isDisposed: () => disposed,
      /** The host's last 'sessionState' (null with a host that sends 'open' instead). */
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
        // media/xray.js's strip (a global function).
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
