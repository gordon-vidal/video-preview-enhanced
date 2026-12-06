// @ts-check
'use strict';

(() => {
  // checkJs: start

  const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Math.max(lo, Math.min(hi, v));

  function fmtClock(/** @type {number} */ t) {
    const ms = Math.max(0, Math.round((Number(t) || 0) * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    const frac = String(ms % 1000).padStart(3, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${frac}` : `${m}:${String(s).padStart(2, '0')}.${frac}`;
  }

  /**
   * Background tabs keep their webview alive: they must not play unseen. Visible again resumes only what this paused.
   * @param {{ doc: any, win?: any, playback: ReturnType<typeof import('./playback/transport').createVisibilityPlayback>,
   *   isPlaying: () => boolean, onAutoPause: () => void, onAutoResume: () => void,
   *   onHideCleanup?: () => void }} o
   */
  function createVisibilityController({ doc, playback, isPlaying, onAutoPause, onAutoResume, onHideCleanup }) {
    let docVisible = !doc.hidden;
    let hostVisible = true;
    let hostActive = true;
    function apply() {
      const next = docVisible && hostVisible;
      if (next === playback.visible()) return;
      if (!next) onHideCleanup?.();
      const action = playback.update(next, isPlaying());
      if (action === 'pause') onAutoPause();
      else if (action === 'resume') onAutoResume();
    }
    const onVis = () => { docVisible = !doc.hidden; apply(); };
    doc.addEventListener('visibilitychange', onVis);
    return {
      setVisible(/** @type {boolean} */ v, /** @type {boolean} */ active = true) { hostVisible = !!v; hostActive = !!active; apply(); },
      isVisible: playback.visible,
      isActive: () => hostActive,
      willResume: playback.willResume,
      forgetResume: playback.forgetResume,
      dispose() { doc.removeEventListener('visibilitychange', onVis); },
    };
  }

  /**
   * Emptying the region first and writing a moment later makes a screen reader read the same text again.
   * @param {{ liveEl: any, win: any, delayMs?: number }} o
   */
  function createLiveAnnouncer({ liveEl, win, delayMs = 50 }) {
    let timer = 0;
    let waiting = '';
    const clear = () => { if (timer) win.clearTimeout(timer); timer = 0; waiting = ''; };
    return {
      announce(/** @type {string} */ text) {
        if (!liveEl || !text) return;
        liveEl.textContent = '';
        clear();
        waiting = text;
        timer = win.setTimeout(() => { timer = 0; waiting = ''; liveEl.textContent = text; }, delayMs);
      },
      /** The text is no longer true: not read out when it still waits. @param {string} text */
      withdraw(text) { if (timer && waiting === text) clear(); },
      dispose: clear,
    };
  }

  /**
   * @typedef {{ kind: 'frame' | 'delta', frame: number } | { kind: 'time' | 'percent', time: number }} GotoTarget
   */
  /**
   * Frames come back 0-based and clamped to the clip; times are clamped to the duration.
   * @param {string} raw
   * @param {{ fps?: number, duration?: number, frames?: number, current?: number }} [clip]
   * @returns {GotoTarget | null}
   */
  function parseGoto(raw, { duration = 0, frames = 0, current = 0 } = {}) {
    const s = String(raw == null ? '' : raw).trim().replace(/^#\s*/, '');
    const last = frames > 0 ? frames - 1 : Infinity;
    const clampFrame = (/** @type {number} */ f) => clamp(f, 0, last);
    const clampTime = (/** @type {number} */ t) => (duration > 0 ? clamp(t, 0, duration) : Math.max(0, t));
    let m;
    if ((m = /^([+-])\s*(\d+)$/.exec(s))) return { kind: 'delta', frame: clampFrame(current + (m[1] === '-' ? -1 : 1) * Number(m[2])) };
    if (/^\d+$/.test(s)) return { kind: 'frame', frame: clampFrame(Number(s) - 1) };
    if ((m = /^(\d+(?:\.\d*)?|\.\d+)\s*%$/.exec(s))) {
      if (!(duration > 0)) return null;
      return { kind: 'percent', time: clampTime(Math.min(100, Number(m[1])) / 100 * duration) };
    }
    if ((m = /^(\d+(?:\.\d*)?|\.\d+)\s*s$/i.exec(s))) return { kind: 'time', time: clampTime(Number(m[1])) };
    if ((m = /^(?:(\d+):)?(\d+):(\d+(?:\.\d*)?)$/.exec(s))) {
      if ((m[1] !== undefined && Number(m[2]) >= 60) || Number(m[3]) >= 60) return null; // 1:75 is a typo
      return { kind: 'time', time: clampTime(Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) };
    }
    if ((m = /^(\d*\.\d+)$/.exec(s))) return { kind: 'time', time: clampTime(Number(m[1])) };
    return null;
  }

  /**
   * @param {{ doc: any, win?: any, inputEl: any, boxEl: any,
   *   getClipMeta: () => { fps?: number, duration?: number, frames?: number, current?: number } | null | undefined,
   *   onSeek: (target: GotoTarget) => void, onToast?: (text: string) => void, formatTime?: (t: number) => string }} o
   */
  function createGotoBox({ doc, inputEl, boxEl, getClipMeta, onSeek, onToast, formatTime = fmtClock }) {
    const setBad = (/** @type {boolean} */ bad) => {
      boxEl.classList.toggle('bad', bad);
      if (bad) inputEl.setAttribute('aria-invalid', 'true'); else inputEl.removeAttribute('aria-invalid');
    };
    function open() {
      const meta = getClipMeta() || {};
      boxEl.hidden = false;
      setBad(false);
      inputEl.value = Number.isFinite(meta.current) ? String(/** @type {number} */ (meta.current) + 1) : '';
      inputEl.focus();
      if (typeof inputEl.select === 'function') inputEl.select();
    }
    function close() {
      if (boxEl.hidden) return;
      boxEl.hidden = true;
      if (doc.activeElement === inputEl) inputEl.blur();
    }
    function submit() {
      const target = parseGoto(inputEl.value, getClipMeta() || {});
      if (!target) { setBad(true); return null; }
      close();
      onSeek(target);
      if (onToast) onToast('frame' in target ? `Frame ${target.frame + 1}` : formatTime(target.time));
      return target;
    }
    const onKey = (/** @type {any} */ e) => {
      e.stopPropagation(); // the player's keys stay off while typing
      if (e.key === 'Escape') { e.preventDefault(); close(); } else if (e.key === 'Enter') { e.preventDefault(); submit(); }
    };
    const onInput = () => setBad(false);
    const onBlur = () => close();
    const onBoxClick = (/** @type {any} */ e) => e.stopPropagation(); // a click in the box is not a play / pause
    const binds = /** @type {[any, string, any][]} */ ([
      [inputEl, 'keydown', onKey], [inputEl, 'input', onInput], [inputEl, 'blur', onBlur], [boxEl, 'click', onBoxClick],
    ]);
    for (const [t, ev, fn] of binds) t.addEventListener(ev, fn);
    return {
      open, close, submit,
      isOpen: () => !boxEl.hidden,
      dispose() { for (const [t, ev, fn] of binds) t.removeEventListener(ev, fn); },
    };
  }

  const api = { fmtClock, createVisibilityController, createLiveAnnouncer, parseGoto, createGotoBox };
  // checkJs: end

  if (typeof window !== 'undefined') /** @type {any} */ (window).VpePlayerUiInput = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
