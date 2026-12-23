import * as codecUtils from './codec-utils';
import * as compareGrid from './compare-grid';
import { parseGoto } from './goto';
import * as inspect from './inspect';
import { TimeStretch } from './time-stretch';

// media/engine.js is a classic script that reads VpeCodecUtils as it loads and TimeStretch for audio; the page and its
// classic widgets read CompareGrid and VpeInspect by name.
Object.assign(globalThis, { VpeCodecUtils: codecUtils, TimeStretch, CompareGrid: compareGrid, VpeInspect: inspect });

export { codecUtils, compareGrid, inspect, parseGoto, TimeStretch };
export type { GotoClip, GotoTarget } from './goto';
export * as autoplay from './autoplay';
export type { PictureAnchor } from './anchor';
export { PICTURE_PTS_SLACK_S } from './anchor';
export * as clock from './clock';
export * as decoderPort from './decoder-port';
export * as pictureGeometry from './picture-geometry';
export * as previewScheduler from './preview-scheduler';
export * as sync from './sync';
export * as timeline from './timeline';
export * as transport from './transport';
export { FALLBACK_FPS } from './frameRate';
export { createPlayer, PlaybackCore, presented } from './player';
export { PtsLanding, coveredBack, pictureAfter, pictureCovering } from './pts-landing';
export type { CommitKind, FrameRequest, Player, PlayerState, TabIntent } from './player';
export { landFrame, type FrameInterruption, type FrameLanding } from './frame-landing';
export { OperationQueue, ACK_TIMEOUT_MS } from './operation-queue';
export type { OpPollResult, OpRequest } from './operation-queue';
export { OPENING_TIMEOUT_MS, HOLDING_TIMEOUT_MS, MAX_PREROLL_ATTEMPTS } from './tile-playback';
export type { TileLifecycle } from './tile-playback';
export type {
  CanServeResult,
  Decoder,
  DecoderEvents,
  DecoderFacts,
  DecoderInfo,
  DecoderPort,
  EndEvent,
  ErrorEvent,
  Gen,
  PictureInfo,
  SeekedEvent,
  StatsEvent,
} from './decoder-port';
export { EnginePortAdapter } from './engine-port-adapter';
export type { AckEvent, FollowerClock, Have, PortReceipt, Want, WantPosition } from './decoder-port';
export { AudioOutput } from './audio-output';
export { MediaClock } from './media-clock';
export type { AnchorEvent, AnchorWhy, ClockSource } from './media-clock';
export { createFramePlayer } from './frame-player';
export type { AudioHost } from './audio-output';
export { keepInOrder, PcmBlock, PcmQueue } from './pcm-queue';
export type { PcmBuffer, PcmChunk } from './pcm-queue';
export { FADE_S, renderAheadOf } from './audio-sink';
export type { AudioContextLike, AudioLease, AudioSink, SinkKind, SinkVoice, ResetAck } from './audio-sink';
export { BufferSourceSink } from './buffer-source-sink';
export { WorkletSink, createWorkletSink, loadPcmSink } from './worklet-sink';
export type { WorkletGlobals } from './worklet-sink';
export { PCM_SINK_NAME, definePcmSink, pcmSinkSource } from './pcm-sink.worklet';
export type { PcmSinkMessage, PcmSinkReply, PcmSinkScope } from './pcm-sink.worklet';
export { SharedAudioContext } from './shared-audio-context';
export type { SharedAudioOptions } from './shared-audio-context';
export {
  TransportFsm,
  SLOW_TILE_DEFAULT,
  slowTilePolicy,
  watermark,
  bufferStep,
  START_S,
  RESUME_S,
  DRY_MS,
} from './transport-fsm';
export type { SlowTilePolicy, TransportEffect, TransportEvent, TransportState, BufferStep } from './transport-fsm';
export { audioDemand, AUDIO_LOW_S, AUDIO_OVERSHOOT, AUDIO_READ_LIMIT } from './audio-demand';
