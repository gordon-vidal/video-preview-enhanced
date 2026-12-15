'use strict';
(() => {
  /** @typedef {import('../../media/session/contracts').IPagePlatform} IPagePlatform */
  /** @typedef {import('../../media/session/contracts').PageEvent} PageEvent */
  /** @typedef {import('../../media/session/contracts').PageLaunch} PageLaunch */
  /** @typedef {import('../../media/session/contracts').PlatformCapabilities} PlatformCapabilities */
  /** @typedef {import('../../media/session/contracts').SavedPage} SavedPage */
  /** @typedef {import('../../media/session/contracts').SharedPlaybackPrefs} SharedPlaybackPrefs */
  /** @typedef {import('../../media/session/contracts').IPageFiles} IPageFiles */
  /** @typedef {import('../../media/session/contracts').IImageClipboard} IImageClipboard */
  /** @typedef {import('../../media/session/contracts').IFolderPort} IFolderPort */
  /** @typedef {import('../../media/session/FolderRailWire').FolderRailEvent} FolderRailEvent */

  /** @type {PlatformCapabilities} */
  const DESKTOP = { folderRail: true, nativeFfmpeg: true, liveTranscode: true, fullscreen: true, clipboard: true, maxVideos: 8, hostCommands: true, detailRuler: false };
  /** @returns {{ platformWireOf: typeof import('../../media/session/PlatformWire').platformWireOf,
   *   FolderRailWire: typeof import('../../media/session/FolderRailWire').FolderRailWire }} */
  const session = () => (typeof module !== 'undefined' && module.exports
    ? require('../../media/dist/session-core') : /** @type {any} */ (globalThis).VpeSession);

  /**
   * `send`: where file and clipboard requests go as the VS Code wire writes them (the mock-up's host toasts them).
   * @param {{ saved?: SavedPage, launch?: Partial<PageLaunch>, capabilities?: Partial<PlatformCapabilities>,
   *   send?: (message: any) => void, clipboard?: IImageClipboard | null }} [o]
   */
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
    const request = (/** @type {any} */ message) => {
      if (disposed) return;
      log.push(message);
      if (o.send) o.send(message);
    };
    /** @type {IPageFiles} */
    const files = {
      saveFrame: (frame, png) => request({ type: 'saveFrame', frame, data: png }),
      saveShownFrame: (clipId) => request(clipId === undefined ? { type: 'saveFrame' } : { type: 'saveFrame', clipId }),
      copyShownFrame: () => request({ type: 'copyFrame' }),
      copyText: (text) => request({ type: 'copyText', text }),
      copyLink: (link) => request(link ? { type: 'copyLink', frame: link.frame, t: link.t } : { type: 'copyLink' }),
      requestRange: (kind, range, ranges) => request(ranges ? { type: kind, range, ranges } : { type: kind, range }),
      answerFrame: (answer) => request({ type: 'exportFrame', ...answer }),
    };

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
      /** @param {SavedPage} fields */
      merge(fields) { if (!disposed) saved = { ...saved, ...fields }; },
      pending: false,
    };

    /** @type {Set<(e: FolderRailEvent) => void>} */
    const railListeners = new Set();
    /** @type {IFolderPort | null} */
    const folder = capabilities.folderRail
      ? {
        requests: new (session().FolderRailWire)((m) => request(m)),
        clipReady: (/** @type {any} */ meta) => record({ type: 'clipReady', ...(meta ? { meta: { ...meta } } : {}) }),
        subscribe(listener) {
          if (disposed) return () => {};
          railListeners.add(listener);
          return () => { railListeners.delete(listener); };
        },
      }
      : null;

    const platform = {
      capabilities,
      launch: Object.freeze({ link: null, folder: null, ...(o.launch || {}) }),
      state,
      files,
      clipboard: capabilities.clipboard ? o.clipboard ?? null : null,
      wheelPolicy: /** @type {const} */ ('editor'),
      folder,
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
      /**
       * A host message, decoded as the VS Code platform decodes it (the mock-up's host sends some); handoffs wait for
       * no clip here, so they are dropped.
       * @param {unknown} message
       */
      receive(message) {
        if (disposed) return false;
        const result = session().platformWireOf(message);
        if (!result.owned) return false;
        const wire = result.wire;
        if (wire && wire.type === 'rail') for (const l of [...railListeners]) l(wire.event);
        else if (wire && wire.type === 'event') {
          if (wire.event.type === 'sharedPrefs') {
            known = { ...known, ...wire.event.prefs };
            saved = { ...saved, ...wire.event.prefs };
          }
          platform.fire(wire.event);
        }
        return true;
      },
      dispose() { disposed = true; listeners.clear(); railListeners.clear(); },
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
