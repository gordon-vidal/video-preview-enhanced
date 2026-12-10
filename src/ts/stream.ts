// The encoded stream's entry point for src/ (src/ts/decode/stream/ holds the stream itself).
import { EncodedStream as Stream } from './decode/stream/encoded-stream';
import type { EncodedStreamOptions } from './decode/stream/stream-view';
import { boundMediaProcessHost } from './platform/process/media-process-host';

export { LINK_SETTLE_MS, LINK_TIERS } from './stream-adapt';
export { OPUS_KBPS, PCM_KBPS, audioEncoderFor, opusArgs } from './decode/stream/audio-track';
export { PAUSED_GOP_S, PLAY_GOP_S } from './decode/stream/encode-args';
export {
  REMOTE_STEP_BACK_LEAD_S,
  STEP_BACK_LEAD_S,
  STEP_BACK_SPAN_S,
  stepBackStart,
} from './decode/stream/output-size';
export { FAST_FIRST_SHARE, FAST_FIRST_SKIP_MS } from './decode/stream/video-pump';
export { TranscodeHostState, transcodeHostState } from './decode/stream/transcode-host-state';
export type { EncodedStreamOptions } from './decode/stream/stream-view';

// Bound at load, as the stream's spawn always was: legacy host tests swap child_process.spawn around requiring this module.
const processHost = boundMediaProcessHost();

export class EncodedStream extends Stream {
  constructor(options: EncodedStreamOptions) {
    super({ processHost, ...options });
  }
}
