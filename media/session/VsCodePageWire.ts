import { decoderFor, type WireClipRecord } from '../wire/hostToPage';
import { hasKey, typeOf, type Rec } from '../wire/schema';
import type { StartOffer } from './StartTarget';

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
      readonly type: 'sessionState';
      readonly clips: readonly WireClip[];
      readonly ids: readonly string[];
      readonly capture: boolean | null;
      readonly maxVideos: number | null;
      readonly start: StartOffer;
    }
  | { readonly type: 'open'; readonly clips: readonly WireClip[] }
  | { readonly type: 'libav'; readonly key: string | null; readonly index: number | null; readonly meta: Rec }
  | {
      readonly type: 'frame';
      readonly key: string | null;
      readonly index: number;
      readonly data: Uint8Array;
      readonly req: number | null;
    }
  | { readonly type: 'exactFrame'; readonly key: string | null; readonly reply: Rec }
  | { readonly type: 'stream'; readonly key: string | null; readonly quality: StreamQuality | null };

export type PageRootType = PageRootMessage['type'];
type PageRootOf<T extends PageRootType> = Extract<PageRootMessage, { readonly type: T }>;

const text = (s: string | undefined): string | null => s || null;
const keyOf = (m: { readonly clipId?: string; readonly key?: string }): string | null => text(m.clipId) ?? text(m.key);

function clipsOf(list: readonly WireClipRecord[] | undefined, idOf: (c: WireClipRecord) => string | null): WireClip[] {
  const out: WireClip[] = [];
  const seen = new Set<string>();
  for (const c of list ?? []) {
    const clipId = idOf(c);
    if (clipId === null || seen.has(clipId)) continue;
    seen.add(clipId);
    const { id: _id, ...clip } = c;
    out.push({ clipId, label: text(c.label), clip });
  }
  return out;
}

/** The host's order first, then any clip it left out; never an id the clips do not name. */
function idsOf(clips: readonly WireClip[], order: readonly string[] | undefined): string[] {
  const known = new Set(clips.map((c) => c.clipId));
  const ids: string[] = [];
  for (const id of order ?? []) if (known.has(id) && !ids.includes(id)) ids.push(id);
  for (const id of known) if (!ids.includes(id)) ids.push(id);
  return ids;
}

const DECODERS = {
  sessionState: decoderFor('sessionState', (m): PageRootOf<'sessionState'> => {
    const clips = clipsOf(m.clips, (c) => text(c.clipId) ?? text(c.id));
    const max = m.maxVideos;
    return {
      type: 'sessionState',
      clips,
      ids: idsOf(clips, m.order),
      capture: m.capture ?? null,
      maxVideos: Number.isSafeInteger(max) && (max as number) >= 1 ? (max as number) : null,
      start: { goto: m.goto, savedPos: m.savedPos },
    };
  }),
  open: decoderFor('open', (m): PageRootOf<'open'> => ({ type: 'open', clips: clipsOf(m.clips, (c) => text(c.id)) })),
  libav: decoderFor('libav', (m): PageRootOf<'libav'> | null =>
    m.meta ? { type: 'libav', key: keyOf(m), index: m.index ?? null, meta: m.meta } : null,
  ),
  frame: decoderFor('frame', (m): PageRootOf<'frame'> | null => {
    if (m.index === undefined || m.data === undefined) return null;
    return { type: 'frame', key: keyOf(m), index: m.index, data: m.data, req: m.req ?? null };
  }),
  exactFrame: decoderFor('exactFrame', (m): PageRootOf<'exactFrame'> | null =>
    m.reqId === undefined ? null : { type: 'exactFrame', key: keyOf(m), reply: m },
  ),
  stream: decoderFor('stream', (m): PageRootOf<'stream'> => {
    const q = m.quality;
    return {
      type: 'stream',
      key: keyOf(m),
      quality: q ? { pick: q.pick ?? null, current: q.current ?? null, variants: q.variants } : null,
    };
  }),
} satisfies { readonly [T in PageRootType]: (m: unknown) => PageRootOf<T> | null };

export const PAGE_ROOT_TYPES = Object.freeze(Object.keys(DECODERS) as PageRootType[]);

export const isPageRootType = (type: unknown): type is PageRootType => hasKey(DECODERS, type);

/** A raw host message the page root reads, decoded; null for any other or a malformed one. Never throws. */
export function pageRootMessageOf(message: unknown): PageRootMessage | null {
  const type = typeOf(message);
  return isPageRootType(type) ? DECODERS[type](message) : null;
}
