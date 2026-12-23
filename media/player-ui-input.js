// @ts-check
'use strict';

(() => {
  // checkJs: start

  const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Math.max(lo, Math.min(hi, v));

  /**
   * Background tabs keep their webview alive: they must not play unseen. Visible again resumes only what this paused.
   * @param {{ doc: any, win?: any, playback: ReturnType<typeof import('./playback/transport').createVisibilityPlayback>,
   *   isPlaying: () => boolean, onAutoPause: () => void, onAutoResume: () => void }} o
   */
  function createVisibilityController({ doc, playback, isPlaying, onAutoPause, onAutoResume }) {
    let docVisible = !doc.hidden;
    let hostVisible = true;
    let hostActive = true;
    function apply() {
      const next = docVisible && hostVisible;
      if (next === playback.visible()) return;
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
      forgetResume: playback.forgetResume,
      dispose() { doc.removeEventListener('visibilitychange', onVis); },
    };
  }

  /**
   * @param {{ doc: any, win?: any, inputEl: any, boxEl: any,
   *   getClipMeta: () => { fps?: number, duration?: number, frames?: number, current?: number } | null | undefined,
   *   parseGoto: typeof import('./playback/index').parseGoto,
   *   onSeek: (target: import('./playback/index').GotoTarget) => void, onToast?: (text: string) => void, formatTime: (t: number) => string }} o
   */
  function createGotoBox({ doc, inputEl, boxEl, getClipMeta, parseGoto, onSeek, onToast, formatTime }) {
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

  const api = { createVisibilityController, createGotoBox };
  // checkJs: end

  if (typeof window !== 'undefined') /** @type {any} */ (window).VpePlayerUiInput = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
