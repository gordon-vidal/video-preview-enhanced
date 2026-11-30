// @ts-check
'use strict';

(() => {
  // checkJs: start
  /** @typedef {{ postMessage: (m: any) => void }} Host */
  /** @typedef {(text: string, ms?: number) => void} Toast */
  /** @typedef {{ x: number, y: number, w: number, h: number }} Rect */
  /**
   * @typedef {object} NoticeButton
   * @property {string} label
   * @property {string} [id] host action id (onAction)
   * @property {string} [title]
   * @property {boolean} [close] closes the banner after the action
   * @property {() => void} [run] runs instead of onAction
   */
  /**
   * @typedef {object} Notice
   * @property {string} text
   * @property {string} [kind] also picks the priority (NOTICE_PRIORITY); unknown kinds rank as 'info'
   * @property {string} [key] dedupe key in the pending queue (default: kind)
   * @property {NoticeButton | null} [action]
   * @property {NoticeButton | null} [settings]
   * @property {NoticeButton | null} [hide]
   * @property {() => void} [dismiss] any close (the close button, Esc, a closing action)
   * @property {() => void} [onClose] the close button and Esc only
   */

  const noop = () => {};
  /** @param {any} e */
  const errText = (e) => String((e && e.message) || e);
  /** @param {any} fn @param {any} [fallback] */
  const attempt = (fn, fallback = null) => { try { return fn(); } catch { return fallback; } };

  const NOTICE_PARTS = [['text', 'noticeText', 'span'], ['action', 'noticeAction', 'button'],
    ['settings', 'noticeSettings', 'button'], ['hide', 'noticeHide', 'button'], ['close', 'noticeClose', 'button']];
  const NOTICE_PART_CLASS = /** @type {Record<string, string>} */ ({
    action: 'vpe-btn vpe-btn-main', settings: 'vpe-btn noticeSecondary', hide: 'vpe-btn noticeSecondary', close: 'vpe-close',
  });

  /**
   * @param {any} button @param {NoticeButton | null | undefined} a @param {(id: string) => void} onAction
   * @param {() => void} close
   */
  function bindNoticeButton(button, a, onAction, close) {
    button.hidden = !a;
    button.title = (a && a.title) || '';
    button.onclick = null;
    if (!a) return;
    button.textContent = a.label;
    button.onclick = () => {
      if (a.run) a.run();
      else if (a.id) onAction(a.id);
      if (a.close) close();
    };
  }
  // Pointer events on the banner must not reach the stage: a click there toggles play.
  const NOTICE_SWALLOW = ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'wheel'];
  /**
   * Higher preempts lower (which waits); lower waits behind higher; equal replaces (the replaced one waits).
   * @type {Readonly<Record<string, number>>}
   */
  const NOTICE_PRIORITY = Object.freeze({ error: 3, clipRefusal: 3, reducedRes: 2, slowPlayback: 1, info: 0 });
  /** @param {Notice | null | undefined} n */
  const priorityOf = (n) => (n && n.kind && NOTICE_PRIORITY[n.kind] !== undefined ? NOTICE_PRIORITY[n.kind] : 0);
  /** @param {Notice} n */
  const keyOf = (n) => n.key || n.kind || '';
  // player.css moves #toast clear of the banner by this class.
  const NOTICE_OPEN_CLASS = 'notice-open';

  /**
   * @param {object} env
   * @param {any} env.doc
   * @param {any} [env.win]
   * @param {any} env.noticeEl
   * @param {any} [env.playBtnEl]
   * @param {any} [env.stageEl]
   * @param {(video: any, stream: any, display: any) => Notice} [env.reducedResHelper]
   * @param {(variant: any, offerSetup?: boolean, mb?: number) => any} [env.slowHelper]
   * @param {(id: string, detail?: any) => void} [env.onAction]
   * @param {(kind: string, dismissals: Record<string, boolean>) => void} [env.onDismiss]
   * @param {(text: string) => void} [env.onAnnounce]
   * @param {Record<string, boolean>} [env.dismissals]
   */
  function createNoticeController(env) {
    const { doc, noticeEl, playBtnEl } = env;
    const stageEl = env.stageEl || noticeEl.parentElement || null;
    const onAction = env.onAction || noop;
    const onDismiss = env.onDismiss || noop;
    const onAnnounce = env.onAnnounce || noop;
    /** @type {Record<string, any>} */
    const parts = {};
    for (const [key, id, tag] of NOTICE_PARTS) {
      let el = noticeEl.querySelector(`#${id}`);
      if (!el) {
        el = doc.createElement(tag);
        el.id = id;
        if (NOTICE_PART_CLASS[key]) el.className = NOTICE_PART_CLASS[key];
        if (key === 'close') { el.textContent = '×'; el.title = 'Dismiss'; el.setAttribute('aria-label', 'Dismiss'); }
        noticeEl.appendChild(el);
      }
      parts[key] = el;
    }
    /** @type {Record<string, boolean>} */
    let dismissals = { ...(env.dismissals || {}) };
    /** @type {Notice | null} */
    let current = null;
    let reducedOffered = false;
    const slowWarned = new Set();
    /** @type {Notice[]} */
    let pending = [];
    let context = { transcoded: false, streaming: false };
    /** @type {any} */
    let resizeObs = null;

    const swallow = (/** @type {any} */ e) => e.stopPropagation();
    for (const t of NOTICE_SWALLOW) noticeEl.addEventListener(t, swallow);

    // player.css reads this edge: #toast sits under the banner even when its text wraps to two lines.
    function measure() {
      if (!stageEl || !stageEl.style || noticeEl.hidden) return;
      const h = noticeEl.offsetHeight;
      if (typeof h === 'number' && h > 0) {
        stageEl.style.setProperty('--notice-bottom', `${(noticeEl.offsetTop || 0) + h}px`);
      }
    }
    /** @param {boolean} open */
    function setOpen(open) {
      noticeEl.hidden = !open;
      if (stageEl && stageEl.classList) stageEl.classList.toggle(NOTICE_OPEN_CLASS, open);
      if (open) {
        measure();
        const RO = env.win && env.win.ResizeObserver;
        if (RO && !resizeObs) { resizeObs = new RO(measure); resizeObs.observe(noticeEl); }
      } else {
        if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
        if (stageEl && stageEl.style) stageEl.style.removeProperty('--notice-bottom');
      }
    }

    /** @param {Notice} n */
    function enqueue(n) {
      pending = pending.filter((p) => keyOf(p) !== keyOf(n));
      pending.push(n);
    }
    function stale(/** @type {Notice} */ n) {
      if (n.kind && dismissals[n.kind]) return true;
      return n.kind === 'slowPlayback' && (context.transcoded || context.streaming);
    }
    function takeNext() {
      pending = pending.filter((p) => !stale(p));
      if (!pending.length) return null;
      let best = 0;
      for (let i = 1; i < pending.length; i++) if (priorityOf(pending[i]) > priorityOf(pending[best])) best = i;
      return pending.splice(best, 1)[0];
    }

    /** @param {boolean} [refocus] */
    function close(refocus = false) {
      if (!current) return;
      const n = current;
      const back = refocus || noticeEl.contains(doc.activeElement);
      current = null;
      setOpen(false);
      if (n.dismiss) n.dismiss();
      if (back && playBtnEl) playBtnEl.focus();
      const next = takeNext();
      if (next) display(next);
    }
    /** @param {boolean} [refocus] */
    function closeByUser(refocus = false) {
      const n = current;
      if (!n) return;
      if (n.onClose) n.onClose();
      close(refocus);
    }
    parts.close.onclick = () => closeByUser();

    /**
     * @param {Notice} n
     * @returns {boolean}
     */
    function show(n) {
      if (current && keyOf(current) !== keyOf(n)) {
        if (priorityOf(n) < priorityOf(current)) { enqueue(n); return false; }
        enqueue(current);
      }
      pending = pending.filter((p) => keyOf(p) !== keyOf(n));
      display(n);
      return true;
    }

    /** @param {Notice} n */
    function display(n) {
      current = n;
      parts.text.textContent = n.text;
      onAnnounce(n.text);
      for (const key of ['action', 'settings', 'hide']) {
        bindNoticeButton(parts[key], /** @type {any} */ (n)[key], onAction, () => close());
      }
      noticeEl.dataset.kind = n.kind || '';
      setOpen(true);
    }

    /** @param {string} kind */
    function persist(kind) {
      if (dismissals[kind]) return;
      dismissals = { ...dismissals, [kind]: true };
      onDismiss(kind, { ...dismissals });
    }

    /**
     * @param {{ reason?: string, nativeLossy?: boolean, transcoded?: boolean, video?: any, stream?: any,
     *   display?: any }} o
     * @returns {boolean}
     */
    function maybeShowReducedRes(o) {
      if (dismissals.reducedRes || reducedOffered || !(o.nativeLossy || o.transcoded)) return false;
      const helper = env.reducedResHelper;
      /** @type {Notice} */
      const base = helper ? helper(o.video || {}, o.transcoded ? (o.stream || {}) : null, o.display || null) : {
        text: 'Playing a reduced picture for smooth playback.',
        action: { label: 'Use full resolution (this tab)', id: 'fullRes' },
        settings: { label: 'Settings', id: o.transcoded ? 'transcodeSettings' : 'nativeResolutionSettings' },
        hide: { label: "Don't show again", id: 'hideReducedResNotice', close: true },
      };
      reducedOffered = true;
      show({ ...base, kind: 'reducedRes', dismiss: () => persist('reducedRes') });
      return true;
    }

    /**
     * @param {string | { variant: string, offerSetup?: boolean, mb?: number, transcoded?: boolean,
     *   streaming?: boolean }} slowNotice
     * @returns {boolean}
     */
    function maybeShowSlowPlayback(slowNotice) {
      const o = typeof slowNotice === 'string' ? { variant: slowNotice } : slowNotice || /** @type {any} */ ({});
      if (!o.variant || dismissals.slowPlayback || !env.slowHelper) return false;
      if (o.transcoded || o.streaming || context.transcoded || context.streaming) return false;
      const kind = o.variant === 'setupFfmpeg' ? 'setupFfmpeg' : 'slow';
      if (slowWarned.has(kind)) return false;
      slowWarned.add(kind);
      const n = env.slowHelper(o.variant, !!o.offerSetup, o.mb);
      if (!n) return false;
      const value = n.whenSlow;
      show({
        ...n,
        kind: 'slowPlayback',
        action: value && n.action ? { ...n.action, run: () => onAction('whenSlow', { value }) } : n.action,
        onClose: () => persist('slowPlayback'),
      });
      return true;
    }

    /** @param {{ transcoded?: boolean, streaming?: boolean }} c */
    function setContext(c) {
      context = { transcoded: !!(c && c.transcoded), streaming: !!(c && c.streaming) };
      if (!context.transcoded && !context.streaming) return;
      pending = pending.filter((p) => p.kind !== 'slowPlayback');
      if (current && current.kind === 'slowPlayback') close();
    }

    /**
     * An exact A-B clip needs the file's own picture times: Live transcode and some native ffmpeg lack them.
     * @param {{ syntheticTimes?: boolean, transcoded?: boolean }} [o]
     */
    function showClipRefusal(o = {}) {
      const transcode = !!o.transcoded;
      return show({
        kind: 'clipRefusal',
        text: transcode
          ? 'Live transcode re-times the picture, so A and B cannot be used for an exact clip. ' +
            'Switch to the original video and set A and B again.'
          : "This ffmpeg cannot report the picture's own times, so A and B cannot be used for an exact clip. " +
            'Switch to the built-in decoder and set A and B again.',
        action: { label: transcode ? 'Use original video' : 'Switch to built-in decoder', id: 'fullRes', close: true },
      });
    }

    /** @param {any} e */
    function onKeyDown(e) {
      if (e.key !== 'Escape' || !current) return;
      e.preventDefault();
      e.stopPropagation();
      closeByUser(true);
    }
    doc.addEventListener('keydown', onKeyDown);

    return {
      show, maybeShowReducedRes, maybeShowSlowPlayback, showClipRefusal, setContext,
      /** @param {string} [kind] */
      hide(kind) {
        pending = kind ? pending.filter((p) => p.kind !== kind) : [];
        if (current && (!kind || current.kind === kind)) close();
      },
      handleEscape() { if (!current) return false; closeByUser(true); return true; },
      isOpen: () => !!current,
      kind: () => (current ? current.kind || '' : null),
      pendingKinds: () => pending.map((p) => p.kind || ''),
      /**
       * @param {string} text
       * @param {{ liveChipVisible?: boolean }} [o]
       */
      shouldSuppressToast: (text, o = {}) => shouldSuppressToast(text, {
        ...o, noticeOpen: !!current, noticeText: current ? current.text : '',
      }),
      getDismissals: () => ({ ...dismissals }),
      /** @param {Record<string, boolean>} d */
      setDismissals(d) { dismissals = { ...(d || {}) }; },
      dispose() {
        doc.removeEventListener('keydown', onKeyDown);
        for (const t of NOTICE_SWALLOW) noticeEl.removeEventListener(t, swallow);
        if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
        pending = [];
      },
    };
  }

  const LIVE_STATUS_TOAST =
    /^(playing (a |as )?live transcode|live transcode (started|running|active|is on)|transcoding\b|streaming\b)/;
  /** @param {string} s */
  const squash = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.…!]+$/, '').trim();

  /**
   * @param {string} text
   * @param {{ noticeOpen?: boolean, noticeText?: string, liveChipVisible?: boolean }} [o]
   */
  function shouldSuppressToast(text, o = {}) {
    const t = squash(text);
    if (!t) return true;
    if (o.liveChipVisible && LIVE_STATUS_TOAST.test(t)) return true;
    if (o.noticeOpen && o.noticeText) {
      const n = squash(o.noticeText);
      if (t === n || (t.length >= 12 && n.includes(t))) return true;
    }
    return false;
  }

  /**
   * @param {object} env
   * @param {any} env.doc
   * @param {any} env.el
   * @param {(id: string) => void} [env.onAction]
   * @param {(el: any) => (() => void) | void} [env.place]
   * @param {(text: string) => void} [env.onAnnounce]
   */
  function createCalloutController(env) {
    const { doc, el } = env;
    const onAction = env.onAction || noop;
    const onAnnounce = env.onAnnounce || noop;
    /** @type {(() => void) | null} */
    let unplace = null;
    /** @type {(() => void) | null} */
    let onClosed = null;
    const swallow = (/** @type {any} */ e) => e.stopPropagation();
    for (const t of NOTICE_SWALLOW) el.addEventListener(t, swallow);
    const onOutside = (/** @type {any} */ e) => { if (!el.hidden && !el.contains(e.target)) close(); };

    function close() {
      if (el.hidden) return;
      el.hidden = true;
      doc.removeEventListener('pointerdown', onOutside, true);
      if (unplace) { unplace(); unplace = null; }
      const done = onClosed;
      onClosed = null;
      if (done) done();
    }
    /**
     * @param {{ title: string, text: string, action?: NoticeButton | null, secondary?: NoticeButton | null,
     *   onClose?: () => void }} c
     */
    function show(c) {
      el.textContent = '';
      const make = (/** @type {string} */ tag, /** @type {string} */ cls, /** @type {string} */ text) => {
        const x = doc.createElement(tag);
        x.className = cls;
        if (text) x.textContent = text;
        el.appendChild(x);
        return x;
      };
      const title = make('div', 'callout-title', c.title);
      title.id = `${el.id || 'callout'}Title`;
      el.setAttribute('aria-labelledby', title.id);
      make('div', 'callout-text', c.text);
      const row = make('div', 'callout-actions', '');
      for (const [a, cls] of [[c.action, 'vpe-btn vpe-btn-main'], [c.secondary, 'vpe-btn']]) {
        if (!a) continue;
        const b = doc.createElement('button');
        b.type = 'button';
        b.className = /** @type {string} */ (cls);
        row.appendChild(b);
        bindNoticeButton(b, /** @type {NoticeButton} */ (a), onAction, close);
      }
      const x = make('button', 'vpe-close callout-close', '×');
      x.type = 'button';
      x.title = 'Close';
      x.setAttribute('aria-label', 'Close');
      x.onclick = () => close();
      onClosed = c.onClose || null;
      el.hidden = false;
      doc.addEventListener('pointerdown', onOutside, true);
      if (env.place) unplace = env.place(el) || null;
      onAnnounce(`${c.title}. ${c.text}`);
    }
    return {
      show, close,
      isOpen: () => !el.hidden,
      dispose() { close(); for (const t of NOTICE_SWALLOW) el.removeEventListener(t, swallow); },
    };
  }

  const SCOPE_MODES = ['waveform', 'parade', 'vector', 'histogram'];
  /** @type {Record<string, string>} */
  const SCOPE_NAMES = { waveform: 'Luma waveform', parade: 'RGB parade', vector: 'Vectorscope', histogram: 'Histogram' };
  const INSPECTOR_MODES = ['loupe', 'readout'];
  const STATS_MS = 250;

  /** @param {any} t */
  const typing = (t) => !!t && (t.localName === 'input' || t.localName === 'textarea' || t.isContentEditable === true);

  /**
   * @param {object} env
   * @param {any} env.doc
   * @param {any} env.win
   * @param {any} env.engine
   * @param {Host} [env.host]
   * @param {{ scopes?: any, inspector?: any, stats?: any, xray?: any }} [env.widgets]
   * @param {() => any} [env.getActiveClip]
   * @param {() => { frame: number, t: number }} [env.getFrame]
   * @param {Toast} [env.onToast]
   * @param {(t: number) => void} [env.onSeek]
   * @param {(tool: string) => void} [env.onBeforeInspect]
   * @param {() => boolean} [env.isSingle]
   * @param {boolean} [env.listen]
   */
  function createInspectionController(env) {
    const { doc, win, engine } = env;
    const widgets = env.widgets || {};
    const toast = env.onToast || noop;
    const onSeek = env.onSeek || noop;
    const before = env.onBeforeInspect || noop;
    const clip = env.getActiveClip || (() => 0);
    const frameNow = env.getFrame || (() => ({ frame: 0, t: 0 }));
    const isSingle = env.isSingle || (() => true);
    const has = (/** @type {string} */ name) => !!engine && typeof engine[name] === 'function';

    let scope = -1;
    let inspector = -1;
    let statsOn = false;
    /** @type {any} */
    let statsTimer = 0;
    let xrayOn = false;
    /** @type {any[] | null} */
    let packets = null;
    /** @type {Promise<any[] | null | undefined> | null} */
    let packetsLoading = null;
    let packetsClip = /** @type {any} */ (null);
    // Bumped on a clip change and on dispose: an index request that started before answers nobody.
    let packetsReq = 0;
    let disposed = false;

    let statsEl = widgets.stats || (typeof doc.getElementById === 'function' ? doc.getElementById('stats') : null);
    if (!statsEl) {
      statsEl = doc.createElement('pre');
      statsEl.id = 'stats';
      statsEl.className = 'stats';
      statsEl.hidden = true;
      doc.body.appendChild(statsEl);
    }

    function setScope(/** @type {number} */ m) {
      scope = m;
      if (widgets.scopes && widgets.scopes.setMode) widgets.scopes.setMode(m < 0 ? null : SCOPE_MODES[m]);
    }
    function cycleScopes() {
      before('scopes');
      setScope(scope + 1 >= SCOPE_MODES.length ? -1 : scope + 1);
      toast(scope < 0 ? 'Scopes off' : SCOPE_NAMES[SCOPE_MODES[scope]]);
    }

    function setInspector(/** @type {number} */ m) {
      inspector = m;
      if (widgets.inspector && widgets.inspector.setMode) widgets.inspector.setMode(m < 0 ? null : INSPECTOR_MODES[m]);
    }
    function cycleInspector() {
      before('inspector');
      const next = inspector + 1 >= INSPECTOR_MODES.length ? -1 : inspector + 1;
      setInspector(next);
      toast(next === 0 ? 'Pixel inspector: click copies the value (X again: no loupe)'
        : next === 1 ? 'Pixel inspector without loupe' : 'Pixel inspector off');
    }
    /** (x, y) are picture coordinates. @param {number} x @param {number} y */
    function pickAt(x, y) {
      if (inspector < 0) return false;
      if (!has('pixelAt')) { toast('Pixel values are not available for this video'); return true; }
      /** @type {any} */
      const px = attempt(() => engine.pixelAt(clip(), x, y));
      const text = px && (typeof px === 'string' ? px : px.text);
      if (!text) { toast('No pixel here'); return true; }
      if (env.host) env.host.postMessage({ type: 'copyText', text });
      toast('Pixel value copied');
      return true;
    }

    function drawStats() {
      if (!statsOn) return;
      try { statsEl.textContent = String(engine.statsText(clip())); } catch (e) { statsEl.textContent = `stats: ${errText(e)}`; }
    }
    function stopStats() { if (statsTimer) win.clearInterval(statsTimer); statsTimer = 0; }
    /** @param {boolean} [on] */
    function toggleStats(on) {
      const want = on === undefined ? !statsOn : !!on;
      if (want && !has('statsText')) { toast('Stats are not available for this video'); return; }
      statsOn = want;
      statsEl.hidden = !statsOn;
      stopStats();
      if (statsOn) { drawStats(); statsTimer = win.setInterval(drawStats, STATS_MS); }
    }

    function dropPackets() {
      packetsReq++;
      packets = null;
      packetsLoading = null;
      packetsClip = null;
    }
    /**
     * Resolves `undefined` when the answer came too late (clip changed, page gone): callers then do nothing.
     * @returns {Promise<any[] | null | undefined>}
     */
    function loadPackets() {
      const clipId = clip();
      // Compare can change the active tile without a refresh: another clip's index is not this one's.
      if (packetsClip !== clipId && (packets || packetsLoading)) dropPackets();
      if (packets) return Promise.resolve(packets);
      if (!has('packetIndex')) return Promise.resolve(null);
      if (!packetsLoading) {
        const req = packetsReq;
        // A current-generation answer for a clip no longer shown frees the slot, so returning to that clip asks again.
        const current = () => {
          if (disposed || req !== packetsReq) return false;
          if (clip() === clipId) return true;
          packetsLoading = null;
          packetsClip = null;
          return false;
        };
        packetsClip = clipId;
        packetsLoading = Promise.resolve().then(() => engine.packetIndex(clipId)).then(
          (list) => {
            if (!current()) return undefined;
            packets = Array.isArray(list) ? list : null;
            packetsLoading = null;
            return packets;
          },
          () => {
            if (!current()) return undefined;
            packetsLoading = null;
            return null;
          });
      }
      return packetsLoading;
    }
    /** @param {boolean} [on] @returns {Promise<void>} */
    function toggleXray(on) {
      const want = on === undefined ? !xrayOn : !!on;
      if (want && !has('packetIndex')) {
        toast('Codec X-ray needs the built-in decoder engine (not used for this file)');
        return Promise.resolve();
      }
      xrayOn = want;
      toast(xrayOn ? 'Codec X-ray on (Shift+X)' : 'Codec X-ray off');
      if (!xrayOn) { if (widgets.xray && widgets.xray.hide) widgets.xray.hide(); return Promise.resolve(); }
      return loadPackets().then((list) => {
        if (list === undefined) return; // a late answer for another clip
        if (xrayOn && widgets.xray && widgets.xray.show) widgets.xray.show(list || []);
      });
    }
    /** @param {number} dir @returns {Promise<void>} */
    function stepKey(dir) {
      if (!has('packetIndex')) { toast('Keyframe steps need the built-in decoder engine'); return Promise.resolve(); }
      return loadPackets().then((list) => {
        if (list === undefined) return; // a late answer for another clip: never seek this one
        const keys = (list || []).filter((p) => p && p.key).map((p) => Number(p.t)).filter(Number.isFinite)
          .sort((a, b) => a - b);
        if (!keys.length) { toast('No keyframe index for this file'); return; }
        const cur = frameNow().t;
        const eps = 1e-6;
        const target = dir > 0 ? keys.find((t) => t > cur + eps) : [...keys].reverse().find((t) => t < cur - eps);
        if (target === undefined) { toast(dir > 0 ? 'No later keyframe' : 'No earlier keyframe'); return; }
        onSeek(target);
      });
    }
    /** @param {number} dir */
    function stepChapter(dir) {
      /** @type {any[]} */
      const ch = has('chapters') ? attempt(() => engine.chapters(clip()), []) || [] : [];
      if (!ch.length) { toast('No chapters in this file'); return; }
      const cur = frameNow().t;
      let target = null;
      if (dir > 0) target = ch.find((c) => c.start > cur + 0.05);
      else for (let i = ch.length - 1; i >= 0; i--) if (ch[i].start < cur - 1) { target = ch[i]; break; }
      if (!target) { if (dir < 0) { onSeek(0); toast('Start'); } else toast('Last chapter'); return; }
      onSeek(Math.max(0, target.start));
      const n = ch.indexOf(target) + 1;
      toast(target.title ? `Chapter ${n}: ${target.title}` : `Chapter ${n}`);
    }

    // Esc closes the inspector, then the scopes, then X-ray (the production order).
    function handleEscape() {
      if (inspector >= 0) { setInspector(-1); toast('Pixel inspector off'); return true; }
      if (scope >= 0) { setScope(-1); toast('Scopes off'); return true; }
      if (xrayOn) { toggleXray(false); return true; }
      return false;
    }

    /** @param {any} e */
    function handleKey(e) {
      const altGr = !!(e.getModifierState && e.getModifierState('AltGraph'));
      if (e.metaKey || (!altGr && (e.ctrlKey || e.altKey)) || typing(e.target)) return false;
      switch (e.key) {
        case 'Escape': return handleEscape();
        case 'w': case 'W': if (e.shiftKey) return false; cycleScopes(); return true;
        case 'x': if (e.shiftKey || !isSingle()) return false; cycleInspector(); return true;
        case 'X': if (e.shiftKey) { toggleXray(); return true; } if (!isSingle()) return false; cycleInspector(); return true;
        case 'I': if (!e.shiftKey) return false; toggleStats(); return true;
        case '{': stepKey(-1); return true;
        case '}': stepKey(1); return true;
        case 'PageUp': stepChapter(-1); return true;
        case 'PageDown': stepChapter(1); return true;
        default: return false;
      }
    }
    /** @param {any} e */
    function onKeyDown(e) { if (!e.defaultPrevented && handleKey(e)) e.preventDefault(); }
    const listen = env.listen !== false;
    if (listen) doc.addEventListener('keydown', onKeyDown);

    return {
      handleKey, handleEscape, cycleScopes, cycleInspector, toggleStats, toggleXray, stepKey, stepChapter, pickAt,
      /** @param {{ clipChanged?: boolean }} [o] */
      refresh(o = {}) {
        if (o.clipChanged) { dropPackets(); if (xrayOn) toggleXray(true); }
        drawStats();
        if (scope >= 0) setScope(scope);
      },
      isAnyOpen: () => scope >= 0 || inspector >= 0 || statsOn || xrayOn,
      getState: () => ({
        scopes: scope < 0 ? null : SCOPE_MODES[scope],
        inspector: inspector < 0 ? null : INSPECTOR_MODES[inspector],
        stats: statsOn, xray: xrayOn,
      }),
      dispose() {
        disposed = true;
        dropPackets();
        stopStats();
        if (listen) doc.removeEventListener('keydown', onKeyDown);
      },
    };
  }

  // Odd: the centre pixel is the cursor. Same values as media/inspect.js.
  const LOUPE_PX = 15;
  const LOUPE_SCALE = 8;
  // Same threshold as media/inspect.js: 8 CSS px per video pixel.
  const GRID_AT = 8;
  /** @param {number} r @param {number} g @param {number} b */
  const hexOf = (r, g, b) => `#${[r, g, b].map((c) => c.toString(16).padStart(2, '0')).join('').toUpperCase()}`;

  /**
   * @typedef {{ rect: { left: number, top: number, width: number, height: number }, width: number, height: number }} PixelTarget
   * @typedef {{ y: number, u: number, v: number, depth: number }} Yuv
   * @typedef {{ block?: ArrayLike<number> | null, rgb?: number[] | null, yuv?: Yuv | Promise<Yuv | null> | null,
   *   rot?: number }} PixelRead
   */
  /**
   * @param {object} env
   * @param {any} env.doc
   * @param {any} [env.win]
   * @param {any} env.stageEl
   * @param {() => PixelTarget | null} env.getTarget
   * @param {(x: number, y: number) => PixelRead | null} env.read
   * @param {() => boolean} [env.gridAllowed]
   */
  function createPixelInspector(env) {
    const { doc, stageEl } = env;
    const win = env.win || {};
    const gridAllowed = env.gridAllowed || (() => true);
    /** @param {string} tag @param {string} id */
    const own = (tag, id) => {
      let e = typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
      if (!e) {
        e = doc.createElement(tag);
        e.id = id;
        stageEl.appendChild(e);
      }
      e.hidden = true;
      return e;
    };
    const grid = own('div', 'pxgrid');
    const readout = own('div', 'pxread');
    const loupe = doc.createElement('canvas');
    loupe.width = LOUPE_PX * LOUPE_SCALE;
    loupe.height = LOUPE_PX * LOUPE_SCALE;
    loupe.className = 'loupe';
    const text = doc.createElement('div');
    readout.appendChild(loupe);
    readout.appendChild(text);
    /** @type {any} */
    let tile = null;

    /** @type {'loupe' | 'readout' | null} */
    let mode = null;
    /** @type {{ x: number, y: number } | null} */
    let mouse = null;
    let queued = false;
    let seq = 0;
    /** @type {{ x: number, y: number, text: string } | null} */
    let last = null;
    let disposed = false;

    const hide = () => { readout.hidden = true; last = null; };
    /** @param {any} e */
    const onMove = (e) => {
      if (e.pointerType === 'touch') return;
      mouse = { x: e.clientX, y: e.clientY };
      if (!mode || queued) return;
      queued = true;
      if (typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(() => { queued = false; pick(); });
      else { queued = false; pick(); }
    };
    const onLeave = () => { mouse = null; if (mode) hide(); };
    stageEl.addEventListener('pointermove', onMove);
    stageEl.addEventListener('pointerleave', onLeave);

    /** @param {ArrayLike<number>} block @param {number} sum */
    function drawLoupe(block, sum) {
      const ImageDataCtor = win.ImageData || /** @type {any} */ (globalThis).ImageData;
      const lctx = typeof loupe.getContext === 'function' ? loupe.getContext('2d') : null;
      if (!ImageDataCtor || !lctx) { loupe.hidden = true; return; }
      if (!tile) {
        tile = doc.createElement('canvas');
        tile.width = LOUPE_PX;
        tile.height = LOUPE_PX;
      }
      const tctx = typeof tile.getContext === 'function' ? tile.getContext('2d') : null;
      if (!tctx) { loupe.hidden = true; return; }
      tctx.putImageData(new ImageDataCtor(new Uint8ClampedArray(block), LOUPE_PX, LOUPE_PX), 0, 0);
      lctx.imageSmoothingEnabled = false;
      lctx.clearRect(0, 0, loupe.width, loupe.height);
      lctx.drawImage(tile, 0, 0, loupe.width, loupe.height);
      const m = (LOUPE_PX >> 1) * LOUPE_SCALE;
      lctx.strokeStyle = sum > 382 ? '#000' : '#fff';
      lctx.strokeRect(m + 0.5, m + 0.5, LOUPE_SCALE - 1, LOUPE_SCALE - 1);
    }

    function pick() {
      if (disposed || !mode || !mouse) return;
      const t = attempt(() => env.getTarget());
      if (!t || !(t.rect.width > 0 && t.rect.height > 0) || !(t.width > 0 && t.height > 0)) { hide(); return; }
      const x = Math.floor(((mouse.x - t.rect.left) / t.rect.width) * t.width);
      const y = Math.floor(((mouse.y - t.rect.top) / t.rect.height) * t.height);
      if (x < 0 || y < 0 || x >= t.width || y >= t.height) { hide(); return; }
      /** @type {PixelRead | null} */
      const px = attempt(() => env.read(x, y));
      const c = ((LOUPE_PX >> 1) * LOUPE_PX + (LOUPE_PX >> 1)) * 4;
      const block = px && px.block && px.block.length >= LOUPE_PX * LOUPE_PX * 4 ? px.block : null;
      const rgb = block ? [block[c], block[c + 1], block[c + 2]] : px && px.rgb ? px.rgb : null;
      if (!rgb) { hide(); return; }
      const [R, G, B] = rgb;
      const rot = (px && px.rot) || 0;
      const lines = [`x ${x}  y ${y}${rot ? `  (turned ${rot}°)` : ''}`, `RGB ${R} ${G} ${B}  ${hexOf(R, G, B)}`];
      const yuv = px ? px.yuv : null;
      const mine = ++seq;
      if (yuv && typeof (/** @type {any} */ (yuv)).then === 'function') {
        /** @type {Promise<Yuv | null>} */ (yuv).then((v) => {
          if (!v || disposed || mine !== seq || readout.hidden) return;
          text.textContent += `\nYUV ${v.y} ${v.u} ${v.v}  ${v.depth}-bit`;
        }, noop);
      } else if (yuv) {
        const v = /** @type {Yuv} */ (yuv);
        lines.push(`YUV ${v.y} ${v.u} ${v.v}  ${v.depth}-bit`);
      }
      text.textContent = lines.join('\n');
      last = { x, y, text: lines.join(' ') };
      loupe.hidden = mode !== 'loupe' || !block;
      if (!loupe.hidden && block) drawLoupe(block, R + G + B);
      readout.hidden = false;
      const sr = stageEl.getBoundingClientRect();
      const bw = readout.offsetWidth || 0;
      const bh = readout.offsetHeight || 0;
      let left = mouse.x - sr.left + 18;
      let top = mouse.y - sr.top + 18;
      if (left + bw > sr.width - 4) left = mouse.x - sr.left - bw - 18;
      if (top + bh > sr.height - 4) top = mouse.y - sr.top - bh - 18;
      readout.style.left = `${Math.max(4, left)}px`;
      readout.style.top = `${Math.max(4, top)}px`;
    }

    function layoutGrid() {
      const t = attempt(() => env.getTarget());
      const k = t && t.width > 0 ? t.rect.width / t.width : 0;
      if (!t || !(k >= GRID_AT) || !gridAllowed()) { grid.hidden = true; return; }
      const sr = stageEl.getBoundingClientRect();
      const r = { x: t.rect.left - sr.left, y: t.rect.top - sr.top, w: t.rect.width, h: t.rect.height };
      const x0 = Math.max(0, r.x);
      const y0 = Math.max(0, r.y);
      const x1 = Math.min(sr.width, r.x + r.w);
      const y1 = Math.min(sr.height, r.y + r.h);
      if (x1 <= x0 || y1 <= y0) { grid.hidden = true; return; }
      const s = grid.style;
      s.left = `${x0}px`;
      s.top = `${y0}px`;
      s.width = `${x1 - x0}px`;
      s.height = `${y1 - y0}px`;
      s.backgroundSize = `${r.w / t.width}px ${r.h / /** @type {number} */ (t.height)}px`;
      s.backgroundPosition = `${r.x - x0}px ${r.y - y0}px`;
      grid.hidden = false;
    }

    return {
      /** @param {string | null} m */
      setMode(m) {
        mode = m === 'loupe' || m === 'readout' ? m : null;
        if (stageEl.classList) stageEl.classList.toggle('inspecting', !!mode);
        if (!mode) hide(); else if (mouse) pick();
      },
      refresh() { layoutGrid(); if (mode && mouse) pick(); },
      pick,
      getState: () => ({ mode, grid: !grid.hidden, shown: !readout.hidden, text: readout.hidden ? '' : text.textContent, last }),
      dispose() {
        disposed = true;
        stageEl.removeEventListener('pointermove', onMove);
        stageEl.removeEventListener('pointerleave', onLeave);
        for (const e of [grid, readout]) if (e.parentNode) e.parentNode.removeChild(e);
      },
    };
  }

  const EXPORT_FRAME_TIMEOUT_MS = 20000;

  /** @param {number} t seconds */
  function fmtStamp(t) {
    const ms = Math.max(0, Math.round((Number(t) || 0) * 1000));
    const h = Math.floor(ms / 3600000);
    const m = Math.floor(ms / 60000) % 60;
    const s = Math.floor(ms / 1000) % 60;
    const frac = String(ms % 1000).padStart(3, '0');
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}.${frac}` : `${m}:${ss}.${frac}`;
  }

  /**
   * @typedef {object} FrameContext
   * @property {any} [clipId]
   * @property {number} frame 0-based
   * @property {number} t seconds
   * @property {number} [fps]
   * @property {boolean} [transcoded]
   * @property {boolean} [compare]
   * @property {any} [page]
   */
  /**
   * @param {object} env
   * @param {any} [env.win]
   * @param {any} env.engine
   * @param {Host} env.host
   * @param {(clipId?: any) => FrameContext | null} env.getContext
   * @param {Toast} [env.onToast]
   * @param {(clipId?: any) => void} [env.onPause]
   * @param {(what: string) => void} [env.onBeforeSnapshot]
   * @param {(kind: string) => any} [env.getRange]
   * @param {() => Array<{ clipId: string, range: any }> | null} [env.getClipRanges]
   * @param {(range: any) => void} [env.onRefuse]
   * @param {(text: string) => void} [env.log]
   */
  function createFrameExportController(env) {
    const win = env.win || {};
    const { engine, host } = env;
    const toast = env.onToast || noop;
    const pause = env.onPause || noop;
    const before = env.onBeforeSnapshot || noop;
    const log = env.log || noop;
    const G = /** @type {any} */ (globalThis);
    const BlobCtor = win.Blob || G.Blob;
    const AbortCtor = win.AbortController || G.AbortController;
    // Called as methods: a window's timers need their `this`.
    const timers = win.setTimeout ? win : G;
    const setT = (/** @type {() => void} */ fn, /** @type {number} */ ms) => timers.setTimeout(fn, ms);
    const clearT = (/** @type {any} */ id) => timers.clearTimeout(id);
    let exportAbort = new AbortCtor();
    let disposed = false;
    /** @type {Promise<void>} */
    let exportChain = Promise.resolve();

    /** @param {any} clipId */
    const ctxOf = (clipId) => env.getContext(clipId) || null;
    /** @param {any} ctx @param {any} m */
    const tag = (ctx, m) => (ctx && ctx.page !== undefined ? { ...m, page: ctx.page } : m);
    /** @param {any} x @returns {Promise<Uint8Array>} */
    async function bytesOf(x) {
      if (x instanceof Uint8Array) return x;
      if (x && typeof x.arrayBuffer === 'function') return new Uint8Array(await x.arrayBuffer());
      if (x instanceof ArrayBuffer) return new Uint8Array(x);
      throw new Error('no picture');
    }

    /**
     * The frame number is taken before any await: stepping meanwhile must not relabel this frame's pixels.
     * @param {any} clipId @param {string} what
     */
    async function grab(clipId, what) {
      const ctx = ctxOf(clipId);
      if (!ctx) return null;
      if (!engine || typeof engine.snapshot !== 'function') { toast('Frames cannot be saved from this video'); return null; }
      const frame = ctx.frame;
      const pic = await engine.snapshot(ctx.clipId !== undefined ? ctx.clipId : clipId);
      if (!pic) return null;
      const now = ctxOf(clipId);
      if (!now || now.frame !== frame) { toast(`${what} cancelled: the frame changed`, 2000); return null; }
      return { frame, pic, ctx };
    }

    /** @param {any} [clipId] @returns {Promise<boolean>} */
    async function saveFrame(clipId) {
      before('save');
      pause(clipId);
      const got = await grab(clipId, 'Save');
      if (!got) return false;
      host.postMessage(tag(got.ctx, { type: 'saveFrame', frame: got.frame, data: await bytesOf(got.pic) }));
      return true;
    }
    /** @param {any} [clipId] @returns {Promise<boolean>} */
    async function copyFrame(clipId) {
      before('copy');
      pause(clipId);
      let got = null;
      try {
        got = await grab(clipId, 'Copy');
        if (!got) return false;
        const blob = BlobCtor && got.pic instanceof BlobCtor ? got.pic : new BlobCtor([await bytesOf(got.pic)], { type: 'image/png' });
        const clipboard = win.navigator && win.navigator.clipboard;
        if (!clipboard || typeof win.ClipboardItem !== 'function') throw new Error('no clipboard');
        await clipboard.write([new win.ClipboardItem({ 'image/png': blob })]);
        const what = got.ctx.compare ? 'View' : 'Frame';
        if (got.ctx.transcoded) toast(`${what} copied with transcoded pixels. For the original, see About.`, 4000);
        else toast(`${what} copied`);
        return true;
      } catch (e) {
        log(`clipboard refused: ${errText(e)}`);
        toast('Copy not allowed here; saving instead');
        return saveFrame(clipId);
      }
    }
    /** @param {any} [clipId] */
    function copyTimestamp(clipId) {
      const ctx = ctxOf(clipId);
      if (!ctx) return false;
      host.postMessage({ type: 'copyText', text: fmtStamp(ctx.t) });
      toast('Timestamp copied');
      return true;
    }
    /** @param {any} [clipId] */
    function copyLink(clipId) {
      const ctx = ctxOf(clipId);
      if (!ctx) return false;
      const t = ctx.fps ? (ctx.frame + 0.5) / ctx.fps : ctx.t;
      host.postMessage(tag(ctx, { type: 'copyLink', frame: ctx.frame + 1, t: Math.round(t * 1e4) / 1e4 }));
      return true;
    }

    /**
     * @param {'exportRange' | 'clipRange' | 'ffmpegRange'} kind
     * @param {boolean} [promptInHost]
     */
    function exportAb(kind, promptInHost = false) {
      const ranges = kind === 'clipRange' && env.getClipRanges ? env.getClipRanges() : null;
      if (ranges && ranges.length) {
        const ctx = ctxOf(undefined);
        const own = ranges.find((/** @type {any} */ r) => ctx && r.clipId === ctx.clipId) || ranges[0];
        host.postMessage(tag(ctx, { type: kind, range: own.range, ranges }));
        return true;
      }
      const range = env.getRange ? env.getRange(kind) : null;
      if (!range && !promptInHost) { toast('Set an A–B range first (A, B)'); return false; }
      if (kind === 'clipRange' && range && range.native) { if (env.onRefuse) env.onRefuse(range); return false; }
      host.postMessage(tag(ctxOf(undefined), { type: kind, range: range || null }));
      return true;
    }

    /**
     * Resolves the frame on screen (VFR may land on a neighbour): the host names files from it.
     * @param {any} clipId @param {number} k @param {AbortSignal} signal @returns {Promise<number | null>}
     */
    function showFrame(clipId, k, signal) {
      pause(clipId);
      if (!engine || typeof engine.showFrame !== 'function') return Promise.reject(new Error('cannot show frames'));
      return new Promise((resolve) => {
        let done = false;
        /** @param {number | null} f */
        const finish = (f) => {
          if (done) return;
          done = true;
          clearT(timer);
          signal.removeEventListener('abort', cancel);
          resolve(f);
        };
        const cancel = () => finish(null);
        const timer = setT(() => finish(null), EXPORT_FRAME_TIMEOUT_MS);
        signal.addEventListener('abort', cancel, { once: true });
        Promise.resolve().then(() => engine.showFrame(clipId, k, { signal })).then(
          (f) => finish(typeof f === 'number' ? f : null), () => finish(null));
      });
    }
    /** One at a time, in order. @param {any} id @param {number} k */
    function exportGrab(id, k) {
      const signal = exportAbort.signal;
      const run = async () => {
        if (signal.aborted) return;
        const ctx = ctxOf(undefined);
        try {
          if (!ctx) throw new Error('no video');
          before('export');
          const shown = await showFrame(ctx.clipId, k, signal);
          if (signal.aborted) return;
          if (shown === null) throw new Error(`frame ${k + 1} did not show`);
          if (!engine || typeof engine.snapshot !== 'function') throw new Error('no picture');
          const pic = await engine.snapshot(ctx.clipId);
          if (!pic) throw new Error('no picture');
          const data = await bytesOf(pic);
          if (!signal.aborted) host.postMessage(tag(ctx, { type: 'exportFrame', id, frame: shown, data }));
        } catch (e) {
          if (!signal.aborted) host.postMessage(tag(ctx, { type: 'exportFrame', id, frame: k, error: errText(e) }));
        }
      };
      exportChain = exportChain.then(run, run);
      return exportChain;
    }
    function cancelExport() {
      exportAbort.abort();
      if (!disposed) exportAbort = new AbortCtor();
    }

    /** @param {any} m */
    function onHostMessage(m) {
      if (!m || disposed) return false;
      const ctx = ctxOf(undefined);
      const mine = !ctx || ctx.page === undefined || m.page === undefined || m.page === ctx.page;
      switch (m.type) {
        case 'abQuery':
          exportAb(m.then === 'clip' ? 'clipRange' : m.then === 'ffmpeg' ? 'ffmpegRange' : 'exportRange', true);
          return true;
        case 'exportGrab': if (mine) exportGrab(m.id, m.frame); return true;
        case 'exportEnd': return true;
        default: return false;
      }
    }

    return {
      saveFrame, copyFrame, copyTimestamp, copyLink, exportAb, exportGrab, cancelExport, onHostMessage,
      idle: () => exportChain,
      dispose() { disposed = true; exportAbort.abort(); },
    };
  }

  /**
   * @typedef {{ shownRel: number, markRel: number, synthetic: boolean, fps: number }} AbMarkInfo
   * @typedef {{ clipId: string, offset: number, fps: number, mark: AbMarkInfo | null }} AbTileInput
   * @typedef {{ rel: number, synthetic: boolean }} AbTileMark
   */

  /**
   * `t` / `pts` are minus the clock's offset; a tile's own time counts only within 1.5 frames of the clock's moment.
   * @param {{ clockId: string, tiles: AbTileInput[] }} o
   * @returns {{ t: number, pts: number, synthetic: boolean, tiles: Record<string, AbTileMark | null> } | null}
   */
  function captureAbMark({ clockId, tiles }) {
    const clock = tiles.find((x) => x.clipId === clockId);
    if (!clock || !clock.mark) return null;
    const t = clock.mark.shownRel - clock.offset;
    /** @type {Record<string, AbTileMark | null>} */
    const out = {};
    for (const x of tiles) {
      const m = x.mark;
      const fps = Number(x.fps) > 0 ? Number(x.fps) : (m && m.fps) || 30;
      out[x.clipId] = m && Number.isFinite(m.shownRel) && Number.isFinite(m.markRel)
        && Math.abs(m.shownRel - (t + x.offset)) <= 1.5 / fps ? { rel: m.markRel, synthetic: !!m.synthetic } : null;
    }
    return { t, pts: clock.mark.markRel - clock.offset, synthetic: !!clock.mark.synthetic, tiles: out };
  }

  /**
   * @param {{ a: number, b: number, synthetic?: boolean, clockId: string,
   *   tiles: Array<{ clipId: string, offset: number, fps: number, synthetic?: boolean,
   *     atA?: AbTileMark | null, atB?: AbTileMark | null }> }} o
   * @returns {Array<{ clipId: string, range: { a: number, b: number, early: number, native?: boolean } }>}
   */
  function compareClipRanges({ a, b, synthetic = false, clockId, tiles }) {
    return tiles.map((x) => {
      if (x.atA && x.atB) {
        const lo = Math.min(x.atA.rel, x.atB.rel), hi = Math.max(x.atA.rel, x.atB.rel);
        const syn = x.atA.synthetic || x.atB.synthetic;
        return { clipId: x.clipId, range: { a: lo, b: hi, early: 0, ...(syn ? { native: true } : {}) } };
      }
      const fps = Number(x.fps) > 0 ? Number(x.fps) : 30;
      const syn = synthetic || !!x.synthetic;
      return {
        clipId: x.clipId,
        range: { a: a + x.offset, b: b + x.offset, early: x.clipId === clockId ? 0 : 0.5 / fps, ...(syn ? { native: true } : {}) },
      };
    });
  }

  const api = {
    SCOPE_MODES, SCOPE_NAMES, INSPECTOR_MODES, STATS_MS, EXPORT_FRAME_TIMEOUT_MS,
    NOTICE_PRIORITY, NOTICE_OPEN_CLASS, LOUPE_PX, GRID_AT,
    createNoticeController, createCalloutController, shouldSuppressToast, createInspectionController, createPixelInspector,
    createFrameExportController, fmtStamp, captureAbMark, compareClipRanges,
  };
  // checkJs: end

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else /** @type {any} */ (globalThis).VpePlayerUiTools = api;
})();
