import * as v from 'valibot';
import { bool, drop, hasKey, list, openRecord, orDefault, read, record, str, typeOf, type Wire } from '../wire/schema';
import type { ClipInput, HostEvent, NoticeSpec, SessionPrefs } from './contracts';

const id = v.pipe(str, v.nonEmpty());
const count = v.pipe(v.number(), v.finite(), v.minValue(0));
const frame = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
/** An optional flag: absent takes the default, anything but a boolean makes the event malformed. */
const flag = v.optional(bool, false);

const clip: Wire<unknown, ClipInput> = record({
  id,
  name: drop(str),
  fps: drop(count),
  frames: drop(count),
  duration: drop(count),
  width: drop(count),
  height: drop(count),
  hasAudio: drop(bool),
  codec: drop(str),
});

// As the notice list reads a wire notice: an unknown priority ranks lowest, no actions list is none, × unless false.
const notice: Wire<unknown, NoticeSpec> = record({
  id,
  text: str,
  priority: orDefault(v.picklist(['info', 'warning', 'error']), 'info'),
  actions: orDefault(list(record({ id, label: str })), []),
  dismissible: orDefault(bool, true),
});

const CHECKERS = {
  sessionState: record({
    type: v.literal('sessionState'),
    clips: list(clip),
    order: list(id),
    capture: flag,
    maxVideos: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  }),
  openVideo: record({ type: v.literal('openVideo'), clip, compare: flag }),
  replaceTile: record({ type: v.literal('replaceTile'), oldId: id, clip, autoPlay: flag, reload: flag }),
  removeVideo: record({ type: v.literal('removeVideo'), clipId: id }),
  capture: record({ type: v.literal('capture'), on: bool }),
  toast: record({ type: v.literal('toast'), text: str, ms: drop(v.pipe(count, v.gtValue(0))) }),
  notice: record({ type: v.literal('notice'), notice }),
  hideNotice: record({ type: v.literal('hideNotice'), id }),
  fullscreen: record({ type: v.literal('fullscreen'), active: flag }),
  goto: record({ type: v.literal('goto'), clipId: v.optional(id), frame }),
  prefs: record({ type: v.literal('prefs'), prefs: openRecord() as Wire<unknown, Partial<SessionPrefs>> }),
} satisfies { readonly [T in HostEvent['type']]: Wire<unknown, Extract<HostEvent, { readonly type: T }>> };

/**
 * A host event as the session's typed contract describes it, checked again at run time: a page host is JavaScript
 * and its events cross that boundary untyped. Returns a copy with only the contract's fields; null when malformed.
 */
export function checkedHostEvent(event: unknown): HostEvent | null {
  const type = typeOf(event);
  return hasKey(CHECKERS, type) ? read<unknown, HostEvent>(CHECKERS[type], event) : null;
}
