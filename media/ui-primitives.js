// @ts-check
'use strict';

(() => {
  // checkJs: start

  /**
   * @param {string} body
   * @param {number} [size]
   * @param {number} [sw]
   */
  const svg = (body, size = 18, sw = 1.6) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

  const ICONS = {
    split: svg('<rect x="4" y="5" width="16" height="14" rx="1.6"/><path d="M12 3v18"/>'),
    sync: svg('<rect x="4" y="6" width="11.5" height="4.2" rx="1.1"/><rect x="8.5" y="13.8" width="11.5" height="4.2" rx="1.1"/><path d="M12 3.5v17" stroke-dasharray="1.8 2.2"/>'),
    spotlight: svg('<rect x="3" y="4" width="18" height="10" rx="1.4"/><rect x="3" y="16" width="5" height="4" rx="0.8"/><rect x="9.5" y="16" width="5" height="4" rx="0.8"/><rect x="16" y="16" width="5" height="4" rx="0.8"/>'),
    grid: svg('<rect x="3.5" y="4" width="7.5" height="7" rx="1.2"/><rect x="13" y="4" width="7.5" height="7" rx="1.2"/><rect x="3.5" y="13" width="7.5" height="7" rx="1.2"/><rect x="13" y="13" width="7.5" height="7" rx="1.2"/>'),
    swap: svg('<path d="M7 7h12l-3-3M17 17H5l3 3"/>'),
    compare: svg('<rect x="2.5" y="4.5" width="19" height="15" rx="1.5"/><path d="M12 4.5v15"/>', 16),
    cmpPanel: svg('<path d="M9.5 6.5h10M9.5 12h10M9.5 17.5h10"/><circle cx="5.2" cy="6.5" r="0.9" fill="currentColor" stroke="none"/><circle cx="5.2" cy="12" r="0.9" fill="currentColor" stroke="none"/><circle cx="5.2" cy="17.5" r="0.9" fill="currentColor" stroke="none"/>'),
    expand: svg('<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>', 13, 2),
    collapse: svg('<path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/>', 13, 2),
    close: svg('<path d="M6 6l12 12M18 6L6 18"/>', 12, 2.1),
    plus: svg('<path d="M12 5v14M5 12h14"/>'),
    leave: svg('<path d="M10 17l-5-5 5-5M5 12h11a4 4 0 0 1 4 4v3"/>'),
    info: svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.2"/>', 13, 2),
    sound: svg('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M15.5 9a4 4 0 0 1 0 6M18.5 6.5a7.5 7.5 0 0 1 0 11"/>', 13, 1.9),
    muted: svg('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>', 13, 1.9),
    noAudio: svg('<path d="M4 9.5h3.5L12 6v12l-4.5-3.5H4z"/><path d="M3 3l18 18"/>', 13, 1.9),
    up: svg('<path d="M6 14l6-6 6 6"/>', 14, 2),
    down: svg('<path d="M6 10l6 6 6-6"/>', 14, 2),
  };

  /**
   * @param {any} k @param {string} label @param {boolean} on @param {() => void} run @param {any} [extra]
   */
  function switchRow(k, label, on, run, extra = {}) {
    const b = k.btn('row', label, run, { ...extra, aria: { role: 'switch', 'aria-checked': String(on), ...(extra.aria || {}) } });
    b.appendChild(k.sw(on));
    return b;
  }

  /**
   * @param {any} k @param {string} label @param {[string, string][]} options
   * @param {string} current @param {(value: string) => void} onPick @param {string} [ariaLabel]
   */
  function segmentedRow(k, label, options, current, onPick, ariaLabel = label) {
    const row = k.el('div', 'row static');
    row.appendChild(k.el('span', 'grow', label));
    const seg = k.el('div', 'seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', ariaLabel);
    for (const [value, text] of options) {
      seg.appendChild(k.btn('chip', text, () => onPick(value), { aria: { 'aria-pressed': String(current === value) } }));
    }
    row.appendChild(seg);
    return row;
  }

  const api = { svg, ICONS, switchRow, segmentedRow };
  // checkJs: end

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else /** @type {any} */ (globalThis).VpeUi = api;
})();
