// The viewer's decoders by default: the real NativeDecoder, and the extension's Live transcode when it has one.
import { NativeDecoder } from '../native';
import type { DecoderFactory, ViewerDeps } from './ports';

export function defaultDecoderFactory(deps: ViewerDeps): DecoderFactory {
  const createNative = deps.createNative;
  return {
    native: createNative ? (options) => createNative(options) : (options) => new NativeDecoder(options),
    stream: deps.createStream || null,
    fitsOwnView: !createNative,
  };
}
