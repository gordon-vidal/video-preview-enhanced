import type { ClipInput, HostEvent, NoticeAction, NoticePriority, NoticeSpec, SessionPrefs } from './contracts';

type Rec = { readonly [key: string]: unknown };

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (m: Rec, key: string): unknown => (Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined);
const id = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
/** An optional flag: absent takes the default, anything but a boolean makes the event malformed. */
const flag = (e: Rec, key: string, fallback: boolean): boolean | null => {
  const v = own(e, key);
  return v === undefined ? fallback : bool(v) ? v : null;
};
const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const PRIORITIES: readonly NoticePriority[] = ['info', 'warning', 'error'];
const CLIP_NUMBERS = ['fps', 'frames', 'duration', 'width', 'height'] as const;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function clipOf(v: unknown): ClipInput | null {
  if (!isRec(v)) return null;
  const clipId = id(own(v, 'id'));
  if (clipId === null) return null;
  const out: { -readonly [K in keyof ClipInput]: ClipInput[K] } = { id: clipId };
  const name = own(v, 'name');
  if (typeof name === 'string') out.name = name;
  for (const k of CLIP_NUMBERS) {
    const n = own(v, k);
    if (count(n)) out[k] = n;
  }
  const hasAudio = own(v, 'hasAudio');
  if (bool(hasAudio)) out.hasAudio = hasAudio;
  const codec = own(v, 'codec');
  if (typeof codec === 'string') out.codec = codec;
  return out;
}

const ids = (v: unknown): string[] | null =>
  (Array.isArray(v) ? v.filter((x): x is string => id(x) !== null) : null);

function noticeOf(v: unknown): NoticeSpec | null {
  if (!isRec(v)) return null;
  const nid = id(own(v, 'id'));
  const text = own(v, 'text');
  if (nid === null || typeof text !== 'string') return null;
  // As the notice list reads a wire notice: an unknown priority ranks lowest, no actions list is none, × unless false.
  const priority = PRIORITIES.find((p) => p === own(v, 'priority')) ?? 'info';
  const actions = own(v, 'actions');
  const dismissible = own(v, 'dismissible') !== false;
  const list: NoticeAction[] = (Array.isArray(actions) ? actions : []).filter(isRec).flatMap((a) => {
    const aid = id(own(a, 'id'));
    const label = own(a, 'label');
    return aid !== null && typeof label === 'string' ? [{ id: aid, label }] : [];
  });
  return { id: nid, text, priority, actions: list, dismissible };
}

function prefsOf(v: unknown): Partial<SessionPrefs> | null {
  if (!isRec(v)) return null;
  const out: { [key: string]: unknown } = {};
  for (const k of Object.keys(v)) if (!UNSAFE_KEYS.has(k)) out[k] = v[k];
  return out as Partial<SessionPrefs>;
}

type Checker = (e: Rec) => HostEvent | null;

const CHECKERS = {
  sessionState: (e) => {
    const list = own(e, 'clips');
    const order = ids(own(e, 'order'));
    const capture = flag(e, 'capture', false);
    const maxVideos = own(e, 'maxVideos');
    if (!Array.isArray(list) || order === null || capture === null) return null;
    if (!Number.isSafeInteger(maxVideos) || (maxVideos as number) < 1) return null;
    const clips = list.map(clipOf).filter((c): c is ClipInput => c !== null);
    return { type: 'sessionState', clips, order, capture, maxVideos: maxVideos as number };
  },
  openVideo: (e) => {
    const clip = clipOf(own(e, 'clip'));
    const compare = flag(e, 'compare', false);
    return clip && compare !== null ? { type: 'openVideo', clip, compare } : null;
  },
  replaceTile: (e) => {
    const oldId = id(own(e, 'oldId'));
    const clip = clipOf(own(e, 'clip'));
    const autoPlay = flag(e, 'autoPlay', false);
    const reload = flag(e, 'reload', false);
    if (oldId === null || !clip || autoPlay === null || reload === null) return null;
    return { type: 'replaceTile', oldId, clip, autoPlay, reload };
  },
  removeVideo: (e) => {
    const clipId = id(own(e, 'clipId'));
    return clipId === null ? null : { type: 'removeVideo', clipId };
  },
  capture: (e) => {
    const on = own(e, 'on');
    return bool(on) ? { type: 'capture', on } : null;
  },
  toast: (e) => {
    const text = own(e, 'text');
    const ms = own(e, 'ms');
    if (typeof text !== 'string') return null;
    return count(ms) && ms > 0 ? { type: 'toast', text, ms } : { type: 'toast', text };
  },
  notice: (e) => {
    const notice = noticeOf(own(e, 'notice'));
    return notice ? { type: 'notice', notice } : null;
  },
  hideNotice: (e) => {
    const nid = id(own(e, 'id'));
    return nid === null ? null : { type: 'hideNotice', id: nid };
  },
  fullscreen: (e) => {
    const active = flag(e, 'active', false);
    return active === null ? null : { type: 'fullscreen', active };
  },
  goto: (e) => {
    const frame = own(e, 'frame');
    const clipId = own(e, 'clipId');
    if (!Number.isSafeInteger(frame) || (frame as number) < 0) return null;
    if (clipId === undefined) return { type: 'goto', frame: frame as number };
    const named = id(clipId);
    return named === null ? null : { type: 'goto', clipId: named, frame: frame as number };
  },
  prefs: (e) => {
    const prefs = prefsOf(own(e, 'prefs'));
    return prefs ? { type: 'prefs', prefs } : null;
  },
} satisfies { readonly [T in HostEvent['type']]: Checker };

/**
 * A host event as the session's typed contract describes it, checked again at run time: a page host is JavaScript
 * and its events cross that boundary untyped. Returns a copy with only the contract's fields; null when malformed.
 */
export function checkedHostEvent(event: unknown): HostEvent | null {
  if (!isRec(event)) return null;
  const type = own(event, 'type');
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(CHECKERS, type)) return null;
  return CHECKERS[type as HostEvent['type']](event);
}
