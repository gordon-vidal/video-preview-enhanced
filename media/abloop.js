// @ts-check
'use strict';

(function (root) {
  function create() {
    const s = {
      /** @type {number|null} */ a: null,
      /** @type {number|null} */ b: null,
      /** @type {number|null} */ af: null,
      /** @type {number|null} */ bf: null,
      /** @type {number|null} */ aPts: null,
      /** @type {number|null} */ bPts: null,
      aNative: false,
      bNative: false,
      /** t: seconds from the start; f: 0-based frame. */
      set(/** @type {'a'|'b'} */ which, /** @type {number} */ t, /** @type {number} */ f, pts = t, native = false) {
        if (which === 'a') {
          s.a = s.a === null ? t : null;
          s.af = s.a === null ? null : f;
          s.aNative = s.a !== null && native;
          s.aPts = s.a === null ? null : pts;
        } else {
          s.b = s.b === null ? t : null;
          s.bf = s.b === null ? null : f;
          s.bNative = s.b !== null && native;
          s.bPts = s.b === null ? null : pts;
        }
        if (s.a !== null && s.b !== null && s.b <= s.a) {
          [s.a, s.b] = [s.b, s.a];
          [s.af, s.bf] = [s.bf, s.af];
          [s.aNative, s.bNative] = [s.bNative, s.aNative];
          [s.aPts, s.bPts] = [s.bPts, s.aPts];
        }
      },
      reset(/** @type {'a'|'b'} */ which, /** @type {number} */ t, /** @type {number} */ f, pts = t, native = false) {
        s[which] = null;
        s.set(which, t, f, pts, native);
      },
      clear() { s.a = s.b = s.af = s.bf = s.aPts = s.bPts = null; s.aNative = s.bNative = false; },
      cycle(/** @type {number} */ t, /** @type {number} */ f, pts = t, native = false) {
        if (s.a === null) s.set('a', t, f, pts, native);
        else if (s.b === null) s.set('b', t, f, pts, native);
        else s.clear();
      },
      isSet() { return s.a !== null || s.b !== null; },
      isRange() { return s.af !== null && s.bf !== null; },
      wrapTarget(/** @type {number} */ t, /** @type {boolean} */ playing) { return s.b !== null && playing && t >= s.b ? (s.a === null ? 0 : s.a) : null; },
      exportRange(/** @type {number} */ fps, /** @type {number} */ n) {
        if (s.af === null || s.bf === null) return null;
        return { fa: Math.min(s.af, s.bf), fb: Math.max(s.af, s.bf), fps, n: n || 0, a: s.a, b: s.b };
      },
      presentationRange() {
        if (s.aPts === null || s.bPts === null) return null;
        return { a: Math.min(s.aPts, s.bPts), b: Math.max(s.aPts, s.bPts), early: 0, ...(s.aNative || s.bNative ? { native: true } : {}) };
      },
      toast(/** @type {(t: number) => string} */ fmtTime) {
        if (s.a !== null && s.b !== null) return `A–B range ${fmtTime(s.a)} – ${fmtTime(s.b)} (loop and export)`;
        if (s.a !== null) return `Range start ${fmtTime(s.a)} (B sets the end)`;
        if (s.b !== null) return `Range end ${fmtTime(s.b)} (A sets the start)`;
        return 'A–B range cleared';
      },
      label(/** @type {(t: number, ms?: boolean) => string} */ fmtClock) {
        if (s.a === null && s.b === null) return 'Off · press A';
        if (s.b === null) return `Start ${fmtClock(s.a, false)} · press B`;
        if (s.a === null) return `End ${fmtClock(s.b, false)} · press A`;
        return `${fmtClock(s.a, false)} – ${fmtClock(s.b, false)}`;
      },
      marks(/** @type {number} */ dur, offset = 0) {
        if (!dur || (s.a === null && s.b === null)) {
          return { hidden: true, left: 0, width: 0, aPct: null, bPct: null };
        }
        const a = s.a === null ? 0 : Math.max(0, Math.min(1, (s.a + offset) / dur));
        const b = s.b === null ? 1 : Math.max(0, Math.min(1, (s.b + offset) / dur));
        return {
          hidden: false, left: a * 100, width: Math.max(0.3, (b - a) * 100),
          aPct: s.a === null ? null : a * 100, bPct: s.b === null ? null : b * 100,
        };
      },
    };
    return s;
  }

  /** Must snap like the seek bar: Math.round(x * (n - 1)). */
  function snapPin(/** @type {number} */ x, /** @type {number} */ n, /** @type {number} */ fps, dur = 0) {
    const c = Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
    if (!(n > 1) || !(fps > 0)) return { f: 0, t: c * dur };
    const f = Math.round(c * (n - 1));
    return { f, t: f / fps };
  }

  function bindPin(/** @type {any} */ pin, /** @type {'a'|'b'} */ which, /** @type {any} */ o) {
    let active = false;
    const at = (/** @type {any} */ e) => {
      const r = o.rect();
      if (typeof o.mapPointer === 'function') {
        const mapped = o.mapPointer(e.clientX, r);
        if (mapped) return mapped;
      }
      return snapPin(r.width > 0 ? (e.clientX - r.left) / r.width : 0, o.n(), o.fps(), o.dur());
    };
    const stop = (/** @type {any} */ e) => { e.stopPropagation(); };
    const finish = (/** @type {any} */ e, commit) => {
      if (!active) return;
      active = false;
      try { pin.releasePointerCapture?.(e.pointerId); } catch { /* already released */ }
      pin.classList?.toggle('dragging', false);
      if (commit) o.commit(which, at(e));
      o.end();
    };
    const opts = { signal: o.signal };
    pin.addEventListener('pointerdown', (/** @type {any} */ e) => {
      if (e.button !== undefined && e.button !== 0) return;
      stop(e); e.preventDefault();
      active = true;
      try { pin.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
      pin.classList?.toggle('dragging', true);
      o.move(which, at(e), e.clientX);
    }, opts);
    pin.addEventListener('pointermove', (/** @type {any} */ e) => { if (!active) return; stop(e); o.move(which, at(e), e.clientX); }, opts);
    pin.addEventListener('pointerup', (/** @type {any} */ e) => { stop(e); finish(e, true); }, opts);
    pin.addEventListener('pointercancel', (/** @type {any} */ e) => finish(e, false), opts);
    pin.addEventListener('lostpointercapture', (/** @type {any} */ e) => finish(e, false), opts);
    pin.addEventListener('keydown', (/** @type {any} */ e) => { if (active && e.key === 'Escape') { e.stopPropagation(); finish(e, false); } }, opts);
    pin.addEventListener('click', stop, opts);
    return { dragging: () => active };
  }

  const api = { create, snapPin, bindPin };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VpeAbLoop = api;
}(typeof self !== 'undefined' ? self : this));
