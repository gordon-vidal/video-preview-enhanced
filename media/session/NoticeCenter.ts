import { batch, computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { NoticeHostCommand, NoticePriority, NoticeSpec, NoticeView } from './contracts';
import {
  clipRefusalNotice, reducedResNotice, slowNotice, type NoticeButton, type NoticeContent, type PictureFacts, type SlowVariant,
} from './NoticeTexts';
import { releaseAll } from './release';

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

export interface ShownButton {
  readonly label: string;
  readonly title?: string;
}

export interface ShownNotice {
  readonly kind?: string;
  readonly text: string;
  readonly action: ShownButton | null;
  readonly settings: ShownButton | null;
  readonly hide: ShownButton | null;
}

export type NoticeDismissals = Readonly<Record<string, boolean>>;

/** Higher preempts lower (which waits); lower waits behind higher; equal replaces (the replaced one waits). */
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

export interface NoticeMount {
  readonly dismissals?: NoticeDismissals | null;
  readonly onDismiss: (kind: string, dismissals: NoticeDismissals) => void;
}

/** One mount's banner, opened by the session's NoticeCenter and owned by that mount alone. */
export interface IPageNotices {
  readonly current: ReadonlySignal<ShownNotice | null>;
  /** Never true again once the mount or the session ended it. */
  readonly live: ReadonlySignal<boolean>;
  show(n: PageNotice): boolean;
  hide(kind?: string): void;
  close(): void;
  closeByUser(): boolean;
  /** Only a button of the notice shown now. */
  press(button: ShownButton): void;
  maybeShowReducedRes(o: PictureNoticeInfo): boolean;
  maybeShowSlowPlayback(request: SlowNoticeRequest | string | null | undefined): boolean;
  showClipRefusal(o?: { readonly transcoded?: boolean } | null): boolean;
  setContext(c: Partial<PlaybackNoticeContext> | null): void;
  isOpen(): boolean;
  kind(): string | null;
  pendingKinds(): string[];
  shouldSuppressToast(text: string, o?: { readonly liveChipVisible?: boolean }): boolean;
  /** The session's choices: still readable after the end. */
  getDismissals(): NoticeDismissals;
  markDismissed(kind: string): void;
  dispose(): void;
}

export interface NoticeCenterDeps {
  readonly send: (command: NoticeHostCommand) => void;
}

export interface INoticeCenter {
  open(mount: NoticeMount): IPageNotices;
  readonly dismissals: ReadonlySignal<NoticeDismissals>;
  readonly listed: ReadonlySignal<readonly NoticeView[]>;
  list(spec: NoticeSpec): void;
  dismiss(id: string): boolean;
  /** Only the revision shown and an action it offers. */
  act(id: string, actionId: string, revision: number): boolean;
  unlist(id: string): boolean;
  dispose(): void;
}

const SLOW_VARIANTS: readonly SlowVariant[] = ['every', 'skip', 'autoEvery', 'fast', 'setupFfmpeg'];
const LIVE_STATUS_TOAST = /^(playing (a |as )?live transcode|live transcode (started|running|active|is on)|transcoding\b|streaming\b)/;
const squash = (s: unknown): string => (typeof s === 'string' ? s : '').toLowerCase().replace(/\s+/g, ' ').replace(/[.…!]+$/, '').trim();
type Rec = { readonly [key: string]: unknown };
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
// Kinds and dismissal keys come from callers: `constructor` or `__proto__` must not hit Object.prototype.
const own = (r: object, key: string): boolean => Object.prototype.hasOwnProperty.call(r, key);
const word = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const positive = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined);
const callback = (v: unknown): (() => void) | undefined => (typeof v === 'function' ? (v as () => void) : undefined);
const rankOfKind = (n: PageNotice): number => (n.kind !== undefined && own(NOTICE_PRIORITY, n.kind) ? NOTICE_PRIORITY[n.kind] ?? 0 : 0);
const keyOf = (n: PageNotice): string => n.key || n.kind || '';
const noop = (): void => undefined;

function buttonOf(v: unknown): NoticeButton | null {
  if (!isRec(v) || typeof v['label'] !== 'string' || !v['label'].trim()) return null;
  const id = word(v['id']);
  const run = callback(v['run']);
  return {
    label: v['label'],
    ...(id !== null ? { id } : {}),
    ...(typeof v['title'] === 'string' ? { title: v['title'] } : {}),
    ...(v['close'] === true ? { close: true } : {}),
    ...(run ? { run } : {}),
  };
}

function noticeOf(v: unknown): PageNotice | null {
  if (!isRec(v) || typeof v['text'] !== 'string') return null;
  const dismiss = callback(v['dismiss']);
  const onClose = callback(v['onClose']);
  return {
    text: v['text'],
    ...(typeof v['kind'] === 'string' ? { kind: v['kind'] } : {}),
    ...(typeof v['key'] === 'string' ? { key: v['key'] } : {}),
    action: buttonOf(v['action']),
    settings: buttonOf(v['settings']),
    hide: buttonOf(v['hide']),
    ...(dismiss ? { dismiss } : {}),
    ...(onClose ? { onClose } : {}),
  };
}

function factsOf(v: unknown): PictureFacts | null {
  if (!isRec(v)) return null;
  const out: { -readonly [K in keyof PictureFacts]: PictureFacts[K] } = {};
  for (const k of ['width', 'height', 'sourceWidth', 'sourceHeight', 'depth'] as const) {
    const n = positive(v[k]);
    if (n !== undefined) out[k] = n;
  }
  if (typeof v['pixFmt'] === 'string') out.pixFmt = v['pixFmt'];
  return out;
}

function listedOf(v: unknown): Omit<NoticeView, 'revision'> | null {
  if (!isRec(v)) return null;
  const id = word(v['id']);
  const text = word(v['text']);
  if (id === null || text === null) return null;
  const p = v['priority'];
  const priority: NoticePriority = p === 'error' || p === 'warning' ? p : 'info';
  const actions = (Array.isArray(v['actions']) ? v['actions'] : []).flatMap((a: unknown) => {
    const aid = isRec(a) ? word(a['id']) : null;
    const label = isRec(a) ? word(a['label']) : null;
    return aid !== null && label !== null && label.trim() ? [Object.freeze({ id: aid, label })] : [];
  });
  return { id, priority, text, actions: Object.freeze(actions), dismissible: v['dismissible'] !== false };
}

function dismissalsOf(v: unknown): NoticeDismissals {
  return isRec(v) ? Object.fromEntries(Object.entries(v).filter(([, on]) => !!on).map(([k]) => [k, true])) : {};
}

/** A toast that repeats the open banner or the Live chip says nothing new. */
export function shouldSuppressToast(text: string, o: { noticeText?: string; liveChipVisible?: boolean } = {}): boolean {
  const t = squash(text);
  if (!t) return true;
  if (isRec(o) && o.liveChipVisible && LIVE_STATUS_TOAST.test(t)) return true;
  if (isRec(o) && o.noticeText) {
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

class RankedQueue<T> {
  private readonly entries = signal<readonly Ranked<T>[]>([]);
  private seq = 0;

  get items(): readonly T[] { return this.entries.peek().map((e) => e.item); }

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

  // The list stays in arrival order, so the first of the highest rank is the oldest.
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

/** One showing of a notice: its buttons are known by the inert copies the banner renders. */
class Showing {
  readonly view: ShownNotice;
  private readonly buttons = new Map<object, NoticeButton>();

  constructor(readonly notice: PageNotice) {
    const inert = (b: NoticeButton | null | undefined): ShownButton | null => {
      if (!b) return null;
      const shown: ShownButton = Object.freeze({ label: b.label, ...(b.title !== undefined ? { title: b.title } : {}) });
      this.buttons.set(shown, b);
      return shown;
    };
    this.view = Object.freeze({
      ...(notice.kind !== undefined ? { kind: notice.kind } : {}),
      text: notice.text,
      action: inert(notice.action),
      settings: inert(notice.settings),
      hide: inert(notice.hide),
    });
  }

  button(shown: unknown): NoticeButton | null {
    return (isRec(shown) && this.buttons.get(shown)) || null;
  }
}

const NO_CONTEXT: PlaybackNoticeContext = Object.freeze({ transcoded: false, streaming: false });

/** Kinds only ever join: no mount's snapshot, however old, can take one back. */
class DismissalStore {
  private readonly state = signal<NoticeDismissals>(Object.freeze({}));
  readonly value: ReadonlySignal<NoticeDismissals> = computed(() => this.state.value);

  has(kind: string): boolean { return own(this.state.peek(), kind); }

  add(input: unknown): void {
    const cur = this.state.peek();
    const fresh = Object.keys(dismissalsOf(input)).filter((k) => !own(cur, k));
    if (fresh.length) this.state.value = Object.freeze({ ...cur, ...Object.fromEntries(fresh.map((k) => [k, true])) });
  }

  copy(): NoticeDismissals { return { ...this.state.peek() }; }
}

interface BoardRoute {
  readonly send: (command: NoticeHostCommand) => void;
  readonly dismissals: DismissalStore;
  readonly ended: (board: PageNotices) => void;
}

class PageNotices implements IPageNotices {
  private readonly showing = signal<Showing | null>(null);
  private readonly waiting = new RankedQueue<PageNotice>();
  private readonly liveState = signal(true);
  private done = false;
  readonly current: ReadonlySignal<ShownNotice | null>;
  readonly live: ReadonlySignal<boolean>;
  private readonly onDismiss: (kind: string, dismissals: NoticeDismissals) => void;
  private context: PlaybackNoticeContext = NO_CONTEXT;
  private reducedOffered = false;
  private readonly slowWarned = new Set<string>();

  constructor(mount: NoticeMount, private readonly route: BoardRoute) {
    const m: Rec = isRec(mount) ? mount : {};
    this.onDismiss = typeof m['onDismiss'] === 'function' ? (m['onDismiss'] as NoticeMount['onDismiss']) : noop;
    this.current = computed(() => this.showing.value?.view ?? null);
    this.live = computed(() => this.liveState.value);
  }

  show(input: PageNotice): boolean {
    const n = noticeOf(input);
    if (this.done || !n) return false;
    const cur = this.showing.peek()?.notice;
    if (cur && keyOf(cur) !== keyOf(n)) {
      if (rankOfKind(n) < rankOfKind(cur)) { this.wait(n); return false; }
      this.wait(cur);
    }
    this.waiting.removeWhere((_, key) => key === keyOf(n));
    this.showing.value = new Showing(n);
    return true;
  }

  hide(kind?: string): void {
    if (this.done) return;
    if (kind) this.waiting.removeWhere((p) => p.kind === kind);
    else this.waiting.clear();
    const cur = this.showing.peek();
    if (cur && (!kind || cur.notice.kind === kind)) this.close();
  }

  close(): void {
    const s = this.showing.peek();
    if (this.done || !s) return;
    // Observers see the close only after its dismissal is recorded: one may end the session on it.
    batch(() => {
      this.showing.value = null;
      try {
        s.notice.dismiss?.();
      } finally {
        // The callback may have shown a notice of its own or ended the mount: the waiting ones stay then.
        if (!this.done && !this.showing.peek()) {
          const next = this.takeNext();
          if (next) this.showing.value = new Showing(next);
        }
      }
    });
  }

  closeByUser(): boolean {
    const s = this.showing.peek();
    if (this.done || !s) return false;
    // onClose may answer the host, which can close this notice at once: then the next one must stay.
    try { s.notice.onClose?.(); } finally { if (this.showing.peek() === s) this.close(); }
    return true;
  }

  press(shown: ShownButton): void {
    const s = this.showing.peek();
    const button = s?.button(shown);
    if (this.done || !s || !button) return;
    try {
      if (button.run) button.run();
      else if (button.id) this.sendAction(button.id);
    } finally {
      if (button.close && this.showing.peek() === s) this.close();
    }
  }

  maybeShowReducedRes(o: PictureNoticeInfo): boolean {
    if (this.done || !isRec(o) || this.dismissed('reducedRes') || this.reducedOffered || !(o.nativeLossy || o.transcoded)) {
      return false;
    }
    const base = reducedResNotice(factsOf(o.video) || {}, o.transcoded ? (factsOf(o.stream) || {}) : null, factsOf(o.display));
    this.reducedOffered = true;
    this.show({ ...base, kind: 'reducedRes', dismiss: () => this.persist('reducedRes') });
    return true;
  }

  maybeShowSlowPlayback(request: SlowNoticeRequest | string | null | undefined): boolean {
    const o: Partial<SlowNoticeRequest> = typeof request === 'string' ? { variant: request } : isRec(request) ? request : {};
    const variant = SLOW_VARIANTS.find((v) => v === o.variant);
    if (this.done || !variant || this.dismissed('slowPlayback')) return false;
    if (o.transcoded || o.streaming || this.context.transcoded || this.context.streaming) return false;
    const warned = variant === 'setupFfmpeg' ? 'setupFfmpeg' : 'slow';
    if (this.slowWarned.has(warned)) return false;
    const n = slowNotice(variant, !!o.offerSetup, positive(o.mb));
    this.slowWarned.add(warned);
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
    return this.show({ kind: 'clipRefusal', ...clipRefusalNotice(isRec(o) && !!o.transcoded) });
  }

  setContext(c: Partial<PlaybackNoticeContext> | null): void {
    if (this.done) return;
    this.context = { transcoded: isRec(c) && !!c.transcoded, streaming: isRec(c) && !!c.streaming };
    if (!this.context.transcoded && !this.context.streaming) return;
    this.waiting.removeWhere((p) => p.kind === 'slowPlayback');
    if (this.showing.peek()?.notice.kind === 'slowPlayback') this.close();
  }

  isOpen(): boolean { return !!this.showing.peek(); }

  kind(): string | null {
    const s = this.showing.peek();
    return s ? s.notice.kind || '' : null;
  }

  pendingKinds(): string[] { return this.waiting.items.map((p) => p.kind || ''); }

  shouldSuppressToast(text: string, o: { readonly liveChipVisible?: boolean } = {}): boolean {
    const s = this.showing.peek();
    return shouldSuppressToast(text, { ...o, ...(s ? { noticeText: s.notice.text } : {}) });
  }

  getDismissals(): NoticeDismissals { return this.route.dismissals.copy(); }

  markDismissed(kind: string): void {
    if (!this.done && word(kind) !== null) this.route.dismissals.add({ [kind]: true });
  }

  dispose(): void {
    if (this.done) return;
    this.done = true;
    this.route.ended(this);
    // Every write lands before any observer runs: one that throws cannot leave this mount half ended.
    batch(() => {
      this.waiting.clear();
      this.showing.value = null;
      this.liveState.value = false;
    });
  }

  private dismissed(kind: string): boolean { return this.route.dismissals.has(kind); }

  private sendAction(actionId: string, value?: string): void {
    if (this.done) return;
    this.route.send(value === undefined ? { type: 'noticeAction', actionId } : { type: 'noticeAction', actionId, value });
  }

  private wait(n: PageNotice): void {
    this.waiting.put(keyOf(n), rankOfKind(n), n, false);
  }

  private stale(n: PageNotice): boolean {
    if (n.kind && this.dismissed(n.kind)) return true;
    return n.kind === 'slowPlayback' && (this.context.transcoded || this.context.streaming);
  }

  private takeNext(): PageNotice | null {
    this.waiting.removeWhere((p) => this.stale(p));
    return this.waiting.takeBest();
  }

  private persist(kind: string): void {
    if (this.done || this.dismissed(kind)) return;
    this.route.dismissals.add({ [kind]: true });
    this.onDismiss(kind, this.getDismissals());
  }
}

// Shared by every center in the realm: a command kept from an earlier session never names a later one's notice.
let lastRevision = 0;

export class NoticeCenter implements INoticeCenter {
  private readonly listedQueue = new RankedQueue<NoticeView>();
  private readonly store = new DismissalStore();
  private readonly boards = new Set<PageNotices>();
  readonly listed: ReadonlySignal<readonly NoticeView[]>;
  readonly dismissals: ReadonlySignal<NoticeDismissals>;
  private disposed = false;

  constructor(private readonly deps: NoticeCenterDeps) {
    this.listed = computed(() => this.listedQueue.ranked());
    this.dismissals = this.store.value;
  }

  open(mount: NoticeMount): IPageNotices {
    const board = new PageNotices(mount, {
      send: (command) => this.send(command),
      dismissals: this.store,
      ended: (b) => this.boards.delete(b),
    });
    if (this.disposed) {
      board.dispose();
      return board;
    }
    this.store.add(isRec(mount) ? mount.dismissals : null);
    this.boards.add(board);
    return board;
  }

  list(input: NoticeSpec): void {
    const spec = listedOf(input);
    if (this.disposed || !spec) return;
    this.listedQueue.put(spec.id, LISTED_RANK[spec.priority], Object.freeze({ ...spec, revision: ++lastRevision }), true);
  }

  dismiss(id: string): boolean {
    return !this.disposed && !!this.listedQueue.peek(id)?.dismissible && this.unlist(id);
  }

  act(id: string, actionId: string, revision: number): boolean {
    const shown = this.listedQueue.peek(id);
    if (this.disposed || !shown || shown.revision !== revision || !shown.actions.some((a) => a.id === actionId)) return false;
    this.unlist(id);
    this.send({ type: 'noticeAction', noticeId: id, actionId });
    return true;
  }

  unlist(id: string): boolean {
    return !this.disposed && this.listedQueue.removeWhere((_, key) => key === id);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Every mount is ended before any observer runs: none can still press another mount's button.
    batch(() => releaseAll([...this.boards].map((board) => () => board.dispose())));
  }

  private send(command: NoticeHostCommand): void {
    if (!this.disposed) this.deps.send(command);
  }
}
