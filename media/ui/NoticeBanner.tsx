import { effect, type ReadonlySignal } from '@preact/signals';
import type { ShownButton, ShownNotice } from '../session/NoticeCenter';
import { PageIsland } from './PageIsland';

/** What the banner needs of a lease of media/session/NoticeCenter.ts. */
export interface NoticeSource {
  readonly current: ReadonlySignal<ShownNotice | null>;
  readonly live: ReadonlySignal<boolean>;
  press(button: ShownButton): void;
  closeByUser(): boolean;
}

export interface NoticeBannerOptions {
  /** #notice: the banner renders inside it and gives its markup back at the end. */
  readonly el: HTMLElement;
  readonly notices: NoticeSource;
  /** Where focus goes when the banner closes with focus inside it, or by Esc. */
  readonly returnFocus: () => HTMLElement | null;
  /** May give back a cancel for this one announcement. */
  readonly announce: (text: string) => (() => void) | void;
  readonly signal: AbortSignal;
}

/** Pointer events on a card must not reach the stage: a click there toggles play. */
export const CARD_SWALLOW = ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'wheel'] as const;
/** player.css moves #toast clear of the banner by this class and the --notice-bottom edge. */
export const NOTICE_OPEN_CLASS = 'notice-open';

function NoticeButtonView(p: { id: string; cls: string; name: string; button: ShownButton | null; press: (b: ShownButton) => void }) {
  const b = p.button;
  return (
    <button
      type="button"
      id={p.id}
      class={p.cls}
      hidden={!b}
      title={b?.title ?? ''}
      aria-label={b ? undefined : p.name}
      onClick={b ? () => p.press(b) : undefined}
    >
      {b?.label ?? ''}
    </button>
  );
}

function NoticeView(p: { notice: ShownNotice; press: (b: ShownButton) => void; dismiss: () => void }) {
  const n = p.notice;
  return (
    <>
      <span id="noticeText">{n.text}</span>
      <NoticeButtonView id="noticeAction" cls="vpe-btn vpe-btn-main" name="Notice action" button={n.action} press={p.press} />
      <NoticeButtonView id="noticeSettings" cls="vpe-btn noticeSecondary" name="Notice settings" button={n.settings} press={p.press} />
      <NoticeButtonView id="noticeHide" cls="vpe-btn noticeSecondary" name="Hide this notice" button={n.hide} press={p.press} />
      <button type="button" id="noticeClose" class="vpe-close" title="Dismiss" aria-label="Dismiss" onClick={p.dismiss}>×</button>
    </>
  );
}

/** The in-player notice banner (docs/DESIGN.md "Notice"): it shows what its lease puts first and ends with the lease. */
export class NoticeBanner {
  private readonly island: PageIsland;
  private readonly stage: HTMLElement | null;
  private readonly life = new AbortController();
  private ended = false;
  private resize: ResizeObserver | null = null;
  private refocus = false;
  private shown: ShownNotice | null = null;
  private unsay: (() => void) | null = null;
  private stop: (() => void) | null = null;

  constructor(private readonly o: NoticeBannerOptions) {
    this.island = new PageIsland(o.el);
    this.stage = o.el.parentElement;
    if (o.signal.aborted || !o.notices.live.peek()) { this.end(); return; }
    o.signal.addEventListener('abort', () => this.end(), { once: true, signal: this.life.signal });
    for (const type of CARD_SWALLOW) o.el.addEventListener(type, (e) => e.stopPropagation(), { signal: this.life.signal });
    this.stop = effect(() => {
      // The lease ends before its notice clears: let go of #notice then, ahead of the next mount's banner.
      if (o.notices.live.value) this.update(o.notices.current.value);
      else this.end();
    });
  }

  handleEscape(): boolean {
    if (this.life.signal.aborted || !this.shown) return false;
    this.refocus = true;
    try { return this.o.notices.closeByUser(); } finally { this.refocus = false; }
  }

  private update(n: ShownNotice | null): void {
    const prev = this.shown;
    this.shown = n;
    this.unsay?.();
    this.unsay = null;
    if (!n) {
      if (!prev) return;
      const back = this.refocus || this.o.el.contains(this.o.el.ownerDocument.activeElement);
      this.setOpen(false);
      if (back) this.o.returnFocus()?.focus();
      return;
    }
    this.island.render(<NoticeView notice={n} press={(b) => this.active() && this.o.notices.press(b)} dismiss={() => this.active() && this.o.notices.closeByUser()} />);
    const unsay = this.o.announce(n.text);
    this.unsay = typeof unsay === 'function' ? unsay : null;
    this.o.el.dataset['kind'] = n.kind || '';
    this.setOpen(true);
  }

  private setOpen(open: boolean): void {
    const { el } = this.o;
    el.hidden = !open;
    this.stage?.classList.toggle(NOTICE_OPEN_CLASS, open);
    if (open) {
      this.measure();
      const RO = el.ownerDocument.defaultView?.ResizeObserver;
      if (RO && !this.resize) {
        this.resize = new RO(() => this.measure());
        this.resize.observe(el);
      }
      return;
    }
    this.resize?.disconnect();
    this.resize = null;
    this.stage?.style.removeProperty('--notice-bottom');
  }

  /** player.css reads this edge: #toast sits under the banner even when its text wraps to two lines. */
  private measure(): void {
    const { el } = this.o;
    if (!this.stage || el.hidden) return;
    const h = el.offsetHeight;
    if (typeof h === 'number' && h > 0) this.stage.style.setProperty('--notice-bottom', `${(el.offsetTop || 0) + h}px`);
  }

  /** A detached button (after the banner's end) still fires: it does nothing. */
  private active(): boolean { return !this.life.signal.aborted; }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.life.abort();
    this.stop?.();
    this.stop = null;
    this.unsay?.();
    this.unsay = null;
    if (this.shown) this.setOpen(false);
    this.shown = null;
    this.island.dispose();
  }
}
