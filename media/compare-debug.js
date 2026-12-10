// @ts-check
'use strict';

(function () {
  // checkJs: start
  /**
   * @typedef {{x: number, y: number, w: number, h: number}} Box
   * @typedef {{add?: boolean, tiles?: number[], full: Box, pic: Box} & Box} Cell
   * @typedef {{
   *   cfg: {debug?: boolean, page: string},
   *   log: (message: string) => void,
   *   Grid: {gridFor: (count: number, mode: string) => {cols: number, rows: number}},
   *   N: number,
   *   maxTiles: () => number,
   *   st: {mode: string, dock: string, heroRatio: number, clock: number, sound: number, muted: boolean, split: number, order: number[],
   *     offsets: {v: number, unit: string}[], pic: {mode: string, zoom: number, cx: number, cy: number},
   *     rate: number, loop: boolean, sel: number, thresh: number},
   *   canvas: HTMLCanvasElement,
   *   stage: HTMLElement,
   *   cellsEl: HTMLElement,
   *   ui: Record<string, any>,
   *   controls: { show: (view: string) => void, closeAll: () => void,
   *     view: () => string | null },
   *   scanner: {start: () => void, running: boolean, found: {frame: number} | null},
   *   $: (id: string) => HTMLElement | null,
   *   getState: () => {tiles: any[], clock: any, cells: Cell[], hover: number | null, syncMode: boolean, statsIds: Set<number>},
   *   contextCount: () => number,
   *   setHover: (tile: number | null) => void,
   *   frameOf: (player: any) => number,
   *   fpsOf: (player: any) => number,
   *   synced: () => boolean,
   *   tileSize: () => {w: number, h: number},
   *   frameFactor: () => number,
   *   picState: () => {pct: number | null},
   *   setMode: (mode: string) => void,
   *   setDock: (dock: string) => void,
   *   setHeroRatio: (ratio: number) => void,
   *   setSyncMode: (on: boolean) => void,
   *   setOffset: (tile: number, value: number, unit: string) => void,
   *   setClock: (tile: number) => void,
   *   removeTile: (tile: number) => void,
   *   setSound: (tile: number) => void,
   *   step: (delta: number) => void,
   *   play: () => void,
   *   pause: () => void,
   *   seekClock: (time: number) => void,
   *   setRate: (rate: number) => void,
   *   setSplit: (position: number) => void,
   *   tileOr0: (tile: number) => number,
   *   leave: (tile: number) => void,
   * }} CompareDebugDeps
   */

  /**
   * Layout order (rows, then left to right), not DOM order: the page moves tile elements without reordering them.
   * Only the cells: #cells also holds the Spotlight splitter, the Split Wipe divider and the drag skeleton.
   * @param {ArrayLike<any>} children
   * @returns {any[][]}
   */
  function cellGroups(children) {
    const els = Array.from(children || []).filter((d) => d.classList && d.classList.contains('cell'));
    const px = (/** @type {any} */ v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
    const split = els.filter((d) => d.classList && d.classList.contains('split'));
    if (split.length) {
      const side = (/** @type {any} */ d) => (d.dataset && d.dataset.role === 'split-b' ? 1 : 0);
      return [split.slice().sort((a, b) => side(a) - side(b)), ...els.filter((d) => !split.includes(d)).map((d) => [d])];
    }
    const at = els.map((d, i) => {
      const st = d.style || {};
      let x = px(st.left), y = px(st.top);
      const lift = String(st.zIndex) === '5' && /translate\(\s*(-?[\d.]+)px,\s*(-?[\d.]+)px\)/.exec(String(st.transform || ''));
      if (lift) { x += Number(lift[1]); y += Number(lift[2]); }
      return { d, i, x, y };
    });
    // Half a pixel apart is the same row (layout rounding).
    at.sort((a, b) => (Math.abs(a.y - b.y) > 0.5 ? a.y - b.y : Math.abs(a.x - b.x) > 0.5 ? a.x - b.x : a.i - b.i));
    return at.map((e) => [e.d]);
  }

  /**
   * The Svelte stage's cells in layout order (rows, then left to right): its tiles (`data-tile`, lettered A, B, ...) and the
   * Add video button, never the ComparePanel list items that carry `data-tile` too.
   * @param {ParentNode | null} root
   * @returns {HTMLElement[]}
   */
  function stageCells(root) {
    const els = /** @type {HTMLElement[]} */ (Array.from(root ? root.querySelectorAll('[data-stage] > [data-tile], [data-stage] > [data-add-cell]') : []));
    const at = els.map((el, i) => ({ el, i, r: el.getBoundingClientRect() }));
    // Half a pixel apart is the same row (layout rounding).
    at.sort((a, b) => (Math.abs(a.r.top - b.r.top) > 0.5 ? a.r.top - b.r.top : Math.abs(a.r.left - b.r.left) > 0.5 ? a.r.left - b.r.left : a.i - b.i));
    return at.map((e) => e.el);
  }

  /** @param {CompareDebugDeps} deps */
  function install(deps) {
    const {
      cfg, log, Grid, N, maxTiles, st, canvas, stage, cellsEl, ui, controls,
      scanner, $, getState, contextCount, setHover,
      frameOf, fpsOf, synced, tileSize, frameFactor, picState, setMode, setDock, setHeroRatio, setSyncMode, setOffset,
      setClock, removeTile, setSound, step, play, pause, seekClock, setRate,
      setSplit, tileOr0, leave,
    } = deps;
    if (!cfg.debug) return;
    const ctl = (id) => { const e = ui[id]; return e && !e.standIn ? e : null; };
    const REQUIRED = ['cells', 'seek', 'play', 'prev', 'next', 'time', 'cog', 'cmpBtn', 'live'];
    const missingControls = () => REQUIRED.filter((id) => !ctl(id));
    let domPressed = false;
    const label = (e) => (e ? (e.textContent || '').replace(/\s+/g, ' ').trim() : '');
    const toastText = (e) => label(e && e.querySelector('[data-toast] > span, :scope > span') || e);

    function playbackState() {
      return {
        mode: st.mode, synced: synced(), stage: tileSize(),
        contexts: contextCount() + getState().tiles.filter((p) => p.gl?.gl).length,
        tiles: getState().tiles.map((p) => ({
          frame: p.shownT === null ? null : frameOf(p) + 1,
          playing: !!p.playing,
          decision: p.cfg?.native ? 'native' : p.vmode || null,
          transport: p.frameStream ? 'stream' : p.cfg?.native ? 'message' : null,
          size: [p.cv.width, p.cv.height],
        })),
      };
    }

    function report() {
      const { tiles, clock, cells, syncMode } = getState();
      const per = (f) => tiles.map(f).join(',');
      const g = Grid.gridFor(N, st.mode);
      log(`compare report n=${N} mode=${st.mode} dock=${st.dock} heroRatio=${st.heroRatio.toFixed(2)} syncMode=${syncMode} modes=${N > 2 ? 'spotlight,grid' : 'spotlight,grid,split'} canvas=${canvas.width}x${canvas.height} grid=${g.cols}x${g.rows} max=${maxTiles()} now=${Math.round(performance.now())}`
        + ` contexts=${contextCount() + tiles.filter((p) => p.gl && p.gl.gl).length}`
        + ` frame=${clock ? clock.currentFrame() + 1 : '-'} clock=${st.clock} sound=${st.sound} muted=${st.muted} split=${st.split.toFixed(3)} swap=${N === 2 && st.order[0] === 1}`
        + ` playing=${per((p) => (p.playing ? 1 : 0))} frames=${per((p) => (p.shownT === null ? '-' : frameOf(p) + 1))} shown=${per((p) => p.shownCount || 0)}`
        + ` pts=${per((p) => p.shownT === null ? '-' : p.rel(p.shownT).toFixed(6))} srcs=${per((p) => (p.shownT === null || !p.shownMarkTime ? '-' : p.shownMarkTime().toFixed(6)))} targets=${per((p) => p.startT === null ? '-' : p.rel(p.pauseT).toFixed(6))}`
        + ` synced=${synced()} native=${per((p) => (p.cfg.native ? 1 : 0))} heights=${per((p) => p.cv.height || 0)} fps=${per((p) => fpsOf(p).toFixed(2))}`
        + ` widths=${per((p) => p.cv.width || 0)} stage=${tileSize().w}x${tileSize().h}`
        + ` transport=${per((p) => p.frameStream ? 'stream' : p.cfg.native ? 'message' : '-')}`
        + ` gains=${per((p) => (p.gain ? p.gain.gain.value.toFixed(2) : 'x'))} audio=${per((p) => (p.info && p.info.audio ? 1 : 0))}`
        + ` offsets=${st.offsets.map((o) => `${o.v}${o.unit === 'ms' ? 'ms' : 'f'}`).join(',')} seekMax=${ui.seek.getAttribute('aria-valuemax')}`
        + ` picture=${st.pic.mode} zoom=${st.pic.zoom.toFixed(3)} cx=${st.pic.cx.toFixed(3)} cy=${st.pic.cy.toFixed(3)} factor=${frameFactor()} fulls=${cells.filter((c) => !c.add).map((c) => [c.full.x, c.full.y, c.full.w, c.full.h].map(Math.round).join('/')).join(';')} cells=${cells.filter((c) => !c.add).length} add=${cells.some((c) => c.add)} divider=${!!($('divider') && !$('divider').hidden)} panel=${controls.view() || '-'} menu=${!!ctl('menu')}`
        + ` rate=${st.rate} loop=${st.loop} scan=${scanner.running ? 'running' : scanner.found ? `found:${scanner.found.frame + 1}` : '-'}`);
    }
    function uiState() {
      const { cells, hover, syncMode, statsIds } = getState();
      const text = (e) => (e ? (e.textContent || '').replace(/\s+/g, ' ').trim() : '');
      const rect = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; };
      const shown = (e) => !!e && !e.hidden && (!e.closest || !e.closest('[hidden]')) && getComputedStyle(e).display !== 'none';
      const splitter = $('splitter');
      const addPop = $('addPop');
      const divider = $('divider');
      const groups = cellGroups(cellsEl.children);
      const all = (/** @type {any[]} */ g, /** @type {string} */ sel) => g.flatMap((d) => [...d.querySelectorAll(sel)]);
      const one = (/** @type {any[]} */ g, /** @type {string} */ sel) => all(g, sel)[0] || null;
      const svelteRoot = document.getElementById('vpe-svelte');
      const svelteEls = stageCells(svelteRoot);
      const svelteCells = () => svelteEls.map((d) => {
        const g = [d];
        const add = d.hasAttribute('data-add-cell');
        const letter = d.dataset.letter || '';
        const enlarge = one(g, '[data-tile-actions] button[aria-label^="Spotlight "], [data-tile-actions] button[aria-label^="Back to grid"]');
        const remove = one(g, 'button[aria-label^="Remove "]');
        const sound = one(g, '[data-tile-sound]');
        return {
          tile: add ? 'add' : letter ? String(letter.charCodeAt(0) - 65) : '', rect: rect(d),
          pills: all(g, '[data-tile-pill]').map((p) => text(p)), nudges: all(g, '[data-tile-offset]').map((n) => text(n)),
          moves: [], hasSpot: !!enlarge,
          enlarge: enlarge ? enlarge.getAttribute('aria-label') : null,
          hasRm: !!remove, rmConfirm: false, statsOpen: false,
          info: sound ? { pressed: sound.getAttribute('aria-pressed'), focused: sound === document.activeElement } : null,
          ended: false,
          pillRects: all(g, '[data-tile-pill]').map(rect), nudgeRects: all(g, '[data-tile-offset]').map(rect), moveRects: [],
          picRect: null, pics: all(g, '[data-canvas-slot]').map(rect), oor: false,
        };
      });
      return {
        missing: missingControls(),
        fullscreen: document.body.classList.contains('maxi'),
        notice: shown($('notice')) ? text($('noticeText')) : '',
        bar: {
          buttons: [...ui.bar.querySelectorAll('button')].filter(shown).map((b) => b.getAttribute('aria-label') || text(b)),
          time: text(ui.time), play: ui.play.getAttribute('aria-label'), mute: ctl('mute') ? ui.mute.title : null, rate: ctl('rate') ? text(ui.rate) : null,
          settingsPressed: ui.cog.getAttribute('aria-pressed'),
        },
        panel: !ctl('panel') ? null : {
          view: controls.view(), label: ui.panel.getAttribute('aria-label'), text: text(ui.panel),
          sliderRect: $('speedSlider') ? rect($('speedSlider')) : null,
          rows: [...ui.panel.querySelectorAll('button')].map((b) => ({ label: b.getAttribute('aria-label') || text(b), pressed: b.getAttribute('aria-pressed'), checked: b.getAttribute('aria-checked') })),
        },
        sheet: ctl('sheet') ? text(ui.sheet) : null,
        rail: /** @type {any} */ (window).vpeCompare?.railState?.() ?? null,
        active: document.activeElement?.id || document.activeElement?.getAttribute('aria-label'),
        menu: !ctl('menu') ? null : { label: ui.menu.getAttribute('aria-label'), tile: ui.menu.dataset.tileMenu || null, items: [...ui.menu.querySelectorAll('button')].map((b) => text(b.querySelector('span') || b)) },
        addPop: addPop && !addPop.hidden ? text(addPop) : null,
        cells: svelteEls.length ? svelteCells() : groups.map((g, gi) => {
          const d = g[0];
          return {
            tile: d.dataset.tile === undefined ? (d.classList.contains('add') ? 'add' : '') : d.dataset.tile, rect: rect(d),
            pills: all(g, '.pill').map((p) => text(p)), nudges: all(g, '.nudge').map((n) => text(n)),
            moves: all(g, '[data-act="move"]').map((/** @type {HTMLButtonElement} */ b) => ({
              label: b.getAttribute('aria-label'), disabled: b.disabled, focused: b === document.activeElement,
            })),
            hasSpot: !!one(g, '[data-act="spot"]'),
            enlarge: (() => { const b = one(g, '[data-act="enlarge"]'); return b ? b.getAttribute('title') : null; })(),
            hasRm: !!one(g, '[data-act="remove"]'),
            rmConfirm: !!one(g, '[data-act="remove"].confirm'),
            statsOpen: d.classList.contains('show-stats'),
            info: (() => { const b = one(g, '.mute-mini[data-act="info"]'); return b ? { pressed: b.getAttribute('aria-pressed'), focused: b === document.activeElement } : null; })(),
            ended: d.classList.contains('ended'),
            pillRects: all(g, '.pill').map(rect),
            nudgeRects: all(g, '.nudge').map(rect),
            moveRects: all(g, '.move button').map(rect),
            picRect: (() => { const c = cells[gi]; const o = cellsEl.getBoundingClientRect(); return c && c.pic ? [Math.round(o.left + c.pic.x), Math.round(o.top + c.pic.y), Math.round(c.pic.w), Math.round(c.pic.h)] : null; })(),
            pics: all(g, '.ov').map((o) => rect(o)), oor: !!one(g, '.oor:not([hidden])') || g.some((x) => x.classList.contains('ended')),
          };
        }),
        divider: divider && !divider.hidden ? { rect: rect(divider), value: divider.getAttribute('aria-valuenow') } : null,
        splitter: splitter && !splitter.hidden ? { rect: rect(splitter), value: splitter.getAttribute('aria-valuenow'), dir: splitter.classList.contains('v') ? 'v' : 'h' } : null,
        stage: rect(stage), toast: ctl('toast') ? toastText(ui.toast) : '',
        toastRect: ctl('toast') ? rect(ui.toast) : null, live: ctl('live') ? toastText(ui.live) : '', hover,
        syncMode, stats: [...statsIds],
        spotlight: { mode: st.mode, dock: st.dock, heroRatio: st.heroRatio },
        picture: {
          ...st.pic, factor: frameFactor(), pct: picState().pct, chip: ctl('picBtn') ? text(ui.picBtn) : null,
          pannable: !!stage.querySelector('[data-stage][data-pannable]'),
          tiles: cells.filter((c) => !c.add).map((c) => ({ tiles: c.tiles, box: [c.x, c.y, c.w, c.h], full: [c.full.x, c.full.y, c.full.w, c.full.h], pic: [c.pic.x, c.pic.y, c.pic.w, c.pic.h] })),
        },
      };
    }
    window.addEventListener('message', (e) => {
      const m = e.data;
      if (!m || m.type !== 'debug' || m.page !== cfg.page) return;
      switch (m.action) {
        case 'mode': setMode(m.mode); break;
        case 'dock': setDock(m.dock); break;
        case 'heroRatio': setHeroRatio(Number(m.ratio)); break;
        case 'syncMode': setSyncMode(!!m.on); break;
        case 'key': document.dispatchEvent(new KeyboardEvent('keydown', { key: m.key, shiftKey: !!m.shift, ctrlKey: !!m.ctrl, bubbles: true })); break;
        case 'offset': setOffset(m.tile, Number(m.v), m.unit === 'f' ? 'frames' : m.unit); break;
        case 'clock': setClock(m.tile); break;
        case 'remove': removeTile(Number(m.tile)); break;
        case 'sound': setSound(m.tile); break;
        case 'step': step(m.d || 1); break;
        case 'play': play(); break;
        case 'pause': pause(); break;
        case 'seek': pause(); seekClock(Number(m.t) || 0); break;
        case 'scrub': {
          ui.seek.value = String(Math.round(Number(ui.seek.max) * m.frac));
          ui.seek.dispatchEvent(new Event('input'));
          ui.seek.dispatchEvent(new Event('change'));
          break;
        }
        case 'rate': setRate(m.rate); break;
        case 'split': setSplit(Number(m.x)); break;
        case 'panel': if (m.view) controls.show(m.view); else controls.closeAll(); break;
        case 'select': st.sel = tileOr0(m.tile); break;
        case 'hover': setHover(m.tile === null || m.tile === undefined ? null : tileOr0(m.tile)); break;
        case 'menu': {
          const r = stage.getBoundingClientRect();
          const x = m.x !== undefined ? r.left + m.x * r.width : r.left + r.width / 2;
          const y = m.y !== undefined ? r.top + m.y * r.height : r.top + r.height / 2;
          const target = document.elementFromPoint(x, y) || stage;
          target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));
          break;
        }
        case 'menuPick': {
          const b = ctl('menu') && [...ui.menu.querySelectorAll('button')].find((x) => label(x.querySelector('span') || x).replace(/^✓ /, '').startsWith(m.label));
          if (b) /** @type {any} */ (b).click(); else log(`menuPick: no item ${m.label}`);
          break;
        }
        case 'click': {
          let el = m.sel ? document.querySelector(m.sel) : m.target ? ctl(m.target) : null;
          const name = (b) => (b.getAttribute('aria-label') || b.textContent || '').replace(/\s+/g, ' ').trim();
          for (const where of ['panel', 'menu', 'cells', 'bar']) if (!el && m.text && ctl(where)) el = [...ui[where].querySelectorAll('button')].find((b) => name(b).startsWith(m.text)) || null;
          if (el) /** @type {any} */ (el).click(); else log(`click: nothing for ${m.sel || m.target || m.text}`);
          break;
        }
        case 'drag': {
          const dv = $('divider');
          if (!dv || dv.hidden) { log('drag: no divider'); break; }
          const c = getState().cells[0];
          // The divider spans the letterboxed picture, not the whole cell.
          const o = cellsEl.getBoundingClientRect();
          const full = c.full || c.pic;
          const left = o.left + Math.max(c.x, full.x);
          const width = Math.min(c.x + c.w, full.x + full.w) - Math.max(c.x, full.x);
          const from = dv.getBoundingClientRect();
          const y = from.top + from.height / 2;
          const ev = (type, x) => dv.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 7, button: 0, isPrimary: true }));
          ev('pointerdown', from.left + from.width / 2);
          for (let k = 1; k <= 4; k++) ev('pointermove', left + width * (st.split + (m.x - st.split) * k / 4));
          ev('pointerup', left + width * m.x);
          break;
        }
        case 'dom': {
          const target = m.target === 'document' ? document : m.target ? $(m.target) || ctl(m.target) : document.elementFromPoint(m.x, m.y);
          if (!target) { log(`dom: nothing at ${m.x},${m.y}`); break; }
          if (m.ev === 'pointerdown') {
            const el = /** @type {Partial<Element>} */ (target);
            log(`dom target ${el.tagName}.${el.className} #${el.id}`);
          }
          const init = { bubbles: true, cancelable: true, clientX: m.x, clientY: m.y, button: m.button || 0, ctrlKey: !!m.ctrl, deltaY: m.deltaY || 0, buttons: m.buttons ?? (m.ev === 'pointerdown' || (domPressed && m.ev === 'pointermove') ? 1 : 0), pointerId: 1, isPrimary: true };
          if (m.ev === 'pointerdown' || m.ev === 'pointerup') domPressed = m.ev === 'pointerdown';
          target.dispatchEvent(new (/^wheel/.test(m.ev) ? WheelEvent : /^pointer/.test(m.ev) ? PointerEvent : MouseEvent)(m.ev, init));
          break;
        }
        case 'scan': if (m.thresh) st.thresh = Number(m.thresh); scanner.start(); break;
        case 'leave': leave(m.tile); break;
        case 'stageSize': { // CSS pixels, or device pixels with `physical`
          const dpr = m.physical ? window.devicePixelRatio || 1 : 1;
          stage.style.flex = m.w ? 'none' : '';
          stage.style.width = m.w ? `${m.w / dpr}px` : '';
          stage.style.height = m.h ? `${m.h / dpr}px` : '';
          break;
        }
        case 'report': setTimeout(report, m.delay || 400); break;
        case 'playbackState': log(`compare playback ${JSON.stringify({ id: m.id, ...playbackState() })}`); break;
        case 'ui': setTimeout(() => log(`compare ui ${JSON.stringify({ id: m.id, ...uiState() })}`), m.delay || 50); break;
        case 'a11y': {
          if (m.focus) { const f = document.querySelector(m.focus); if (f) /** @type {any} */ (f).focus(); }
          if (m.click) { const c = document.querySelector(m.click); if (c) /** @type {any} */ (c).click(); }
          const { clock, tiles } = getState();
          const at = (el, n) => (el ? el.getAttribute(n) : null);
          const ids = ['play', 'prev', 'next', 'seek', 'mute', 'volume', 'time', 'cmpBtn', 'rate', 'cog', 'full'];
          const a = /** @type {any} */ (document.activeElement);
          log(`compare a11y ${JSON.stringify({
            missing: missingControls(),
            controls: Object.fromEntries(ids.map((k) => { const el = ctl(k); return [k, el ? { label: at(el, 'aria-label'), pressed: at(el, 'aria-pressed'), expanded: at(el, 'aria-expanded'), valuetext: at(el, 'aria-valuetext'), role: at(el, 'role') } : null]; })),
            unnamed: [...document.querySelectorAll('button')].filter((b) => !(b.getAttribute('aria-label') || '').trim() && !/[A-Za-z]/.test(b.textContent || '')).map((b) => b.id || b.className),
            live: ctl('live') ? toastText(ui.live) : null, active: a ? a.getAttribute('aria-label') || a.id || a.tagName : '', panel: controls.view(),
            muted: st.muted, loop: st.loop, playing: !!(clock && clock.playing),
            ready: tiles.length === N && tiles.every((p) => p.shownT !== null) && ui.overlay.hidden,
          })}`);
          break;
        }
        default: break;
      }
    });
  }

  const api = { install, cellGroups, stageCells };
  const commonJs = /** @type {{ exports?: typeof api } | undefined} */ (
    // @ts-ignore The webview has no CommonJS globals.
    typeof module === 'undefined' ? undefined : module
  );
  if (commonJs) commonJs.exports = api;
  else /** @type {typeof globalThis & { VpeCompareDebug?: typeof api }} */ (globalThis).VpeCompareDebug = api;
  // checkJs: end
})();
