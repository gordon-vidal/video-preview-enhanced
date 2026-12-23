// The live video encode: started (standby, kept-running decoder or a fresh ffmpeg), read into packets, and its exit.
import type { Readable } from 'node:stream';
import type { MediaProcess, MediaProcessHost } from '../../platform/process/media-process-host';
import { CPU_ENCODERS, isGpuEncoder } from '../../transcode_args';
import { spliceKeyframe } from './encode-args';
import type { ArgsOptions, FfmpegProc, Overlap, StreamProc, StreamView, WarmChild } from './stream-view';
import { MAX_QUEUED_SECONDS } from './transitions';

const FAST_FIRST_SHARE = 0.25;
const FAST_FIRST_SKIP_MS = 100;
// A full keyframe's size before one was measured, in bytes per pixel (1080p: ~200 KB).
const KEY_BYTES_PER_PIXEL = 0.1;
export { FAST_FIRST_SHARE, FAST_FIRST_SKIP_MS };

type Piped = MediaProcess & { readonly stdout: Readable; readonly stderr: Readable };
const hasPipes = (p: MediaProcess): p is Piped => !!p.stdout && !!p.stderr;

function piped(child: MediaProcess): Piped {
  if (!hasPipes(child)) {
    // Node emits 'error' on the next tick for a pipeless child (EMFILE/ENFILE); absorb it before throwing.
    child.on('error', () => {});
    throw new Error('ffmpeg could not open its output pipes');
  }
  return child;
}

/** An encoder or a one-shot job: stdin closed, stdout and stderr piped, below-normal priority. */
export function spawnFfmpeg(host: MediaProcessHost, ffmpeg: string, argv: string[]): MediaProcess {
  return host.spawn({ command: ffmpeg, args: argv, stdio: ['ignore', 'pipe', 'pipe'], lowerPriority: true });
}

export function spawnJob(host: MediaProcessHost, ffmpeg: string, argv: string[]): FfmpegProc {
  return piped(spawnFfmpeg(host, ffmpeg, argv));
}

/** The kept-running decoder and its remuxes: stdin piped too. */
export function spawnWarm(host: MediaProcessHost, cmd: string, argv: string[]): WarmChild {
  const child = host.spawn({ command: cmd, args: argv, stdio: ['pipe', 'pipe', 'pipe'], lowerPriority: true });
  return piped(child);
}

/** A video (or sound) encode of this stream, with its GPU session tracked and its stderr tail kept. */
export function launch(s: StreamView, t: number, audio = false, opts?: ArgsOptions): StreamProc {
  if (!audio) s.holdGpu();
  const argv = s.args(t, audio, opts);
  const proc: StreamProc = s.spawnEncoder(argv);
  proc.t = t;
  proc.directStream = !audio && s.pipelineMode === 'direct-stream';
  if (!audio && s.gpuToken && isGpuEncoder(s.encoder) && !proc.directStream) {
    s.trackGpu(proc, s.gpuToken);
    proc.admission = s.gpuAdmission;
  }
  proc.err = { text: '' };
  proc.on('error', (e) => {
    proc.err.text += String(e);
  });
  if (!proc.stdout || !proc.stderr) throw new Error('ffmpeg could not open its output pipes');
  proc.stderr.on('data', (d) => {
    proc.err.text = (proc.err.text + String(d)).slice(-2000);
  });
  return proc;
}

/** The encoder child as the stream annotates it (its stderr tail starts empty). */
export function spawnEncoder(host: MediaProcessHost, ffmpeg: string, argv: string[]): StreamProc {
  return Object.assign(piped(spawnFfmpeg(host, ffmpeg, argv)), { err: { text: '' } });
}

export function spawnVideo(s: StreamView): boolean {
  if (s.failed || s.disposed) return false;
  const t = s.vBase;
  s.regainGpu();
  // The quick picture is of the seek target: not for a step back's earlier start, a restart or a region going on.
  const atSeekTarget = s.seekStart && t === s.seekT;
  s.seekStart = false;
  let proc: StreamProc | null;
  let firstKeyBits = 0;
  let slowStart = false;
  try {
    proc = s.takeStandby(t);
    if (!proc) {
      firstKeyBits = s.fastFirstBits();
      slowStart = firstKeyBits > 0;
      if (s.quickHook === true) firstKeyBits = 0; // tests: the quick picture instead
      // Only x264 honours a small first keyframe and it needs a fresh encoder, so it wins over the kept-running one.
      proc = firstKeyBits && s.encoder === 'libx264' ? null : s.warmSegment(t);
      if (proc) firstKeyBits = 0;
      else {
        proc = s.launch(t, false, firstKeyBits ? { firstKeyBits } : undefined);
        if (s.encoder !== 'libx264') firstKeyBits = 0; // only x264 honours it (transcode_args.ts encoderArgs)
        proc.firstKeyBits = firstKeyBits;
      }
    }
  } catch (e) {
    s.fail((e as Error).message);
    return false;
  }
  s.proc = proc;
  if (!s.gotOutput) s.host.starts(s);
  s.spawns++;
  s.lastSpawnAt = s.hostClock.now();
  s.watchVideo(proc);
  if (atSeekTarget && slowStart && !proc.firstKeyBits && s.quickHook !== false && s.pipelineMode !== 'direct-stream')
    s.startQuick(t);
  const cap = s.activeCapKbps();
  const v = s.pr.video;
  s.log(
    `remote stream from ${t.toFixed(3)} s: ${v?.codec} ${v?.pixFmt} ${v?.width}x${v?.height} -> H.264 ${s.w}x${s.h} (${s.videoEncoder}, ${s.pipelineMode}${s.gpuDecode ? ', GPU decode' : ''}${s.hdr && s.tonemapKind ? `, ${s.tonemapKind} tone-mapping` : ''}${cap ? `, ${cap} kb/s cap` : ''}${firstKeyBits ? `, first keyframe ~${Math.round(firstKeyBits / 8192)} KiB for a fast first picture` : ''}${proc.warm ? ', kept-running decoder' : ''})`,
  );
  return true;
}

/** A smaller first keyframe when paused on a slow link: its share of a full one, in bits (0: a normal start). */
export function fastFirstBits(s: StreamView): number {
  // A Compare tile's keyframe is small already, and N more encodes would hold back the ones the group waits for.
  if (s.playing || !s.remote || s.group || s.fastFirstHook === false || !s.w || !s.h) return 0;
  const { key, ms } = s.fullKeyOnLink();
  if (ms <= FAST_FIRST_SKIP_MS && s.fastFirstHook !== true) return 0;
  return Math.round(key * 8 * FAST_FIRST_SHARE);
}

export function fullKeyOnLink(s: StreamView): { key: number; ms: number } {
  const key =
    s.keyBytes > 0 && s.keyBytesFor === `${s.w}x${s.h}` ? s.keyBytes : Math.round(s.w * s.h * KEY_BYTES_PER_PIXEL);
  const kbps = s.pipe?.kbps() ?? Math.min(s.link.fastKbps || 0, s.link.slowKbps || s.link.fastKbps || 0);
  return { key, ms: kbps > 0 ? (key * 8) / kbps : Infinity }; // bits / (kb/s) = ms
}

/** A failed child's paused stdout is destroyed at 'exit', or 'close' would wait for a reader that never comes. */
export function onExit(proc: FfmpegProc, finish: (code: number | null, signal: string | null) => void): void {
  proc.on('exit', (code, signal) => {
    if ((code !== 0 || signal) && proc.stdout.isPaused()) proc.stdout.destroy();
  });
  proc.on('close', finish);
}

export function exitReason(proc: StreamProc, code: number | null, signal: string | null): string {
  const why = proc.err.text.trim().split(/\r?\n/).slice(-2).join(' | ');
  return [signal ? `signal ${signal}` : `exit ${code}`, why].filter(Boolean).join(': ');
}

/** Reads a video encode (the live one or an overlap's replacement) into packets; late events of a replaced one are dropped. */
export function watchVideo(s: StreamView, proc: StreamProc, overlap: Overlap | null = null): void {
  const t0 = s.hostClock.now();
  const enc = s.host.nextEncode();
  const first = s.vAll.length;
  let checkedStart = false;
  const checkDirectStart = (): boolean => {
    const head = s.vAll[first];
    if (checkedStart || !head) return true;
    checkedStart = true;
    if (spliceKeyframe(head)) return true;
    // An open-GOP recovery point cannot start the webview decoder. Keep the original seek target.
    s.log('live transcode: direct stream did not start with SPS/PPS and IDR; falling back to re-encoding');
    s.directStreamFailed = true;
    s.restartVideo(s.vBase);
    return false;
  };
  proc.stdout.on('data', (d) => {
    if (overlap && overlap === s.overlap) {
      const { buf } = overlap;
      buf.enc = enc;
      buf.pending = buf.pending.length ? Buffer.concat([buf.pending, d]) : d;
      buf.split(false);
      const head = buf.vAll[0];
      if (head) {
        if (!spliceKeyframe(head)) {
          s.overlapFallback('replacement did not start with SPS/PPS and IDR');
          return;
        }
        proc.stdout.pause();
        s.spliceVideo();
      }
      return;
    }
    if (proc !== s.proc) return;
    s.tonemapOk = s.tonemapKind;
    if (proc.warm) s.warmStalls = 0;
    if (!s.gotOutput) firstOutput(s, proc, t0);
    s.gotOutput = true;
    s.pending = s.pending.length ? Buffer.concat([s.pending, d]) : d;
    s.buf.enc = enc;
    if (proc.directStream) {
      s.buf.splitMpegTs(false);
      if (!checkDirectStart()) return;
    } else s.buf.split(!!proc.warm); // the kept-running decoder hands over whole access units
    const head = s.vAll[first];
    if (proc.firstKeyBits && !proc.markedSmall && head) {
      proc.markedSmall = true;
      Object.assign(head, { small: true });
    }
    if (s.spliceVideo()) return;
    if (s.vAll.length - s.vNext > MAX_QUEUED_SECONDS * s.fps) proc.stdout.pause();
    s.answer();
  });
  s.onExit(proc, (code, signal) => {
    if (overlap && overlap === s.overlap) {
      s.overlapFallback(s.exitReason(proc, code, signal));
      return;
    }
    if (proc !== s.proc) return;
    s.proc = null;
    s.host.started(s);
    if (code !== 0 || signal) {
      videoFailed(s, proc, s.exitReason(proc, code, signal), !!signal);
      return;
    }
    s.buf.enc = enc;
    if (proc.directStream) {
      s.buf.splitMpegTs(true);
      if (!checkDirectStart()) return;
    } else s.buf.split(true);
    if (s.spliceVideo()) return;
    const overlapping = s.overlap;
    if (overlapping && s.vAll.some((p, i) => i >= s.vNext && p.t >= overlapping.spliceT - 0.5 / s.fps)) {
      s.answer();
      return;
    }
    s.cancelOverlap();
    s.videoEnded = true;
    if (s.audioEnded) s.prepareLoop();
    s.answer();
  });
}

function firstOutput(s: StreamView, proc: StreamProc, t0: number): void {
  const now = s.hostClock.now();
  s.host.started(s);
  s.log(
    `live transcode: first bytes ${now - t0} ms after start${proc.adopted ? ' (prepared at the end)' : ''}${proc.warm ? ' (kept-running decoder)' : ''}`,
  );
  if (proc.gpuToken) proc.gpuToken.spawned();
  const adm = s.gpuAdmission;
  if (adm && proc.admission === adm) {
    s.log(
      `live transcode seek timeline: role=${s.clockTile ? 'clock' : s.priorityTile ? 'spotlight' : 'tile'} priority=${s.gpuPriority} admission=${adm.outcome} ` +
        `wait=${adm.waitMs}ms preempted=${adm.preempted} encoder=${s.videoEncoder} first-keyframe=${now - t0}ms`,
    );
  }
  s.link.noteFirstOutput(now);
  // A start that waited for the GPU may have been resized since the page heard the size.
  if (s.spawns > 1 || s.postedSize !== `${s.w}x${s.h}`) s.post({ type: 'transcodeInfo', transcode: s.transcodeInfo() });
}

/** A failed live video encode: the next tone-mapper, re-encoding, CPU decode, the CPU encoder, or the stream fails. */
function videoFailed(s: StreamView, proc: StreamProc, why: string, signalled: boolean): void {
  if (proc.warm) {
    // Slow, not broken (a busy machine): no tone-mapper or the decoder is blamed for it for good.
    if (proc.stalled) {
      s.warmStalled(why);
      return;
    }
    // An unproven hardware tone-mapper is the likelier cause: drop it but keep the warm process.
    if (s.tonemapUnproven()) {
      s.log(
        `live transcode: ${s.tonemapKind} HDR tone-mapping failed in the kept-running decoder (${why}); trying the next tone-mapping path`,
      );
      s.badTonemap.add(String(s.tonemapKind));
      s.disposeWarm('tone-mapping failed');
      s.restartVideo(s.nextVideoTime(), true);
      return;
    }
    s.warmFailed(why);
    return;
  }
  // Only a tone-mapper that has not given a frame here is blamed (a later failure is not its fault).
  if (s.tonemapUnproven()) {
    s.log(`live transcode: ${s.tonemapKind} HDR tone-mapping failed (${why}); trying the next tone-mapping path`);
    s.badTonemap.add(String(s.tonemapKind));
    s.restartVideo();
    return;
  }
  // External signals (e.g. SIGKILL) report failure instead of silently respawning.
  if (proc.directStream) {
    if (!s.directStreamFailed && !signalled) {
      s.log(`live transcode: direct stream failed (${why}); falling back to re-encoding (${s.encoder})`);
      s.directStreamFailed = true;
      s.restartVideo();
      return;
    }
    s.fail(why);
    return;
  }
  if ((s.pipelineMode === 'gpu-full' || s.gpuDecode) && s.decodeMethod !== 'none') {
    s.log(`live transcode: GPU decode pipeline failed (${why}); retrying with CPU decode -> ${s.videoEncoder}`);
    s.decodeMethod = 'none';
    s.restartVideo();
    return;
  }
  if (!CPU_ENCODERS.includes(s.videoEncoder) && s.allowSoftwareFallback && s.cpuEncoder) s.encoderFallback(why);
  else s.fail(why);
}
