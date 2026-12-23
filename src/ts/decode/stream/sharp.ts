// Sharp: one paused frame at the tile's own size, on a short GPU session or, with all held, on the CPU.
import { defaultCodecLevel, isGpuEncoder } from '../../transcode_args';
import { limitFrames, sideArgs } from './encode-args';
import type { FfmpegProc, SharpJob, StreamView } from './stream-view';
import { messageOf } from '../../activation/errors';

const SHARP_PIECE_BYTES = 96 * 1024;

export interface SharpRequest {
  readonly id: unknown;
  readonly t: unknown;
}

export function sharp(s: StreamView, m: SharpRequest): void {
  s.stopSharp();
  const id = m.id;
  const fps = s.fps;
  const no = (error: string): void => s.post({ type: 'sharpFrame', id, done: true, error });
  if (s.disposed || s.failed || s.hidden || !s.pr || !s.pr.video || !(fps > 0)) {
    no('unavailable');
    return;
  }
  if (s.playing) {
    no('playing');
    return;
  }
  if (s.pipelineMode === 'direct-stream' || s.useDirectStream()) {
    no('direct stream');
    return;
  }
  const size = s.inspectSize();
  const job: SharpJob = {
    id,
    t: Math.max(0, Math.floor(Number(m.t) * fps + 1e-6)) / fps,
    proc: null,
    chunks: [],
    data: null,
    sent: 0,
    waiting: true,
    ended: false,
    failed: '',
    t0: s.hostClock.now(),
    w: size.w,
    h: size.h,
    level: defaultCodecLevel(size.w, size.h, fps),
    slot: {
      priority: !!(s.priorityTile ?? s.clockTile),
      cancelled: false,
      run: () => runSharp(s, job),
    },
  };
  s.sharping = job;
  s.host.sharps.add(job.slot);
}

/** Its turn: on a GPU session when one is spare, else on the CPU (one picture takes well under a second there). */
function runSharp(s: StreamView, job: SharpJob): void {
  const { id, t, w, h } = job;
  let preempted = false;
  const gpu = isGpuEncoder(s.encoder);
  const token = gpu
    ? s.gpu.acquireShort('sharp', {
        preempt: () => {
          preempted = true;
          s.stopProcess(job.proc);
        },
      })
    : null;
  const onCpu = gpu && !token;
  const giveUp = (error: string): void => {
    s.gpu.release(token);
    if (s.sharping === job) s.sharping = null;
    s.post({ type: 'sharpFrame', id, done: true, error });
    s.host.sharps.release();
  };
  if (onCpu && (!s.cpuEncoder || !s.allowSoftwareFallback)) {
    giveUp('busy');
    return;
  }
  if (onCpu) s.log(`remote stream: sharp frame with ${s.cpuEncoder}: every GPU encoder session is in use`);
  let child: FfmpegProc;
  try {
    child = s.spawnJob(limitFrames(sideArgs(s, t, { sharp: true, size: { w, h }, onCpu }), 1));
  } catch (e) {
    giveUp(messageOf(e));
    return;
  }
  job.proc = child;
  let err = '';
  child.on('error', (e) => {
    err += String(e);
  });
  child.stderr?.on('data', (d) => {
    err = (err + String(d)).slice(-500);
  });
  child.stdout.on('data', (d) => {
    job.chunks.push(d);
  });
  child.on('close', (code) => {
    s.gpu.release(token);
    s.host.sharps.release();
    job.ended = true;
    const data = Buffer.concat(job.chunks);
    job.data = data;
    job.chunks = [];
    if (code !== 0 || !data.length)
      job.failed = preempted ? 'busy' : err.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`;
    if (s.sharping !== job) return;
    if (!job.failed)
      s.log(
        `remote stream: sharp frame at ${t.toFixed(3)} s, ${(data.length / 1024).toFixed(0)} KiB in ${s.hostClock.now() - job.t0} ms`,
      );
    if (job.waiting) s.sharpMore({ id });
  });
}

export function sharpMore(s: StreamView, m: { readonly id: unknown }): void {
  const job = s.sharping;
  if (!job || job.id !== m.id) return;
  if (!job.ended) {
    job.waiting = true;
    return;
  }
  const ready = !job.failed && !!job.data;
  if (
    ready &&
    s.pipe &&
    !s.pipe.admit(
      job,
      () => ({ rank: 'extra', aheadS: 0 }),
      () => s.sharpMore(m),
    )
  )
    return;
  job.waiting = false;
  if (job.failed || !job.data) {
    s.sharping = null;
    s.log(`remote stream: sharp frame failed (${job.failed})`);
    s.post({ type: 'sharpFrame', id: job.id, done: true, error: job.failed });
    return;
  }
  const all = job.data;
  const total = all.length;
  // Its own ArrayBuffer: a view on a larger one crosses to the webview as the whole buffer.
  const end = Math.min(total, job.sent + SHARP_PIECE_BYTES);
  const data = new Uint8Array(all.buffer.slice(all.byteOffset + job.sent, all.byteOffset + end));
  job.sent = end;
  const done = job.sent >= total;
  if (done) s.sharping = null;
  s.post({
    type: 'sharpFrame',
    id: job.id,
    t: job.t,
    w: job.w,
    h: job.h,
    level: job.level,
    data,
    offset: job.sent - data.length,
    total,
    done,
  });
}

export function stopSharp(s: StreamView): void {
  const job = s.sharping;
  if (!job) return;
  s.sharping = null;
  s.pipe?.leave(job);
  job.slot.cancelled = true;
  s.host.sharps.drop(job.slot);
  if (!job.ended && job.proc) s.stopProcess(job.proc);
}
