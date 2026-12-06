import { MAX_VIDEOS_LIMIT } from './CompareCoordinator';
import type { StartOffer } from './StartTarget';

type Rec = { readonly [key: string]: unknown };

export interface WireClip {
  readonly clipId: string;
  readonly label: string | null;
  /** The host's entry for the clip: its own safe keys, never `id` (the page reads its descriptor from it). */
  readonly clip: Rec;
}

/** One HLS variant as src/unified-sources.js lists it. */
export interface StreamVariant {
  readonly id: number;
  readonly width: number;
  readonly height: number;
  readonly bandwidth: number;
  readonly codecs: string;
}

/** What the Quality menu reads: the user's pick, the variant playing and the list (media/ui/playerText.ts). */
export interface StreamQuality {
  readonly pick: 'auto' | number | null;
  readonly current: number | null;
  readonly variants: readonly StreamVariant[];
}

/**
 * What the page root itself reads from src/: the session's clips, the decoder lifecycle and the replies a tile's own
 * decoder takes. `key`: the clip a decoder reply names (clipId, else key); null when it names none.
 */
export type PageRootMessage =
  | {
    readonly type: 'sessionState'; readonly clips: readonly WireClip[]; readonly ids: readonly string[];
    readonly capture: boolean | null; readonly maxVideos: number | null; readonly start: StartOffer;
  }
  | { readonly type: 'open'; readonly clips: readonly WireClip[] }
  | { readonly type: 'libav'; readonly key: string | null; readonly index: number | null; readonly meta: Rec }
  | {
    readonly type: 'frame'; readonly key: string | null; readonly index: number; readonly data: Uint8Array;
    readonly req: number | null;
  }
  | { readonly type: 'exactFrame'; readonly key: string | null; readonly reply: Rec }
  | { readonly type: 'stream'; readonly key: string | null; readonly quality: StreamQuality | null };

export type PageRootType = PageRootMessage['type'];

/** src/unified-session.js clipDescriptor sends these as finite numbers. */
const CLIP_NUMBERS = ['size', 'duration', 'fps', 'frames', 'width', 'height', 'rotation'];
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (m: Rec, key: string): unknown => (Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined);
const text = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const index = (v: unknown): number | null => (Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : null);
const keyOf = (m: Rec): string | null => text(own(m, 'clipId')) ?? text(own(m, 'key'));

/** A copy with own, safe keys only: nothing inherited and no key that reaches a prototype. */
function plain(v: unknown, skip?: string): Rec | null {
  if (!isRec(v)) return null;
  const out: { [key: string]: unknown } = {};
  for (const k of Object.keys(v)) if (k !== skip && !UNSAFE_KEYS.has(k)) out[k] = v[k];
  return out;
}

function bytesOf(v: unknown): Uint8Array | null {
  if (v instanceof Uint8Array) return v;
  if (v instanceof ArrayBuffer) return new Uint8Array(v);
  const tag = Object.prototype.toString.call(v);
  if (tag === '[object Uint8Array]') return v as Uint8Array;
  if (tag === '[object ArrayBuffer]') return new Uint8Array(v as ArrayBuffer);
  return null;
}

function clipsOf(list: unknown, id: (c: Rec) => unknown): WireClip[] {
  if (!Array.isArray(list)) return [];
  const out: WireClip[] = [];
  const seen = new Set<string>();
  for (const c of list.slice(0, MAX_VIDEOS_LIMIT)) {
    if (!isRec(c)) continue;
    const clipId = text(id(c));
    if (clipId === null || seen.has(clipId)) continue;
    seen.add(clipId);
    const clip: { [key: string]: unknown } = { ...plain(c, 'id') };
    for (const k of CLIP_NUMBERS) if (k in clip && !finite(clip[k])) delete clip[k];
    out.push({ clipId, label: text(own(c, 'label')), clip });
  }
  return out;
}

/** The host's order first, then any clip it left out; never an id the clips do not name. */
function idsOf(clips: readonly WireClip[], order: unknown): string[] {
  const known = new Set(clips.map((c) => c.clipId));
  const ids: string[] = [];
  for (const id of Array.isArray(order) ? order.slice(0, MAX_VIDEOS_LIMIT) : []) {
    if (typeof id === 'string' && known.has(id) && !ids.includes(id)) ids.push(id);
  }
  for (const id of known) if (!ids.includes(id)) ids.push(id);
  return ids;
}

function variantOf(v: unknown): StreamVariant | null {
  if (!isRec(v)) return null;
  const id = index(own(v, 'id'));
  const [width, height, bandwidth] = ['width', 'height', 'bandwidth'].map((k) => own(v, k));
  if (id === null || !finite(width) || !finite(height) || !finite(bandwidth)) return null;
  const codecs = own(v, 'codecs');
  return { id, width, height, bandwidth, codecs: typeof codecs === 'string' ? codecs.slice(0, 80) : '' };
}

function qualityOf(v: unknown): StreamQuality | null {
  if (!isRec(v)) return null;
  const list = own(v, 'variants');
  if (!Array.isArray(list)) return null;
  const variants = list.map(variantOf).filter((x): x is StreamVariant => x !== null);
  const pick = own(v, 'pick');
  return { pick: pick === 'auto' ? 'auto' : index(pick), current: index(own(v, 'current')), variants };
}

const DECODERS = {
  sessionState: (m) => {
    const clips = clipsOf(own(m, 'clips'), (c) => text(own(c, 'clipId')) ?? own(c, 'id'));
    const max = own(m, 'maxVideos');
    const capture = own(m, 'capture');
    return {
      type: 'sessionState', clips, ids: idsOf(clips, own(m, 'order')),
      capture: typeof capture === 'boolean' ? capture : null,
      maxVideos: Number.isSafeInteger(max) && (max as number) >= 1 ? max as number : null,
      start: { goto: own(m, 'goto'), savedPos: own(m, 'savedPos') },
    };
  },
  open: (m) => ({ type: 'open', clips: clipsOf(own(m, 'clips'), (c) => own(c, 'id')) }),
  libav: (m) => {
    const meta = plain(own(m, 'meta'));
    return meta ? { type: 'libav', key: keyOf(m), index: index(own(m, 'index')), meta } : null;
  },
  frame: (m) => {
    const at = index(own(m, 'index'));
    const data = bytesOf(own(m, 'data'));
    if (at === null || data === null) return null;
    return { type: 'frame', key: keyOf(m), index: at, data, req: index(own(m, 'req')) };
  },
  exactFrame: (m) => {
    if (!Number.isSafeInteger(own(m, 'reqId'))) return null;
    const reply = plain(m);
    return reply ? { type: 'exactFrame', key: keyOf(m), reply } : null;
  },
  stream: (m) => ({ type: 'stream', key: keyOf(m), quality: qualityOf(own(m, 'quality')) }),
} satisfies { readonly [T in PageRootType]: (m: Rec) => Extract<PageRootMessage, { readonly type: T }> | null };

export const PAGE_ROOT_TYPES = Object.freeze(Object.keys(DECODERS) as PageRootType[]);

export const isPageRootType = (type: unknown): type is PageRootType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(DECODERS, type);

/** A raw host message the page root reads, decoded; null for any other or a malformed one. Never throws. */
export function pageRootMessageOf(message: unknown): PageRootMessage | null {
  if (!isRec(message)) return null;
  const type = own(message, 'type');
  return isPageRootType(type) ? DECODERS[type](message) : null;
}
