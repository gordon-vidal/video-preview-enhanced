// The GPU decode benchmark ("ffmpeg probe") surface; the parts live in ./ffmpeg/bench/.
export {
  CHECK_FRAME,
  CHECK_RATE,
  CLIPS,
  CLIP_FPS,
  COMFORT_FPS,
  HYSTERESIS,
  MIN_PSNR,
  SKIP_FRAMES,
  STOP_FPS,
  decodedPerInput,
  fingerprint,
  loopList,
  outSize,
  pickMethod,
  referenceArgs,
  runArgs,
  segmentOf,
  segmentSpeed,
} from './ffmpeg/bench/bench-args';
export type { BenchClip, BenchHw, BenchItem, BenchTools, Tried } from './ffmpeg/bench/bench-args';
export { ffReference, ffRun, ffSpawn } from './ffmpeg/bench/bench-run';
export { clipBpp, runProbe } from './ffmpeg/bench/bench';
export type { RunProbeOptions } from './ffmpeg/bench/bench';
export { STATE_KEY, latest, save, stored, table } from './ffmpeg/bench/bench-records';
export type { BenchRecord, ClassResult, RecordState } from './ffmpeg/bench/bench-records';
