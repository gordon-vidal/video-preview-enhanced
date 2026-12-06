import { MAX_THUMB_PICTURES, decoderFor, type HostToPageRead } from '../wire/hostToPage';
import { hasKey, typeOf } from '../wire/schema';
import type { HostThumbReply } from './host-thumbnails';
import type { BlockReply } from './vscode-byte-source';
import type { NativeWireReply } from './vscode-native-decoder';

export type VsCodeHostReply = BlockReply | HostThumbReply | NativeWireReply;

export { MAX_THUMB_PICTURES };

const block = (m: HostToPageRead<'block'>): BlockReply | null => {
  if (m.pos === undefined) return null;
  return { type: 'block', pos: m.pos, ...(m.data ? { data: m.data } : {}), ...(m.error ? { error: m.error } : {}) };
};

const thumb = (m: HostToPageRead<'thumb'>): HostThumbReply | null => {
  if (m.id === undefined) return null;
  const { type, clipId: _clipId, key: _key, ...reply } = m;
  return { ...reply, type, id: m.id };
};

const native = (m: HostToPageRead<'nd' | 'ndv' | 'nda' | 'resize'>): NativeWireReply => m;

const DECODERS = {
  block: decoderFor('block', block),
  thumb: decoderFor('thumb', thumb),
  nd: decoderFor('nd', native),
  ndv: decoderFor('ndv', native),
  nda: decoderFor('nda', native),
  resize: decoderFor('resize', native),
} satisfies Record<VsCodeHostReply['type'], (m: unknown) => VsCodeHostReply | null>;

export type VsCodeHostReplyType = keyof typeof DECODERS;

export const VSCODE_HOST_REPLY_TYPES = Object.freeze(Object.keys(DECODERS) as VsCodeHostReplyType[]);

/**
 * A raw host message the engine host reads, typed; null for anything else or a malformed one. Native replies keep
 * their fields: parseNativeReply checks each one the engine reads.
 */
export function vscodeHostReplyOf(message: unknown): VsCodeHostReply | null {
  const type = typeOf(message);
  return hasKey(DECODERS, type) ? DECODERS[type](message) : null;
}
