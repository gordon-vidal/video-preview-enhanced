// @ts-check
'use strict';

(function (root) {
  // checkJs: start

  /** @typedef {{ postMessage: (msg: any) => void }} Host */
  /** @typedef {{ kind: 'frame', frame: number, mode?: string } | { kind: 'time', seconds: number, mode?: string } | { kind: 'layout', mode: string }} OpenLink */

  const noop = () => {};
  const RESUME_MIN = 0.5;
  const RESUME_END_MARGIN = 1;

  /** @param {number} t */
  function defaultFormatTime(t) {
    const ms = Math.max(0, Math.round(t * 1000));
    const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
    const tail = `${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
    return h ? `${h}:${String(m).padStart(2, '0')}:${tail}` : `${m}:${tail}`;
  }

  /**
   * @param {{
   *   onSeek: (target: { frame: number } | { time: number }) => void,
   *   onSetLayout?: (mode: string) => void,
   *   onToast?: (text: string) => void,
   *   formatTime?: (t: number) => string,
   * }} opts
   */
  function createGotoAndResume({ onSeek, onSetLayout = noop, onToast = noop, formatTime = defaultFormatTime }) {
    /** @param {OpenLink} link */
    function go(link) {
      if (link.mode) onSetLayout(link.mode);
      if (link.kind === 'frame') {
        onSeek({ frame: link.frame });
        onToast(`Frame ${link.frame + 1}`);
      } else if (link.kind === 'time') {
        onSeek({ time: link.seconds });
        onToast(formatTime(link.seconds));
      }
    }

    /**
     * @param {{ link?: OpenLink | null, savedTime?: number, duration?: number }} a
     * @returns {{ kind: 'goto', paused: true, link: OpenLink } | { kind: 'resume', t: number } | { kind: 'start' }}
     */
    function applyOpenTarget({ link, savedTime, duration } = {}) {
      if (link && link.kind !== 'layout') {
        go(link);
        return { kind: 'goto', paused: true, link };
      }
      const t = Number(savedTime);
      const d = Number(duration);
      const nearEnd = Number.isFinite(d) && d > 0 && d - t < RESUME_END_MARGIN;
      if (Number.isFinite(t) && t > RESUME_MIN && !nearEnd) {
        onSeek({ time: t });
        onToast(`Resumed at ${formatTime(t)} (Home: start)`);
        return { kind: 'resume', t };
      }
      return { kind: 'start' };
    }

    return { applyOpenTarget, go };
  }

  const ACTIONS = { setupFfmpeg: 'Set up ffmpeg' };

  /**
   * @param {{
   *   doc: { createElement: (tag: string) => any },
   *   overlayEl: any, messageEl: any, hintEl: any, actionEl?: any,
   *   host: Host,
   *   onAnnounce?: (text: string) => void,
   * }} opts
   */
  function createOverlayController({ doc, overlayEl, messageEl, hintEl, actionEl, host, onAnnounce = noop }) {
    /** @type {{ id: string, label: string } | null} */
    let action = null;
    let lastAnnounced = '';
    let btn = actionEl || null;
    let wired = false;

    const button = () => {
      if (!btn) {
        btn = doc.createElement('button');
        btn.setAttribute('type', 'button');
        btn.className = 'overlay-action vpe-btn vpe-btn-main';
        overlayEl.appendChild(btn);
      }
      if (!wired) {
        wired = true;
        btn.addEventListener('click', (/** @type {any} */ e) => {
          if (e && e.stopPropagation) e.stopPropagation();
          if (!action || btn.disabled) return;
          btn.disabled = true;
          btn.textContent = 'Downloading…';
          host.postMessage({ type: 'action', id: action.id });
        });
      }
      return btn;
    };

    /** @param {string} text */
    const announce = (text) => {
      if (!text || text === lastAnnounced) return;
      lastAnnounced = text;
      onAnnounce(text);
    };

    /** @param {string | string[]} textOrLines */
    function renderMessage(textOrLines) {
      if (Array.isArray(textOrLines)) {
        const lines = textOrLines.map((x) => String(x)).filter(Boolean);
        messageEl.replaceChildren();
        for (const line of lines) {
          const div = doc.createElement('div');
          div.className = 'overlay-line';
          div.textContent = line;
          messageEl.appendChild(div);
        }
        return lines.join('. ');
      }
      const text = String(textOrLines || '');
      messageEl.textContent = text;
      return text;
    }

    /** @param {{ id: string, label: string } | null} a */
    function setAction(a) {
      action = a;
      if (!a) { if (btn) btn.hidden = true; return; }
      const b = button();
      b.hidden = false;
      b.disabled = false;
      b.textContent = a.label;
    }

    /**
     * @param {string | string[]} textOrLines
     * @param {string} [hint]
     */
    function showStatus(textOrLines, hint = '') {
      const text = renderMessage(textOrLines);
      hintEl.textContent = hint || '';
      overlayEl.classList.remove('error');
      setAction(null);
      overlayEl.hidden = !text;
      announce(hint ? `${text} ${hint}` : text);
    }

    /** @param {{ message: string, hint?: string, action?: string | { id: string, label?: string } | null }} e */
    function showError({ message, hint = '', action: act = null }) {
      const text = renderMessage(String(message || ''));
      hintEl.textContent = hint || '';
      overlayEl.classList.add('error');
      const id = typeof act === 'string' ? act : act && act.id;
      const label = (act && typeof act === 'object' && act.label) || (id && ACTIONS[/** @type {keyof typeof ACTIONS} */ (id)]);
      setAction(id && label ? { id, label } : null);
      overlayEl.hidden = !text;
      announce(hint ? `${text} ${hint}` : text);
    }

    function hide() {
      overlayEl.hidden = true;
      overlayEl.classList.remove('error');
      messageEl.textContent = '';
      hintEl.textContent = '';
      setAction(null);
      lastAnnounced = '';
    }

    /**
     * @param {any} msg
     * @param {{ started?: boolean }} [ctx]
     */
    function onHostMessage(msg, ctx = {}) {
      if (!msg) return false;
      if (msg.type === 'error') { showError({ message: msg.message, hint: msg.hint, action: msg.action || null }); return true; }
      if (msg.type === 'status') {
        if (!ctx.started && !overlayEl.hidden) showStatus(String(msg.text || ''));
        return true;
      }
      return false;
    }

    return { showStatus, showError, hide, onHostMessage, isShown: () => !overlayEl.hidden };
  }

  // checkJs: end
  const api = { createGotoAndResume, createOverlayController, defaultFormatTime, RESUME_MIN, RESUME_END_MARGIN, ACTIONS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).VpePlayerUiLifecycle = api;
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this));
