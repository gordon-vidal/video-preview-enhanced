import type { HostThumbReply, WireBytes } from './host-thumbnails';
import type { BlockReply } from './vscode-byte-source';
import type { NativeWireReply } from './vscode-native-decoder';

export type VsCodeHostReply = BlockReply | HostThumbReply | NativeWireReply;

type Rec = { readonly [key: string]: unknown };
type Decoder = (m: Rec) => VsCodeHostReply | null;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const own = (m: Rec, key: string): unknown => (Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
// Not instanceof: the bytes may come from another realm (a test's vm context).
const tagOf = (v: unknown): string => Object.prototype.toString.call(v);
const isBytes = (v: unknown): v is Uint8Array => tagOf(v) === '[object Uint8Array]';

/** src/thumbhost.js SWEEP_MAX: a sweep never answers with more pictures. */
export const MAX_THUMB_PICTURES = 240;

/** Bytes as they arrive (a typed array, an ArrayBuffer, or numbers from a JSON test); never a length to allocate. */
function wireBytesOf(v: unknown): WireBytes | undefined {
  if (isBytes(v) || tagOf(v) === '[object ArrayBuffer]') return v as WireBytes;
  if (Array.isArray(v) && v.every((x) => typeof x === 'number')) return v as number[];
  return undefined;
}

function pictureOf(v: unknown): { readonly rel: number; readonly data: WireBytes } | null {
  if (!isRec(v)) return null;
  const rel = own(v, 'rel');
  const data = wireBytesOf(own(v, 'data'));
  return finite(rel) && data ? { rel, data } : null;
}

const block: Decoder = (m) => {
  const pos = own(m, 'pos');
  if (!finite(pos)) return null;
  const data = own(m, 'data');
  const error = own(m, 'error');
  return {
    type: 'block', pos, ...(isBytes(data) ? { data } : {}), ...(typeof error === 'string' && error ? { error } : {}),
  };
};

const thumb: Decoder = (m) => {
  const id = own(m, 'id');
  if (!finite(id)) return null;
  const out: { -readonly [K in keyof HostThumbReply]: HostThumbReply[K] } = { type: 'thumb', id };
  const page = own(m, 'page');
  if (finite(page)) out.page = page;
  for (const k of ['rel', 'w', 'h', 'cpu'] as const) {
    const n = own(m, k);
    if (finite(n)) out[k] = n;
  }
  const fmt = own(m, 'fmt');
  if (typeof fmt === 'string') out.fmt = fmt;
  const gpu = own(m, 'gpu');
  if (typeof gpu === 'string') out.gpu = gpu;
  const data = wireBytesOf(own(m, 'data'));
  if (data) out.data = data;
  const next = pictureOf(own(m, 'next'));
  if (next) out.next = next;
  const more = own(m, 'more');
  if (Array.isArray(more)) out.more = more.slice(0, MAX_THUMB_PICTURES).map(pictureOf);
  if (own(m, 'end') === true) out.end = true;
  if (own(m, 'kn') === null) out.kn = null;
  return out;
};

const native = (type: NativeWireReply['type']): Decoder => (m) => ({ ...m, type });

const DECODERS = {
  block,
  thumb,
  nd: native('nd'),
  ndv: native('ndv'),
  nda: native('nda'),
  resize: native('resize'),
} satisfies Record<VsCodeHostReply['type'], Decoder>;

export type VsCodeHostReplyType = keyof typeof DECODERS;

export const VSCODE_HOST_REPLY_TYPES = Object.freeze(Object.keys(DECODERS) as VsCodeHostReplyType[]);

const isVsCodeHostReplyType = (type: unknown): type is VsCodeHostReplyType =>
  typeof type === 'string' && Object.prototype.hasOwnProperty.call(DECODERS, type);

/**
 * A raw host message the engine host reads, typed; null for anything else or a malformed one. Native replies keep
 * their fields: parseNativeReply checks each one the engine reads.
 */
export function vscodeHostReplyOf(message: unknown): VsCodeHostReply | null {
  if (!isRec(message)) return null;
  const type = own(message, 'type');
  return isVsCodeHostReplyType(type) ? DECODERS[type](message) : null;
}
