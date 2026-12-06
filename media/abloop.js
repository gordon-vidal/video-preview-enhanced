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

  const api = { create };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.VpeAbLoop = api;
}(typeof self !== 'undefined' ? self : this));
