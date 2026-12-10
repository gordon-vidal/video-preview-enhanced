// Sharp: one paused frame at the tile's own size, on a short GPU session or, with all held, a host-wide CPU slot.
import { defaultCodecLevel, isGpuEncoder } from '../../transcode_args';
import { limitFrames } from './encode-args';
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
  const t = Math.max(0, Math.floor(Number(m.t) * fps + 1e-6)) / fps;
  const gpu = isGpuEncoder(s.encoder);
  let proc: FfmpegProc | null = null;
  let preempted = false;
  const token = gpu
    ? s.gpu.acquireShort('sharp', {
        preempt: () => {
          preempted = true;
          s.stopProcess(proc);
        },
      })
    : null;
  // Every session held (7-8 paused Compare tiles): one picture encodes on the CPU in well under a second.
  const onCpu = gpu && !token && !!s.cpuEncoder && s.allowSoftwareFallback;
  if (gpu && !token && !onCpu) {
    no('busy');
    return;
  }
  if (onCpu) s.log(`remote stream: sharp frame with ${s.cpuEncoder}: every GPU encoder session is in use`);
  // args() records the pipeline on this stream: the sharp frame must not change what the live stream reports.
  const keep = {
    mode: s.pipelineMode,
    tonemap: s.tonemapKind,
    gpuDecode: s.gpuDecode,
    encoder: s.encoder,
    decodeMethod: s.decodeMethod,
    device: s.device,
  };
  const size = s.inspectSize();
  let argv: string[];
  try {
    if (onCpu) {
      s.encoder = String(s.cpuEncoder);
      s.decodeMethod = 'none';
      s.device = undefined;
    }
    argv = s.args(t, false, { sharp: true, size });
  } catch (e) {
    s.gpu.release(token);
    no(messageOf(e));
    return;
  } finally {
    s.pipelineMode = keep.mode;
    s.tonemapKind = keep.tonemap;
    s.gpuDecode = keep.gpuDecode;
    s.encoder = keep.encoder;
    s.decodeMethod = keep.decodeMethod;
    s.device = keep.device;
  }
  limitFrames(argv, 1);
  const job: SharpJob = {
    id,
    t,
    proc: null,
    chunks: [],
    data: null,
    sent: 0,
    waiting: true,
    ended: false,
    failed: '',
    t0: s.hostClock.now(),
    token,
    w: size.w,
    h: size.h,
    level: defaultCodecLevel(size.w, size.h, fps),
    cpuSlot: null,
    cpuJob: null,
    releaseCpu: null,
  };
  s.sharping = job;
  const releaseCpu = (): void => {
    if (job.cpuSlot !== 'running') return;
    job.cpuSlot = null;
    s.host.releaseCpuSharp();
  };
  job.releaseCpu = releaseCpu;
  const startProc = (): void => {
    if (s.sharping !== job || s.disposed) {
      releaseCpu();
      return;
    }
    let child: FfmpegProc;
    try {
      child = s.spawnJob(argv);
    } catch (e) {
      s.gpu.release(token);
      releaseCpu();
      if (s.sharping === job) s.sharping = null;
      no(messageOf(e));
      return;
    }
    proc = child;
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
      releaseCpu();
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
  };
  if (onCpu) {
    job.cpuSlot = 'queued';
    job.cpuJob = {
      priority: !!(s.priorityTile ?? s.clockTile),
      cancelled: false,
      run: () => {
        job.cpuSlot = 'running';
        job.cpuJob = null;
        startProc();
      },
    };
    s.host.queueCpuSharp(job.cpuJob);
  } else {
    startProc();
  }
}

export function sharpMore(s: StreamView, m: { readonly id: unknown }): void {
  const job = s.sharping;
  if (!job || job.id !== m.id) return;
  if (!job.ended) {
    job.waiting = true;
    return;
  }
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
  if (job.cpuJob) {
    job.cpuJob.cancelled = true;
    s.host.dropCpuSharp(job.cpuJob);
    job.cpuJob = null;
    job.cpuSlot = null;
  }
  if (job.releaseCpu) job.releaseCpu();
  if (!job.ended && job.proc) s.stopProcess(job.proc);
}
