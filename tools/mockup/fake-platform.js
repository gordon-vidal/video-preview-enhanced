'use strict';
(() => {
  /** @typedef {import('../../media/session/contracts').IPagePlatform} IPagePlatform */
  /** @typedef {import('../../media/session/contracts').PageEvent} PageEvent */
  /** @typedef {import('../../media/session/contracts').PageLaunch} PageLaunch */
  /** @typedef {import('../../media/session/contracts').PlatformCapabilities} PlatformCapabilities */
  /** @typedef {import('../../media/session/contracts').SavedPage} SavedPage */
  /** @typedef {import('../../media/session/contracts').SharedPlaybackPrefs} SharedPlaybackPrefs */

  /** @type {PlatformCapabilities} */
  const DESKTOP = { folderRail: true, nativeFfmpeg: true, liveTranscode: true, fullscreen: true, clipboard: true, maxVideos: 8 };

  /** @param {{ saved?: SavedPage, launch?: Partial<PageLaunch>, capabilities?: Partial<PlatformCapabilities> }} [o] */
  function createFakePlatform(o = {}) {
    const capabilities = Object.freeze({ ...DESKTOP, ...(o.capabilities || {}) });
    /** @type {Set<(e: PageEvent) => void>} */
    const listeners = new Set();
    /** @type {any[]} */
    const log = [];
    /** @type {SavedPage} */
    let saved = { ...(o.saved || {}) };
    /** @type {SharedPlaybackPrefs} */
    let known = {};
    let disposed = false;
    const record = (/** @type {any} */ entry) => { if (!disposed) log.push(entry); };

    const state = {
      load: () => ({ ...saved }),
      /** @param {SavedPage} snapshot */
      saveSoon(snapshot) { if (!disposed) saved = { ...snapshot }; },
      /** @param {SavedPage} [snapshot] */
      saveNow(snapshot) {
        if (disposed || !snapshot || JSON.stringify(snapshot) === JSON.stringify(saved)) return false;
        saved = { ...snapshot };
        return true;
      },
      pending: false,
    };

    const platform = {
      capabilities,
      launch: Object.freeze({ link: null, folder: null, ...(o.launch || {}) }),
      state,
      folder: capabilities.folderRail
        ? { clipReady: (/** @type {any} */ meta) => record({ type: 'clipReady', ...(meta ? { meta: { ...meta } } : {}) }) }
        : null,
      ready: () => record({ type: 'ready' }),
      /** @param {SharedPlaybackPrefs} prefs */
      publishPrefs(prefs) {
        const next = { ...known, ...prefs };
        if (disposed || JSON.stringify(next) === JSON.stringify(known)) return false;
        known = next;
        record({ type: 'prefs', prefs: { ...next } });
        return true;
      },
      /** @param {SharedPlaybackPrefs} prefs */
      seedPrefs(prefs) { known = { ...known, ...prefs }; },
      /** @param {() => any} read @param {boolean} fast */
      reportTileSize(read, fast) {
        const tile = disposed ? null : read();
        if (tile) record({ type: 'tileSize', tile, fast });
      },
      /** @param {(e: PageEvent) => void} listener */
      subscribe(listener) {
        if (disposed) return () => {};
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      /** @param {unknown} _message */
      receive: (_message) => false,
      dispose() { disposed = true; listeners.clear(); },
      log,
      /** @param {PageEvent} event */
      fire(event) { if (!disposed) for (const l of [...listeners]) l(event); },
      saved: () => ({ ...saved }),
    };
    return /** @satisfies {IPagePlatform} */ (platform);
  }

  const api = { createFakePlatform };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else /** @type {any} */ (globalThis).VpeFakePlatform = api;
})();
