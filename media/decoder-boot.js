// @ts-check
'use strict';

(() => {
  // checkJs: start
  const page = /** @type {any} */ (globalThis);
  function mark(k) {
    const marks = page.vpeMarks || (page.vpeMarks = {});
    if (!(k in marks)) marks[k] = Math.round(performance.timeOrigin + performance.now());
  }
  const startupTimeline = () => {
    const o = performance.timeOrigin;
    const at = (x) => (x > 0 ? Math.round(o + x) : undefined);
    const nav = /** @type {any} */ (performance.getEntriesByType('navigation')[0]) || {};
    const res = /** @type {any[]} */ (performance.getEntriesByType('resource'));
    const scripts = res.filter((r) => /\.js(\?|$)/.test(r.name) && !/libav/.test(r.name));
    const lib = res.filter((r) => /libav|decoder-worker/.test(r.name)).map((r) => ({ f: r.name.replace(/^.*\//, ''), start: at(r.startTime), end: at(r.responseEnd), kb: Math.round((r.transferSize || r.encodedBodySize || 0) / 1024) }));
    return {
      origin: Math.round(o), domInteractive: at(nav.domInteractive), domLoaded: at(nav.domContentLoadedEventEnd),
      scriptsEnd: scripts.length ? at(Math.max(...scripts.map((r) => r.responseEnd))) : undefined,
      ...(page.vpeMarks || {}), lib,
    };
  };
  /**
   * The area the first tile's picture is drawn in, zoom included, in device px; null when unknown or at 100 %.
   * Measured on the canvas' slot: a decoder opens before its canvas is on the stage (ui/src/features/Stage.svelte).
   */
  function pictureArea() {
    const slot = typeof document !== 'undefined'
      ? /** @type {HTMLElement | null} */ (document.querySelector('#vpe-svelte [data-stage] [data-canvas-slot]')) : null;
    // PICTURE.actual in ui/src/lib/stageLayout.ts: a 100 % picture is drawn at the source's own size, not the slot's.
    if (!slot || slot.classList.contains('[&>canvas]:object-none')) return null;
    const r = slot.getBoundingClientRect();
    const dpr = globalThis.devicePixelRatio || 1;
    const w = Math.min(32768, Math.round(r.width * dpr));
    const h = Math.min(32768, Math.round(r.height * dpr));
    return w >= 16 && h >= 16 ? { w, h } : null;
  }

  /** The host's numbers (cfg.mem) over the 32 GB values, else sized from the browser's deviceMemory (media/engine/mem-budget.ts). */
  function memFor(cfg) {
    const MB = (page.VpeEngine || commonJs?.require?.('./dist/engine-core.js')).memBudget;
    if (cfg.mem) return { ...MB.budgets(null), ...cfg.mem };
    return MB.fromDeviceMemory(page.navigator?.deviceMemory);
  }

  function create({ log, debug }) {
    // Workers made from blob URLs can't reach the webview's resource origin: libav.js goes in as blob URLs too.
    function bootDecoder(cfg, mem) {
      // self.vpeEarly: responses the page's head already started fetching (src/extension.js html()).
      const early = page.vpeEarly;
      delete page.vpeEarly;
      const controller = early ? early.controller : new AbortController();
      const { signal } = controller;
      const urls = new Set();
      let worker;
      const drop = () => {
        controller.abort();
        if (worker) { worker.terminate(); worker = null; }
        for (const url of urls) URL.revokeObjectURL(url);
        urls.clear();
      };
      const get = async (url) => {
        const response = early && await early.responses[url];
        signal.throwIfAborted();
        const r = response || await fetch(url, { signal });
        if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
        return r;
      };
      const blobUrl = (data, type) => {
        // A body read can finish just before another decoder takes over.
        signal.throwIfAborted();
        const url = URL.createObjectURL(new Blob([data], { type }));
        urls.add(url);
        return url;
      };
      const asset = async (url, type) => {
        const res = await get(url);
        return blobUrl(await res.arrayBuffer(), type);
      };
      const wasmAsset = async (url) => {
        const buf = await (await get(url)).arrayBuffer();
        const out = { url: blobUrl(buf, 'application/wasm'), module: null };
        try { if (buf.byteLength) out.module = await WebAssembly.compile(buf); } catch (e) { log(`WebAssembly compile in the page failed: ${e && e.message || e}`); }
        signal.throwIfAborted();
        return out;
      };
      const stem = cfg.loader.replace(/\.js$/, '');
      const startWorker = async () => {
        const res = await get(cfg.workerUrl);
        const src = await res.text();
        const url = blobUrl(src, 'text/javascript');
        if (cfg.debug || debug) log(`memory budgets: ${mem.gb ? `${mem.gb} GB` : 'default'}: frames ${Math.round(mem.frames / 1e6)} MB, pool ${Math.round(mem.pool / 1e6)} MB, ${mem.workers} extra workers at most, blocks ${Math.round(mem.blocks / 1e6)} MB`);
        const poolOpts = { budget: mem.pool, batchBytes: mem.batch, maxWorkers: mem.workers, ...(cfg.pool || {}), multiRead: true };
        // @ts-ignore DecoderPool is supplied by pool.js as a classic-script global.
        worker = !cfg.singleWorker && typeof DecoderPool === 'function' ? new DecoderPool(url, poolOpts) : new Worker(url);
        const d = { url, worker, chars: src.length, queue: [], error: null, libav: null, preloaded: false };
        worker.onmessage = (e) => d.queue.push(e.data);
        worker.onerror = (e) => { d.error = e; };
        return d;
      };
      const promise = Promise.all([
        startWorker(),
        asset(cfg.loader, 'text/javascript'),
        asset(`${stem}.wasm.js`, 'text/javascript'),
        wasmAsset(`${stem}.wasm.wasm`),
      ]).then(([d, loader, toImport, { url: wasmurl, module: wasmModule }]) => {
        signal.throwIfAborted();
        d.libav = { loader, toImport, wasmurl, variant: cfg.variant };
        const strict = cfg.largeGrid ? { strictFreeBytes: true } : {};
        try {
          d.worker.postMessage({ type: 'init', ...d.libav, ...(wasmModule ? { wasmModule } : {}), freeBytes: mem.freeBufs, ...strict });
          if (wasmModule) d.libav.wasmModule = wasmModule;
        } catch (e) {
          log(`shared WebAssembly module not sent: ${e && e.message || e}`);
          d.worker.postMessage({ type: 'init', ...d.libav, freeBytes: mem.freeBufs, ...strict });
        }
        return d;
      }).catch((err) => { drop(); throw err; });
      return { promise, drop };
    }
    let preloaded = null;
    function preload(cfg) {
      if (preloaded || !cfg || !cfg.workerUrl) return;
      preloaded = bootDecoder(cfg, memFor(cfg));
      preloaded.promise.then((d) => { d.preloaded = true; }, () => {});
    }
    function takePreload() { const p = preloaded; preloaded = null; return p; }
    function dropPreload() {
      const p = takePreload();
      if (p) p.drop();
      if (page.vpeEarly) {
        page.vpeEarly.controller.abort();
        delete page.vpeEarly;
      }
    }
    return { bootDecoder, preload, takePreload, dropPreload };
  }

  const api = { create, pictureArea, memFor, startupTimeline, mark };
  const commonJs = /** @type {{ exports?: typeof api; require?: (id: string) => any } | undefined} */ (
    // @ts-ignore The webview has no CommonJS globals.
    typeof module === 'undefined' ? undefined : module
  );
  if (commonJs) commonJs.exports = api;
  else /** @type {typeof globalThis & { VpeDecoderBoot?: typeof api }} */ (globalThis).VpeDecoderBoot = api;
  // checkJs: end
})();
