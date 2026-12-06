import { signal, type ReadonlySignal } from '@preact/signals-core';
import {
  clipRefusalNotice, reducedResNotice, slowNotice, type NoticeButton, type NoticeContent, type PictureFacts, type SlowVariant,
} from './NoticeTexts';

export type PageNoticeKind = 'error' | 'clipRefusal' | 'reducedRes' | 'slowPlayback' | 'fullscreen' | 'info';

export interface PageNotice extends NoticeContent {
  /** Also the priority (NOTICE_PRIORITY); a kind without one ranks as info. */
  readonly kind?: PageNoticeKind | string;
  /** Dedupe key in the waiting queue (default: kind). */
  readonly key?: string;
  /** Any close: ×, Esc or a closing action. */
  readonly dismiss?: () => void;
  /** × and Esc only. */
  readonly onClose?: () => void;
}

export type NoticeDismissals = Readonly<Record<string, boolean>>;

/** Higher preempts lower (which waits); lower waits behind higher; equal replaces (the replaced one waits). */
export const NOTICE_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  error: 3, clipRefusal: 3, reducedRes: 2, slowPlayback: 1, info: 0,
});

export interface PlaybackNoticeContext {
  readonly transcoded: boolean;
  readonly streaming: boolean;
}

export interface PictureNoticeInfo {
  readonly nativeLossy?: boolean;
  readonly transcoded?: boolean;
  readonly video?: PictureFacts | null;
  readonly stream?: PictureFacts | null;
  readonly display?: PictureFacts | null;
}

export interface SlowNoticeRequest {
  readonly variant: SlowVariant | string;
  readonly offerSetup?: boolean;
  readonly mb?: number;
  readonly transcoded?: boolean;
  readonly streaming?: boolean;
}

export interface PageNoticesDeps {
  readonly dismissals?: NoticeDismissals;
  /** A host action by id: a button's `id`, and whenSlow with its `value`. */
  readonly onAction: (id: string, detail?: { readonly value: string }) => void;
  /** A kind was dismissed for good: the owner saves `dismissals`. */
  readonly onDismiss: (kind: string, dismissals: NoticeDismissals) => void;
}

const SLOW_VARIANTS: readonly SlowVariant[] = ['every', 'skip', 'autoEvery', 'fast', 'setupFfmpeg'];
const LIVE_STATUS_TOAST = /^(playing (a |as )?live transcode|live transcode (started|running|active|is on)|transcoding\b|streaming\b)/;
const squash = (s: string): string => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.…!]+$/, '').trim();
const priorityOf = (n: PageNotice | null): number => (n && n.kind && NOTICE_PRIORITY[n.kind] !== undefined ? NOTICE_PRIORITY[n.kind] ?? 0 : 0);
const keyOf = (n: PageNotice): string => n.key || n.kind || '';

/** A toast that repeats the open banner or the Live chip says nothing new. */
export function shouldSuppressToast(text: string, o: { noticeText?: string; liveChipVisible?: boolean } = {}): boolean {
  const t = squash(text);
  if (!t) return true;
  if (o.liveChipVisible && LIVE_STATUS_TOAST.test(t)) return true;
  if (o.noticeText) {
    const n = squash(o.noticeText);
    if (t === n || (t.length >= 12 && n.includes(t))) return true;
  }
  return false;
}

/** The tab's one notice banner (ADR 0005; ADR 0009 leaves in-player notices to the tab): what shows, what waits. */
export class PageNotices {
  private readonly shown = signal<PageNotice | null>(null);
  private pending: PageNotice[] = [];
  private dismissals: NoticeDismissals;
  private context: PlaybackNoticeContext = { transcoded: false, streaming: false };
  private reducedOffered = false;
  private readonly slowWarned = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: PageNoticesDeps) {
    this.dismissals = { ...(deps.dismissals ?? {}) };
  }

  get current(): ReadonlySignal<PageNotice | null> { return this.shown; }

  /** False when it waits behind a higher one. */
  show(n: PageNotice): boolean {
    if (this.disposed) return false;
    const cur = this.shown.peek();
    if (cur && keyOf(cur) !== keyOf(n)) {
      if (priorityOf(n) < priorityOf(cur)) { this.enqueue(n); return false; }
      this.enqueue(cur);
    }
    this.pending = this.pending.filter((p) => keyOf(p) !== keyOf(n));
    this.shown.value = n;
    return true;
  }

  /** Without a kind: all of them, waiting ones too. */
  hide(kind?: string): void {
    this.pending = kind ? this.pending.filter((p) => p.kind !== kind) : [];
    const cur = this.shown.peek();
    if (cur && (!kind || cur.kind === kind)) this.close();
  }

  /** Closes the shown one (dismiss runs) and shows the next waiting one. */
  close(): void {
    const n = this.shown.peek();
    if (!n) return;
    this.shown.value = null;
    n.dismiss?.();
    const next = this.takeNext();
    if (next) this.shown.value = next;
  }

  /** × or Esc: false when nothing shows. */
  closeByUser(): boolean {
    const n = this.shown.peek();
    if (!n) return false;
    n.onClose?.();
    this.close();
    return true;
  }

  /** A button's press: its run or host action, then the close it asks for. */
  press(button: NoticeButton): void {
    if (button.run) button.run();
    else if (button.id) this.deps.onAction(button.id);
    if (button.close) this.close();
  }

  maybeShowReducedRes(o: PictureNoticeInfo): boolean {
    if (this.dismissals['reducedRes'] || this.reducedOffered || !(o.nativeLossy || o.transcoded)) return false;
    const base = reducedResNotice(o.video || {}, o.transcoded ? (o.stream || {}) : null, o.display || null);
    this.reducedOffered = true;
    this.show({ ...base, kind: 'reducedRes', dismiss: () => this.persist('reducedRes') });
    return true;
  }

  maybeShowSlowPlayback(request: SlowNoticeRequest | string | null | undefined): boolean {
    const o: Partial<SlowNoticeRequest> = typeof request === 'string' ? { variant: request } : request || {};
    const variant = SLOW_VARIANTS.find((v) => v === o.variant);
    if (!variant || this.dismissals['slowPlayback']) return false;
    if (o.transcoded || o.streaming || this.context.transcoded || this.context.streaming) return false;
    const warned = variant === 'setupFfmpeg' ? 'setupFfmpeg' : 'slow';
    if (this.slowWarned.has(warned)) return false;
    this.slowWarned.add(warned);
    const n = slowNotice(variant, !!o.offerSetup, o.mb);
    const value = n.whenSlow;
    this.show({
      ...n,
      kind: 'slowPlayback',
      action: value && n.action ? { ...n.action, run: () => this.deps.onAction('whenSlow', { value }) } : n.action ?? null,
      onClose: () => this.persist('slowPlayback'),
    });
    return true;
  }

  showClipRefusal(o: { readonly transcoded?: boolean } = {}): boolean {
    return this.show({ kind: 'clipRefusal', ...clipRefusalNotice(!!o.transcoded) });
  }

  /** Slow playback never shows during Live transcode or streaming: a waiting or shown one goes. */
  setContext(c: Partial<PlaybackNoticeContext> | null): void {
    this.context = { transcoded: !!c?.transcoded, streaming: !!c?.streaming };
    if (!this.context.transcoded && !this.context.streaming) return;
    this.pending = this.pending.filter((p) => p.kind !== 'slowPlayback');
    if (this.shown.peek()?.kind === 'slowPlayback') this.close();
  }

  isOpen(): boolean { return !!this.shown.peek(); }

  kind(): string | null {
    const n = this.shown.peek();
    return n ? n.kind || '' : null;
  }

  pendingKinds(): string[] { return this.pending.map((p) => p.kind || ''); }

  shouldSuppressToast(text: string, o: { readonly liveChipVisible?: boolean } = {}): boolean {
    const n = this.shown.peek();
    return shouldSuppressToast(text, { ...o, ...(n ? { noticeText: n.text } : {}) });
  }

  getDismissals(): NoticeDismissals { return { ...this.dismissals }; }

  setDismissals(d: NoticeDismissals | null | undefined): void { this.dismissals = { ...(d ?? {}) }; }

  /** The shown notice ends without its dismiss: the tab is going. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending = [];
    this.shown.value = null;
  }

  private enqueue(n: PageNotice): void {
    this.pending = this.pending.filter((p) => keyOf(p) !== keyOf(n));
    this.pending.push(n);
  }

  private stale(n: PageNotice): boolean {
    if (n.kind && this.dismissals[n.kind]) return true;
    return n.kind === 'slowPlayback' && (this.context.transcoded || this.context.streaming);
  }

  private takeNext(): PageNotice | null {
    this.pending = this.pending.filter((p) => !this.stale(p));
    if (!this.pending.length) return null;
    let best = 0;
    for (let i = 1; i < this.pending.length; i++) {
      if (priorityOf(this.pending[i] ?? null) > priorityOf(this.pending[best] ?? null)) best = i;
    }
    return this.pending.splice(best, 1)[0] ?? null;
  }

  private persist(kind: string): void {
    if (this.dismissals[kind]) return;
    this.dismissals = { ...this.dismissals, [kind]: true };
    this.deps.onDismiss(kind, { ...this.dismissals });
  }
}
