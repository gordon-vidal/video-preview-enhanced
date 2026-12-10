// Quick picture: a quarter-size frame of a paused seek's target, sent first when the full keyframe is slow on the link.
import { isGpuEncoder } from '../../transcode_args';
import { limitFrames } from './encode-args';
import { quickSize } from './output-size';
import type { FfmpegProc, QuickJob, StreamView } from './stream-view';

// Measured: the quick encode alone takes ~320 ms with NVENC, ffmpeg start included.
const QUICK_HOLD_SHARE = 0.75;
const QUICK_HOLD_MIN_MS = 100;
const QUICK_HOLD_MAX_MS = 1000;

export function startQuick(s: StreamView, t: number): void {
  s.stopQuick();
  if (!s.remote || !s.w || !s.h) return;
  const gpu = isGpuEncoder(s.encoder);
  let proc: FfmpegProc | null = null;
  const token = gpu ? s.gpu.acquireShort('quick', { preempt: () => s.stopProcess(proc) }) : null;
  if (gpu && !token) {
    s.log('remote stream: no quick picture: every GPU encoder session is in use');
    return;
  }
  // args() records the pipeline on this stream: the quick picture must not change what the live stream reports.
  const keep = { mode: s.pipelineMode, tonemap: s.tonemapKind, gpuDecode: s.gpuDecode };
  let argv: string[];
  try {
    argv = s.args(t, false, { quick: true });
  } catch {
    s.gpu.release(token);
    return;
  } finally {
    s.pipelineMode = keep.mode;
    s.tonemapKind = keep.tonemap;
    s.gpuDecode = keep.gpuDecode;
  }
  limitFrames(argv, 1);
  let child: FfmpegProc;
  try {
    child = s.spawnJob(argv);
  } catch {
    s.gpu.release(token);
    return;
  }
  proc = child;
  const { ms } = s.fullKeyOnLink();
  const forced = s.quickHook === true || s.fastFirstHook === true; // tests: whatever the estimate says
  const holdMs = forced
    ? QUICK_HOLD_MAX_MS
    : Math.max(QUICK_HOLD_MIN_MS, Math.min(QUICK_HOLD_MAX_MS, ms * QUICK_HOLD_SHARE));
  const q: QuickJob = {
    gen: s.gen,
    t,
    proc: child,
    chunks: [],
    t0: s.hostClock.now(),
    ended: false,
    timer: null,
    holdMs,
  };
  s.quick = q;
  let err = '';
  child.on('error', (e) => {
    err += String(e);
  });
  child.stderr?.on('data', (d) => {
    err = (err + String(d)).slice(-500);
  });
  child.stdout.on('data', (d) => {
    q.chunks.push(d);
  });
  child.on('close', (code) => {
    s.gpu.release(token);
    q.ended = true;
    if (s.quick !== q) return;
    s.stopQuick();
    const data = Buffer.concat(q.chunks);
    q.chunks = [];
    if (code !== 0 || !data.length) {
      s.log(`remote stream: no quick picture (${err.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`})`);
    } else {
      s.log(
        `remote stream: quick picture at ${t.toFixed(3)} s, ${quickSize(s.w)}x${quickSize(s.h)}, ` +
          `${(data.length / 1024).toFixed(0)} KiB in ${s.hostClock.now() - q.t0} ms`,
      );
      // Its own ArrayBuffer: a view on a larger one crosses to the webview as the whole buffer.
      s.post({
        type: 'quickFrame',
        gen: q.gen,
        t,
        w: s.w,
        h: s.h,
        data: new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length)),
      });
    }
    s.answer();
  });
}

export function stopQuick(s: StreamView): void {
  const q = s.quick;
  if (!q) return;
  s.quick = null;
  if (q.timer) s.hostClock.clear(q.timer);
  if (!q.ended) s.stopProcess(q.proc);
}
