'use strict';

const { EncodedStream, LINK_TIERS, PCM_KBPS, OPUS_KBPS, LINK_SETTLE_MS, audioEncoderFor, opusArgs } = require('./stream');
const { encoderArgs, encoderFrame, buildDirectStreamArgs, GPU_ENCODERS, CPU_ENCODERS } = require('./transcode_args');
const { canDirectStreamVideo } = require('./transcode_policy');
const { probeEncoder, encoderFor, encoderFailed, cpuEncoder, ENCODER_KEY, renderNodes } = require('./transcode_probe');

// Webviews decode only 8-bit 4:2:0 H.264 and VP8; everything else is worth streaming.
function wanted(pr) {
  const v = pr && pr.video;
  if (!v) return false;
  if (v.codec === 'vp8') return false;
  if (v.codec === 'h264' && /^(yuv420p|yuvj420p)$/.test(v.pixFmt || '')) return false;
  return true;
}

function enabled({ setting, remote, nativeChosen }) {
  if (setting === 'on') return true;
  if (setting === 'off') return false;
  return !!remote && !nativeChosen;
}

module.exports = {
  RemoteStream: EncodedStream,
  EncodedStream,
  wanted,
  enabled,
  encoderArgs,
  encoderFrame,
  buildDirectStreamArgs,
  canDirectStreamVideo,
  renderNodes,
  probeEncoder,
  encoderFor,
  encoderFailed,
  cpuEncoder,
  GPU_ENCODERS,
  CPU_ENCODERS,
  ENCODER_KEY,
  LINK_TIERS,
  PCM_KBPS,
  OPUS_KBPS,
  audioEncoderFor,
  opusArgs,
  LINK_SETTLE_MS,
};
