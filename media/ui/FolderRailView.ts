import type { FolderRail, FolderRailState as RailState } from '../session/FolderRail';
import type { FolderRailCarry } from '../session/FolderRailWire';
import { hideTopLayer, positionAnchored, positionAtPoint, showTopLayer } from './floating';
import { railRowDomId, renderFolderRailList, unmountFolderRailList } from './FolderRailList';

const EDGE_PX = 48;
const SEAM_PX = 36;
const VISIBLE_MS = 60;

export interface EdgeProbe {
  readonly x: number;
  readonly right: number;
  readonly open: boolean;
  readonly buttons: number;
  readonly overScopes: boolean;
  readonly panning: boolean;
  readonly idle: boolean;
}

/** The pointer is in the strip at the stage's right edge where the closed rail's tab shows. */
export function nearEdge(s: EdgeProbe): boolean {
  return !s.open && !s.buttons && !s.overScopes && !s.panning && !s.idle && s.x >= s.right - EDGE_PX && s.x <= s.right;
}

export interface FolderRailViewOptions {
  readonly doc: Document;
  readonly rail: FolderRail;
  readonly signal: AbortSignal;
  readonly onEnd: () => string;
  readonly setOnEnd: (mode: string) => void;
  readonly label: (mode: string) => string;
}

type Rect4 = [number, number, number, number];

export interface FolderRailSnapshot {
  readonly open: boolean;
  readonly layout: string;
  readonly width: number;
  readonly column: string;
  readonly playable: boolean;
  readonly filter: string;
  readonly crumb: string;
  readonly gen: number;
  readonly railRect: Rect4 | null;
  readonly stageRect: Rect4;
  readonly rows: readonly {
    readonly id: string; readonly name: string; readonly kind: string; readonly col: string; readonly active: boolean;
    readonly inCompare: boolean; readonly cmp: string;
  }[];
  readonly openTabIndex: number;
  readonly capVisible: boolean;
  readonly openTabRect: Rect4;
  readonly cap: { readonly hidden: boolean; readonly text: string };
  readonly pos: string;
  readonly edgeNear: boolean;
  readonly edgeHidden: boolean;
  readonly autoplay: string;
  readonly hover: { readonly name: string; readonly l1: string; readonly l2: string } | null;
  readonly menus: { readonly column: boolean; readonly autoplay: boolean };
}

interface Parts {
  readonly rail: HTMLElement; readonly list: HTMLElement; readonly main: HTMLElement; readonly stage: HTMLElement;
  readonly cap: HTMLElement; readonly capCount: HTMLElement; readonly capPrev: HTMLElement; readonly capNext: HTMLElement;
  readonly edge: HTMLElement; readonly openTab: HTMLElement; readonly foldTab: HTMLElement; readonly closeBtn: HTMLElement;
  readonly filter: HTMLInputElement; readonly playable: HTMLElement; readonly colHead: HTMLElement; readonly colBtn: HTMLElement;
  readonly colMenu: HTMLElement; readonly endMenu: HTMLElement; readonly endBtn: HTMLElement; readonly endVal: HTMLElement;
  readonly pos: HTMLElement; readonly crumb: HTMLElement; readonly resizer: HTMLElement; readonly hover: HTMLElement;
  readonly hoverName: HTMLElement; readonly hoverL1: HTMLElement; readonly hoverL2: HTMLElement;
}

const rectOf = (el: Element): Rect4 => {
  const r = el.getBoundingClientRect();
  return [r.left, r.top, r.width, r.height];
};

/**
 * The Folder Rail on the page's markup (src/folder-rail-html.js): renders the session's FolderRail and reports what
 * the user does to it. Everything it binds ends with `signal`.
 */
export class FolderRailView {
  private readonly el: Parts;
  private readonly rail: FolderRail;
  private readonly opts: FolderRailViewOptions;
  private readonly win: Window;
  private readonly followers = new Map<HTMLElement, () => void>();
  private state: RailState;
  private near = false;
  private nearSeam = false;
  private drag: { readonly x: number; readonly w: number; readonly pointer: number } | null = null;
  private visTimer: number | null = null;
  private rowsLive = false;
  private readonly mountKey: string;
  private lastKey: string;
  private lastHover: string | null = null;

  static mount(opts: FolderRailViewOptions): FolderRailView | null {
    return opts.doc.getElementById('rail') ? new FolderRailView(opts) : null;
  }

  private constructor(opts: FolderRailViewOptions) {
    this.opts = opts;
    this.rail = opts.rail;
    const doc = opts.doc;
    this.win = doc.defaultView ?? (globalThis as unknown as Window);
    const $ = (id: string): HTMLElement => doc.getElementById(id) as HTMLElement;
    // Compare has no bar capsule: hidden stand-ins keep one code path.
    const stand = (id: string, tag: string): HTMLElement => {
      const found = doc.getElementById(id);
      if (found) return found;
      const x = doc.createElement(tag);
      x.hidden = true;
      return x;
    };
    this.el = {
      rail: $('rail'), list: $('railList'), main: $('main'), stage: $('stage'),
      cap: stand('folderCap', 'div'), capCount: stand('capCount', 'button'), capPrev: stand('capPrev', 'button'), capNext: stand('capNext', 'button'),
      edge: $('railEdge'), openTab: $('railOpenTab'), foldTab: $('railFoldTab'), closeBtn: $('railClose'),
      filter: $('railFilter') as HTMLInputElement, playable: $('railPlayable'), colHead: $('railColHead'), colBtn: $('railColBtn'),
      colMenu: $('railColMenu'), endMenu: $('railEndMenu'), endBtn: $('railEndBtn'), endVal: $('railEndVal'),
      pos: $('railPos'), crumb: $('railCrumb'), resizer: $('railResizer'), hover: $('railHover'),
      hoverName: $('railHoverName'), hoverL1: $('railHoverLine1'), hoverL2: $('railHoverLine2'),
    };
    this.state = this.rail.view.peek();
    this.mountKey = this.rowsKey(this.state);
    this.lastKey = this.mountKey;
    this.bind();
    this.apply(this.state, true);
    const stop = this.rail.view.subscribe((v) => { if (v !== this.state) this.apply(v, false); });
    opts.signal.addEventListener('abort', () => this.teardown(stop), { once: true });
    this.refreshOnEnd();
  }

  isOpen(): boolean { return this.rail.isOpenNow; }
  open(): void { this.setOpen(true, { focus: true }); }
  show(): void { this.setOpen(true, {}); }
  close(): void { this.setOpen(false, { refocus: true }); }
  toggle(): void { const on = !this.rail.isOpenNow; this.setOpen(on, { focus: on }); }
  go(direction: 1 | -1, auto = false): void { this.rail.go(direction, auto); }
  carry(): FolderRailCarry { return this.rail.carry(); }
  adopt(carry: { readonly [key: string]: unknown } | null | undefined): void { this.rail.adopt(carry); }
  setCompare(on: boolean): void { this.rail.setCompare(!!on); }

  /** A `{ type: 'rail' }` host message. */
  onMessage(message: unknown): void {
    const event = this.rail.receiveMessage(message);
    if (event?.type === 'list' && !this.rail.cursor && this.rail.current) {
      this.rowEl(this.rail.current)?.scrollIntoView({ block: 'center' });
    }
  }

  refreshOnEnd(): void {
    this.el.endVal.textContent = this.opts.label(this.opts.onEnd()).replace('Play next in folder', 'Next');
  }

  /** Test hook: the rail as the layer-3 cases read it. */
  snapshot(): FolderRailSnapshot {
    const v = this.state;
    const e = this.el;
    return {
      open: v.open, layout: v.layout, width: v.width, column: v.column, playable: v.playable, filter: e.filter.value,
      crumb: v.crumb, gen: v.gen,
      railRect: v.open ? rectOf(e.rail) : null,
      stageRect: rectOf(e.stage),
      rows: this.rowsLive ? this.renderedRows(v) : [],
      openTabIndex: e.openTab.tabIndex, capVisible: this.capVisible(), openTabRect: rectOf(e.openTab),
      cap: { hidden: e.cap.hidden, text: e.capCount.textContent ?? '' }, pos: e.pos.textContent ?? '', edgeNear: this.near,
      edgeHidden: e.edge.hidden, autoplay: e.endVal.textContent ?? '',
      hover: e.hover.hidden ? null : { name: e.hoverName.textContent ?? '', l1: e.hoverL1.textContent ?? '', l2: e.hoverL2.textContent ?? '' },
      menus: { column: !e.colMenu.hidden, autoplay: !e.endMenu.hidden },
    };
  }

  private renderedRows(v: RailState): FolderRailSnapshot['rows'] {
    const byId = new Map(v.rows.map((r) => [r.id, r]));
    return Array.from(this.el.list.querySelectorAll<HTMLElement>('.r-row')).flatMap((el) => {
      const r = byId.get(el.getAttribute('data-id') ?? '');
      if (!r) return [];
      const name = el.querySelector('.r-name')?.textContent ?? '';
      const col = el.querySelector('.r-col')?.textContent ?? '';
      const cmp = el.querySelector<HTMLElement>('.r-cmp')?.title ?? '';
      return [{ id: r.id, name, kind: r.kind, col, active: r.active, inCompare: r.inCompare, cmp }];
    });
  }

  private setOpen(on: boolean, { focus = false, refocus = false }: { focus?: boolean; refocus?: boolean }): void {
    const active = this.opts.doc.activeElement;
    if (!this.rail.setOpen(on)) return;
    if (on) {
      if (focus) this.el.list.focus();
    } else if (refocus && (this.el.rail.contains(active) || active === this.opts.doc.body)) {
      this.opener().focus();
    }
  }

  // The narrow-bar ladder hides the capsule with CSS below 720 px, not with `hidden`.
  private capVisible(): boolean { return !this.el.cap.hidden && this.el.cap.getClientRects().length > 0; }
  private opener(): HTMLElement { return this.capVisible() ? this.el.capCount : this.el.openTab; }
  private updateOpener(): void { this.el.openTab.tabIndex = !this.rail.isOpenNow && !this.capVisible() ? 0 : -1; }
  private rowEl(id: string): HTMLElement | null { return this.opts.doc.getElementById(railRowDomId(id)); }

  private rowsKey(v: RailState): string {
    return JSON.stringify([v.gen, v.filter, v.playable, v.column, v.compare]);
  }

  private apply(v: RailState, first: boolean): void {
    const prev = this.state;
    this.state = v;
    const e = this.el;
    e.rail.classList.toggle('dock', v.layout === 'dock');
    e.rail.classList.toggle('overlay', v.layout === 'overlay');
    if (!this.drag) e.rail.style.setProperty('--rail-w', `${v.width}px`);
    if (first || v.open !== prev.open) {
      e.rail.hidden = !v.open;
      e.edge.hidden = v.open;
      this.near = false;
      e.edge.classList.remove('near');
      e.capCount.setAttribute('aria-expanded', String(v.open));
      e.capCount.classList.toggle('open', v.open);
      if (!first) this.closeMenus();
    }
    e.playable.classList.toggle('on', v.playable);
    e.playable.setAttribute('aria-checked', String(v.playable));
    if (e.filter.value !== v.filter) e.filter.value = v.filter;
    e.endBtn.hidden = v.compare;
    e.cap.hidden = !v.capsule.shown;
    e.capCount.textContent = v.capsule.text;
    e.capCount.setAttribute('aria-label', v.capsule.label);
    e.pos.textContent = v.footer;
    const key = this.rowsKey(v);
    const newRows = key !== this.lastKey;
    if (newRows) {
      this.lastKey = key;
      this.rowsLive = this.rowsLive || key !== this.mountKey;
      this.scheduleVisible();
    }
    if (this.rowsLive) this.renderRows(v, newRows || v.cursor !== prev.cursor);
    this.applyHover(v);
    this.updateOpener();
  }

  private renderRows(v: RailState, reveal: boolean): void {
    const e = this.el;
    e.colBtn.textContent = `${v.columnLabel} ▾`;
    e.crumb.textContent = v.crumb;
    e.crumb.title = v.crumb;
    renderFolderRailList(e.list, {
      empty: v.empty, rows: v.rows,
      onRow: this.live((id) => { this.rail.setCursor(id); this.rail.activate(id); }),
      onEnter: this.live((id) => this.rail.hoverEnter(id)),
      onLeave: this.live(() => this.rail.hoverLeave()),
      onCompare: this.live((id) => this.rail.compareRow(id)),
    });
    const cur = v.cursor ? this.rowEl(v.cursor) : null;
    if (cur) {
      e.list.setAttribute('aria-activedescendant', cur.id);
      if (reveal) cur.scrollIntoView({ block: 'nearest' });
    } else e.list.removeAttribute('aria-activedescendant');
  }

  // Preact leaves its listeners on a row it unmounted, and a caller may still hold that row.
  private live(fn: (id: string) => void): (id: string) => void {
    return (id) => { if (!this.opts.signal.aborted) fn(id); };
  }

  private applyHover(v: RailState): void {
    const e = this.el;
    const h = v.hover;
    if (!h) {
      e.hover.hidden = true;
      delete e.hover.dataset['id'];
      this.lastHover = null;
      return;
    }
    e.hover.dataset['id'] = h.id;
    e.hoverName.textContent = h.name;
    e.hoverL1.textContent = h.line1;
    e.hoverL2.textContent = h.line2;
    if (this.lastHover === h.id) return;
    this.lastHover = h.id;
    e.hover.hidden = false;
    const row = this.rowEl(h.id);
    if (!row) return;
    const mr = e.main.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    const railR = e.rail.getBoundingClientRect();
    e.hover.style.right = `${Math.max(8, mr.right - railR.left + 8)}px`;
    e.hover.style.top = `${Math.max(8, Math.min(mr.height - e.hover.offsetHeight - 8, rr.top - mr.top - 8))}px`;
  }

  private scheduleVisible(): void {
    if (this.visTimer !== null) this.win.clearTimeout(this.visTimer);
    this.visTimer = this.win.setTimeout(() => {
      this.visTimer = null;
      this.rail.reportVisible(this.el.list.scrollTop, this.el.list.clientHeight);
    }, VISIBLE_MS);
  }

  private hideMenu(m: HTMLElement, b: HTMLElement): void {
    this.followers.get(m)?.();
    this.followers.delete(m);
    hideTopLayer(m);
    m.hidden = true;
    b.setAttribute('aria-expanded', 'false');
  }

  private closeMenus(): void {
    this.hideMenu(this.el.colMenu, this.el.colBtn);
    this.hideMenu(this.el.endMenu, this.el.endBtn);
  }

  private showMenu(menu: HTMLElement, btn: HTMLElement, attr: string, value: string, at: { x: number; y: number } | null): void {
    const was = !menu.hidden;
    this.closeMenus();
    if (was && !at) return;
    for (const b of Array.from(menu.querySelectorAll('button'))) {
      const on = b.dataset[attr] === value;
      b.setAttribute('aria-checked', String(on));
      const check = b.querySelector('.vpe-mi-check');
      if (check) check.textContent = on ? '✓' : '';
    }
    menu.hidden = false;
    showTopLayer(menu);
    btn.setAttribute('aria-expanded', 'true');
    const doc = this.opts.doc;
    const r = btn.getBoundingClientRect();
    const w = menu.offsetWidth;
    const h = menu.offsetHeight;
    const vw = doc.documentElement.clientWidth;
    const vh = doc.documentElement.clientHeight;
    const top = menu === this.el.endMenu;
    const x = at ? at.x : r.right - w;
    const y = at ? at.y : (top ? r.top - h - 4 : r.bottom + 4);
    menu.style.left = `${Math.max(4, Math.min(x, vw - w - 4))}px`;
    menu.style.top = `${Math.max(4, Math.min(y, vh - h - 4))}px`;
    if (at) positionAtPoint(menu, at.x, at.y, { padding: 4 });
    else this.followers.set(menu, positionAnchored(btn, menu, { placement: top ? 'top-end' : 'bottom-end', offset: 4, padding: 4 }));
    const first = menu.querySelector<HTMLElement>('[aria-checked="true"]') ?? menu.querySelector<HTMLElement>('button');
    first?.focus();
  }

  private bind(): void {
    const { signal, doc } = this.opts;
    const e = this.el;
    const on = <K extends string>(target: EventTarget, type: K, fn: (ev: never) => void, o: AddEventListenerOptions = {}): void => {
      target.addEventListener(type, fn as EventListener, { ...o, signal });
    };
    const stop = (ev: Event): void => ev.stopPropagation();
    // detail 0: a keyboard click, which moves focus to the list.
    const byKey = (ev: MouseEvent): boolean => ev.detail === 0;
    on(this.win, 'resize', () => this.updateOpener(), { passive: true });
    on(e.openTab, 'click', (ev: MouseEvent) => { stop(ev); this.setOpen(true, { focus: byKey(ev) }); });
    on(e.foldTab, 'click', (ev: MouseEvent) => { stop(ev); this.setOpen(false, { refocus: true }); });
    on(e.closeBtn, 'click', (ev: MouseEvent) => { stop(ev); this.setOpen(false, { refocus: true }); });
    on(e.capCount, 'click', (ev: MouseEvent) => {
      stop(ev);
      const opening = !this.rail.isOpenNow;
      this.setOpen(opening, { focus: opening && byKey(ev) });
    });
    on(e.capPrev, 'click', (ev: MouseEvent) => { stop(ev); this.rail.go(-1); });
    on(e.capNext, 'click', (ev: MouseEvent) => { stop(ev); this.rail.go(1); });

    on(e.main, 'pointermove', (ev: PointerEvent) => this.trackPointer(ev), { passive: true });
    on(e.main, 'pointerleave', () => {
      if (this.near) { this.near = false; e.edge.classList.remove('near'); }
      if (this.nearSeam) { this.nearSeam = false; e.rail.classList.remove('near-seam'); }
    }, { passive: true });

    on(e.resizer, 'pointerdown', (ev: PointerEvent) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      this.drag = { x: ev.clientX, w: this.state.width, pointer: ev.pointerId };
      try { e.resizer.setPointerCapture(ev.pointerId); } catch { /* synthetic */ }
      e.rail.classList.add('resizing');
    });
    on(e.resizer, 'pointermove', (ev: PointerEvent) => {
      if (!this.drag) return;
      this.rail.previewWidth(this.drag.w + (this.drag.x - ev.clientX));
      e.rail.style.setProperty('--rail-w', `${this.rail.view.peek().width}px`);
    });
    const endDrag = (): void => {
      if (!this.endDrag()) return;
      this.rail.commitWidth();
    };
    on(e.resizer, 'pointerup', endDrag);
    on(e.resizer, 'pointercancel', endDrag);
    on(e.resizer, 'lostpointercapture', endDrag);

    on(e.filter, 'input', () => this.rail.setFilter(e.filter.value));
    on(e.filter, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        if (e.filter.value) { e.filter.value = ''; this.rail.setFilter(''); } else this.setOpen(false, { refocus: true });
      } else if (ev.key === 'ArrowDown' || ev.key === 'Enter') {
        ev.preventDefault();
        ev.stopPropagation();
        e.list.focus();
        if (!this.rail.cursor) this.rail.moveCursor(0, true);
        const cur = this.rail.cursor;
        if (ev.key === 'Enter' && cur) this.rail.activate(cur);
      }
    });
    on(e.playable, 'click', () => this.rail.togglePlayable());

    on(e.colBtn, 'click', (ev: MouseEvent) => { stop(ev); this.showMenu(e.colMenu, e.colBtn, 'col', this.state.column, null); });
    on(e.colHead, 'contextmenu', (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.showMenu(e.colMenu, e.colBtn, 'col', this.state.column, { x: ev.clientX, y: ev.clientY });
    });
    on(e.endBtn, 'click', (ev: MouseEvent) => { stop(ev); this.showMenu(e.endMenu, e.endBtn, 'end', this.opts.onEnd(), null); });
    on(e.colMenu, 'click', (ev: MouseEvent) => {
      const b = (ev.target as Element | null)?.closest<HTMLElement>('button');
      if (!b) return;
      ev.stopPropagation();
      this.closeMenus();
      e.colBtn.focus();
      this.rail.setColumn(b.dataset['col'] ?? '');
    });
    on(e.endMenu, 'click', (ev: MouseEvent) => {
      const b = (ev.target as Element | null)?.closest<HTMLElement>('button');
      if (!b) return;
      ev.stopPropagation();
      this.closeMenus();
      e.endBtn.focus();
      this.opts.setOnEnd(b.dataset['end'] ?? 'off');
    });
    for (const m of [e.colMenu, e.endMenu]) {
      on(m, 'keydown', (ev: KeyboardEvent) => {
        const items = Array.from(m.querySelectorAll<HTMLElement>('button'));
        const i = items.indexOf(doc.activeElement as HTMLElement);
        let handled = true;
        if (ev.key === 'ArrowDown') items[(i + 1) % items.length]?.focus();
        else if (ev.key === 'ArrowUp') items[(i - 1 + items.length) % items.length]?.focus();
        else if (ev.key === 'Escape' || ev.key === 'Tab') { this.closeMenus(); (m === e.colMenu ? e.colBtn : e.endBtn).focus(); } else handled = false;
        if (handled) { ev.preventDefault(); ev.stopPropagation(); }
      });
    }
    on(doc, 'pointerdown', (ev: PointerEvent) => {
      const t = ev.target as Element | null;
      if (!e.colMenu.hidden && !e.colMenu.contains(t) && t !== e.colBtn) this.hideMenu(e.colMenu, e.colBtn);
      if (!e.endMenu.hidden && !e.endMenu.contains(t) && !t?.closest?.('#railEndBtn')) this.hideMenu(e.endMenu, e.endBtn);
    }, { capture: true });

    on(e.list, 'focus', () => this.rail.focusCursor());
    on(e.list, 'keydown', (ev: KeyboardEvent) => this.listKey(ev));
    on(e.list, 'scroll', () => this.scheduleVisible(), { passive: true });
    on(e.rail, 'keydown', (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) { ev.preventDefault(); ev.stopPropagation(); this.setOpen(false, { refocus: true }); }
    });
    on(e.rail, 'contextmenu', (ev: MouseEvent) => { ev.preventDefault(); ev.stopPropagation(); });
  }

  private listKey(ev: KeyboardEvent): void {
    const r = this.rail;
    let handled = true;
    switch (ev.key) {
      case 'ArrowDown': r.moveCursor(1); break;
      case 'ArrowUp': r.moveCursor(-1); break;
      case 'Home': r.moveCursor(0, true); break;
      case 'End': r.moveCursor(-1, true); break;
      case 'PageDown': r.moveCursor(10); break;
      case 'PageUp': r.moveCursor(-10); break;
      case 'Enter': { const cur = r.cursor; if (cur) r.activate(cur); break; }
      case 'd': case 'D':
        handled = !ev.ctrlKey && !ev.metaKey && !ev.altKey && r.compareCursor();
        break;
      case 'Backspace': r.browseUp(); break;
      case 'Escape': this.setOpen(false, { refocus: true }); break;
      default: handled = false;
    }
    if (handled) { ev.preventDefault(); ev.stopPropagation(); }
  }

  private trackPointer(ev: PointerEvent): void {
    const e = this.el;
    const r = e.main.getBoundingClientRect();
    const t = ev.target as Element | null;
    const overScopes = !!t?.closest?.('#scopes');
    const panning = e.stage.classList.contains('panning');
    const idle = this.opts.doc.body.classList.contains('idle');
    const open = this.rail.isOpenNow;
    const near = nearEdge({ x: ev.clientX, right: r.right, open, buttons: ev.buttons, overScopes, panning, idle });
    if (near !== this.near) { this.near = near; e.edge.classList.toggle('near', near); }
    const busy = ev.buttons !== 0 || overScopes || panning || idle;
    const seam = open && !busy && !this.drag && Math.abs(ev.clientX - e.rail.getBoundingClientRect().left) <= SEAM_PX;
    if (seam !== this.nearSeam) { this.nearSeam = seam; e.rail.classList.toggle('near-seam', seam); }
  }

  /** False when no drag was going on. */
  private endDrag(): boolean {
    const drag = this.drag;
    if (!drag) return false;
    this.drag = null;
    this.el.rail.classList.remove('resizing');
    try {
      if (this.el.resizer.hasPointerCapture(drag.pointer)) this.el.resizer.releasePointerCapture(drag.pointer);
    } catch { /* the pointer is gone */ }
    return true;
  }

  private teardown(stop: () => void): void {
    const e = this.el;
    stop();
    if (this.visTimer !== null) this.win.clearTimeout(this.visTimer);
    this.visTimer = null;
    this.endDrag();
    this.closeMenus();
    unmountFolderRailList(e.list);
    e.list.removeAttribute('aria-activedescendant');
    e.hover.hidden = true;
    delete e.hover.dataset['id'];
    e.edge.classList.remove('near');
    e.rail.classList.remove('near-seam');
    this.near = false;
    this.nearSeam = false;
  }
}
