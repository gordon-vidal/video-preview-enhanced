// @ts-check
'use strict';

(() => {
  // checkJs: start
  /**
   * @typedef {object} GridApi
   * @property {(clip: any, ref: any) => { key: string, value: string, diff: boolean }[]} tileStatsRows
   * @property {(i: number, letter: string, icon: string) => string} statsCloseHtml
   */

  const GLIDE_MS = 200;
  const GLIDE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';

  /** @param {GridApi | undefined} grid @returns {GridApi} */
  function resolveGrid(grid) {
    const g = grid || /** @type {any} */ (globalThis).CompareGrid;
    if (!g) throw new Error('player-ui-tiles: pass `grid` (media/compare-grid.js) or load it first');
    return g;
  }

  /** @param {any} win */
  function reducedMotion(win) {
    try { return !!(win && win.matchMedia && win.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch { return false; }
  }

  /**
   * Size glides by inline width / height, not scale, so names and buttons in a tile never stretch.
   * @param {{ doc?: Document, win: any, duration?: number }} opts
   */
  function createGlide({ win, duration = GLIDE_MS }) {
    /** @type {Map<HTMLElement, DOMRect>} */
    let before = new Map();
    /** @type {Set<HTMLElement>} */
    const active = new Set();
    /** @type {any[]} */
    const timers = [];
    const ms = () => (reducedMotion(win) ? 0 : duration);
    /** @param {HTMLElement} el */
    function settle(el) {
      el.style.transition = '';
      el.style.transform = '';
      active.delete(el);
    }
    return {
      /** @param {Iterable<HTMLElement>} cells */
      capture(cells) {
        before = new Map();
        for (const el of cells) before.set(el, el.getBoundingClientRect());
      },
      /** @param {Iterable<HTMLElement>} cells */
      play(cells) {
        const t = ms();
        let n = 0;
        for (const el of cells) {
          const a = before.get(el);
          if (!a) continue;
          const b = el.getBoundingClientRect();
          const dx = a.left - b.left, dy = a.top - b.top, dw = a.width - b.width, dh = a.height - b.height;
          if (t <= 0 || (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dw) < 0.5 && Math.abs(dh) < 0.5)) {
            settle(el);
            continue;
          }
          const sized = /px$/.test(el.style.width || '') && /px$/.test(el.style.height || '');
          const to = { width: el.style.width, height: el.style.height };
          el.style.transition = 'none';
          el.style.transform = `translate(${dx}px, ${dy}px)`;
          if (sized) { el.style.width = `${a.width}px`; el.style.height = `${a.height}px`; }
          void el.offsetWidth; // commit the start state before the transition
          const tr = (p) => `${p} ${t}ms ${GLIDE_EASE}`;
          el.style.transition = sized ? [tr('transform'), tr('width'), tr('height')].join(', ') : tr('transform');
          el.style.transform = '';
          if (sized) { el.style.width = to.width; el.style.height = to.height; }
          active.add(el);
          n++;
        }
        before = new Map();
        if (n) timers.push(win.setTimeout(() => { for (const el of [...active]) settle(el); }, t + 50));
        return n;
      },
      cancel() {
        for (const id of timers.splice(0)) win.clearTimeout(id);
        for (const el of [...active]) settle(el);
        before = new Map();
      },
      isActive: () => active.size > 0,
      duration: ms,
    };
  }

  /**
   * @typedef {object} TileMenuContext
   * @property {number} tile
   * @property {string} letter
   * @property {boolean} [playing]
   * @property {boolean} [isClock]
   * @property {boolean} [isSound]
   * @property {string} [offsetHint]
   * @property {string} [timeHint]
   * @property {boolean} [dense]
   * @property {boolean} [canAdd]
   */
  /** @param {TileMenuContext} c */
  function tileMenuItems(c) {
    const k = c.letter;
    return [
      { id: 'playPause', label: c.playing ? 'Pause' : 'Play', hint: 'Space' },
      null,
      { id: 'setClock', label: `${k} sets the clock`, checked: !!c.isClock },
      { id: 'setSound', label: `Sound from ${k}`, checked: !!c.isSound },
      { id: 'offset', label: `Offset of ${k}…`, hint: c.offsetHint || '' },
      null,
      { id: 'copyFrame', label: c.dense ? `Copy tile as shown (${k})` : `Copy frame (${k})` },
      { id: 'copyTime', label: `Copy timestamp (${k})`, hint: c.timeHint || '' },
      null,
      { id: 'replace', label: `Replace ${k}…` },
      { id: 'remove', label: `Remove ${k}` },
      ...(c.canAdd ? [{ id: 'add', label: 'Add video…' }] : []),
      { id: 'leave', label: 'Leave compare' },
      null,
      { id: 'keys', label: 'Keyboard shortcuts', hint: '?' },
      { id: 'settings', label: 'Settings…' },
    ];
  }

  /**
   * @param {object} o
   * @param {Document} o.doc
   * @param {any} o.win
   * @param {HTMLElement} o.menuEl
   * @param {(id: string, ctx: TileMenuContext) => void} o.onAction
   * @param {(info: { reason: string, target?: any }) => void} [o.onClose]
   * @param {any} [o.ui]
   */
  function createTileMenu({ doc, win, menuEl, onAction, onClose, ui }) {
    const prim = ui || /** @type {any} */ (globalThis).VpeUi;
    const fm = prim.createFloatingMenu({
      doc, win, menuEl, itemSelector: '.vpe-mi',
      onClose: (/** @type {{ reason: string, target?: any }} */ info) => {
        delete menuEl.dataset.tile;
        onClose?.(info);
      },
    });

    /** @param {number} x @param {number} y @param {TileMenuContext} ctx */
    function open(x, y, ctx) {
      menuEl.textContent = '';
      for (const it of tileMenuItems(ctx)) {
        if (!it) { menuEl.appendChild(prim.menuSep(doc)); continue; }
        const b = prim.menuItem(doc, { label: it.label, key: it.hint, checked: it.checked });
        b.dataset.action = it.id;
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          fm.close('action');
          onAction(it.id, ctx);
        });
        menuEl.appendChild(b);
      }
      menuEl.setAttribute('role', 'menu');
      menuEl.dataset.tile = String(ctx.tile);
      fm.openAt(x, y, { focusFirst: true });
    }

    return {
      open,
      close: () => fm.close('api'),
      isOpen: () => fm.isOpen(),
      dispose: () => fm.dispose(),
    };
  }

  /**
   * `baseClip` / `baseFacts` null: this is slot A.
   * @param {{ clip: any, facts: { rows: string[][] }, baseClip?: any, baseFacts?: { rows: string[][] } | null, grid?: GridApi }} o
   * @returns {{ label: string, value: string, diff: boolean }[]}
   */
  function tileStatsCardRows({ clip, facts, baseClip = null, baseFacts = null, grid }) {
    const g = resolveGrid(grid);
    const isBase = !baseFacts;
    const st = g.tileStatsRows(clip, isBase ? null : baseClip);
    const flag = (/** @type {string} */ key) => !!st.find((r) => r.key === key)?.diff;
    const framesRow = st.find((r) => r.key === 'Frames');
    const rows = [...facts.rows];
    if (framesRow && framesRow.value !== '—') rows.splice(1, 0, ['Frames', framesRow.value]);
    const ref = baseFacts ? new Map(baseFacts.rows.map((r) => [r[0], r[1]])) : null;
    return rows.map(([label, value]) => {
      let diff = false;
      if (!isBase) {
        if (label === 'Frames') diff = flag('Frames');
        else if (label === 'Picture') diff = flag('Size') || flag('FPS');
        else if (label === 'Video') diff = flag('Codec');
        else if (label === 'Quality') diff = !!(ref && ref.has(label) && ref.get(label) !== value);
      }
      return { label, value, diff };
    });
  }

  /**
   * @param {object} o
   * @param {Document} o.doc
   * @param {HTMLElement} [o.el]
   * @param {number} [o.index]
   * @param {any} o.clip
   * @param {{ title: string, sub?: string, rows: string[][] }} o.facts
   * @param {any} [o.baseClip]
   * @param {{ rows: string[][] } | null} [o.baseFacts]
   * @param {string} o.letter
   * @param {string} [o.closeIcon]
   * @param {GridApi} [o.grid]
   * @param {(index: number) => void} [o.onClose]
   * @param {HTMLElement} [o.focusRoot]
   */
  function renderTileStatsCard(o) {
    const { doc, facts, letter } = o;
    const grid = resolveGrid(o.grid);
    const index = o.index ?? 0;
    const el = o.el || doc.createElement('div');
    el.classList.add('tile-stats');
    el.innerHTML = grid.statsCloseHtml(index, letter, o.closeIcon || '×');
    const top = doc.createElement('div');
    top.className = 'itop';
    const name = doc.createElement('div');
    name.className = 'iname';
    name.textContent = facts.title;
    top.appendChild(name);
    if (facts.sub) {
      const sub = doc.createElement('div');
      sub.className = 'isub';
      sub.textContent = facts.sub;
      top.appendChild(sub);
    }
    el.appendChild(top);
    const dl = doc.createElement('dl');
    dl.className = 'igrid';
    const rows = tileStatsCardRows({ clip: o.clip, facts, baseClip: o.baseClip, baseFacts: o.baseFacts, grid });
    for (const r of rows) {
      const dt = doc.createElement('dt');
      dt.textContent = r.label;
      const dd = doc.createElement('dd');
      dd.textContent = r.value;
      if (r.diff) dd.className = 'diff';
      dl.append(dt, dd);
    }
    el.appendChild(dl);
    const closeBtn = /** @type {HTMLElement} */ (el.querySelector('.tile-stats-close'));
    if (o.onClose && closeBtn) {
      const onClose = o.onClose;
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        onClose(index);
        // The caller rebuilds the overlay: look the pill's ⓘ up after, not before.
        /** @type {HTMLElement | null} */ (o.focusRoot?.querySelector(`.mute-mini[data-act="info"][data-i="${index}"]`) || null)?.focus();
      });
    }
    return { el, rows };
  }

  const moveArrowHandlers = {
    /** `direction`: -1 earlier, 1 later. @param {number[]} order @param {number} video @param {number} direction */
    target(order, video, direction) {
      const from = order.indexOf(video);
      const to = from + direction;
      return from < 0 || to < 0 || to >= order.length ? null : { from, to };
    },
    /** @param {ParentNode} root @param {number} video @param {number} direction */
    refocus(root, video, direction) {
      const sel = `[data-act="move"][data-i="${video}"]:not([disabled])`;
      const b = /** @type {HTMLElement | null} */ (root.querySelector(`${sel}[data-d="${direction}"]`) || root.querySelector(sel));
      b?.focus();
      return b;
    },
    /**
     * Read before the move: a mouse click does not leave the button focused.
     * @param {Document} doc @param {Element} el
     */
    wasFocused: (doc, el) => doc.activeElement === el,
  };

  const api = {
    GLIDE_MS, GLIDE_EASE, createGlide, tileMenuItems, createTileMenu, tileStatsCardRows, renderTileStatsCard, moveArrowHandlers,
  };
  // checkJs: end

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else /** @type {any} */ (globalThis).VpePlayerUiTiles = api;
})();
