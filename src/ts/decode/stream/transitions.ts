// Video process transitions: restart, an overlapping replacement spliced in at a keyframe, the loop's standby, stop.
import { bestEffort } from '../../best-effort';
import { stillRunning } from '../../platform/process/media-process-host';
import { SeekHistoryBuffer } from '../../stream-buffer';
import type { FfmpegProc, StreamProc, StreamView } from './stream-view';

export const MAX_QUEUED_SECONDS = 2;
const OVERLAP_LEAD_S = 1;
const STANDBY_MS = 20000;

export function nextVideoTime(s: StreamView): number {
  return s.vAll[s.vNext]?.t ?? s.vBase + s.frameIndex / s.fps;
}

/** A new encode while playing: started a second ahead and spliced in at its first keyframe, else a plain restart. */
export function transitionVideo(s: StreamView, playing: boolean): void {
  s.cancelOverlap();
  const spliceT = (Math.round(s.nextVideoTime() * s.fps) + Math.ceil(OVERLAP_LEAD_S * s.fps)) / s.fps;
  if (
    !playing ||
    !s.allowOverlap ||
    s.hidden ||
    s.disposed ||
    s.startTimer ||
    !s.proc ||
    !stillRunning(s.proc) ||
    !(spliceT < (s.pr.duration ?? NaN) - 0.5) ||
    s.pipelineMode === 'direct-stream' ||
    s.useDirectStream()
  ) {
    s.restartVideo();
    return;
  }
  s.takeStandby(NaN);
  const activeMode = s.pipelineMode;
  let proc;
  try {
    proc = s.launch(spliceT);
  } catch (e) {
    s.pipelineMode = activeMode;
    s.overlapFallback((e as Error).message);
    return;
  }
  const buf = new SeekHistoryBuffer({ fps: s.fps, hasAudio: false });
  buf.reset(spliceT);
  s.overlap = { proc, spliceT, buf, mode: s.pipelineMode };
  s.pipelineMode = activeMode;
  s.spawns++;
  s.lastSpawnAt = s.hostClock.now();
  s.watchVideo(proc, s.overlap);
}

/** Synchronous promotion: the replacement becomes the stream's process once the old one has produced up to the splice. */
export function spliceVideo(s: StreamView): boolean {
  const overlap = s.overlap;
  if (!overlap || !overlap.buf.vAll.length) return false;
  const { proc, spliceT, buf, mode } = overlap;
  const boundary = spliceT - 0.5 / s.fps;
  const producedUntil = s.vBase + s.frameIndex / s.fps;
  if (producedUntil < boundary) return false;
  if (proc.signalCode || (proc.exitCode !== null && proc.exitCode !== 0)) return false;
  const cut = s.vAll.findIndex((p, i) => i >= s.vNext && p.t >= boundary);
  if (cut !== -1) s.vAll.length = cut;
  const old = s.proc;
  s.overlap = null;
  s.proc = proc;
  s.stopProcess(old);
  s.vBase = spliceT;
  s.frameIndex = buf.frameIndex;
  s.pending = buf.pending;
  for (const packet of buf.vAll) s.vAll.push(packet);
  buf.clear();
  s.pipelineMode = mode;
  s.buf.setConfiguration('');
  s.mixedHistoryFrom = spliceT;
  s.gotOutput = true;
  s.link.resetForRestart();
  s.link.noteFirstOutput(s.hostClock.now());
  s.log(`live transcode: video encoder switched at ${spliceT.toFixed(3)} s`);
  s.post({ type: 'transcodeInfo', transcode: s.transcodeInfo() });
  if (s.vAll.length - s.vNext <= MAX_QUEUED_SECONDS * s.fps) proc.stdout.resume();
  s.answer();
  return true;
}

export function cancelOverlap(s: StreamView): void {
  const overlap = s.overlap;
  s.overlap = null;
  if (!overlap) return;
  overlap.buf.clear();
  s.stopProcess(overlap.proc);
}

export function overlapFallback(s: StreamView, why: string): void {
  s.log(`live transcode: video overlap failed (${why}); restarting video`);
  s.restartVideo();
}

/** Drops unsent video from `next` and starts a new encode there; `admit` asks the arbiter first, as a seek does. */
export function restartVideo(s: StreamView, next: number, admit: boolean): void {
  s.cancelOverlap();
  s.takeStandby(NaN);
  const proc = s.proc;
  s.proc = null;
  s.stopProcess(proc);
  s.videoFragment = null;
  s.vBase = Math.round(next * s.fps) / s.fps;
  s.vAll.length = s.vNext;
  s.frameIndex = 0;
  s.pending = Buffer.alloc(0);
  s.buf.resetTs();
  s.gotOutput = false;
  s.link.resetForRestart();
  s.videoEnded = false;
  s.buf.setConfiguration('');
  s.mixedHistoryFrom = s.vBase;
  if (
    admit &&
    s.waitForGpu(() => {
      s.spawnVideo();
    })
  )
    return;
  s.spawnVideo();
}

/** At the end, an encode from 0 waits for the loop's seek; it is killed if unused after STANDBY_MS. */
export function prepareLoop(s: StreamView): void {
  if (s.standby || s.disposed || s.failed) return;
  const mode = s.pipelineMode;
  const tonemap = s.tonemapKind;
  let sb: StreamProc;
  try {
    sb = s.launch(0);
  } catch (e) {
    s.pipelineMode = mode;
    s.tonemapKind = tonemap;
    s.log(`live transcode: loop standby unavailable (${(e as Error).message})`);
    return;
  }
  s.pipelineMode = mode;
  s.tonemapKind = tonemap;
  s.standby = sb;
  sb.timer = s.hostClock.set(() => {
    if (s.standby === sb) {
      s.standby = null;
      bestEffort(() => sb.kill('SIGKILL'));
    }
  }, STANDBY_MS);
}

/** The standby when it was started for `t` and still runs (adopted), else it is killed; NaN always kills. */
export function takeStandby(s: StreamView, t: number): StreamProc | null {
  const sb = s.standby;
  s.standby = null;
  if (!sb) return null;
  s.hostClock.clear(sb.timer);
  if (sb.t === t && sb.pid && stillRunning(sb)) {
    sb.adopted = true;
    return sb;
  }
  bestEffort(() => sb.kill('SIGKILL'));
  return null;
}

export function kill(s: StreamView): void {
  s.host.started(s);
  s.cancelOverlap();
  const video = s.proc;
  const audio = s.audioProc;
  s.proc = null;
  s.audioProc = null;
  s.stopProcess(video);
  s.stopProcess(audio);
}

// Destroying stdout first drops what a paused pipe still holds; only a running child is killed.
export function stopProcess(proc: FfmpegProc | null | undefined): void {
  if (!proc) return;
  proc.stdout.destroy();
  // Windows refuses to end a process that is just ending by itself (kill EINVAL).
  if (stillRunning(proc)) bestEffort(() => proc.kill('SIGKILL'));
}
