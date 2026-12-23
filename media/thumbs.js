// @ts-check
'use strict';

const { previewScheduler: ThumbPlan, FALLBACK_FPS: THUMB_FPS } = /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis))
  .VpePlayback;
const HOT = 32;
const JPEG_QUALITY = 0.75;

/**
 * @typedef {{ t: number, kind: 'key' | 'frame', end: number, jpeg: Blob | null, bmp: ImageBitmap | null,
 *   w: number, h: number, rot: number, used: number, warming?: Promise<void> | null, gone?: boolean,
 *   refined?: boolean }} Entry
 *   t: absolute seconds; a key entry answers every time in [t, end]; captures arrive already turned (rot).
 */

function closeBitmaps(m) {
  if (!m) return;
  if (m.bmp) m.bmp.close();
  for (const x of m.more || []) if (x && x.bmp) x.bmp.close();
}

/* exported ThumbService */
// eslint-disable-next-line no-unused-vars
class ThumbService {
  static BOX = { w: 320, h: 240 };

  /**
   * @param {object} o
   * @param {string} o.workerSrcUrl
   * @param {{loader: string, toImport: string, wasmurl: string, variant: string}} o.libav blob URLs
   * @param {number} o.size
   * @param {number} o.duration seconds
   * @param {number} o.startT absolute seconds
   * @param {number} [o.fps]
   * @param {number} [o.rotation] clockwise degrees
   * @param {(pos: number, len: number) => void} o.onRead
   * @param {() => void} [o.onIdle]
   * @param {() => boolean} [o.busy]
   * @param {boolean} [o.remote]
   * @param {number} [o.idleMs] ms
   * @param {number} [o.radius]
   * @param {(msg: string) => void} [o.log]
   * @param {number} [o.cap] bytes
   * @param {(t: number, w: number, h: number, signal: AbortSignal, mode?: 'key' | 'near' | 'exact' | 'run' | 'sweep',
   *   opts?: {pass?: boolean, to?: number, step?: number}) => Promise<any>} [o.request]
   *   resolves {kt, w, h, data, fmt, next?} or null; data is a JPEG when fmt is 'jpeg', else RGBA
   * @param {() => boolean} [o.playing]
   * @param {number} [o.frameMs] ms
   * @param {number} [o.restMs]
   * @param {{delayMs?: number}} [o.pass]
   * @param {() => boolean} [o.hidden]
   * @param {() => boolean} [o.passOn]
   * @param {object | null} [o.hw]
   * @param {() => boolean} [o.hwOn]
   * @param {import('./playback/clock').Clock} [o.clock]
   */
  constructor(o) {
    this.o = o;
    this.clock = o.clock || /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis))
      .VpePlayback.clock.createSystemClock(/** @type {any} */ (globalThis));
    this.rot = [90, 180, 270].includes(o.rotation || 0) ? o.rotation || 0 : 0;
    this.grid = ThumbPlan.createGrid(o);
    this.X = this.grid.X;
    this.n = this.grid.n;
    this.box = this.rot === 90 || this.rot === 270 ? { w: ThumbService.BOX.h, h: ThumbService.BOX.w } : { ...ThumbService.BOX };
    this.cap = o.cap > 0 ? o.cap : 30e6;
    /** @type {Entry[]} sorted by t */
    this.list = [];
    this.bytes = 0;
    /** @type {Map<number, Entry | null>} null: asked, none found */
    this.asked = new Map();
    this.epoch = 0;
    this.worker = null;
    this.state = 'off'; // off | starting | ready | failed
    this.id = 0;
    this.inflight = null;
    this.want = null;
    this.wantT = 0; // absolute seconds
    this.cb = null;
    this.debounce = ThumbPlan.createTimer(this.clock);
    this.idleTimer = ThumbPlan.createTimer(this.clock);
    this.restTimer = ThumbPlan.createTimer(this.clock);
    this.passTimer = ThumbPlan.createTimer(this.clock);
    this.stats = { requests: 0, decoded: 0, ms: [], captured: 0, captureMs: [], refines: 0, refineMs: [], skipped: 0 };
    /** @type {{t: number, kind: string, refined: boolean} | null} */
    this.shown = null;
    this.kx = ThumbPlan.createKeyIndex(o.startT);
    this.keys = this.kx.list;
    this.frameMs = o.frameMs > 0 ? o.frameMs : 2;
    this.restSlot = -1;
    this.restSince = 0;
    /** @type {Set<number>} */
    this.refined = new Set();
    /** @type {Set<number>} */
    this.skipped = new Set();
    this.ps = null;
    /** @type {Set<number>} */
    this.owned = new Set();
    this.hwFailed = '';
    this.hwReady = false;
  }

  /** @param {number} d @param {number} [fps] */
  static interval(d, fps) { return ThumbPlan.interval(d, fps); }

  now() { return this.clock.now(); }

  stats0() {
    let hot = 0;
    let jpegs = 0;
    let frames = 0;
    for (const e of this.list) { if (e.bmp) hot++; if (e.jpeg) jpegs++; if (e.kind === 'frame') frames++; }
    let slots = 0;
    for (const e of this.asked.values()) if (e && !e.gone) slots++;
    const spread = (a) => {
      const s = a.slice().sort((x, y) => x - y);
      return s.length ? { median: s[s.length >> 1], max: s[s.length - 1], n: s.length } : null;
    };
    return {
      requests: this.stats.requests, decoded: this.stats.decoded, cached: this.list.length, slots, bytes: this.bytes,
      cap: this.cap, hot, jpegs, frames, captured: this.stats.captured, X: this.X, n: this.n,
      captureMs: spread(this.stats.captureMs),
      refines: this.stats.refines, refineMs: spread(this.stats.refineMs), skipped: this.stats.skipped,
      keys: this.keys.length, frameMs: Math.round(this.frameMs * 100) / 100,
      shown: this.shown && { t: this.shown.t - this.o.startT, kind: this.shown.kind, refined: this.shown.refined },
      bar: this.answered(), pass: this.passStats(),
      previewDecoder: !this.o.hw ? 'none' : this.hwFailed ? `failed: ${this.hwFailed}` : this.hwReady ? 'ready' : 'not started',
      state: this.state, worker: !!this.worker, hovering: this.want !== null,
      filled: this.want !== null && !this.inflight && !this.need(this.want) && this.nextNear() === null,
    };
  }

  log(m) { if (this.o.log) this.o.log(`thumbs: ${m}`); }

  /** @param {number} rel seconds from the start */
  slotOf(rel) { return this.grid.slotOf(rel); }

  /** @param {number} slot */
  target(slot) { return this.grid.target(slot); }

  index(time) {
    let lo = 0;
    let hi = this.list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.list[mid].t < time) lo = mid + 1; else hi = mid; }
    return lo;
  }

  inSlot(slot, time) {
    const a = this.o.startT + slot * this.X;
    const b = a + this.X;
    let best = null;
    for (let i = this.index(a); i < this.list.length && this.list[i].t < b; i++) {
      if (!best || Math.abs(this.list[i].t - time) < Math.abs(best.t - time)) best = this.list[i];
    }
    return best;
  }

  /** @param {number} t @param {number | null} [next] */
  addKey(t, next) { this.kx.add(t, next); }

  /** @param {number} time */
  gop(time) { return this.kx.gop(time); }

  /** @param {number} time */
  nearerKey(time) { return this.kx.nearer(time); }

  keyFor(slot) {
    const a = this.asked.get(slot);
    if (a && !a.gone) return a;
    const T = this.target(slot);
    const k = this.nearerKey(T);
    if (k !== null) return this.keyAt(k);
    for (let i = this.index(T + 1e-9) - 1; i >= 0; i--) {
      const e = this.list[i];
      if (e.kind === 'key') return e.end >= T ? e : null;
    }
    return null;
  }

  best(slot, time) {
    const own = this.inSlot(slot, time) || this.keyFor(slot);
    const i = this.index(time);
    let e = own;
    for (const c of [this.list[i - 1], this.list[i]]) if (c && (!e || Math.abs(c.t - time) < Math.abs(e.t - time))) e = c;
    return e ? { e, exact: !!own } : null;
  }

  need(slot) {
    if (this.asked.get(slot) === null) return false;
    return !this.inSlot(slot, this.target(slot)) && !this.keyFor(slot);
  }

  hover(rel, cb, scrub = false) {
    if (this.disposed) return;
    const slot = this.slotOf(rel);
    this.scrub = scrub;
    this.cb = cb;
    this.want = slot;
    this.wantT = this.o.startT + Math.max(0, rel);
    this.lastHover = this.now();
    if (slot !== this.restSlot || scrub) this.moved(slot);
    const b = this.best(slot, this.wantT);
    if (b) this.give(b.e, b.exact);
    this.warmAround(slot);
    const work = !(b && b.exact && this.nextNear() === null);
    if (this.inflight && this.inflight.pass && (work || scrub)) this.cancel(this.inflight);
    if (!work) return;
    this.start();
    if (this.inflight) { this.kick(); return; }
    if (!this.debounce.active) this.debounce.set(() => this.kick(), ThumbPlan.HOVER_DEBOUNCE_MS);
  }

  moved(slot) {
    this.restSlot = slot;
    this.restSince = this.now();
    this.restTimer.clear();
    const req = this.inflight;
    if (req && req.refine && req.slot !== slot) this.cancel(req);
    if (this.scrub || !this.canRefine()) return;
    this.restTimer.set(() => {
      if (this.want !== slot || this.refineCost(slot) === null) return;
      if (this.inflight && this.inflight.pass) { this.cancel(this.inflight); return; } // its reply kicks the refine
      if (this.state === 'off') this.start(); else this.kick();
    }, this.o.restMs ?? ThumbPlan.REST_MS);
  }

  canRefine() { return !this.disposed && (!!this.o.request || !this.o.remote); }

  refineCost(slot) {
    if (!this.canRefine() || this.scrub || this.want !== slot || this.refined.has(slot)) return null;
    if (!ThumbPlan.rested(this.restSince, this.now(), this.o.restMs ?? ThumbPlan.REST_MS)) return null;
    if (this.o.busy && this.o.busy()) return null;
    const T = this.target(slot);
    const b = this.best(slot, T);
    if (!b || !b.exact || Math.abs(b.e.t - T) <= this.X) return null;
    const r = ThumbPlan.refineEstimate({ target: T, keyBefore: this.keyBefore(T), fps: this.grid.fps, fixedMs: this.medianMs(),
      frameMs: this.frameMs, playing: !!(this.o.playing && this.o.playing()) });
    if (!r.fits) {
      if (!this.skipped.has(slot)) { this.skipped.add(slot); this.stats.skipped++; }
      return null;
    }
    return r.cost;
  }

  medianMs() {
    const s = this.stats.ms.slice().sort((a, b) => a - b);
    return s.length ? s[s.length >> 1] : 0;
  }

  give(e, exact) {
    const cb = this.cb;
    if (!cb) return;
    e.used = this.now();
    if (e.bmp) { this.shown = { t: e.t, kind: e.kind, refined: !!e.refined }; cb({ bmp: e.bmp, w: e.w, h: e.h, rot: e.rot, t: e.t, exact }); return; }
    this.warm(e).then(() => {
      if (this.cb !== cb || !e.bmp) return;
      const b = this.want === null ? null : this.best(this.want, this.wantT);
      if (b && b.e === e) this.give(e, b.exact);
    });
  }

  warm(e) {
    if (e.bmp || !e.jpeg) return Promise.resolve();
    if (!e.warming) {
      e.warming = createImageBitmap(e.jpeg).then((bmp) => {
        e.warming = null;
        if (e.gone || e.bmp) { bmp.close(); return; }
        e.bmp = bmp;
        this.bytes += e.w * e.h * 4;
        this.trim();
      }, (err) => { e.warming = null; this.log(`jpeg decode failed: ${err}`); });
    }
    return e.warming;
  }

  warmAround(slot) {
    for (let d = 1; d <= 2; d++) {
      for (const s of [slot - d, slot + d]) {
        if (s < 0 || s >= this.n) continue;
        const e = this.inSlot(s, this.target(s)) || this.keyFor(s);
        if (e && !e.bmp) { e.used = this.now(); this.warm(e); }
      }
    }
  }

  leave(immediate = false) {
    this.want = null;
    this.cb = null;
    this.debounce.clear();
    this.restTimer.clear();
    this.restSlot = -1;
    const req = this.inflight;
    if (immediate || (this.o.request && req && !req.pass)) { this.stop(); return; }
    if (req && !req.pass && this.worker) this.cancel(req);
    if (!this.inflight) this.kick();
  }

  cancel(req) {
    if (req.cancelSent) return;
    req.cancelSent = true;
    if (req.abort) req.abort.abort();
    else if (this.worker) this.worker.postMessage({ type: 'cancel', below: req.id + 1 });
  }

  wants(t) {
    if (this.disposed) return false;
    const rel = t - this.o.startT;
    if (!(rel >= 0 && rel <= this.o.duration)) return false;
    return !this.inSlot(this.slotOf(rel), t);
  }

  /**
   * media/engine/thumb-feed.ts hands over ownership of bmp, scaled to fit ThumbService.BOX.
   * @param {number} t @param {ImageBitmap} bmp @param {number} [rot]
   * @param {number} [ms]
   */
  offer(t, bmp, rot = 0, ms) {
    if (!this.wants(t) || !(bmp.width > 0 && bmp.height > 0)) { bmp.close(); return false; }
    /** @type {Entry} */
    const e = { t, kind: 'frame', end: t, jpeg: null, bmp, w: bmp.width, h: bmp.height, rot, used: 0 };
    this.insert(e);
    this.stats.captured++;
    if (Number.isFinite(ms)) {
      if (this.stats.captureMs.length === 200) this.stats.captureMs.shift();
      this.stats.captureMs.push(/** @type {number} */ (ms));
    }
    this.encode(e);
    this.toHover(e);
    return true;
  }

  toHover(e) {
    if (this.want === null || !this.cb) return;
    const b = this.best(this.want, this.wantT);
    if (b && b.e === e) this.give(e, b.exact);
  }

  insert(e) {
    const i = this.index(e.t);
    const old = this.list[i];
    if (old && old.t === e.t) { this.drop(old, i); }
    this.list.splice(this.index(e.t), 0, e);
    const rel = e.t - this.o.startT;
    if (rel >= 0 && rel < this.n * this.X) this.owned.add(this.slotOf(rel));
    this.bytes += (e.bmp ? e.w * e.h * 4 : 0) + (e.jpeg ? e.jpeg.size : 0);
    this.trim();
  }

  async encode(e) {
    if (e.jpeg || !e.bmp) return;
    let blob = null;
    try { blob = await ThumbService.toJpeg(e.bmp); } catch (err) { this.log(`jpeg encode failed: ${err}`); }
    if (!blob || e.gone || e.jpeg) return;
    e.jpeg = blob;
    this.bytes += blob.size;
    this.trim();
  }

  /** @param {ImageBitmap} bmp @returns {Promise<Blob | null>} */
  static async toJpeg(bmp) {
    if (typeof OffscreenCanvas !== 'function') return null;
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bmp, 0, 0);
    return c.convertToBlob({ type: 'image/jpeg', quality: JPEG_QUALITY });
  }

  drop(e, i = this.list.indexOf(e)) {
    if (i >= 0) this.list.splice(i, 1);
    e.gone = true;
    this.bytes -= (e.bmp ? e.w * e.h * 4 : 0) + (e.jpeg ? e.jpeg.size : 0);
    if (e.bmp) e.bmp.close();
    e.bmp = null;
    if (e.kind === 'key' && this.worker) this.worker.postMessage({ type: 'forget', kt: e.t });
  }

  trim() {
    const byUse = this.list.slice().sort((a, b) => a.used - b.used);
    let hot = 0;
    for (const e of this.list) if (e.bmp) hot++;
    for (const e of byUse) {
      if (hot <= HOT && this.bytes <= this.cap) break;
      if (e.bmp && e.jpeg) { this.bytes -= e.w * e.h * 4; e.bmp.close(); e.bmp = null; hot--; }
    }
    for (const e of byUse) {
      if (this.bytes <= this.cap) break;
      this.drop(e);
    }
  }

  async start() {
    if (this.state !== 'off') return;
    this.state = 'starting';
    const epoch = this.epoch;
    this.t0 = this.now();
    if (this.o.request) { this.state = 'ready'; this.kick(); return; }
    try {
      const res = await fetch(this.o.workerSrcUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const source = await res.text();
      if (epoch !== this.epoch) return;
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      try { this.worker = new Worker(url); } finally { URL.revokeObjectURL(url); }
      this.worker.onmessage = (e) => { if (epoch === this.epoch) this.onMessage(e.data); else closeBitmaps(e.data); };
      this.worker.onerror = (e) => { if (epoch === this.epoch) this.fail(`worker error: ${e.message}`); };
      this.log(`starting worker (source fetched in ${Math.round(this.now() - this.t0)} ms)`);
      this.worker.postMessage({ type: 'init', ...this.o.libav });
    } catch (e) {
      if (epoch === this.epoch) this.fail(String(e && /** @type {any} */ (e).message || e));
    }
  }

  fail(why) {
    this.log(`off (${why})`);
    this.state = 'failed';
    this.stop();
  }

  stop() {
    this.epoch++;
    if (this.inflight && this.inflight.pass && this.inflight.mode !== 'sweep' && this.ps) this.ps.retry = this.inflight.slot;
    this.inflight?.abort?.abort();
    this.idleTimer.clear();
    this.debounce.clear();
    this.restTimer.clear();
    if (this.worker) this.worker.terminate();
    this.worker = null;
    this.inflight = null;
    if (this.state !== 'failed') this.state = 'off';
    if (this.o.onIdle) this.o.onIdle();
    if (this.ps && !this.ps.done && !this.disposed && !this.passTimer.active) this.passLater(ThumbPlan.PASS_RETRY_MS);
  }

  dispose() {
    this.disposed = true;
    this.passTimer.clear();
    if (this.ps) this.ps.done = this.ps.done || 'closed';
    this.state = 'failed';
    this.leave(true);
    for (const e of this.list.slice()) this.drop(e);
    this.asked.clear();
    this.bytes = 0;
  }

  post(msg, transfer) { if (this.worker) this.worker.postMessage(msg, transfer || []); }

  onMessage(m) {
    switch (m.type) {
      case 'ready': this.post({ type: 'open', size: this.o.size, ...(this.o.hw && !this.hwFailed ? { hw: this.o.hw } : {}) }); break;
      case 'read': this.o.onRead(m.pos, m.len); break;
      case 'opened':
        if (!m.ok) { this.fail(m.why); return; }
        this.state = 'ready';
        this.hwReady = !!m.hw;
        if (this.o.hw && !m.hw && !this.hwFailed) this.hwFailed = m.hwWhy || 'not available';
        this.log(`worker ready in ${Math.round(this.now() - this.t0)} ms (${m.codec}${this.o.hw ? `, preview decoder ${m.hw ? 'on the GPU' : `off: ${this.hwFailed}`}` : ''})`);
        this.kick();
        break;
      case 'thumb': this.onThumb(m); break;
      case 'log': this.log(m.msg); break;
      case 'error':
        this.log(`${m.where}: ${m.message}`);
        if (m.where !== 'thumb') { this.fail(m.message); return; }
        if (this.inflight && this.inflight.id === m.id) { this.asked.set(this.inflight.slot, null); this.inflight = null; }
        this.kick();
        break;
    }
  }

  kick() {
    if (this.state !== 'ready' || (!this.worker && !this.o.request)) return;
    this.idleTimer.clear();
    if (this.inflight) return;
    if (this.want === null) {
      if (this.passKick()) return;
      if (this.o.onIdle) this.o.onIdle();
      const left = ThumbPlan.idleLeft(this.lastHover, this.now(), this.o.idleMs ?? ThumbPlan.IDLE_MS);
      if (left <= 0) this.stop();
      else this.idleTimer.set(() => this.kick(), left);
      return;
    }
    const busy = !!(this.o.busy && this.o.busy());
    const want = this.want;
    const pick = ThumbPlan.pickHover(want, { need: (s) => this.need(s), refine: () => this.refineCost(want) !== null, busy,
      near: () => this.nextNear() });
    if (!pick) {
      if (!this.scrub && this.passKick()) return;
      if (this.o.onIdle) this.o.onIdle();
      const later = this.nextNear() !== null || (this.canRefine() && !this.scrub && !this.refined.has(this.want));
      if (busy && later) this.idleTimer.set(() => this.kick(), ThumbPlan.BUSY_RETRY_MS);
      return;
    }
    this.send(pick.slot, { prefetch: pick.prefetch, refine: pick.refine });
  }

  /**
   * @param {number} slot
   * @param {{prefetch?: boolean, refine?: boolean, pass?: boolean, run?: boolean, sweep?: {to: number, gpu?: boolean}}} kind
   */
  send(slot, kind) {
    const T = this.target(slot);
    // A keyframe whose time is known is asked for by its time (+0.5 ms: under any frame, over rounding).
    const k = kind.refine || kind.run || kind.sweep ? null : this.nearerKey(T);
    const mode = kind.sweep ? 'sweep' : kind.run ? 'run' : kind.refine ? 'exact' : k !== null ? 'key' : 'near';
    const t = kind.run ? this.o.startT + slot * this.X + 0.0005 : k !== null ? k + 0.0005 : T;
    const to = kind.sweep ? kind.sweep.to : undefined;
    this.inflight = { id: ++this.id, slot, prefetch: !!kind.prefetch, refine: !!kind.refine, pass: !!kind.pass, mode, at: t, to,
      gpu: !!(kind.sweep && kind.sweep.gpu), t: this.now() };
    this.stats.requests++;
    if (this.o.request) {
      this.inflight.abort = new AbortController();
      this.requestHost(this.inflight);
      return;
    }
    /** @type {{to?: number, step?: number, hw?: boolean}} */
    const sweep = kind.sweep ? { to, step: this.X } : {};
    if (kind.sweep && this.hwOn()) sweep.hw = true;
    this.worker.postMessage({ type: 'thumb', id: this.id, t, w: this.box.w, h: this.box.h, mode: kind.refine ? 'between' : mode, ...sweep });
  }

  passArm() {
    const p = this.o.pass;
    if (!p || this.ps || this.disposed || (this.o.remote && !this.o.request)) return;
    this.ps = {
      order: ThumbPlan.coarseToFine(this.n), at: 0, tried: new Set(), retry: /** @type {number | null} */ (null),
      ms: 0, requests: 0, runs: 0, done: '', t0: this.now(), pace: ThumbPlan.createPassPacer(this.clock),
      floorS: /** @type {number | null} */ (null), fullS: /** @type {number | null} */ (null),
      /** @type {any} */
      bw: null,
    };
    this.passLater(p.delayMs ?? ThumbPlan.PASS_DELAY_MS);
  }

  /** @param {number} ms */
  passLater(ms) { this.passTimer.set(() => this.passStep(), ms); }

  passWhy(sweep = false) {
    const o = this.o;
    return ThumbPlan.passWhy({ on: o.passOn, hidden: o.hidden, dragging: () => this.want !== null && !!this.scrub, busy: o.busy,
      // The preview decoder shares the GPU's video decoder with playback.
      hwPlaying: () => this.hwSweeps() && !!(o.playing && o.playing()) }, sweep);
  }

  hwSweeps() { return !!this.o.hw && !this.hwFailed && (!this.o.hwOn || this.o.hwOn()) && !this.o.request; }

  hwOn() { return this.hwReady && this.hwSweeps(); }

  passPause(why) { this.ps.pace.pause(why); }

  passDuty(sweep) {
    return ThumbPlan.passDuty({ sweep, hovering: this.want !== null, dragging: !!this.scrub,
      playing: !!(this.o.playing && this.o.playing()) });
  }

  passNotBefore() { return this.ps.pace.notBefore((sweep) => this.passDuty(sweep)); }

  passStep() {
    const ps = this.ps;
    if (!ps || ps.done || this.disposed) return;
    const req = this.inflight;
    if (req) {
      if (req.pass && this.passWhy(req.mode === 'sweep')) this.cancel(req);
      if (req.pass) this.passLater(ThumbPlan.PASS_WATCH_MS);
      return; // its reply kicks
    }
    if (this.state === 'ready') { this.kick(); return; }
    if (this.state === 'failed') { this.passDone('failed'); return; }
    if (this.state !== 'off') return;
    const why = this.passWhy();
    if (why) { this.passPause(why); this.passLater(ThumbPlan.PASS_RETRY_MS); return; }
    const sweep = this.passNext() === null;
    if (sweep && !this.fillNext()) { this.passDone('complete'); return; }
    const waits = sweep && this.passWhy(true);
    if (waits) { this.passPause(waits); this.passLater(ThumbPlan.PASS_RETRY_MS); return; }
    this.start();
  }

  passKick() {
    const ps = this.ps;
    if (!ps || ps.done || this.disposed) return false;
    const now = this.now();
    const why = this.passWhy();
    if (why) {
      this.passPause(why);
      this.passLater(ThumbPlan.PASS_RETRY_MS);
      return why === 'busy' && ps.pace.keepsWorker(this.o.idleMs ?? ThumbPlan.IDLE_MS);
    }
    const slot = this.passNext();
    const sweep = slot === null ? this.fillNext() : null;
    if (slot === null && !sweep) { this.passDone('complete'); return false; }
    const at = this.passNotBefore();
    if (at > now) { ps.pace.resume(); this.passLater(Math.min(at - now, ThumbPlan.PASS_RETRY_MS)); return true; }
    if (sweep) {
      const waits = this.passWhy(true);
      if (waits) {
        this.passPause(waits);
        this.passLater(ThumbPlan.PASS_RETRY_MS);
        return ps.pace.keepsWorker(this.o.idleMs ?? ThumbPlan.IDLE_MS);
      }
      ps.pace.resume();
      this.send(sweep.slot, { pass: true, sweep });
      this.passLater(ThumbPlan.PASS_WATCH_MS);
      return true;
    }
    // Resumed only when a request goes out: a GPU sweep held while playing keeps its pause's start across retries.
    ps.pace.resume();
    const run = this.runMode();
    const from = run ? this.runFrom(slot) : slot;
    ps.tried.add(from);
    ps.retry = null;
    if (run) ps.runs++;
    this.send(from, { pass: true, run });
    this.passLater(ThumbPlan.PASS_WATCH_MS);
    return true;
  }

  passNext() { return ThumbPlan.passNext(this.ps, (s) => this.need(s)); }

  runMode() { return !!this.o.request && ThumbPlan.runsPay(this.keys, this.X); }

  /** @param {number} slot */
  runFrom(slot) { return ThumbPlan.runFrom(slot, this.ps.tried, (s) => this.need(s)); }

  passAfter(req, m) {
    const ps = this.ps;
    if (!req.pass || !ps) return;
    const ms = ps.pace.record(req.t, m.cpu, req.mode === 'sweep');
    const cancelled = m.cancelled || req.cancelSent;
    if (req.mode === 'sweep') {
      ps.bw.ms += ms;
      if (Number.isFinite(m.cpu)) ps.bw.cpu += m.cpu;
      if (m.gpu) ps.bw.gpu = m.gpu;
      if (!cancelled) ps.bw.requests++;
    } else {
      ps.ms += ms;
      if (cancelled) { ps.tried.delete(req.slot); ps.retry = req.slot; } else ps.requests++;
    }
  }

  passDone(why) {
    const ps = this.ps;
    ps.done = why;
    this.passTimer.clear();
    const bw = ps.bw;
    const gpu = bw && bw.gpu ? ` on ${bw.gpu}` : '';
    const cpu = bw && bw.cpu ? `, ${Math.round(bw.cpu)} ms CPU` : '';
    const fill = bw ? `; fill ${bw.state}${gpu}: ${bw.requests} sweeps, ${bw.pictures} pictures, ${Math.round(bw.ms)} ms${cpu}, floor at ${ps.floorS} s, full at ${ps.fullS} s` : '';
    this.log(`pass ${why}: ${this.answered()} of ${this.n} places, ${ps.requests} asks (${ps.runs} runs), ${Math.round(ps.ms)} ms decoding in ${Math.round(this.now() - ps.t0)} ms${fill}`);
  }

  ownNeed(slot) { return !this.owned.has(slot); }

  /** @param {number} time */
  keyBefore(time) { return this.kx.before(time); }

  /**
   * @returns {{slot: number, t: number, to: number, gpu: boolean} | null}
   */
  fillNext() {
    const ps = this.ps;
    const now = this.now();
    if (!ps.bw) {
      ps.bw = { state: 'running', frameMs: this.frameMs, ms: 0, cpu: 0, requests: 0, pictures: 0, gpu: '',
        tried: new Set(), floor: this.grid.floorSlots() };
    }
    const bw = ps.bw;
    if (bw.state !== 'running') return null;
    const plan = ThumbPlan.fillPlan({ grid: this.grid, keys: this.kx, open: (s) => !bw.tried.has(s) && this.ownNeed(s),
      floor: bw.floor, order: ps.order, estFrameMs: this.frameMs, sweepFrameMs: bw.frameMs });
    if (plan && plan.phase === 'floor') return plan.sweep;
    if (ps.floorS === null) ps.floorS = Math.round((now - ps.t0) / 100) / 10;
    if (!plan) {
      bw.state = 'done:complete';
      ps.fullS = Math.round((now - ps.t0) / 100) / 10;
      return null;
    }
    return plan.sweep;
  }

  async onSweep(req, m) {
    const bw = this.ps && this.ps.bw;
    const ok = !m.cancelled && !req.cancelSent;
    if (m.hwFailed && !this.hwFailed) { this.hwFailed = String(m.hwFailed); this.log(`preview decoder off: ${this.hwFailed}`); }
    const pics = [];
    if (Number.isFinite(m.kt)) {
      pics.push({ kt: m.kt, data: m.data, bmp: m.bmp });
      for (const x of m.more || []) if (x && Number.isFinite(x.kt)) pics.push(x);
    }
    // Decided before adding: the reply's own pictures do not stand in for each other.
    const fill = ok ? pics.filter((x) => {
      const rel = x.kt - this.o.startT;
      return rel >= 0 && this.ownNeed(this.slotOf(rel));
    }) : [];
    for (const x of pics) if (x.bmp && !fill.includes(x)) x.bmp.close();
    for (let i = 0; i < fill.length; i++) {
      const x = fill[i];
      const p = await this.picture({ data: x.data, bmp: x.bmp, w: m.w, h: m.h, fmt: m.fmt });
      if (this.inflight !== req) {
        if (p) p.bmp.close();
        for (const y of fill.slice(i + 1)) if (y.bmp) y.bmp.close();
        return;
      }
      if (p) { this.toHover(this.add(x.kt, 'frame', p, m.w, m.h)); if (bw) bw.pictures++; }
    }
    if (bw && ok) {
      for (let s = req.slot; s < this.n && this.o.startT + s * this.X < req.to; s++) bw.tried.add(s);
      // The host does not count frames: from the keyframe before the first picture to the last.
      const last = pics.length ? pics[pics.length - 1].kt : req.at;
      const frames = m.frames > 0 ? m.frames : (last - this.keyBefore(req.at)) * (this.o.fps || THUMB_FPS);
      if (frames >= 10) bw.frameMs = Math.max(0.05, (this.now() - req.t) / frames);
    }
    this.passAfter(req, m);
    if (this.inflight === req) this.inflight = null;
    this.kick();
  }

  answered() {
    let n = 0;
    for (let s = 0; s < this.n; s++) if (!this.need(s)) n++;
    return n;
  }

  passStats() {
    const ps = this.ps;
    if (!ps) return null;
    const state = ps.done ? `done:${ps.done}` : ps.pace.paused ? `paused:${ps.pace.paused}` : ps.requests || this.inflight?.pass ? 'running' : 'waiting';
    const bw = ps.bw;
    const between = bw && { state: bw.state, requests: bw.requests, pictures: bw.pictures, ms: Math.round(bw.ms),
      cpu: Math.round(bw.cpu), gpu: bw.gpu, frameMs: Math.round(bw.frameMs * 100) / 100 };
    return { state, requests: ps.requests, runs: ps.runs, ms: Math.round(ps.ms), s: Math.round((this.now() - ps.t0) / 100) / 10,
      floorS: ps.floorS, fullS: ps.fullS, between };
  }

  /** @param {number} n */
  static coarseToFine(n) { return ThumbPlan.coarseToFine(n); }

  async requestHost(req) {
    let r = null;
    try {
      const sweep = req.mode === 'sweep' ? { to: req.to, step: this.X, gpu: req.gpu } : {};
      r = await this.o.request(req.at, this.box.w, this.box.h, req.abort.signal, req.mode, req.pass ? { pass: true, ...sweep } : undefined);
    } catch (e) { this.log(`host: ${e}`); }
    this.onThumb({ ...r, id: req.id, ms: Math.round(this.now() - req.t) });
  }

  nextNear() {
    if (this.scrub || this.o.remote || this.want === null) return null;
    return ThumbPlan.nearestOpen(this.want, this.n, this.o.radius ?? ThumbPlan.NEAR_RADIUS, (s) => this.need(s));
  }

  keyAt(kt) {
    const e = this.list[this.index(kt)];
    return e && e.t === kt && e.kind === 'key' ? e : null;
  }

  async picture(m) {
    if (m.bmp) {
      const fits = m.bmp.width === m.w && m.bmp.height === m.h && m.w > 0 && m.w <= this.box.w && m.h > 0 && m.h <= this.box.h;
      if (fits) return { bmp: m.bmp, blob: null };
      m.bmp.close();
      return null;
    }
    const jpeg = m.fmt === 'jpeg';
    if (!m.data || !Number.isInteger(m.w) || !Number.isInteger(m.h) ||
        !(m.w > 0 && m.w <= this.box.w && m.h > 0 && m.h <= this.box.h) ||
        !(jpeg ? m.data.byteLength > 0 : m.data.byteLength === m.w * m.h * 4)) return null;
    try {
      const blob = jpeg ? new Blob([m.data], { type: 'image/jpeg' }) : null;
      const bmp = await createImageBitmap(blob
        || new ImageData(new Uint8ClampedArray(m.data.buffer, m.data.byteOffset, m.w * m.h * 4), m.w, m.h));
      return { bmp, blob };
    } catch (err) { this.log(`bitmap failed: ${err}`); return null; }
  }

  add(t, kind, p, w, h) {
    /** @type {Entry} */
    const e = { t, kind, end: t, jpeg: p.blob, bmp: p.bmp, w, h, rot: this.rot, used: this.now() };
    this.insert(e);
    if (!p.blob) this.encode(e);
    return e;
  }

  async onRefine(req, m) {
    const p = !m.cancelled && !req.cancelSent && Number.isFinite(m.kt) ? await this.picture(m) : null;
    if (this.inflight !== req) { if (p) p.bmp.close(); return; }
    if (!m.cancelled && !req.cancelSent) {
      this.refined.add(req.slot);
      if (Number.isFinite(m.kp)) this.addKey(m.kp);
      if (p) {
        const e = this.add(m.kt, 'frame', p, m.w, m.h);
        e.refined = true;
        const ms = Math.round(this.now() - req.t);
        this.stats.refines++;
        if (this.stats.refineMs.length === 200) this.stats.refineMs.shift();
        this.stats.refineMs.push(ms);
        const kp = Number.isFinite(m.kp) ? m.kp : this.gop(m.kt)?.kp;
        const frames = m.frames > 0 ? m.frames : kp !== undefined ? (m.kt - kp) * (this.o.fps || THUMB_FPS) : 0;
        if (frames >= 10) this.frameMs = 0.5 * this.frameMs + 0.5 * Math.max(0.05, (ms - this.medianMs()) / frames);
        this.toHover(e);
      }
    } else if (p) p.bmp.close();
    if (this.inflight === req) this.inflight = null;
    this.kick();
  }

  async onRun(req, m) {
    const pics = [];
    if (!m.cancelled && !req.cancelSent && Number.isFinite(m.kt)) {
      pics.push({ kt: m.kt, data: m.data });
      for (const x of m.more || []) if (x && Number.isFinite(x.kt) && x.kt > pics[pics.length - 1].kt) pics.push(x);
    }
    for (let i = 0; i < pics.length; i++) this.addKey(pics[i].kt, i + 1 < pics.length ? pics[i + 1].kt : m.end ? null : undefined);
    for (const x of pics) {
      if (this.keyAt(x.kt)) continue;
      const p = await this.picture({ data: x.data, w: m.w, h: m.h, fmt: m.fmt });
      if (this.inflight !== req) { if (p) p.bmp.close(); return; }
      if (p) { this.toHover(this.add(x.kt, 'key', p, m.w, m.h)); this.stats.decoded++; }
    }
    if (!pics.length && !m.cancelled && !req.cancelSent) this.asked.set(req.slot, null);
    this.passAfter(req, m);
    if (this.inflight === req) this.inflight = null;
    this.kick();
  }

  async onThumb(m) {
    const req = this.inflight;
    if (!req || req.id !== m.id) { closeBitmaps(m); return; }
    if (req.refine) { await this.onRefine(req, m); return; }
    if (req.mode === 'run') { await this.onRun(req, m); return; }
    if (req.mode === 'sweep') { await this.onSweep(req, m); return; }
    if (!m.cancelled && !req.cancelSent) {
      const asked = req.at;
      const kt = Number.isFinite(m.kt) ? m.kt : asked;
      const next = m.next && Number.isFinite(m.next.kt) && m.next.kt > kt ? m.next : null;
      if (Number.isFinite(m.kt)) {
        const kn = Number.isFinite(m.kn) || m.kn === null ? m.kn : next ? next.kt : undefined;
        this.addKey(Number.isFinite(m.kp) ? m.kp : kt, kn);
        if (Number.isFinite(kn)) this.addKey(kn);
      }
      let e = this.keyAt(kt);
      if (!e) {
        const p = await this.picture(m);
        if (p && (this.inflight !== req || req.cancelSent)) { p.bmp.close(); if (this.inflight !== req) return; } else if (p) {
          e = this.add(kt, 'key', p, m.w, m.h);
          this.stats.decoded++;
          if (this.stats.ms.length === 200) this.stats.ms.shift();
          this.stats.ms.push(Math.round(this.now() - req.t));
        }
      }
      if (next && !this.keyAt(next.kt) && !req.cancelSent && this.inflight === req) {
        const p = await this.picture({ ...next, w: m.w, h: m.h, fmt: m.fmt });
        if (p && this.inflight === req) this.add(next.kt, 'key', p, m.w, m.h); else if (p) p.bmp.close();
        if (this.inflight !== req) return;
      }
      const T = this.target(req.slot);
      const alt = next && this.keyAt(next.kt);
      if (alt && (!e || alt.t - T < T - e.t)) e = alt;
      if (!req.cancelSent && e && !e.gone) {
        this.asked.set(req.slot, e);
        if (m.covered && Number.isFinite(m.kt) && kt <= asked) { const k = this.keyAt(kt); if (k) k.end = Math.max(k.end, asked); }
        e.used = this.now();
        if (this.want !== null && this.cb) {
          const b = this.best(this.want, this.wantT);
          if (b && (b.e === e || req.slot === this.want)) this.give(b.e, b.exact);
        }
      } else if (!req.cancelSent) {
        this.asked.set(req.slot, null);
        if (Number.isFinite(m.kt)) this.post({ type: 'forget', kt: m.kt });
      }
    } else if (Number.isFinite(m.kt) && !this.keyAt(m.kt)) {
      this.post({ type: 'forget', kt: m.kt });
    }
    this.passAfter(req, m);
    if (this.inflight === req) this.inflight = null;
    this.kick();
  }

  /**
   * @param {HTMLCanvasElement} cv
   * @param {{bmp: ImageBitmap, w: number, h: number, rot: number}} p
   */
  static draw(cv, p) {
    const side = p.rot === 90 || p.rot === 270;
    const w = side ? p.h : p.w;
    const h = side ? p.w : p.h;
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    const ctx = /** @type {CanvasRenderingContext2D} */ (cv.getContext('2d'));
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.translate(w / 2, h / 2);
    ctx.rotate((p.rot * Math.PI) / 180);
    ctx.drawImage(p.bmp, -p.w / 2, -p.h / 2);
  }
}
