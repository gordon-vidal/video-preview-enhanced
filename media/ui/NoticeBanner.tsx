import { effect, type ReadonlySignal } from '@preact/signals';
import type { NoticeButton } from '../session/NoticeTexts';
import type { PageNotice } from '../session/NoticeCenter';
import { PageIsland } from './PageIsland';

/** What the banner needs of media/session/NoticeCenter.ts. */
export interface NoticeSource {
  readonly current: ReadonlySignal<PageNotice | null>;
  press(button: NoticeButton): void;
  closeByUser(): boolean;
}

export interface NoticeBannerOptions {
  /** #notice: the banner renders inside it and gives its markup back at the end. */
  readonly el: HTMLElement;
  readonly notices: NoticeSource;
  /** Where focus goes when the banner closes with focus inside it, or by Esc. */
  readonly returnFocus: () => HTMLElement | null;
  readonly announce: (text: string) => void;
  /** A closed notice whose announcement is still waiting is not read out. */
  readonly withdraw?: (text: string) => void;
  readonly signal: AbortSignal;
}

/** Pointer events on a card must not reach the stage: a click there toggles play. */
export const CARD_SWALLOW = ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'wheel'] as const;
/** player.css moves #toast clear of the banner by this class and the --notice-bottom edge. */
export const NOTICE_OPEN_CLASS = 'notice-open';

function NoticeButtonView(p: { id: string; cls: string; name: string; button: NoticeButton | null | undefined; press: (b: NoticeButton) => void }) {
  const b = p.button;
  return (
    <button
      type="button"
      id={p.id}
      class={p.cls}
      hidden={!b}
      title={b?.title ?? ''}
      aria-label={b?.label ? undefined : p.name}
      onClick={b ? () => p.press(b) : undefined}
    >
      {b?.label ?? ''}
    </button>
  );
}

function NoticeView(p: { notice: PageNotice; press: (b: NoticeButton) => void; dismiss: () => void }) {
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

/** The in-player notice banner (docs/DESIGN.md "Notice"): it shows what NoticeCenter puts first. */
export class NoticeBanner {
  private readonly island: PageIsland;
  private readonly stage: HTMLElement | null;
  private resize: ResizeObserver | null = null;
  private refocus = false;
  private shown: PageNotice | null = null;
  private stop: (() => void) | null = null;

  constructor(private readonly o: NoticeBannerOptions) {
    this.island = new PageIsland(o.el);
    this.stage = o.el.parentElement;
    if (o.signal.aborted) return;
    for (const type of CARD_SWALLOW) o.el.addEventListener(type, (e) => e.stopPropagation(), { signal: o.signal });
    this.stop = effect(() => this.update(o.notices.current.value));
    o.signal.addEventListener('abort', () => this.end(), { once: true });
  }

  /** × and Esc: focus goes back to Play even when it was elsewhere. */
  handleEscape(): boolean {
    if (this.o.signal.aborted || !this.shown) return false;
    this.refocus = true;
    try { return this.o.notices.closeByUser(); } finally { this.refocus = false; }
  }

  private update(n: PageNotice | null): void {
    const prev = this.shown;
    this.shown = n;
    if (!n) {
      if (!prev) return;
      const back = this.refocus || this.o.el.contains(this.o.el.ownerDocument.activeElement);
      this.o.withdraw?.(prev.text);
      this.setOpen(false);
      if (back) this.o.returnFocus()?.focus();
      return;
    }
    this.island.render(<NoticeView notice={n} press={(b) => this.live() && this.o.notices.press(b)} dismiss={() => this.live() && this.o.notices.closeByUser()} />);
    this.o.announce(n.text);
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

  /** A detached button (after the mount's end) still fires: it does nothing. */
  private live(): boolean { return !this.o.signal.aborted; }

  private end(): void {
    this.stop?.();
    this.stop = null;
    if (this.shown) this.setOpen(false);
    this.shown = null;
    this.island.dispose();
  }
}
