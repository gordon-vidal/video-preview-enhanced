// @ts-check
'use strict';

(() => {
  // checkJs: start

  const DOT = '·';
  const TIP_EDGE = 30;
  const PAN_THRESHOLD = 4;
  const PAN_CLICK_GUARD = 300;
  const PAN_IGNORE = 'button, input, select, textarea, a, [role="button"], [role="slider"], [contenteditable], '
    + '#divider, #splitter, #menu, [data-zoom-drag]';

  /** @param {any} win @returns {() => number} */
  const clockOf = (win) => () => (win && win.performance && typeof win.performance.now === 'function'
    ? win.performance.now() : Date.now());
  const clamp = (/** @type {number} */ v, /** @type {number} */ lo, /** @type {number} */ hi) => Math.max(lo, Math.min(hi, v));

  function fmtClock(/** @type {number} */ t) {
    const ms = Math.max(0, Math.round((Number(t) || 0) * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    const frac = String(ms % 1000).padStart(3, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${frac}` : `${m}:${String(s).padStart(2, '0')}.${frac}`;
  }

  /**
   * `frame` is 0-based; the tip shows it 1-based.
   * @param {{ letter?: string, timeText: string, frame?: number, knownFrames?: boolean, chapterTitle?: string }} o
   */
  function formatSeekTip({ letter, timeText, frame, knownFrames, chapterTitle }) {
    let s = letter ? `${letter} ${timeText}` : timeText;
    if (knownFrames && Number.isFinite(frame)) s += ` ${DOT} #${/** @type {number} */ (frame) + 1}`;
    if (chapterTitle) s += ` ${DOT} ${chapterTitle}`;
    return s;
  }

  /** @param {{ letter?: string, timeText: string, durText: string, frame?: number }} o */
  function formatSeekAria({ letter, timeText, durText, frame }) {
    const head = `${letter ? `${letter} ` : ''}${timeText} of ${durText}`;
    return Number.isFinite(frame) ? `${head}, frame ${/** @type {number} */ (frame) + 1}` : head;
  }

  /**
   * @typedef {object} SeekInfo
   * @property {number} [frames] 0 / missing: unknown yet
   * @property {number} [fps]
   * @property {number} [duration] seconds
   * @property {string} [letter]
   * @property {(t: number) => string} [formatTime]
   * @property {(t: number) => string | null | undefined} [chapterAt]
   * @property {boolean} [scrubbing]
   */
  /**
   * @param {{ seekEl: any, tipEl: any, thumbCanvas?: any, win?: any, mapper?: import('./ui/SeekBarMapper').SeekBarMapper,
   *   getInfo: () => SeekInfo | null | undefined,
   *   onThumbnail?: (seconds: number, canvas: any, scrubbing: boolean, place: { px: number, width: number }) => void,
   *   onThumbnailLeave?: (immediate: boolean) => void }} o
   */
  function bindSeekHover({ seekEl, tipEl, thumbCanvas, win, mapper, getInfo, onThumbnail, onThumbnailLeave }) {
    let dragging = false;
    let over = false;
    function renderPoint(/** @type {SeekInfo} */ info, /** @type {{ time: number, frame: number | undefined, px: number, width: number }} */ pt) {
      const fmt = info.formatTime || fmtClock;
      const chapter = info.chapterAt ? info.chapterAt(pt.time) : null;
      const knownFrames = pt.frame !== undefined;
      tipEl.textContent = formatSeekTip({ letter: info.letter, timeText: fmt(pt.time), frame: pt.frame, knownFrames, chapterTitle: chapter || '' });
      const tipX = mapper ? mapper.clampTipX(pt.px, pt.width, TIP_EDGE) : clamp(pt.px, TIP_EDGE, Math.max(TIP_EDGE, pt.width - TIP_EDGE));
      tipEl.style.left = `${tipX}px`;
      tipEl.hidden = false;
      if (onThumbnail) onThumbnail(pt.time, thumbCanvas, !!(info.scrubbing || dragging), { px: pt.px, width: pt.width });
      return { t: pt.time, frame: pt.frame, px: pt.px, width: pt.width };
    }
    function showFraction(/** @type {number} */ x) {
      const info = getInfo();
      if (!info) return null;
      const width = seekEl.getBoundingClientRect().width;
      if (mapper) {
        const pt = mapper.fromFraction(x, info, width);
        return pt ? renderPoint(info, pt) : null;
      }
      const n = Math.max(0, Math.floor(info.frames || 0));
      const dur = info.duration || 0;
      if (!n && !dur) return null;
      x = clamp(Number.isFinite(x) ? x : 0, 0, 1);
      const frame = n ? Math.round(x * (n - 1)) : undefined;
      const time = n ? /** @type {number} */ (frame) / (info.fps || 30) : x * dur;
      return renderPoint(info, { time, frame, px: x * width, width });
    }
    function showAt(/** @type {number} */ clientX) {
      const r = seekEl.getBoundingClientRect();
      if (mapper) {
        const info = getInfo();
        if (!info) return null;
        const pt = mapper.fromClientX(clientX, r, info);
        return pt ? renderPoint(info, pt) : null;
      }
      return showFraction(r.width ? (clientX - r.left) / r.width : 0);
    }
    function showValue() {
      if (mapper) {
        const info = getInfo();
        if (!info) return null;
        const pt = mapper.fromValue(seekEl.value, info, seekEl.getBoundingClientRect().width);
        return pt ? renderPoint(info, pt) : null;
      }
      const max = Number(seekEl.max) || 0;
      return showFraction(max ? Number(seekEl.value) / max : 0);
    }
    function hide(immediate = false) {
      tipEl.hidden = true;
      if (onThumbnailLeave) onThumbnailLeave(!!immediate);
    }
    const onMove = (/** @type {any} */ e) => { over = true; if (!dragging) showAt(e.clientX); };
    const onLeave = () => { over = false; if (!dragging) hide(false); };
    const onDown = (/** @type {any} */ e) => {
      if (e.button !== 0 && e.button !== undefined) return;
      dragging = true;
      if (Number.isFinite(e.clientX)) showAt(e.clientX);
    };
    const onInput = () => { if (dragging) showValue(); };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      if (!over) hide(false);
    };
    const binds = /** @type {[any, string, any][]} */ ([
      [seekEl, 'mousemove', onMove], [seekEl, 'pointermove', onMove],
      [seekEl, 'mouseleave', onLeave], [seekEl, 'pointerleave', onLeave],
      [seekEl, 'pointerdown', onDown], [seekEl, 'input', onInput],
    ]);
    if (win) binds.push([win, 'pointerup', onUp], [win, 'pointercancel', onUp]);
    for (const [t, ev, fn] of binds) t.addEventListener(ev, fn);
    return {
      showAt, showValue, showFraction, hide,
      dragging: () => dragging,
      cancel(immediate = true) { dragging = false; hide(immediate); },
      dispose() { for (const [t, ev, fn] of binds) t.removeEventListener(ev, fn); },
    };
  }

  /**
   * Chromium on Windows reports Shift+wheel on deltaX with deltaY 0.
   * @param {{ stage: any, win?: any, isPlaying: () => boolean, isZoomed?: () => boolean, isBlocked?: () => boolean,
   *   getZoom?: () => number, onStepWheel?: (dir: number, shift: boolean) => void,
   *   onZoomWheel?: (factor: number, clientX: number, clientY: number, zoom?: number) => void,
   *   onPanStart?: (start: { clientX: number, clientY: number, target: any }) => boolean | void,
   *   onPanMove?: (dx: number, dy: number) => void, onPanEnd?: (info: { moved: boolean, cancelled: boolean }) => void,
   *   ignoreSelector?: string, now?: () => number }} o
   */
  function bindStageWheelAndPan(o) {
    const { stage, win, isPlaying, isZoomed = () => false, isBlocked = () => false, getZoom,
      onStepWheel, onZoomWheel, onPanStart, onPanMove, onPanEnd, ignoreSelector = PAN_IGNORE } = o;
    const now = o.now || clockOf(win);
    const onWheel = (/** @type {any} */ e) => {
      if (isBlocked()) { e.preventDefault(); return; }
      if (e.ctrlKey || e.metaKey) {
        if (!onZoomWheel) return;
        e.preventDefault();
        onZoomWheel(zoomFactor(e.deltaY), e.clientX, e.clientY, getZoom ? getZoom() : undefined);
        return;
      }
      if (isPlaying()) return;
      e.preventDefault();
      const delta = e.deltaY || (e.shiftKey ? e.deltaX : 0);
      if (delta && onStepWheel) onStepWheel(delta > 0 ? 1 : -1, !!e.shiftKey);
    };

    /** @type {{ x: number, y: number, id: number, moved: boolean } | null} */
    let drag = null;
    let panEndedAt = -Infinity;
    const end = (/** @type {boolean} */ cancelled) => {
      if (!drag) return;
      const { moved, id } = drag;
      drag = null;
      if (moved && !cancelled) panEndedAt = now();
      stage.classList.remove('panning');
      if (stage.hasPointerCapture && stage.hasPointerCapture(id)) stage.releasePointerCapture(id);
      if (onPanEnd) onPanEnd({ moved, cancelled });
    };
    const onDown = (/** @type {any} */ e) => {
      if (e.button !== 0 || drag || !isZoomed()) return;
      const target = e.target;
      if (target && target.closest && target.closest(ignoreSelector)) return;
      if (onPanStart && onPanStart({ clientX: e.clientX, clientY: e.clientY, target }) === false) return;
      drag = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false };
    };
    const onMove = (/** @type {any} */ e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < PAN_THRESHOLD) return;
      if (!drag.moved) { drag.moved = true; stage.setPointerCapture(e.pointerId); stage.classList.add('panning'); }
      if (onPanMove) onPanMove(dx, dy);
    };
    const onUp = (/** @type {any} */ e) => { if (drag && e.pointerId === drag.id) end(false); };
    const onCancel = (/** @type {any} */ e) => { if (drag && e.pointerId === drag.id) end(true); };
    const onKey = (/** @type {any} */ e) => {
      if (e.key !== 'Escape' || !drag) return;
      const moved = drag.moved;
      end(true);
      if (moved) { e.preventDefault(); e.stopPropagation(); } // this Esc ended a pan; it is not also a player key
    };
    const binds = /** @type {[any, string, any, any][]} */ ([
      [stage, 'wheel', onWheel, { passive: false }],
      [stage, 'pointerdown', onDown, undefined], [stage, 'pointermove', onMove, undefined],
      [stage, 'pointerup', onUp, undefined], [stage, 'pointercancel', onCancel, undefined],
      [stage, 'lostpointercapture', onCancel, undefined],
    ]);
    if (win) binds.push([win, 'keydown', onKey, { capture: true }]);
    for (const [t, ev, fn, opts] of binds) t.addEventListener(ev, fn, opts);
    return {
      panning: () => !!(drag && drag.moved),
      wasRecentPan: (/** @type {number} */ t = now()) => t - panEndedAt < PAN_CLICK_GUARD,
      cancel: () => end(true),
      dispose() { end(true); for (const [t, ev, fn, opts] of binds) t.removeEventListener(ev, fn, opts); },
    };
  }

  const zoomFactor = (/** @type {number} */ deltaY) => Math.exp(-clamp(Number(deltaY) || 0, -300, 300) * 0.002);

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
    const clear = () => { if (timer) win.clearTimeout(timer); timer = 0; };
    return {
      announce(/** @type {string} */ text) {
        if (!liveEl || !text) return;
        liveEl.textContent = '';
        clear();
        timer = win.setTimeout(() => { timer = 0; liveEl.textContent = text; }, delayMs);
      },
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

  const api = {
    DOT, TIP_EDGE, PAN_THRESHOLD, PAN_CLICK_GUARD, PAN_IGNORE, fmtClock, zoomFactor,
    formatSeekTip, formatSeekAria, bindSeekHover, bindStageWheelAndPan,
    createVisibilityController, createLiveAnnouncer, parseGoto, createGotoBox,
  };
  // checkJs: end

  if (typeof window !== 'undefined') /** @type {any} */ (window).VpePlayerUiInput = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})();
