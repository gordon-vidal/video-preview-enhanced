import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { NoticeHostCommand, NoticePriority, NoticeSpec, NoticeView } from './contracts';
import {
  clipRefusalNotice, reducedResNotice, slowNotice, type NoticeButton, type NoticeContent, type PictureFacts, type SlowVariant,
} from './NoticeTexts';

export type PageNoticeKind = 'error' | 'clipRefusal' | 'reducedRes' | 'slowPlayback' | 'fullscreen' | 'info';

export interface PageNotice extends NoticeContent {
  /** Also the rank (NOTICE_PRIORITY); a kind without one ranks as info. */
  readonly kind?: PageNoticeKind | string;
  /** Dedupe key in the waiting queue (default: kind). */
  readonly key?: string;
  /** Any close: ×, Esc or a closing action. */
  readonly dismiss?: () => void;
  /** × and Esc only. */
  readonly onClose?: () => void;
}

export type NoticeDismissals = Readonly<Record<string, boolean>>;

/** The banner's ranks: higher preempts lower (which waits); lower waits behind higher; equal replaces (the replaced one waits). */
export const NOTICE_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  error: 3, clipRefusal: 3, reducedRes: 2, slowPlayback: 1, info: 0,
});
const LISTED_RANK: Readonly<Record<NoticePriority, number>> = { error: 2, warning: 1, info: 0 };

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

/** What a mount of the banner lends while it lasts. */
export interface NoticeMount {
  readonly dismissals?: NoticeDismissals | null;
  /** A kind was dismissed for good: the mount saves `dismissals`. */
  readonly onDismiss: (kind: string, dismissals: NoticeDismissals) => void;
}

export interface NoticeCenterDeps {
  /** A notice button's host action. */
  readonly send: (command: NoticeHostCommand) => void;
}

/** The tab's notices: the one banner on screen, ranked by kind, and the notices listed by id in the session's chrome. */
export interface INoticeCenter {
  readonly current: ReadonlySignal<PageNotice | null>;
  /** One mount at a time; its end closes the banner without a dismissal and forgets what it offered. */
  attach(mount: NoticeMount): () => void;
  /** False when it waits behind a higher one. */
  show(n: PageNotice): boolean;
  /** Without a kind: all of them, waiting ones too. */
  hide(kind?: string): void;
  /** Closes the shown one (dismiss runs) and shows the next waiting one. */
  close(): void;
  /** × or Esc: false when nothing shows. */
  closeByUser(): boolean;
  /** A button's press: its run or host action, then the close it asks for. */
  press(button: NoticeButton): void;
  maybeShowReducedRes(o: PictureNoticeInfo): boolean;
  maybeShowSlowPlayback(request: SlowNoticeRequest | string | null | undefined): boolean;
  showClipRefusal(o?: { readonly transcoded?: boolean } | null): boolean;
  /** Slow playback never shows during Live transcode or streaming: a waiting or shown one goes. */
  setContext(c: Partial<PlaybackNoticeContext> | null): void;
  isOpen(): boolean;
  kind(): string | null;
  pendingKinds(): string[];
  shouldSuppressToast(text: string, o?: { readonly liveChipVisible?: boolean }): boolean;
  getDismissals(): NoticeDismissals;
  setDismissals(d: NoticeDismissals | null | undefined): void;

  /** By priority, then oldest; a replaced one keeps its age. */
  readonly listed: ReadonlySignal<readonly NoticeView[]>;
  list(spec: NoticeSpec): void;
  /** Only a dismissible one. */
  dismiss(id: string): boolean;
  /** Takes it away and sends its action to the host. */
  act(id: string, actionId: string): boolean;
  unlist(id: string): boolean;
  dispose(): void;
}

const SLOW_VARIANTS: readonly SlowVariant[] = ['every', 'skip', 'autoEvery', 'fast', 'setupFfmpeg'];
const LIVE_STATUS_TOAST = /^(playing (a |as )?live transcode|live transcode (started|running|active|is on)|transcoding\b|streaming\b)/;
const squash = (s: string): string => String(s || '').toLowerCase().replace(/\s+/g, ' ').replace(/[.…!]+$/, '').trim();
type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const word = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const rankOfKind = (n: PageNotice): number => (n.kind ? NOTICE_PRIORITY[n.kind] ?? 0 : 0);
const keyOf = (n: PageNotice): string => n.key || n.kind || '';

/** Null without an id or a text; an unknown priority is info, a broken action is left out, × unless it says no. */
function listedOf(v: unknown): NoticeView | null {
  if (!isRec(v)) return null;
  const id = word(v['id']);
  const text = word(v['text']);
  if (id === null || text === null) return null;
  const p = v['priority'];
  const priority: NoticePriority = p === 'error' || p === 'warning' ? p : 'info';
  const actions = (Array.isArray(v['actions']) ? v['actions'] : []).flatMap((a: unknown) => {
    const aid = isRec(a) ? word(a['id']) : null;
    const label = isRec(a) ? word(a['label']) : null;
    return aid !== null && label !== null ? [Object.freeze({ id: aid, label })] : [];
  });
  return Object.freeze({ id, priority, text, actions: Object.freeze(actions), dismissible: v['dismissible'] !== false });
}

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

interface Ranked<T> {
  readonly key: string;
  readonly rank: number;
  readonly seq: number;
  readonly item: T;
}

/** Notices by key in the order they came; one key once. */
class RankedQueue<T> {
  private readonly entries = signal<readonly Ranked<T>[]>([]);
  private seq = 0;

  get items(): readonly T[] { return this.entries.peek().map((e) => e.item); }

  /** `keepAge`: a key already queued keeps its place; otherwise it queues again as the newest. */
  put(key: string, rank: number, item: T, keepAge: boolean): void {
    const list = this.entries.peek();
    const old = list.find((e) => e.key === key);
    if (old && keepAge) {
      const entry = { key, rank, seq: old.seq, item };
      this.entries.value = list.map((e) => (e === old ? entry : e));
      return;
    }
    this.entries.value = [...list.filter((e) => e.key !== key), { key, rank, seq: this.seq++, item }];
  }

  peek(key: string): T | null { return this.entries.peek().find((e) => e.key === key)?.item ?? null; }

  removeWhere(drop: (item: T, key: string) => boolean): boolean {
    const list = this.entries.peek();
    const next = list.filter((e) => !drop(e.item, e.key));
    if (next.length === list.length) return false;
    this.entries.value = next;
    return true;
  }

  /** The highest rank, the oldest of equals. */
  takeBest(): T | null {
    const list = this.entries.peek();
    let best: Ranked<T> | null = null;
    for (const e of list) if (!best || e.rank > best.rank) best = e;
    if (!best) return null;
    const taken = best;
    this.entries.value = list.filter((e) => e !== taken);
    return taken.item;
  }

  ranked(): T[] {
    return [...this.entries.value].sort((x, y) => y.rank - x.rank || x.seq - y.seq).map((e) => e.item);
  }

  clear(): void {
    if (this.entries.peek().length) this.entries.value = [];
  }
}

const NO_CONTEXT: PlaybackNoticeContext = Object.freeze({ transcoded: false, streaming: false });

export class NoticeCenter implements INoticeCenter {
  private readonly shown = signal<PageNotice | null>(null);
  private readonly waiting = new RankedQueue<PageNotice>();
  private readonly listedQueue = new RankedQueue<NoticeView>();
  readonly listed: ReadonlySignal<readonly NoticeView[]>;
  private dismissals: NoticeDismissals = {};
  private context: PlaybackNoticeContext = NO_CONTEXT;
  private reducedOffered = false;
  private readonly slowWarned = new Set<string>();
  private mount: NoticeMount | null = null;
  private disposed = false;

  constructor(private readonly deps: NoticeCenterDeps) {
    this.listed = computed(() => this.listedQueue.ranked());
  }

  get current(): ReadonlySignal<PageNotice | null> { return this.shown; }

  attach(mount: NoticeMount): () => void {
    if (this.disposed) return () => undefined;
    this.endMount();
    this.mount = mount;
    this.setDismissals(mount.dismissals);
    return () => { if (this.mount === mount) this.endMount(); };
  }

  show(n: PageNotice): boolean {
    if (this.disposed || !isRec(n) || typeof n.text !== 'string') return false;
    const cur = this.shown.peek();
    if (cur && keyOf(cur) !== keyOf(n)) {
      if (rankOfKind(n) < rankOfKind(cur)) { this.wait(n); return false; }
      this.wait(cur);
    }
    this.waiting.removeWhere((_, key) => key === keyOf(n));
    this.shown.value = n;
    return true;
  }

  hide(kind?: string): void {
    if (kind) this.waiting.removeWhere((p) => p.kind === kind);
    else this.waiting.clear();
    const cur = this.shown.peek();
    if (cur && (!kind || cur.kind === kind)) this.close();
  }

  close(): void {
    const n = this.shown.peek();
    if (!n) return;
    this.shown.value = null;
    n.dismiss?.();
    const next = this.takeNext();
    if (next) this.shown.value = next;
  }

  closeByUser(): boolean {
    const n = this.shown.peek();
    if (!n) return false;
    n.onClose?.();
    this.close();
    return true;
  }

  press(button: NoticeButton): void {
    if (!isRec(button)) return;
    if (button.run) button.run();
    else if (button.id) this.sendAction(button.id);
    if (button.close) this.close();
  }

  maybeShowReducedRes(o: PictureNoticeInfo): boolean {
    if (!isRec(o) || this.dismissals['reducedRes'] || this.reducedOffered || !(o.nativeLossy || o.transcoded)) return false;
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
      action: value && n.action ? { ...n.action, run: () => this.sendAction('whenSlow', value) } : n.action ?? null,
      onClose: () => this.persist('slowPlayback'),
    });
    return true;
  }

  showClipRefusal(o?: { readonly transcoded?: boolean } | null): boolean {
    return this.show({ kind: 'clipRefusal', ...clipRefusalNotice(!!o?.transcoded) });
  }

  setContext(c: Partial<PlaybackNoticeContext> | null): void {
    this.context = { transcoded: !!c?.transcoded, streaming: !!c?.streaming };
    if (!this.context.transcoded && !this.context.streaming) return;
    this.waiting.removeWhere((p) => p.kind === 'slowPlayback');
    if (this.shown.peek()?.kind === 'slowPlayback') this.close();
  }

  isOpen(): boolean { return !!this.shown.peek(); }

  kind(): string | null {
    const n = this.shown.peek();
    return n ? n.kind || '' : null;
  }

  pendingKinds(): string[] { return this.waiting.items.map((p) => p.kind || ''); }

  shouldSuppressToast(text: string, o: { readonly liveChipVisible?: boolean } = {}): boolean {
    const n = this.shown.peek();
    return shouldSuppressToast(text, { ...o, ...(n ? { noticeText: n.text } : {}) });
  }

  getDismissals(): NoticeDismissals { return { ...this.dismissals }; }

  setDismissals(d: NoticeDismissals | null | undefined): void { this.dismissals = isRec(d) ? { ...d } : {}; }

  list(input: NoticeSpec): void {
    const spec = listedOf(input);
    if (this.disposed || !spec) return;
    this.listedQueue.put(spec.id, LISTED_RANK[spec.priority], spec, true);
  }

  dismiss(id: string): boolean {
    return !!this.listedQueue.peek(id)?.dismissible && this.unlist(id);
  }

  act(id: string, actionId: string): boolean {
    if (word(actionId) === null || !this.unlist(id)) return false;
    this.deps.send({ type: 'noticeAction', noticeId: id, actionId });
    return true;
  }

  unlist(id: string): boolean {
    return this.listedQueue.removeWhere((_, key) => key === id);
  }

  /** The shown notice ends without its dismiss: the tab is going. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.mount = null;
    this.waiting.clear();
    this.shown.value = null;
  }

  private endMount(): void {
    this.mount = null;
    this.waiting.clear();
    this.shown.value = null;
    this.context = NO_CONTEXT;
    this.reducedOffered = false;
    this.slowWarned.clear();
  }

  private sendAction(actionId: string, value?: string): void {
    if (!this.disposed) this.deps.send(value === undefined ? { type: 'noticeAction', actionId } : { type: 'noticeAction', actionId, value });
  }

  private wait(n: PageNotice): void {
    this.waiting.put(keyOf(n), rankOfKind(n), n, false);
  }

  private stale(n: PageNotice): boolean {
    if (n.kind && this.dismissals[n.kind]) return true;
    return n.kind === 'slowPlayback' && (this.context.transcoded || this.context.streaming);
  }

  private takeNext(): PageNotice | null {
    this.waiting.removeWhere((p) => this.stale(p));
    return this.waiting.takeBest();
  }

  private persist(kind: string): void {
    if (this.dismissals[kind]) return;
    this.dismissals = { ...this.dismissals, [kind]: true };
    this.mount?.onDismiss(kind, { ...this.dismissals });
  }
}
