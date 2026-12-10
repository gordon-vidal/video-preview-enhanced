import type { HostToPageType } from '../unified-contracts';
import type { PageDecoder, RawMessage } from './types';

type DecoderRoute = (p: PageDecoder, m: RawMessage) => void;

const toEngineHost: DecoderRoute = (p, m) => {
  if (p.engineHost) p.engineHost.receive(m);
};

const DECODER_ROUTES = {
  block: toEngineHost,
  resize: toEngineHost,
  nd: toEngineHost,
  ndv: toEngineHost,
  nda: toEngineHost,
  // The host adapter strips the envelope, so routeDecoder puts the page id back on thumb replies.
  thumb: toEngineHost,
  exactFrame: (p, m) => {
    if (typeof p.onExactFrame === 'function') p.onExactFrame(m);
  },
  stream: (p, m) => {
    if (typeof p.onStream === 'function') p.onStream(m);
  },
} satisfies Partial<Record<HostToPageType, DecoderRoute>>;

export type DecoderType = keyof typeof DECODER_ROUTES;

export const DECODER_TYPES = Object.keys(DECODER_ROUTES) as DecoderType[];

export const isDecoderType = (type: string): type is DecoderType =>
  Object.prototype.hasOwnProperty.call(DECODER_ROUTES, type);

export function deliverToDecoder(p: PageDecoder, m: RawMessage): void {
  if (isDecoderType(m.type)) DECODER_ROUTES[m.type](p, m);
}

export const keyOf = (m: RawMessage): string | null =>
  typeof m['clipId'] === 'string' ? m['clipId'] : typeof m['key'] === 'string' ? m['key'] : null;
