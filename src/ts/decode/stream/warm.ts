// The kept-running decoder: a paused seek's encode served by an ffmpeg that stays up, with its own GPU session.
import { stillRunning } from '../../platform/process/media-process-host';
import { isGpuEncoder } from '../../transcode_args';
import { WARM_ENCODERS, WarmDecoder, warmSourceRefusal } from '../../warm-decoder';
import type { GpuToken, HoldOptions } from '../../gpu-session-arbiter';
import type { StreamProc, StreamView } from './stream-view';
import { messageOf } from '../../activation/errors';

const WARM_RETRY_MS = 30000;
const WARM_RETRY_MAX_MS = 5 * 60000;

/** Why this start may not use the kept-running decoder ('' when it may). */
export function warmRefusal(s: StreamView): string {
  if (!s.warmWanted) return 'not the clock';
  if (s.warmOff) return s.warmOff;
  // Twice the processes at once would hold back the start of a whole Compare.
  if (s.group && !s.spawns) return 'the first start';
  if (s.hostClock.now() < s.warmRetryAt) return 'stalled a moment ago';
  if (s.disposed || s.failed || s.hidden) return 'stopped';
  if (!s.tools || !s.tools.ffmpeg || s.tools.legacy) return 'this ffmpeg';
  if (!WARM_ENCODERS.includes(s.encoder)) return `encoder ${s.encoder}`;
  if (s.pipelineMode === 'direct-stream' || s.useDirectStream()) return 'direct stream';
  return warmSourceRefusal(s.pr);
}

/** The kept-running decoder serves this start on a session of its own, or on the stream's. */
export function warmHasSession(s: StreamView): boolean {
  return !!(s.warm && s.warm.usable) || !isGpuEncoder(s.encoder) || !!s.gpuToken || s.gpu.canAcquire('warm');
}

export function warmSegment(s: StreamView, t: number): StreamProc | null {
  const why = s.warmRefusal();
  if (why) {
    s.disposeWarm();
    return null;
  }
  // A Compare tile keeps its session in one process: a fresh one per seek would have to win it back from this one.
  if (s.playing && !s.group) return null;
  // args() records the pipeline it builds: the warm process is this stream's video encoder from here on.
  const argv = s.args(0, false, { warm: true });
  const key = argv.join('\u0001');
  let heir: GpuToken | null = null;
  if (s.warm && (s.warm.key !== key || !s.warm.usable)) {
    if (s.group && s.warmToken) heir = s.warmToken;
    else s.disposeWarm();
  }
  // The stream's own session stays until the warm one serves: with all held, it is what keeps this start on the GPU.
  for (let tries = 0; tries < 2; tries++) {
    if ((heir || !s.warm) && !s.startWarm(argv, key, heir)) return null;
    heir = null;
    const seg = s.warm?.segment(t) ?? null;
    if (seg) {
      s.releaseGpu();
      return seg;
    }
    s.disposeWarm('its clock is used up');
  }
  return null;
}

/** The session this tile already holds, if it may go on in the kept-running decoder. */
function ownSession(s: StreamView): GpuToken | null {
  const token = s.gpuToken;
  if (!s.group || !token || token.released) return null;
  s.gpuToken = null;
  s.gpuProcs.delete(token);
  return token;
}

/** `heir`: the session of the kept-running decoder this one replaces. */
export function startWarm(s: StreamView, argv: string[], key: string, heir: GpuToken | null = null): boolean {
  const gpu = isGpuEncoder(s.encoder);
  let w: WarmDecoder | null = null;
  // Its session goes back when the decoder has ended and every process it started has exited.
  let alive = 0;
  let ended = false;
  const hold: HoldOptions = {
    preempt: () => {
      if (s.warm === w) s.disposeWarm('its GPU encoder session goes to a higher-priority stream');
      else if (w) w.dispose('preempted');
    },
    canPreempt: () => !(s.warm === w && s.proc && s.proc.warm && stillRunning(s.proc)),
  };
  const own = gpu && !heir ? ownSession(s) : heir;
  const token = own ? s.gpu.handOver(own, 'warm', hold) : gpu ? s.gpu.acquire('warm', hold) : null;
  if (heir) s.disposeWarm('its settings changed');
  const done = (): void => {
    if (ended && !alive) s.gpu.release(token);
  };
  if (gpu && !token) {
    s.log(
      `live transcode: no GPU encoder session free for a kept-running decoder (${JSON.stringify(s.gpu.counts())}); ffmpeg starts per seek`,
    );
    return false;
  }
  const v = s.pr.video;
  try {
    if (!v) throw new Error('no video stream');
    w = new WarmDecoder({
      ffmpeg: s.tools.ffmpeg,
      argv,
      key,
      file: s.file,
      streamIndex: v.index,
      fps: s.fps,
      fileStart: v.fileStart as number,
      duration: s.pr.duration as number,
      codec: v.codec,
      stallMs: s.warmStallMs,
      spawn: (cmd, a) => {
        const p = s.spawnWarm(cmd, a);
        alive++;
        p.once('close', () => {
          alive--;
          done();
        });
        return p;
      },
      release: () => {
        ended = true;
        if (token && alive) token.ending();
        done();
      },
      onEnd: (why) => {
        if (s.warm === w) s.warm = null;
        s.log(`live transcode: kept-running decoder ended (${why})`);
      },
    });
  } catch (e) {
    ended = true;
    done();
    s.log(`live transcode: kept-running decoder unavailable (${messageOf(e)})`);
    return false;
  }
  if (w.dead) return false;
  s.warm = w;
  s.warmToken = token;
  s.log(
    `live transcode: kept-running decoder started (${s.videoEncoder}, ${s.pipelineMode}${s.gpuDecode ? ', GPU decode' : ''}); it ends after 60 s unused`,
  );
  return true;
}

export function disposeWarm(s: StreamView, why = 'stopped'): void {
  const w = s.warm;
  s.warm = null;
  s.warmToken = null;
  if (w) w.dispose(why);
}

export function setWarmWanted(s: StreamView, on: boolean): void {
  if (s.group || on === s.warmWanted) return;
  s.warmWanted = on;
  if (!on && s.warm && !(s.proc && s.proc.warm)) s.disposeWarm('not the clock tile');
}

export function warmFailed(s: StreamView, why: string): void {
  s.log(`live transcode: kept-running decoder failed (${why}); ffmpeg starts per seek for this video`);
  s.warmOff = 'failed';
  s.disposeWarm('failed');
  s.restartVideo(s.nextVideoTime(), true);
}

/** Slow, not broken: per-seek starts for a while (doubling up to five minutes), then the kept-running decoder again. */
export function warmStalled(s: StreamView, why: string): void {
  s.warmStalls++;
  const ms = Math.min(WARM_RETRY_MAX_MS, WARM_RETRY_MS * 2 ** (s.warmStalls - 1));
  s.warmRetryAt = s.hostClock.now() + ms;
  s.log(
    `live transcode: kept-running decoder stalled (${why}); ffmpeg starts per seek, the kept-running decoder again in ${Math.round(ms / 1000)} s`,
  );
  s.disposeWarm('stalled');
  s.restartVideo(s.nextVideoTime(), true);
}

/** A hardware tone-mapper that has not given a frame on this stream yet (the likelier culprit of a failure). */
export function tonemapUnproven(s: StreamView): boolean {
  const k = s.tonemapKind;
  return !!(s.hdr && k && k !== 'cpu' && !s.badTonemap.has(k) && s.tonemapOk !== k);
}
