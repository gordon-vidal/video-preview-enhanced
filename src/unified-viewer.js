'use strict';
// Every dep beyond the first few is optional: without it the feature is off, never an error.
const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createUnifiedSession, clipDescriptor, sourceKindOf } = require('./unified-session');
const { unifiedAssets, ENTRY_SCRIPT } = require('./unified-html');
const { inlineAssetsFor } = require('./page-assets');
const { serveBlock, readFileBlock } = require('./read-block');
const { NativeDecoder } = require('./native');
const thumbhost = require('./thumbhost'); // through the module: a test can stand in for nativeThumb
const { compareCapsKbps, compareTileSize, resolutionOf } = require('./transcode_policy');
const { FRAME_SERVER_BPS, TRANSPORT_BPS } = require('./decide');
const Grid = require('../media/compare-grid');
const folderRail = require('./folder-rail');
const { HIDE_NOTICE_TYPES } = require('../media/dist/wire-core');

// checkJs: start
const MAX_BLOCK = 8 * 1024 * 1024;
// Loaded after UNIFIED_SCRIPTS.
/** Schemes whose fsPath is the real file for this (workspace) extension host: local, WSL, Remote-SSH. */
const FS_SCHEMES = new Set(['file', 'vscode-remote']);
const ORIGIN = /^vscode-webview:\/\/[a-z0-9-]+$/;
const WATCH_DELAY_MS = 800;
const EXPORT_FRAME_MS = 30000;
const ADOPT_MS = 20000;
const SAVE_POS_MS = 30000;
const EXACT_NOT_ELIGIBLE = 'exact frames are for Live transcode or downscaled native ffmpeg of a video file';
const SETTING_ACTIONS = /** @type {Record<string, string>} */ ({
  nativeResolutionSettings: '@id:videoPreviewEnhanced.nativeMaxHeight',
  transcodeSettings: '@id:videoPreviewEnhanced.transcode',
  whenSlowSettings: '@id:videoPreviewEnhanced.whenSlow',
  fastPreviewSettings: '@id:videoPreviewEnhanced.fastPreviewWhenBehind',
});
/** @type {readonly HideNoticeType[]} */
const NOTICES = HIDE_NOTICE_TYPES;
/** @param {unknown} id @returns {id is HideNoticeType} */
const isNotice = (id) => NOTICES.some((type) => type === id);

/**
 * @typedef {import('./unified-session').UnifiedSession} UnifiedSession
 * @typedef {import('../media/wire/hostToPage').HostToPage} HostToPageMessage
 * @typedef {import('../media/wire/hostToPage').HideNoticeType} HideNoticeType
 * @typedef {import('./unified-session').SavedPos} SavedPos
 * @typedef {{ scheme: string, fsPath: string, authority?: string, path?: string, with(change: any): any, toString(): string }} UriLike
 * @typedef {object} ViewerClip
 * @property {string} id
 * @property {UriLike} uri
 * @property {string} fsPath
 * @property {string} label
 * @property {number} size
 * @property {number} [mtime]
 * @property {number} rotation
 * @property {boolean} native
 * @property {boolean} [transcode]
 * @property {any} decision
 * @property {'file' | 'url' | 'sequence'} [kind]
 * @property {number} [width]
 * @property {number} [height]
 * @property {number} [fps]
 * @property {number} [duration]
 * @property {any} [goto]
 * @property {SavedPos} [savedPos]
 * @property {any} [source]
 * @typedef {{ handle(m: any): any, dispose(): void, resize?: Function, lossy?: () => boolean, setHidden?: (on: boolean) => void,
 *   setCompareOutput?: Function, setView?: (v: { w: number, h: number }, playing?: boolean) => void,
 *   setMaxBitrateMbps?: (mbps: number) => void, setResolution?: (h: number) => void,
 *   setQuality?: (pick: 'auto' | number) => any, readBlock?: (pos: number, len: number) => Promise<Uint8Array | null>,
 *   busy?: () => boolean, debugState?: () => any, w?: number, h?: number, videoSize?: () => { width: number, height: number } }} HostDecoder
 * @typedef {{ post(m: any): void, postRaw(m: any): void, log(m: string): void, onFail(err: any): void, hidden: boolean,
 *   origin?: string | null, transport?: string }} DecoderIo
 */

/** @param {any} uri */
const isViewable = (uri) => !!uri && FS_SCHEMES.has(uri.scheme);

/** @param {UriLike} uri */
const fileKey = (uri) => uri.with({ query: '', fragment: '' }).toString();

/** @param {string} s */
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

// No part of the path: the page never learns where a file is.
/** @param {UriLike} uri @param {string} [suffix] */
const clipIdOf = (uri, suffix = '') => `c${sha(fileKey(uri))}${suffix}`;

/** @param {unknown} v */
const positive = (v) => (Number.isFinite(v) && /** @type {number} */ (v) > 0 ? /** @type {number} */ (v) : undefined);

/** @param {any} e */
const errText = (e) => (e && e.message) || String(e);

/** @param {any} c */
const isFileClip = (c) => !!c && sourceKindOf(c) === 'file' && !!c.fsPath && !!c.uri;

/**
 * @param {UriLike} uri
 * @param {{ fs?: { stat(p: string): Promise<{ size: number, mtimeMs?: number }> }, rotationOf?: (file: string) => Promise<number>,
 *   nativeFor?: ((file: string, transport: string, tile: any, o?: { compare: boolean }) => Promise<any>) | null,
 *   transport?: () => string, log?: (m: string) => void, streams?: boolean, skipNative?: boolean, compare?: boolean }} deps
 * @returns {Promise<ViewerClip>}
 */
async function prepareClip(uri, deps) {
  const file = uri.fsPath;
  const fs = deps.fs || nodeFs.promises;
  const [st, rotation] = await Promise.all([
    fs.stat(file),
    deps.rotationOf ? deps.rotationOf(file).catch(() => 0) : 0,
  ]);
  let decision = null;
  if (deps.nativeFor && !deps.skipNative) {
    try {
      const transport = deps.transport ? deps.transport() : 'message';
      decision = await deps.nativeFor(file, transport, null, { compare: !!deps.compare });
    } catch (e) { if (deps.log) deps.log(`native check failed for ${path.basename(file)}: ${errText(e)}`); }
  }
  const native = !!(decision && decision.tools && !decision.stream);
  const transcode = !!(decision && decision.tools && decision.stream && deps.streams);
  const video = (decision && decision.probed && decision.probed.video) || {};
  return {
    id: clipIdOf(uri), uri, fsPath: file, label: path.basename(file), size: st.size, rotation: Number(rotation) || 0,
    ...(Number.isFinite(st.mtimeMs) ? { mtime: st.mtimeMs } : {}),
    native: native || transcode, transcode, decision: native || transcode ? decision : null,
    width: positive(video.width), height: positive(video.height), fps: positive(video.fps),
    duration: positive(decision && decision.probed && decision.probed.duration),
  };
}

// key only makes the id; it is never sent to the page.
/** @param {'url' | 'sequence'} kind @param {string} key @param {Partial<ViewerClip>} [more] @returns {ViewerClip} */
function sourceClip(kind, key, more = {}) {
  return /** @type {ViewerClip} */ (/** @type {any} */ ({
    size: 0, rotation: 0, native: true, decision: null, label: kind === 'url' ? 'video' : 'sequence', ...more,
    id: `${kind === 'url' ? 'u' : 's'}${sha(`${kind}:${key}`)}`, kind, sourceKind: kind, fsPath: '', uri: undefined,
  }));
}

/** @param {ViewerClip} c @param {any} size @param {boolean} perTile */
function nativeHeightFor(c, size, perTile) {
  const d = c.decision;
  const v = d && d.probed && d.probed.video;
  if (!v || !v.width || !v.height) return d && d.maxHeight > 0 ? d.maxHeight : 0;
  const factor = Number(size.factor) > 0 ? Math.max(0.1, Math.min(64, Number(size.factor))) : 1;
  const cols = perTile ? 1 : Math.max(1, Math.floor(Number(size.cols)) || 1);
  const rows = perTile ? 1 : Math.max(1, Math.floor(Number(size.rows)) || 1);
  const tw = !size.actual && size.w > 0 ? (size.w / cols) * factor : Infinity;
  const th = !size.actual && size.h > 0 ? (size.h / rows) * factor : Infinity;
  const [w, h] = c.rotation % 180 !== 0 ? [th, tw] : [tw, th];
  const height = Math.min(v.height, d.maxHeight > 0 ? d.maxHeight : Infinity, h, w * v.height / v.width);
  return Math.max(2, Math.round(height));
}

/**
 * @param {Array<{ clip: ViewerClip, height: number }>} entries
 * @param {{ rate?: number, onMessages?: boolean, large?: boolean }} [opts]
 * @returns {Map<string, number>}
 */
function applyNativeBudget(entries, opts = {}) {
  /** @type {Map<string, number>} */
  const out = new Map();
  let bytes = 0;
  let rounding = 0;
  const large = !!opts.large;
  for (const { clip, height } of entries) {
    out.set(clip.id, height);
    const v = clip.decision && clip.decision.probed && clip.decision.probed.video;
    if (!v || !v.width || !v.height || !(height > 0)) continue;
    const fps = v.fps || 30;
    bytes += 1.5 * height * height * v.width / v.height * fps;
    // ffmpeg rounds each width up to even: at 16 small tiles that adds up, so leave room for it.
    if (large) rounding += 0.75 * height * fps;
  }
  if (!(bytes > 0)) return out;
  const speed = Number.isFinite(opts.rate) ? Math.max(1, Number(opts.rate)) : 1;
  const budget = (opts.onMessages ? TRANSPORT_BPS : FRAME_SERVER_BPS) / speed;
  if (bytes <= budget - rounding) return out;
  const scale = Math.min(1, Math.sqrt(Math.max(0, budget - rounding) / bytes));
  for (const { clip, height } of entries) {
    if (height > 0) out.set(clip.id, Math.max(2, Math.floor(height * scale / 2) * 2));
  }
  return out;
}

/**
 * @param {object} o
 * @param {any} o.vscode
 * @param {{ extensionUri: any }} o.context
 * @param {any} o.panel
 * @param {ViewerClip} o.clip
 * @param {{ add(s: UnifiedSession): () => void } | null} [o.registry]
 * @param {{ goto?: any, savedPos?: SavedPos | null, railCarry?: any, railBrowse?: string | null, fromAutoNext?: boolean } | null} [o.openTarget]
 * @param {object} o.deps
 * @param {(m: string) => void} o.deps.log
 * @param {(webview: any) => any} o.deps.engineCfg
 * @param {() => { dir: any, loader: string }} o.deps.libavBuild
 * @param {() => any} o.deps.prefs
 * @param {() => number} [o.deps.maxVideos]
 * @param {((file: string, transport: string, tile: any, o?: { compare: boolean }) => Promise<any>) | null} [o.deps.nativeFor]
 * @param {() => string} [o.deps.nativeTransport]
 * @param {() => number} [o.deps.nativeQueue]
 * @param {() => boolean} [o.deps.fitTiles]
 * @param {(opts: any) => HostDecoder} [o.deps.createNative]
 * @param {(c: ViewerClip, err: any, rejectedMedia: boolean) => any} [o.deps.nativeFailed]
 * @param {(c: ViewerClip, opts: any) => HostDecoder} [o.deps.createStream]
 * @param {() => { transcodeMaxBitrate?: number, transcodeSplitBitrate?: boolean }} [o.deps.transcodePrefs]
 * @param {(c: ViewerClip, io: DecoderIo) => HostDecoder | null} [o.deps.openUrlStream]
 * @param {(c: ViewerClip, io: DecoderIo) => HostDecoder | null} [o.deps.openSequence]
 * @param {(c: ViewerClip, pick: 'auto' | number, viewer: any) => any} [o.deps.setQuality]
 * @param {number} [o.deps.framePort]
 * @param {(file: string) => Promise<number>} [o.deps.rotationOf]
 * @param {(label: string, defaultUri: any, many: boolean) => Promise<any[] | undefined>} [o.deps.pick]
 * @param {(m: any, from: any) => any} [o.deps.setPlaybackPrefs]
 * @param {(viewer: import('./ts/fullscreen-controller').FullscreenViewer) => Promise<void>} [o.deps.fullscreen]
 * @param {(viewer: import('./ts/fullscreen-controller').FullscreenViewer, answer: 'remember' | 'once' | 'cancel')
 *   => Promise<void>} [o.deps.fullscreenAnswer]
 * @param {(uri: UriLike, log: (m: string) => void) => Promise<any[]>} [o.deps.findSidecars]
 * @param {(c: ViewerClip | null, viewer: any) => Promise<any[] | undefined>} [o.deps.loadSubtitles]
 * @param {(c: ViewerClip, m: any, viewer: any) => any} [o.deps.saveFrame]
 * @param {(c: ViewerClip, at: { frame: number, t: number }, viewer: any) => Promise<string | undefined> | string | undefined} [o.deps.copyLink]
 * @param {(kind: string, c: ViewerClip | null, m: any, viewer: any) => any} [o.deps.exportAb]
 * @param {(a: { clip: ViewerClip, decoder: HostDecoder, t: number, reqId: number, isCurrent: () => boolean }) => Promise<any>} [o.deps.grabExactFrame]
 * @param {(c: ViewerClip, pos: SavedPos) => any} [o.deps.savePos]
 * @param {() => any} [o.deps.previewGpu]
 * @param {(file: string, onChange: () => void, onError: (e: any) => void) => { close(): void }} [o.deps.watchFile]
 * @param {number} [o.deps.watchDelayMs]
 * @param {(c: ViewerClip | null, viewer: any) => any} [o.deps.external]
 * @param {() => any} [o.deps.openUrl]
 * @param {() => Promise<any> | any} [o.deps.setupFfmpeg]
 * @param {(key: string, value: any) => any} [o.deps.setSetting]
 * @param {(id: string) => any} [o.deps.hideNotice]
 * @param {() => string[]} [o.deps.hiddenNotices]
 * @param {() => Promise<any> | any} [o.deps.ffmpegState]
 * @param {(m: any, viewer: any) => any} [o.deps.setTranscodePref]
 * @param {(id: string, m: any, viewer: any) => any} [o.deps.onAction]
 * @param {(viewer: any) => any} [o.deps.onReady]  each new page, also after a reload
 * @param {(viewer: any) => any} [o.deps.onOpened]  a ready page shows a video this panel has not shown before: not on a
 *   reload or a recreated document; videos that join in place count as shown
 * @param {(m: any, viewer: any) => any} [o.deps.onPageMessage]
 * @param {{ cache: any, probe: any, prefs: { get(): any, set(v: any): any }, layout: () => string, caseless: boolean } | null} [o.deps.rail]
 * @param {(folder: UriLike, viewer: any) => any} [o.deps.compareFolder]
 * @param {(viewer: any, targetPath: string, opts: { rail?: any, fromAutoNext?: boolean }) => any} [o.deps.openFolderFile]
 * @param {number} [o.deps.adoptMs]
 * @param {(name: string) => ({ sendDown(m: any, deliver: () => void): any, sendUp(m: any, deliver: () => void): any,
 *   dispose(): void } | null)} [o.deps.link]
 * @param {boolean} [o.deps.debug]
 * @param {boolean} [o.deps.remote]
 * @param {() => boolean} [o.deps.svelteUi]  the Svelte 5 player (ui/, ADR 0010) instead of the legacy one, asked per page
 */
function createUnifiedViewer({ vscode, context, panel, clip, registry, openTarget, deps }) {
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const webview = panel.webview;
  webview.options = { enableScripts: true, localResourceRoots: [media] };
  let page = 0;
  let disposed = false;
  /** @type {string | null} */
  let origin = null;
  /** @type {Map<string, Promise<{ fh: any, size: number }>>} */
  const files = new Map();
  /** @type {Map<string, HostDecoder>} */
  const natives = new Map();
  /** @type {Map<string, 'native' | 'stream' | 'source'>} */
  const kinds = new Map();
  /** @type {Set<string>} */
  const builtIn = new Set();
  /** @type {Map<string, number>} */
  const resolutions = new Map();
  /** @type {Map<string, any[]>} */
  const extraSubs = new Map();
  /** @type {Set<string>} */
  const subsSent = new Set();
  /** @type {Set<string>} */
  const shownVideos = new Set();
  const videoKey = (/** @type {any} */ c) => (c.uri ? fileKey(c.uri) : c.id);
  /** @type {Map<string, { close(): void }>} */
  const watchers = new Map();
  /** @type {Map<string, number>} */
  const stamps = new Map();
  /** @type {Map<string, any>} */
  const watchTimers = new Map();
  /** @typedef {{ clip: ViewerClip, pos?: SavedPos, saved?: SavedPos, savedAt?: number }} PosState */
  /** @type {Map<string, PosState>} */
  const positions = new Map();
  /** @type {Map<number, (reply: any) => void>} */
  const exportWait = new Map();
  let exportSeq = 0;
  /** @type {{ id: number, done: (ok: boolean) => void } | null} */
  let adoptWait = null;
  let adoptSeq = 0;
  let reloads = 0;
  /** @type {{ id: any, clipId: string, controller: AbortController } | null} */
  let thumbJob = null;
  /** @type {Set<{ close(): void }>} */
  const benchChannels = new Set();
  const closeBenches = () => { for (const ch of [...benchChannels]) ch.close(); };
  /** @type {ReturnType<typeof folderRail.createFolderRail> | null} */
  let rail = null;
  let railOpen = false;
  /** @type {string | null} */
  let railBrowse = openTarget && typeof openTarget.railBrowse === 'string' && openTarget.railBrowse ? openTarget.railBrowse : null;
  const link = deps.link ? deps.link(clip.label) : null;
  /** @type {UnifiedSession} */
  let session = /** @type {any} */ (null);
  /** @param {string} m */
  const log = (m) => {
    const t = session ? session.title : clip.label;
    const tag = session && session.clips.length >= 2 ? `compare ${t}` : t;
    deps.log(`[${tag}] ${m}`);
  };
  /** @param {ViewerClip} c @param {string} m */
  const clipLog = (c, m) => {
    if (session && session.clips.length >= 2) {
      const i = session.order.indexOf(c.id);
      const key = i >= 0 && Grid.TILE_KEYS[i] ? `tile ${Grid.TILE_KEYS[i]}` : c.label;
      log(`${key}: ${m}`);
    } else log(m);
  };
  /** @param {UriLike} [uri] @param {boolean} [compare] */
  const prepDeps = (uri, compare = false) => ({
    rotationOf: deps.rotationOf, nativeFor: deps.nativeFor || null, transport: deps.nativeTransport, log,
    streams: !!deps.createStream, skipNative: !!uri && builtIn.has(fileKey(uri)), compare,
  });
  const fitTiles = () => (deps.fitTiles ? deps.fitTiles() !== false : true);
  /** @param {string} id @returns {ViewerClip | null} */
  const clipOf = (id) => /** @type {any} */ (session.clipOf(id));
  /** @param {HostToPageMessage} m */
  const postAny = (m) => session.post(m);
  /** @param {string} text @param {number} [ms] */
  const toast = (text, ms) => postAny(ms ? { type: 'toast', text, ms } : { type: 'toast', text });
  const fileClipOf = () => (isFileClip(clip) ? clip : null);

  /** @param {UnifiedSession} s */
  function renderHtml(s) {
    const uri = (/** @type {string[]} */ ...p) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p)).toString();
    const build = deps.libavBuild();
    const ec = deps.engineCfg(webview);
    const first = /** @type {ViewerClip | undefined} */ (/** @type {any} */ (s.clips[0]));
    const folder = !!deps.rail && isFileClip(first);
    const target = s.openTarget;
    /** @type {Record<string, any>} */
    const cfg = {
      page: ++page, debug: !!deps.debug, engine: ec,
      clips: s.clips.map((c) => ({ ...clipDescriptor(c), id: c.id })), tiles: s.order,
      prefs: deps.prefs(),
      rail: deps.rail && folder ? { ...folderRail.sanitizeRailPrefs(deps.rail.prefs.get()), layout: deps.rail.layout() } : null,
      sourceKind: first ? sourceKindOf(first) : 'file',
    };
    if (target && target.goto) cfg.goto = target.goto;
    if (target && target.savedPos) cfg.savedPos = target.savedPos;
    if (target && target.railCarry) cfg.railCarry = target.railCarry;
    if (target && target.fromAutoNext) cfg.fromAutoNext = true;
    const svelteUi = !!(deps.svelteUi && deps.svelteUi());
    if (svelteUi) cfg.ui = 'svelte';
    const { cssFiles, scriptFiles } = unifiedAssets({ svelteUi, entry: ENTRY_SCRIPT });
    const { inlineCss, inlineScripts } = inlineAssetsFor(media.fsPath, {
      cssFiles, scriptFiles, inlineScripts: !!deps.remote,
    });
    return {
      cspSource: webview.cspSource, uri, base: webview.asWebviewUri(build.dir).toString(), loader: build.loader,
      nonce: crypto.randomBytes(16).toString('base64'), cfg,
      framePort: deps.framePort, transport: deps.nativeTransport ? deps.nativeTransport() : 'message', debug: !!deps.debug,
      canCompare: true, folder, inlineCss, inlineScripts, svelteUi,
    };
  }

  // One open per file, even when reads race; the size is taken at open.
  /** @param {ViewerClip} c */
  function blockFile(c) {
    let p = files.get(c.id);
    if (!p) {
      p = nodeFs.promises.open(c.fsPath, 'r').then(async (fh) => {
        try { return { fh, size: (await fh.stat()).size }; } catch (e) { fh.close().catch(() => {}); throw e; }
      });
      const opened = p;
      opened.catch(() => { if (files.get(c.id) === opened) files.delete(c.id); });
      files.set(c.id, p);
    }
    return p;
  }
  /** @param {string} id */
  function closeFile(id) {
    const p = files.get(id);
    files.delete(id);
    if (p) p.then((h) => h.fh.close(), () => {}).catch(() => {});
  }
  /** @param {ViewerClip} c @param {any} m */
  function readBlock(c, m) {
    if (!isFileClip(c)) return readSourceBlock(c, m);
    const at = page;
    // A reply for a clip the panel dropped, or for the page before a reload, is not sent.
    const isCurrent = () => !disposed && at === page && !!session.clipOf(c.id);
    return serveBlock({ type: 'readBlock', page: m.page, pos: m.pos, len: m.len }, isCurrent, async (pos, len) => {
      try {
        const { fh, size } = await blockFile(c);
        if (!isCurrent()) return undefined;
        return await readFileBlock(fh, size, pos, len, MAX_BLOCK);
      } catch (e) {
        log(`${c.label}: read failed: ${errText(e)}`);
        // Always answer (empty on error), or the decoder keeps the block in flight forever.
        return new Uint8Array(0);
      }
    }, (reply) => postAny({ ...reply, key: c.id, clipId: c.id }));
  }

  /** @param {ViewerClip} c @param {any} m */
  function readSourceBlock(c, m) {
    const d = natives.get(c.id);
    if (!d || typeof d.readBlock !== 'function') return undefined;
    const at = page;
    const isCurrent = () => !disposed && at === page && natives.get(c.id) === d;
    const read = /** @type {(pos: number, len: number) => Promise<Uint8Array | null>} */ (d.readBlock);
    return serveBlock({ type: 'readBlock', page: m.page, pos: m.pos, len: m.len }, isCurrent,
      async (pos, len) => (await read(pos, len)) || new Uint8Array(0),
      (reply) => postAny({ ...reply, key: c.id, clipId: c.id }));
  }

  /** @param {string} id @param {string} [notice] @returns {boolean} */
  function toBuiltIn(id, notice) {
    const c = clipOf(id);
    if (disposed || !c || !c.native || !isFileClip(c)) return false;
    builtIn.add(fileKey(c.uri));
    closeNative(c.id);
    const done = !!session.reloadClip(c.id, /** @type {any} */ ({
      ...c, id: clipIdOf(c.uri, `b${++reloads}`), native: false, transcode: false, decision: null,
    }));
    if (done && notice) toast(notice, 4000);
    return done;
  }
  /** @param {ViewerClip} c */
  function startNative(c) {
    const d = c.decision;
    const n = Math.max(1, session.clips.length);
    const chosen = origin && deps.nativeTransport ? deps.nativeTransport() : 'message';
    // Chromium opens only 6 HTTP streams per origin: a large grid's tiles take WebSockets.
    const transport = chosen === 'http' && Grid.isLarge(n) ? 'ws' : chosen;
    // A tile size the page already reported: ffmpeg starts at it (no restart once the first frames show).
    const own = session.tileSize(c.id);
    const size = /** @type {any} */ (fitTiles() ? own || session.lastTileSize : null);
    const singleReal = n < 2 && !deps.createNative && !(size && (Number(size.cols) > 1 || Number(size.rows) > 1));
    const fit = !singleReal && size ? nativeHeightFor(c, size, !!own) : 0;
    const maxHeight = fit > 0 ? Math.min(d.maxHeight, fit) : d.maxHeight;
    clipLog(c, `native ffmpeg (${d.method}) at up to ${maxHeight}p: ${d.reason}`);
    /** @type {HostDecoder} */
    let decoder;
    const opts = {
      tools: d.tools, file: c.fsPath, maxHeight, messageMaxHeight: Math.min(maxHeight, d.messageMaxHeight),
      method: d.method, methodGuessed: !!d.methodGuessed, probed: d.probed, transport, origin,
      fitView: singleReal && fitTiles(),
      view: singleReal && size ? { w: size.actual ? 16384 : size.w, h: size.actual ? 16384 : size.h } : undefined,
      maxQueued: Grid.nativeQueuePerTile(deps.nativeQueue ? deps.nativeQueue() : 8, n), largeGrid: Grid.isLarge(n),
      post: (/** @type {any} */ msg) => { if (natives.get(c.id) === decoder) session.postNativeReply(c.id, msg); },
      postRaw: (/** @type {any} */ msg) => { if (natives.get(c.id) === decoder) postAny({ ...msg, key: c.id, clipId: c.id }); },
      log: (/** @type {string} */ msg) => clipLog(c, msg),
      onFail: (/** @type {any} */ err, /** @type {boolean} */ rejectedMedia) => {
        if (disposed || natives.get(c.id) !== decoder) return;
        clipLog(c, `native ffmpeg failed (${errText(err)}); built-in decoder from now on`);
        if (deps.nativeFailed) {
          try { deps.nativeFailed(c, err, !!rejectedMedia); } catch (e) { log(`${c.label}: ${errText(e)}`); }
        }
        toBuiltIn(c.id);
      },
    };
    decoder = deps.createNative ? deps.createNative(opts) : /** @type {any} */ (new NativeDecoder(opts));
    natives.set(c.id, decoder);
    kinds.set(c.id, 'native');
    return decoder;
  }
  /** @param {ViewerClip} c */
  function streamOutput(c) {
    const shown = session.clips.map((x) => /** @type {ViewerClip} */ (/** @type {any} */ (x)))
      .filter((x) => x.transcode && x.decision && x.decision.probed && x.decision.probed.video);
    if (!shown.some((x) => x.id === c.id)) return null;
    const outputs = shown.map((x) => {
      const own = session.tileSize(x.id);
      const size = own ? { ...own, cols: 1, rows: 1 } : session.lastTileSize || {};
      return compareTileSize(x.decision.probed.video, x.decision.maxHeight, size, x.rotation % 180 !== 0);
    });
    const prefs = deps.transcodePrefs ? deps.transcodePrefs() || {} : {};
    const caps = compareCapsKbps(outputs, Number(prefs.transcodeMaxBitrate) || 0, prefs.transcodeSplitBitrate !== false);
    const i = shown.findIndex((x) => x.id === c.id);
    return { height: outputs[i].h, kbps: caps[i] };
  }
  /** @param {ViewerClip} c */
  function startStream(c) {
    const d = c.decision;
    const multi = session.clips.length >= 2;
    const out = streamOutput(c);
    clipLog(c, `live transcode (${d.stream && d.stream.encoder || 'stream'})`);
    /** @type {HostDecoder} */
    let stream;
    const current = () => !disposed && natives.get(c.id) === stream;
    const create = /** @type {(c: ViewerClip, opts: any) => HostDecoder} */ (deps.createStream);
    stream = create(c, {
      decision: d,
      maxHeight: multi ? (out ? out.height : d.maxHeight) : (d.stream && d.stream.maxHeight > 0 ? d.stream.maxHeight : (out ? out.height : d.maxHeight)),
      maxKbps: out ? out.kbps : undefined,
      fitView: !multi && fitTiles(),
      resolution: resolutions.get(c.id), rotation: c.rotation || 0, hidden: panel.visible === false,
      warm: !multi,
      post: (/** @type {any} */ msg) => {
        if (!current()) return;
        if (msg && msg.type === 'remoteNotice') toast(String(msg.text || ''), 6000);
        else session.postNativeReply(c.id, msg);
      },
      log: (/** @type {string} */ msg) => clipLog(c, msg),
      onFail: (/** @type {any} */ err) => {
        if (!current()) return;
        clipLog(c, `remote stream failed (${errText(err)}); using the built-in decoder`);
        toBuiltIn(c.id, 'Live transcode failed. Using the original video.');
      },
    });
    natives.set(c.id, stream);
    kinds.set(c.id, 'stream');
    return stream;
  }
  /** @param {ViewerClip} c */
  function startSource(c) {
    const open = sourceKindOf(c) === 'url' ? deps.openUrlStream : deps.openSequence;
    if (!open) return null;
    /** @type {HostDecoder | null} */
    let decoder = null;
    const current = () => !disposed && !!decoder && natives.get(c.id) === decoder;
    decoder = open(c, {
      hidden: panel.visible === false, origin,
      transport: origin && deps.nativeTransport ? deps.nativeTransport() : 'message',
      post: (msg) => { if (current()) session.postNativeReply(c.id, msg); },
      postRaw: (msg) => { if (current()) postAny({ ...msg, key: c.id, clipId: c.id }); },
      log: (msg) => clipLog(c, msg),
      onFail: (err) => {
        if (!current()) return;
        clipLog(c, `cannot play (${errText(err)})`);
        closeNative(c.id);
        toast(`${c.label} cannot be played.`, 4000);
      },
    });
    if (!decoder) return null;
    natives.set(c.id, decoder);
    kinds.set(c.id, 'source');
    return decoder;
  }
  /** @param {ViewerClip} c @returns {HostDecoder | null} */
  function startDecoder(c) {
    if (!c.native) return null;
    if (!isFileClip(c)) return startSource(c);
    if (!c.decision) return null;
    if (c.transcode) return deps.createStream ? startStream(c) : null;
    return startNative(c);
  }
  /** @param {string} id */
  function closeNative(id) {
    const n = natives.get(id);
    natives.delete(id);
    kinds.delete(id);
    if (n) n.dispose();
  }
  /** @param {ViewerClip} c @param {any} m */
  function onNative(c, m) {
    if (!m.m || (m.m.type === 'seek' && !(Number.isFinite(m.m.t) && m.m.t >= 0))) return undefined;
    const decoder = natives.get(c.id) || startDecoder(c);
    if (!decoder) return undefined;
    // The panel can hide after the page was told it is visible.
    if (m.m.type === 'open' && kinds.get(c.id) === 'stream' && panel.visible === false && decoder.setHidden) decoder.setHidden(true);
    return decoder.handle(m.m);
  }
  /** @type {Set<string>} */
  const lazyShrink = new Set();
  /** @param {HostDecoder} dec @param {boolean} [pending] @returns {{ width: number, height: number } | null} */
  function frameSizeOf(dec, pending = false) {
    if (typeof dec.videoSize !== 'function' || !(Number(dec.w) > 0) || !(Number(dec.h) > 0)) return null;
    if (pending) return dec.videoSize();
    return { width: Number(dec.w), height: Number(dec.h) };
  }
  function resizeDecoders() {
    if (disposed) return;
    const fit = fitTiles();
    /** @type {Array<{ clip: ViewerClip, height: number }>} */
    const nativeEntries = [];
    if (fit && session.clips.length >= 2) {
      for (const x of session.clips) {
        const c = /** @type {ViewerClip} */ (/** @type {any} */ (x));
        const dec = natives.get(c.id);
        if (!dec || !c.decision || kinds.get(c.id) !== 'native' || typeof dec.resize !== 'function') continue;
        const own = session.tileSize(c.id);
        const size = /** @type {any} */ (own || session.lastTileSize);
        if (!size) continue;
        const h = nativeHeightFor(c, size, !!own);
        if (h > 0) nativeEntries.push({ clip: c, height: h });
      }
    }
    const onMessages = (deps.nativeTransport ? deps.nativeTransport() : '') === 'message'
      || [...natives.values()].some((d) => d && /** @type {any} */ (d).link === 'message');
    const budgeted = nativeEntries.length
      ? applyNativeBudget(nativeEntries, {
          rate: session.lastTileSize ? session.lastTileSize.rate : 1,
          onMessages,
          large: Grid.isLarge(session.clips.length),
        })
      : null;
    /** @type {string[]} */
    const resized = [];
    for (const x of session.clips) {
      const c = /** @type {ViewerClip} */ (/** @type {any} */ (x));
      const dec = natives.get(c.id);
      const kind = kinds.get(c.id);
      if (!dec || !c.decision) continue;
      const own = session.tileSize(c.id);
      const size = /** @type {any} */ (own || session.lastTileSize);
      if (!size) continue;
      if (kind === 'native' && fit && session.clips.length < 2 && typeof dec.setView === 'function') {
        dec.setView({ w: size.actual ? 16384 : size.w, h: size.actual ? 16384 : size.h });
      } else if (kind === 'native' && fit && typeof dec.resize === 'function') {
        const h = (budgeted && budgeted.has(c.id) ? budgeted.get(c.id) : nativeHeightFor(c, size, !!own)) || 0;
        const mmh = c.decision.messageMaxHeight > 0 ? c.decision.messageMaxHeight : h;
        if (!h) continue;
        const had = frameSizeOf(dec);
        let changed = dec.resize(h, Math.min(h, mmh));
        const now = frameSizeOf(dec, true);
        // A smaller size waiting for the next seek (below) is not applied again; a larger one meanwhile is.
        if (!changed && lazyShrink.has(c.id) && had && now) {
          if (now.height > had.height) changed = true;
          else if (now.height === had.height) lazyShrink.delete(c.id);
        }
        if (!changed) continue;
        const view = `native: picture ${Math.round(Number(size.w) || 0)}x${Math.round(Number(size.h) || 0)}`;
        if (had && now && had.height > now.height && session.clips.length < 2) {
          // One video: smaller frames wait for the next seek or loop; resizing across a step must not restart ffmpeg.
          lazyShrink.add(c.id);
          clipLog(c, `${view}: frames ${had.width}x${had.height} -> ${now.width}x${now.height} at the next seek`);
          continue;
        }
        lazyShrink.delete(c.id);
        if (had && now && had.height !== now.height) clipLog(c, `${view}: frames ${had.width}x${had.height} -> ${now.width}x${now.height}`);
        resized.push(c.id);
      } else if (kind === 'stream') {
        if (session.clips.length < 2) {
          if (fit && typeof dec.setView === 'function') dec.setView({ w: size.w, h: size.h });
        } else if (typeof dec.setCompareOutput === 'function') {
          const out = streamOutput(c);
          // A grown picture (zoomed in) is not restarted at once: the page seeks it once ('resize').
          if (out && dec.setCompareOutput(out.height, out.kbps, { deferGrow: true })) resized.push(c.id);
        }
      }
    }
    for (const id of resized) postAny({ type: 'resize', clipId: id, key: id, tiles: [id] });
  }
  /** @param {ViewerClip} c @param {any} m */
  async function onThumb(c, m) {
    if (m.cancel) {
      if (thumbJob && thumbJob.clipId === c.id && thumbJob.id === m.id) thumbJob.controller.abort();
      return;
    }
    if (thumbJob) thumbJob.controller.abort();
    const job = { id: m.id, clipId: c.id, controller: new AbortController() };
    thumbJob = job;
    const kind = kinds.get(c.id);
    const decoder = isFileClip(c) && (kind === 'native' || kind === 'stream') ? natives.get(c.id) : null;
    let result = null;
    try {
      if (decoder && panel.visible !== false) result = await thumbhost.nativeThumb(/** @type {any} */ (decoder), m, log, job.controller.signal, deps.previewGpu ? deps.previewGpu() : null);
    } catch (e) {
      log(`thumbnail: ${errText(e)}`);
    } finally {
      if (thumbJob === job) {
        thumbJob = null;
        if (!job.controller.signal.aborted) postAny({ type: 'thumb', key: c.id, clipId: c.id, id: m.id, .../** @type {any} */ (result) });
      }
    }
  }
  /** @param {ViewerClip} c @param {any} m */
  async function onExactFrame(c, m) {
    const reqId = Number(m.reqId);
    const t = Number(m.t);
    if (!Number.isSafeInteger(reqId)) return undefined;
    const at = page;
    const isCurrent = () => !disposed && at === page && !!session.clipOf(c.id);
    /** @param {any} r */
    const reply = (r) => { if (isCurrent()) postAny({ type: 'exactFrame', clipId: c.id, key: c.id, reqId, t, ...r }); };
    const decoder = natives.get(c.id);
    const kind = kinds.get(c.id);
    const eligible = !!decoder && isFileClip(c)
      && (kind === 'stream' || (kind === 'native' && typeof decoder.lossy === 'function' && decoder.lossy()));
    if (!eligible || !deps.grabExactFrame || !(t >= 0)) { reply({ error: EXACT_NOT_ELIGIBLE }); return undefined; }
    const r = await deps.grabExactFrame({ clip: c, decoder: /** @type {HostDecoder} */ (decoder), t, reqId, isCurrent });
    if (!r || r.cancelled || r.stale) return undefined; // superseded or replaced: the newer request answers
    reply(r.png ? { png: new Uint8Array(r.png.buffer, r.png.byteOffset, r.png.length), w: r.w, h: r.h, matrix: r.matrix }
      : { error: r.error || 'failed' });
    return undefined;
  }

  /** @param {ViewerClip} c */
  async function sendSubs(c) {
    if (!isFileClip(c) || subsSent.has(c.id)) return;
    subsSent.add(c.id);
    const at = page;
    const found = deps.findSidecars ? await deps.findSidecars(c.uri, log) : [];
    if (disposed || at !== page || !session.clipOf(c.id)) return;
    if (found && found.length) {
      log(`${c.label}: subtitles found: ${found.map((f) => f && f.name).join(', ')}`);
      postAny({ type: 'subs', clipId: c.id, key: c.id, tracks: found, files: found });
    }
    const extra = extraSubs.get(fileKey(c.uri));
    if (extra && extra.length) postAny({ type: 'subs', clipId: c.id, key: c.id, tracks: extra, files: extra, restore: true });
  }
  /** @param {ViewerClip | null} c */
  async function loadSubs(c) {
    if (!deps.loadSubtitles) return;
    const picked = await deps.loadSubtitles(c, viewer);
    const got = (picked || []).filter((f) => f && typeof f === 'object');
    if (disposed || !got.length || (c && !session.clipOf(c.id))) return;
    if (c && isFileClip(c)) {
      const key = fileKey(c.uri);
      const had = extraSubs.get(key) || [];
      extraSubs.set(key, [...had.filter((f) => !got.some((g) => g.id === f.id)), ...got]);
    }
    postAny(c ? { type: 'subs', clipId: c.id, key: c.id, tracks: got, files: got, select: true }
      : { type: 'subs', tracks: got, files: got, select: true });
  }

  /** @param {ViewerClip} c @param {any} m */
  async function copyLink(c, m) {
    if (!Number.isSafeInteger(m.frame) || m.frame < 0) return;
    const kind = sourceKindOf(c);
    if (kind === 'url') { toast('Frame links work for video files only, not URLs', 3000); return; }
    if (kind === 'sequence') { toast('Links work for video files only'); return; }
    if (!deps.copyLink) return;
    const text = await deps.copyLink(c, { frame: m.frame, t: Number(m.t) || 0 }, viewer);
    if (disposed || typeof text !== 'string' || !text) return;
    await vscode.env.clipboard.writeText(text);
    toast(`Link to frame ${m.frame} copied`);
  }
  /** @param {string} kind @param {ViewerClip | null} c @param {any} m */
  function exportAb(kind, c, m) {
    if (kind === 'exportFrame') {
      const finish = exportWait.get(Number(m.id));
      if (finish) { finish(m); return undefined; }
      return deps.exportAb ? deps.exportAb(kind, c, m, viewer) : undefined;
    }
    if (!c) return undefined;
    return deps.exportAb ? deps.exportAb(kind, c, m, viewer) : undefined;
  }
  // Hiding the panel interrupts the pending grab so the exporter can retry the same frame when shown.
  /** @param {number} frame @param {AbortSignal} [signal] @param {string} [clipId] @returns {Promise<any>} */
  function grabFrame(frame, signal, clipId) {
    if (disposed || (signal && signal.aborted)) return Promise.resolve({ error: 'export cancelled' });
    if (panel.visible === false) return Promise.resolve({ hidden: true });
    const id = ++exportSeq;
    return new Promise((resolve) => {
      /** @type {any} */
      let timer;
      /** @param {any} reply */
      const finish = (reply) => {
        if (!exportWait.delete(id)) return;
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', cancel);
        resolve(reply);
      };
      const cancel = () => finish({ error: 'export cancelled' });
      exportWait.set(id, finish);
      if (signal) signal.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => finish({ error: 'the player did not answer within 30 s' }), EXPORT_FRAME_MS);
      postAny(clipId ? { type: 'exportGrab', id, frame, clipId } : { type: 'exportGrab', id, frame });
    });
  }
  /** @param {{ error?: string, hidden?: boolean }} [reason] */
  const cancelExports = (reason = { error: 'export cancelled' }) => {
    for (const finish of [...exportWait.values()]) finish(reason);
  };
  /** @param {ViewerClip} c @param {SavedPos} p */
  function onPos(c, p) {
    if (!isFileClip(c) || !deps.savePos) return;
    const st = positions.get(c.id) || { clip: c };
    const prev = st.pos;
    st.pos = p;
    positions.set(c.id, st);
    if (st.saved && st.saved.t === p.t) return;
    const playing = !!prev && p.t > prev.t && p.t - prev.t < 5;
    if (playing && Date.now() - (st.savedAt || 0) < SAVE_POS_MS) return;
    savePos(c, st);
  }
  /** @param {ViewerClip} c @param {PosState} st */
  function savePos(c, st) {
    if (!st.pos || !deps.savePos) return;
    st.saved = st.pos;
    st.savedAt = Date.now();
    try { deps.savePos(c, st.pos); } catch (e) { log(`${c.label}: cannot save the position: ${errText(e)}`); }
  }

  /** @param {ViewerClip} c */
  function watch(c) {
    if (!deps.watchFile || watchers.has(c.id) || !isFileClip(c)) return;
    const file = c.fsPath;
    // The mtime the clip was read at: a stat from here could already see a rewrite that comes right after opening.
    if (Number.isFinite(c.mtime) && !stamps.has(file)) stamps.set(file, /** @type {number} */ (c.mtime));
    else nodeFs.promises.stat(file).then((st) => { if (!stamps.has(file)) stamps.set(file, st.mtimeMs); }, () => {});
    try {
      const w = deps.watchFile(file, () => {
        if (disposed || !session.clipOf(c.id)) return;
        clearTimeout(watchTimers.get(c.id));
        watchTimers.set(c.id, setTimeout(() => {
          watchTimers.delete(c.id);
          nodeFs.promises.stat(file).then((st) => {
            if (disposed || !session.clipOf(c.id) || st.mtimeMs === stamps.get(file)) return undefined;
            stamps.set(file, st.mtimeMs);
            return reprepare(c.id, 'file changed');
          }, () => {}).catch((e) => log(`${c.label}: reload failed: ${errText(e)}`));
        }, deps.watchDelayMs !== undefined ? deps.watchDelayMs : WATCH_DELAY_MS));
      }, (e) => log(`${c.label}: cannot watch for changes: ${errText(e)}`));
      watchers.set(c.id, w);
    } catch (e) {
      log(`${c.label}: cannot watch for changes: ${errText(e)}`);
    }
  }
  /** @param {string} id */
  function unwatch(id) {
    const w = watchers.get(id);
    watchers.delete(id);
    clearTimeout(watchTimers.get(id));
    watchTimers.delete(id);
    if (w) { try { w.close(); } catch {} }
  }
  /**
   * @param {string} id
   * @param {string} why
   * @param {(fresh: ViewerClip, old: ViewerClip) => boolean} [onlyIf]
   * @returns {Promise<string | null>}
   */
  async function reprepare(id, why, onlyIf) {
    const c = clipOf(id);
    if (disposed || !c || !isFileClip(c)) return null;
    let fresh;
    try { fresh = await prepareClip(c.uri, prepDeps(c.uri, session.clips.length >= 2)); }
    catch (e) { log(`${c.label}: cannot reload (${why}): ${errText(e)}`); return null; }
    if (disposed || !session.clipOf(id) || (onlyIf && !onlyIf(fresh, c))) return null;
    log(`${c.label}: reload (${why})`);
    // The new id keeps the user's Live transcode resolution: move it before the old id leaves (onChange drops it).
    const newId = clipIdOf(c.uri, `r${++reloads}`);
    const res = resolutions.get(id);
    if (res !== undefined) resolutions.set(newId, res);
    const done = session.reloadClip(id, { ...fresh, id: newId });
    if (done !== newId) resolutions.delete(newId);
    return done;
  }

  function useFullRes() {
    let n = 0;
    for (const c of session.clips) if (toBuiltIn(c.id)) n++;
    if (n) log('full resolution: built-in decoder');
  }
  /** @param {string} id @param {any} m */
  async function onAction(id, m) {
    if (id === 'fullRes') return useFullRes();
    if (id === 'setupFfmpeg') return deps.setupFfmpeg ? deps.setupFfmpeg() : undefined;
    if (id === 'whenSlow') {
      return (m.value === 'every' || m.value === 'skip') && deps.setSetting ? deps.setSetting('whenSlow', m.value) : undefined;
    }
    if (SETTING_ACTIONS[id]) return vscode.commands.executeCommand('workbench.action.openSettings', SETTING_ACTIONS[id]);
    if (isNotice(id)) {
      if (deps.hideNotice) return deps.hideNotice(id);
      postAny({ type: id });
      return undefined;
    }
    return deps.onAction ? deps.onAction(id, m, viewer) : undefined;
  }
  /** @param {any} m */
  async function onTranscodePref(m) {
    if (deps.setTranscodePref) await deps.setTranscodePref(m, viewer);
    if (disposed) return;
    if (m.mode === 'off') {
      for (const c of session.clips) if (kinds.get(c.id) === 'stream') toBuiltIn(c.id);
    } else if (m.mode === 'always') {
      for (const c of session.clips) {
        if (kinds.get(c.id) === 'stream' || !isFileClip(c)) continue;
        builtIn.delete(fileKey(/** @type {any} */ (c).uri));
        await reprepare(c.id, 'live transcode enabled', (fresh, old) => !!fresh.transcode && !old.transcode);
      }
    }
    if (m.maxBitrateMbps !== undefined) {
      const mbps = Math.max(0, Number(m.maxBitrateMbps) || 0);
      const streams = session.clips.filter((c) => kinds.get(c.id) === 'stream');
      if (streams.length === 1) {
        const s = natives.get(streams[0].id);
        if (s && s.setMaxBitrateMbps) s.setMaxBitrateMbps(mbps);
      } else if (streams.length > 1) resizeDecoders();
    }
  }
  /** @param {ViewerClip | null} c @param {any} m */
  function onTranscodeResolution(c, m) {
    const h = resolutionOf(m.height);
    for (const x of c ? [c] : session.clips) {
      resolutions.set(x.id, h);
      const s = kinds.get(x.id) === 'stream' ? natives.get(x.id) : null;
      if (s && s.setResolution) s.setResolution(h);
    }
  }
  /** @param {ViewerClip} c @param {any} m */
  function onQuality(c, m) {
    if (sourceKindOf(c) !== 'url') return undefined;
    const pick = m.pick === 'auto' ? 'auto' : Number(m.pick);
    if (pick !== 'auto' && !(Number.isSafeInteger(pick) && pick >= 0)) return undefined;
    const dec = natives.get(c.id);
    if (dec && dec.setQuality) return dec.setQuality(pick);
    return deps.setQuality ? deps.setQuality(c, pick, viewer) : undefined;
  }
  /** @param {{ rail: any, fromAutoNext?: boolean, browse?: string | null }} intent @returns {Promise<boolean>} */
  function railHandoff(intent) {
    if (adoptWait) adoptWait.done(false);
    if (disposed || !intent || !intent.rail) return Promise.resolve(false);
    if (intent.browse) {
      railBrowse = intent.browse;
      if (rail && railOpen) rail.open(intent.browse);
    }
    const id = ++adoptSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { postAny({ type: 'railHandoffCancel', id }); done(false); }, deps.adoptMs || ADOPT_MS);
      /** @param {boolean} ok */
      const done = (ok) => {
        clearTimeout(timer);
        if (adoptWait && adoptWait.id === id) adoptWait = null;
        resolve(ok);
      };
      adoptWait = { id, done };
      postAny({ type: 'railHandoff', id, rail: intent.rail, onEnd: intent.rail.onEnd, fromAutoNext: !!intent.fromAutoNext });
    });
  }

  /** @param {any[] | undefined} picked @param {boolean} compare @returns {Promise<ViewerClip[]>} */
  async function prepareAll(picked, compare) {
    const uris = (picked || []).filter(isViewable);
    /** @type {ViewerClip[]} */
    const out = [];
    /** @type {string[]} */
    const failed = [];
    for (const u of uris) {
      try { out.push(await prepareClip(u, prepDeps(u, compare))); }
      catch (e) {
        // The full error (an ENOENT names the path) stays in the host log; the page hears only the file's name.
        log(`cannot open ${path.basename(u.fsPath)}: ${errText(e)}`);
        failed.push(path.basename(u.fsPath));
      }
    }
    if (failed.length && !disposed) {
      toast(failed.length === 1 ? `${failed[0]} cannot be opened.` : `${failed.length} videos cannot be opened.`, 4000);
    }
    return out;
  }
  const firstDir = () => {
    const c = session.clips.find(isFileClip);
    return c && c.uri ? vscode.Uri.joinPath(c.uri, '..') : undefined;
  };
  /** @param {string} p */
  const uriOf = (p) => {
    const f = fileClipOf();
    const local = vscode.Uri.file(p);
    return /** @type {UriLike} */ (f ? f.uri.with({ path: local.path, fragment: '', query: '' }) : local);
  };
  let showGen = 0;
  /** @type {Map<string, number>} */
  const replaceGens = new Map();
  let replaceSeq = 0;
  /** @param {UriLike} uri @param {{ allowDuplicate?: boolean }} [o] */
  async function addUri(uri, o = {}) {
    if (disposed || !isViewable(uri)) return false;
    const c = await prepareClip(uri, prepDeps(uri, true));
    const added = !disposed && session.addClip(c, { compare: true, allowDuplicate: !!o.allowDuplicate });
    if (added) log(`add ${c.label}`);
    return added;
  }
  /** @param {string} file @param {{ autoPlay?: boolean }} [opts] */
  async function showFile(file, opts = {}) {
    // Latest request wins: an older preparation finishing later is dropped instead of flashing past.
    const gen = ++showGen;
    const uri = uriOf(file);
    const only = session.clips.length === 1 ? session.clips[0] : null;
    if (!only) return addUri(uri);
    if (only.uri && fileKey(uri) === fileKey(/** @type {any} */ (only.uri))) return false;
    const c = await prepareClip(uri, prepDeps(uri, false));
    if (disposed || gen !== showGen) return false;
    return session.replaceClip(only.id, c, { autoPlay: !!opts.autoPlay });
  }

  function railCtl() {
    const f = fileClipOf();
    if (rail || disposed || !deps.rail || !f) return rail;
    rail = folderRail.createFolderRail({
      fs: nodeFs.promises, post: (m) => session.post(m), cache: deps.rail.cache, probe: deps.rail.probe,
      authority: f.uri.authority || '', caseless: !!deps.rail.caseless, log,
      members: () => session.members(),
      current: () => { const c = session.clips; return c.length === 1 ? c[0].fsPath || null : null; },
    });
    session.setRail(rail);
    return rail;
  }
  async function sendRailPos() {
    const c = session.clips;
    if (!deps.rail || c.length !== 1 || !c[0].fsPath || !isFileClip(c[0])) return;
    const id = c[0].id;
    const at = await folderRail.neighbourOf(nodeFs.promises, c[0].fsPath, 0);
    // The folder was read meanwhile: another video (or a second one) may show by now, and this answer is not its.
    const now = session.clips;
    if (disposed || now.length !== 1 || now[0].id !== id) return;
    session.post({ type: 'rail', op: 'pos', index: at.index, count: at.count });
  }
  /** @param {any} m */
  async function onRailMessage(m) {
    if (m.type === 'neighbour') {
      const c = session.clips;
      if (c.length !== 1 || !c[0].fsPath || (m.d !== 1 && m.d !== -1)) return undefined;
      const at = await folderRail.neighbourOf(nodeFs.promises, c[0].fsPath, m.d);
      if (disposed) return undefined;
      if (!at.target) { toast(m.d > 0 ? 'Last video in this folder' : 'First video in this folder'); return undefined; }
      if (deps.openFolderFile) return deps.openFolderFile(viewer, at.target, { rail: m.rail, fromAutoNext: m.auto === true });
      await showFile(at.target, { autoPlay: m.auto === true });
      return sendRailPos();
    }
    const ctl = railCtl();
    const f = fileClipOf();
    if (!ctl || !deps.rail || !f) return undefined;
    return folderRail.routeRailMessage({
      ctl, prefs: deps.rail.prefs,
      startDir: () => railBrowse || ctl.dir() || path.dirname(f.fsPath),
      setOpen: (open) => { railOpen = open; },
      setBrowse: (dir) => { railBrowse = dir; },
      onVideo: async (e) => {
        if (session.clips.length === 1) {
          if (deps.openFolderFile) return deps.openFolderFile(viewer, e.path, { rail: m.rail, fromAutoNext: false });
          await showFile(e.path);
          return sendRailPos();
        }
        const uri = uriOf(e.path);
        const key = fileKey(uri);
        const existing = session.clips.find((c) => c.uri && fileKey(/** @type {any} */ (c.uri)) === key);
        if (existing) {
          log(`remove ${existing.label}`);
          return session.removeClip(existing.id);
        }
        return addUri(uri);
      },
      onCompareVideo: (e) => addUri(uriOf(e.path)),
      onCompareFolder: (e) => (deps.compareFolder ? deps.compareFolder(uriOf(e.path), viewer) : undefined),
    }, m);
  }

  session = createUnifiedSession({
    panel, initialClip: clip, maxVideos: deps.maxVideos ? deps.maxVideos() : undefined, renderHtml,
    openTarget: openTarget || null,
    onPost: (m) => {
      if (disposed) return;
      const msg = { ...m, page };
      if (link) {
        // Every message shares the simulated pipe, as on SSH (block replies included); a page that was replaced or a
        // panel that closed meanwhile never gets it.
        const at = page;
        link.sendDown(msg, () => { if (!disposed && at === page) webview.postMessage(msg); });
        return;
      }
      webview.postMessage(msg);
    },
    onPickVideo: async () => prepareAll(
      deps.pick ? await deps.pick(`Add to ${session.title}`, firstDir(), true) : undefined, true),
    onReplacePick: async (oldId) => {
      // Latest request wins per tile: a second Replace makes the first one's result stale.
      const gen = ++replaceSeq;
      replaceGens.set(oldId, gen);
      const current = () => replaceGens.get(oldId) === gen;
      try {
        const old = clipOf(oldId);
        const picked = deps.pick ? await deps.pick(`Replace ${old ? old.label : 'video'}`, firstDir(), false) : undefined;
        if (!current()) return undefined;
        const c = (await prepareAll(picked && picked.slice(0, 1), session.clips.length >= 2))[0];
        return current() ? c : undefined;
      } finally {
        if (current()) replaceGens.delete(oldId);
      }
    },
    onReadBlock: (c, m) => readBlock(/** @type {any} */ (c), m),
    onThumb: (c, m) => onThumb(/** @type {any} */ (c), m),
    onNative: (c, m) => onNative(/** @type {any} */ (c), m),
    onTileSize: () => resizeDecoders(),
    onCopyText: (text) => vscode.env.clipboard.writeText(text),
    onOpenSettings: () => vscode.commands.executeCommand('workbench.action.openSettings', '@ext:gordon-vidal.video-preview-enhanced'),
    onFullscreen: () => deps.fullscreen?.(viewer),
    onFullscreenAnswer: (answer) => deps.fullscreenAnswer?.(viewer, answer),
    onPlaybackPrefs: (m) => (deps.setPlaybackPrefs ? deps.setPlaybackPrefs(m, viewer) : undefined),
    onRailMessage,
    onLoadSubs: (c) => loadSubs(/** @type {any} */ (c)),
    onSaveFrame: (m, s) => {
      const c = /** @type {ViewerClip | null} */ (/** @type {any} */ (s.clipFor(m)));
      return c && deps.saveFrame ? deps.saveFrame(c, m, viewer) : undefined;
    },
    onCopyLink: (c, m) => copyLink(/** @type {any} */ (c), m),
    onExportAb: (kind, c, m) => exportAb(kind, /** @type {any} */ (c), m),
    onExactFrame: (c, m) => onExactFrame(/** @type {any} */ (c), m),
    onPos: (c, p) => onPos(/** @type {any} */ (c), p),
    onAction: (id, m) => onAction(id, m),
    onTranscodePref: (m) => onTranscodePref(m),
    onTranscodeResolution: (c, m) => onTranscodeResolution(/** @type {any} */ (c), m),
    onOriginalTile: (c) => (kinds.get(c.id) === 'stream' ? toBuiltIn(c.id) : undefined),
    onQuality: (c, m) => onQuality(/** @type {any} */ (c), m),
    onRailAdopted: (m) => { if (adoptWait && adoptWait.id === m.id) adoptWait.done(m.ok === true); },
    onExternal: (m) => {
      if (!deps.external) return undefined;
      return deps.external(/** @type {any} */ (session.clipFor(m)), viewer);
    },
    onOpenUrl: () => (deps.openUrl ? deps.openUrl() : undefined),
    onOther: (m) => (deps.onPageMessage ? deps.onPageMessage(m, viewer) : undefined),
  });
  session.onChange((e) => {
    if (e !== 'clips') return;
    // Tests read this log line.
    if (!disposed && session.clips.length >= 2) log(`tiles: ${session.clips.length}`);
    const shown = new Set(session.clips.map((c) => c.id));
    for (const id of [...files.keys()]) if (!shown.has(id)) closeFile(id);
    for (const id of [...natives.keys()]) if (!shown.has(id)) closeNative(id);
    for (const id of [...watchers.keys()]) if (!shown.has(id)) unwatch(id);
    for (const id of [...resolutions.keys()]) if (!shown.has(id)) resolutions.delete(id);
    for (const id of [...subsSent]) if (!shown.has(id)) subsSent.delete(id);
    for (const [id, st] of [...positions]) {
      if (shown.has(id)) continue;
      positions.delete(id);
      if (st.pos && st.pos !== st.saved) savePos(st.clip, st);
    }
    for (const c of session.clips) {
      watch(/** @type {any} */ (c));
      if (!session.ready) continue;
      shownVideos.add(videoKey(c));
      sendSubs(/** @type {any} */ (c)).catch((err) => log(`subtitles: ${errText(err)}`));
    }
  });
  watch(clip);
  const unregister = registry ? registry.add(session) : () => {};

  function onPageReady() {
    subsSent.clear();
    for (const c of session.clips) sendSubs(/** @type {any} */ (c)).catch((e) => log(`subtitles: ${errText(e)}`));
    if (deps.hiddenNotices) for (const id of deps.hiddenNotices() || []) if (isNotice(id)) postAny({ type: id });
    if (deps.ffmpegState) {
      const at = page;
      Promise.resolve(deps.ffmpegState()).then((st) => {
        if (st && !disposed && at === page) postAny({ type: 'ffmpegState', installed: !!st.installed, offer: !!st.offer, mb: st.mb });
      }, () => {});
    }
    sendRailPos().catch((e) => log(`folder: ${e && e.code || e}`));
    if (deps.onReady) {
      try { deps.onReady(viewer); } catch (e) { log(`ready: ${errText(e)}`); }
    }
    const fresh = session.clips.filter((c) => !shownVideos.has(videoKey(c)));
    for (const c of fresh) shownVideos.add(videoKey(c));
    if (fresh.length && deps.onOpened) {
      try { deps.onOpened(viewer); } catch (e) { log(`opened: ${errText(e)}`); }
    }
  }

  /** @param {any} m */
  function receive(m) {
    if (disposed || !m || typeof m !== 'object' || m.page !== page) return undefined;
    if (m.type === 'ready') {
      // A new document (VS Code can recreate one from the same HTML): its decoders and exports start over.
      origin = typeof m.origin === 'string' && ORIGIN.test(m.origin) ? m.origin : null;
      for (const id of [...natives.keys()]) closeNative(id);
      cancelExports();
      closeBenches();
    }
    if (m.type === 'log') { log(`webview: ${m.msg}`); return undefined; }
    const done = Promise.resolve(session.onMessage(m)).catch((e) => {
      log(`${m.type} failed: ${e && e.stack || e}`);
      // Never leak raw OS error messages (e.g. fs.stat ENOENT paths) into the webview toast.
      if (!disposed) toast('Video Preview action failed.');
    });
    if (m.type === 'ready') onPageReady();
    return done;
  }
  webview.onDidReceiveMessage((/** @type {any} */ m) => {
    if (link && m) { link.sendUp(m, () => { receive(m); }); return undefined; }
    return receive(m);
  });

  function dispose() {
    if (disposed) return;
    for (const c of session.clips) {
      const st = positions.get(c.id);
      if (st && st.pos && st.pos !== st.saved) savePos(/** @type {any} */ (c), st);
    }
    disposed = true;
    if (thumbJob) thumbJob.controller.abort();
    if (adoptWait) adoptWait.done(false);
    cancelExports();
    closeBenches();
    if (rail) { rail.dispose(); rail = null; }
    for (const id of [...watchers.keys()]) unwatch(id);
    for (const id of [...natives.keys()]) closeNative(id);
    for (const id of [...files.keys()]) closeFile(id);
    unregister();
    if (link) link.dispose();
    session.dispose();
    if (viewer.onDispose) viewer.onDispose();
    log('session closed');
  }
  panel.onDidDispose(dispose);
  panel.onDidChangeViewState(() => {
    if (disposed) return;
    session.setActive(!!panel.active);
    if (rail) { if (!panel.visible) rail.cancel(); else if (railOpen) rail.resume(); }
    if (!panel.visible) {
      if (thumbJob) thumbJob.controller.abort();
      cancelExports({ hidden: true });
    }
    for (const [id, kind] of kinds) {
      const d = natives.get(id);
      if ((kind === 'stream' || kind === 'native') && d && d.setHidden) d.setHidden(!panel.visible);
    }
    session.post({ type: 'setVisible', visible: !!panel.visible, active: !!panel.active });
  });
  session.setActive(!!panel.active);

  const viewer = {
    session, panel, addUri, receive, dispose, grabFrame, railHandoff, useFullRes,
    railDir: () => (rail ? rail.dir() : railBrowse),
    /** @param {any} m */
    post: (m) => session.post(m),
    /** @param {string} [then] */
    queryAb: (then) => postAny(then ? { type: 'abQuery', then } : { type: 'abQuery' }),
    /** @param {any} target @param {string} [clipId] */
    goto: (target, clipId) => session.goto(target, clipId),
    /** @param {string} clipId */
    reloadClip: (clipId) => reprepare(clipId, 'reload'),
    /** @param {string} clipId */
    decoderOf: (clipId) => natives.get(clipId) || null,
    /** @param {string} clipId */
    decoderKind: (clipId) => kinds.get(clipId) || null,
    /** @type {{ done: number, total: number } | null} */
    debugExported: null,
    debugClipExported: null,
    debugExportPaused: false,
    debugExportWaits: 0,
    debugState: () => ({
      tiles: session.clips.map((c) => {
        const decision = kinds.get(c.id) || 'builtin';
        const decoder = natives.get(c.id)?.debugState?.() || null;
        return {
          decision,
          storedPosition: positions.get(c.id)?.saved || null,
          stream: decision === 'stream' ? decoder : null,
          ...decoder,
        };
      }),
      exported: viewer.debugExported, clipExported: viewer.debugClipExported,
      exportPaused: viewer.debugExportPaused, exportWaits: viewer.debugExportWaits,
    }),
    busy: () => [...natives.values()].some((d) => typeof d.busy === 'function' && d.busy()),
    /** @param {string} why */
    async reloadAll(why) {
      if (disposed) return;
      builtIn.clear();
      // Sequential (no N parallel encoder probes) in one batch, so Compare tiles start together with balanced caps.
      await session.batch(async () => {
        for (const c of session.clips.slice()) {
          if (disposed || !isFileClip(c)) continue;
          await reprepare(c.id, why);
        }
      });
    },
    useOriginalVideo: () => session.clips.filter((c) => kinds.get(c.id) === 'stream').map((c) => toBuiltIn(c.id)).some(Boolean),
    lossyTiles: () => session.clips.filter((c) => { const d = natives.get(c.id); return !!d && typeof d.lossy === 'function' && d.lossy(); }),
    /** @type {(() => void) | null} */
    onDispose: null,
    framePort: deps.framePort,
    get webviewOrigin() { return origin; },
    benchChannels,
    get disposed() { return disposed; },
    show() {
      if (!disposed) session.render();
      const n = session.clips.length;
      log(`opened, ${clip.size} bytes${clip.transcode ? ', live transcode' : clip.native ? ', native ffmpeg' : ''}${n >= 2 ? `, ${n} tiles` : ''}`);
    },
  };
  return viewer;
}
// checkJs: end

module.exports = { createUnifiedViewer, prepareClip, sourceClip, isViewable, clipIdOf, nativeHeightFor, ENTRY_SCRIPT };
