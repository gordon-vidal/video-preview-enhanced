// @ts-check
'use strict';

(function (root) {
  // checkJs: start

  /** @typedef {{ postMessage: (msg: any) => void }} Host */
  const noop = () => {};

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
  const api = { createOverlayController, ACTIONS };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) /** @type {any} */ (root).VpePlayerUiLifecycle = api;
}(typeof self !== 'undefined' ? self : typeof window !== 'undefined' ? window : this));
