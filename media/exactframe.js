// @ts-check
'use strict';
(function (root) {
  const MATRIX = { bt709: 709, bt601: 601, bt2020: 2020, smpte240m: 709 };
  const SLOW_MS = 250;
  const GIVE_UP_MS = 25000; // must exceed the host's own 20 s limit

  function available(player, cfg) {
    return !!(player && (player.remoteStream || player.nativeLossy) && !cfg.url && !cfg.sequence);
  }

  function shownTime(player) {
    const sourceTime = player.remoteStream ? null : player.shownMarkTime?.();
    return sourceTime ?? player.currentTime();
  }

  function failureText(player, error) {
    const pixels = player?.remoteStream ? 'live-transcode pixels' : 'reduced-resolution pixels';
    return `Exact frame unavailable (${error}); showing ${pixels}`;
  }

  /**
   * @param {{
   *   page: number, post: (m: any) => void, toast?: (t: string, ms?: number) => void, log?: (m: string) => void,
   *   onFail?: (key: string, error: string) => void, decode?: (png: Uint8Array) => Promise<any>, setTimeout?: Function, clearTimeout?: Function,
   *   nextId?: () => number,
   * }} o
   * `nextId`: the page's request ids. A requester made again for a clip that left and came back must not reuse an id
   * an old reply can still carry.
   */
  function create(o) {
    const toast = o.toast || (() => {});
    const log = o.log || (() => {});
    const onFail = o.onFail || (() => {});
    const fail = (key, error) => { failedKey = key; log(`exact frame: ${error}`); onFail(key, error); finish({ error }); };
    const st = o.setTimeout || setTimeout;
    const ct = o.clearTimeout || clearTimeout;
    const decode = o.decode || ((png) => createImageBitmap(new Blob([png], { type: 'image/png' })));
    let reqId = 0;
    /** @type {null | {id: number, key: string, resolve: (r: any) => void, timer: any, slow: any}} */
    let pending = null;
    /** @type {null | {key: string, img: any, w: number, h: number, png: Uint8Array, ctx?: any}} */
    let cache = null;
    let failedKey = null;

    const finish = (r) => {
      const p = pending;
      if (!p) return;
      pending = null;
      ct(p.timer);
      ct(p.slow);
      p.resolve(r);
    };
    function drop() {
      if (cache && cache.img && cache.img.close) { try { cache.img.close(); } catch {} }
      cache = null;
    }

    /** Resolves the cached entry, {error}, or null when superseded or invalidated. */
    function grab(key, t, { notify = true } = {}) {
      if (cache && cache.key === key) return Promise.resolve(cache);
      if (pending && pending.key === key) return new Promise((resolve) => { const prev = pending.resolve; pending.resolve = (r) => { prev(r); resolve(r); }; });
      finish(null);
      const id = o.nextId ? o.nextId() : ++reqId;
      return new Promise((resolve) => {
        const timer = st(() => { if (pending && pending.id === id) fail(key, 'no answer from the extension host'); }, GIVE_UP_MS);
        const slow = notify ? st(() => toast('Fetching exact frame…', 2000), SLOW_MS) : null;
        pending = { id, key, resolve, timer, slow };
        o.post({ type: 'grabExactFrame', page: o.page, reqId: id, t });
      });
    }

    /** The host's reply ('exactFrame' message). Replies of another page or an older request are dropped. */
    async function onReply(m) {
      if (!m || m.page !== o.page || !pending || m.reqId !== pending.id) return;
      const p = pending;
      if (!m.png) { fail(p.key, String(m.error || 'failed')); return; }
      let img = null;
      try { img = await decode(m.png); } catch (e) { log(`exact frame: PNG decode failed: ${e && e.message || e}`); }
      if (pending !== p) { if (img && img.close) img.close(); return; }
      if (!img) { fail(p.key, 'the picture could not be decoded'); return; }
      drop();
      // The PNG is RGB: carry the source's matrix for the scopes.
      cache = { key: p.key, img, w: m.w || img.width, h: m.h || img.height, png: m.png, matrix: MATRIX[m.matrix] || 0 };
      finish(cache);
    }

    const peek = (key) => (cache && cache.key === key ? cache : null);

    function invalidate() {
      finish(null);
      drop();
      failedKey = null;
    }

    function ctxOf(entry) {
      if (!entry.ctx) {
        const c = document.createElement('canvas');
        c.width = entry.w;
        c.height = entry.h;
        entry.ctx = c.getContext('2d', { willReadFrequently: true });
        entry.ctx.drawImage(entry.img, 0, 0);
      }
      return entry.ctx;
    }

    return { grab, onReply, peek, invalidate, ctxOf, failed: (key) => failedKey === key, inflight: (key) => !!pending && pending.key === key };
  }

  const api = { create, available, shownTime, failureText, SLOW_MS, GIVE_UP_MS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VpeExact = api;
}(typeof self !== 'undefined' ? self : this));
