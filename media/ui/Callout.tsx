import type { NoticeButton } from '../session/NoticeTexts';
import { CARD_SWALLOW } from './NoticeBanner';
import { PageIsland } from './PageIsland';

export interface CalloutSpec {
  readonly title: string;
  readonly text: string;
  readonly action?: NoticeButton | null;
  readonly secondary?: NoticeButton | null;
  readonly onClose?: () => void;
}

export interface CalloutOptions {
  /** .vpe-pop.callout, hidden until shown. */
  readonly el: HTMLElement;
  readonly signal: AbortSignal;
  /** A button's host action (its `id`) when it has no `run`. */
  readonly onAction?: (id: string) => void;
  readonly announce?: (text: string) => void;
  /** Puts the card next to its control; returns the undo. */
  readonly place?: (el: HTMLElement) => (() => void) | void;
}

function CalloutView(p: { titleId: string; spec: CalloutSpec; press: (b: NoticeButton) => void; close: () => void }) {
  const { spec } = p;
  const buttons: [NoticeButton | null | undefined, string][] = [[spec.action, 'vpe-btn vpe-btn-main'], [spec.secondary, 'vpe-btn']];
  return (
    <>
      <div class="callout-title" id={p.titleId}>{spec.title}</div>
      <div class="callout-text">{spec.text}</div>
      <div class="callout-actions">
        {buttons.map(([b, cls]) => (b ? (
          <button type="button" class={cls} title={b.title ?? ''} onClick={() => p.press(b)}>{b.label}</button>
        ) : null))}
      </div>
      <button type="button" class="vpe-close callout-close" title="Close" aria-label="Close" onClick={p.close}>×</button>
    </>
  );
}

/** Explains a mode once, next to the control that shows it (docs/DESIGN.md "Callout"). */
export class Callout {
  private readonly island: PageIsland;
  private unplace: (() => void) | null = null;
  private onClosed: (() => void) | null = null;
  private outside: AbortController | null = null;

  constructor(private readonly o: CalloutOptions) {
    this.island = new PageIsland(o.el);
    if (o.signal.aborted) return;
    for (const type of CARD_SWALLOW) o.el.addEventListener(type, (e) => e.stopPropagation(), { signal: o.signal });
    o.signal.addEventListener('abort', () => { this.close(); this.island.dispose(); }, { once: true });
  }

  isOpen(): boolean { return !this.o.el.hidden; }

  show(spec: CalloutSpec): void {
    const { el, signal } = this.o;
    if (signal.aborted) return;
    this.outside?.abort();
    const titleId = `${el.id || 'callout'}Title`;
    this.island.render(<CalloutView titleId={titleId} spec={spec} press={(b) => this.press(b)} close={() => this.close()} />);
    el.setAttribute('aria-labelledby', titleId);
    this.onClosed = spec.onClose ?? null;
    el.hidden = false;
    this.outside = new AbortController();
    el.ownerDocument.addEventListener('pointerdown', (e) => {
      if (!el.hidden && !el.contains(e.target as Node | null)) this.close();
    }, { capture: true, signal: this.outside.signal });
    this.unplace?.();
    this.unplace = this.o.place?.(el) || null;
    this.o.announce?.(`${spec.title}. ${spec.text}`);
  }

  close(): void {
    if (this.o.el.hidden) return;
    this.o.el.hidden = true;
    this.outside?.abort();
    this.outside = null;
    this.unplace?.();
    this.unplace = null;
    const done = this.onClosed;
    this.onClosed = null;
    done?.();
  }

  /** A detached card's button (after the mount's end) still fires: it does nothing. */
  private press(b: NoticeButton): void {
    if (this.o.signal.aborted) return;
    if (b.run) b.run();
    else if (b.id) this.o.onAction?.(b.id);
    if (b.close) this.close();
  }
}
