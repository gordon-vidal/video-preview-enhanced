// The native ffmpeg decoder's entry point for src/ (src/ts/decode/native/ holds the decoder itself).
import { NativeDecoder as Decoder } from './decode/native/native-decoder';
import type { NativeDecoderOptions } from './decode/contracts';
import { boundMediaProcessHost } from './platform/process/media-process-host';

export { onGuessFailed } from './decode/native/native-args';
export { isHdr } from './decode/native/native-size';

// Bound at load, as the decoder's spawn always was: legacy host tests swap child_process.spawn around requiring this module.
const processHost = boundMediaProcessHost();

export class NativeDecoder extends Decoder {
  constructor(options: NativeDecoderOptions) {
    super({ processHost, ...options });
  }
}
