// Fill: a one-shot encode of the frames behind the paused frame, sent in pieces as the page asks for more.
import { SeekHistoryBuffer } from '../../stream-buffer';
import { isGpuEncoder } from '../../transcode_args';
import { limitFrames, sideArgs } from './encode-args';
import type { FfmpegProc, FillJob, StreamView } from './stream-view';
import { messageOf } from '../../activation/errors';

const FILL_PIECE_BYTES = 96 * 1024;

export interface FillRequest {
  readonly id: unknown;
  readonly from: unknown;
  readonly to: unknown;
}

export function fill(s: StreamView, m: FillRequest): void {
  s.stopFill();
  const id = m.id;
  const fps = s.fps;
  const from = Math.max(0, Math.round(Number(m.from) * fps) / fps);
  const frames = Math.round((Number(m.to) - from) * fps);
  const no = (error: string): void => s.post({ type: 'fillBatch', id, video: [], done: true, error });
  if (s.disposed || s.failed || s.hidden || !s.pr.video || !(fps > 0)) {
    no('unavailable');
    return;
  }
  if (!(frames > 0)) {
    no('nothing to fill');
    return;
  }
  // A copy of the source's own GOPs (B-frames, sparse keyframes) is not kept by the page: nothing to gain.
  if (s.pipelineMode === 'direct-stream' || s.useDirectStream()) {
    no('direct stream');
    return;
  }
  const buf = new SeekHistoryBuffer({ fps, hasAudio: false, remote: s.remote });
  buf.reset(from);
  const f: FillJob = {
    id,
    proc: null,
    buf,
    sent: 0,
    ended: false,
    waiting: true,
    failed: '',
    t0: s.hostClock.now(),
    from,
    frames,
    bytes: 0,
    slot: {
      priority: !!(s.priorityTile ?? s.clockTile),
      cancelled: false,
      run: () => runFill(s, f),
    },
  };
  s.filling = f;
  s.host.fills.add(f.slot);
}

/** Its turn: on a GPU session when one is spare, else on the CPU (seven or eight paused tiles hold them all). */
function runFill(s: StreamView, f: FillJob): void {
  const { buf, frames, from, id } = f;
  let preempted = false;
  const gpu = isGpuEncoder(s.encoder);
  const token = gpu
    ? s.gpu.acquireShort('fill', {
        preempt: () => {
          preempted = true;
          s.stopProcess(f.proc);
        },
      })
    : null;
  const onCpu = gpu && !token;
  const giveUp = (why: string): void => {
    s.gpu.release(token);
    if (s.filling === f) s.filling = null;
    s.post({ type: 'fillBatch', id, video: [], done: true, error: why });
    s.host.fills.release();
  };
  if (onCpu && (!s.cpuEncoder || !s.allowSoftwareFallback)) {
    giveUp('busy');
    return;
  }
  let job: FfmpegProc;
  try {
    job = s.spawnJob(limitFrames(sideArgs(s, from, { onCpu }), frames));
  } catch (e) {
    giveUp(messageOf(e));
    return;
  }
  f.proc = job;
  buf.enc = s.host.nextEncode();
  let err = '';
  job.on('error', (e) => {
    err += String(e);
  });
  job.stderr?.on('data', (d) => {
    err = (err + String(d)).slice(-500);
  });
  job.stdout.on('data', (d) => {
    buf.pending = buf.pending.length ? Buffer.concat([buf.pending, d]) : d;
    buf.split(false);
    if (f.waiting && s.filling === f) s.fillMore({ id });
  });
  job.on('close', (code) => {
    s.host.fills.release();
    s.gpu.release(token);
    // A failed run's last bytes may be a frame cut off: only whole frames (each ended by the next one's delimiter).
    buf.split(code === 0);
    f.ended = true;
    // Part way is a failure too: the page holds only what arrived (media/engine/paused-fill.ts onBatch), never the range asked.
    if (code !== 0) f.failed = preempted ? 'busy' : err.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`;
    else if (buf.vAll.length < frames) f.failed = `only ${buf.vAll.length} of ${frames} frames`;
    if (s.filling === f && f.waiting) s.fillMore({ id });
  });
  s.log(
    `remote stream: filling ${from.toFixed(3)}-${(from + frames / s.fps).toFixed(3)} s behind the paused frame (${frames} frames${onCpu ? `, ${s.cpuEncoder}` : ''})`,
  );
}

export function fillMore(s: StreamView, m: { readonly id: unknown }): void {
  const f = s.filling;
  if (!f || f.id !== m.id) return;
  const vAll = f.buf.vAll;
  let end = f.sent;
  let bytes = 0;
  for (let p = vAll[end]; p && (end === f.sent || bytes + p.data.byteLength <= FILL_PIECE_BYTES); p = vAll[end]) {
    bytes += p.data.byteLength;
    end++;
  }
  if (end === f.sent) {
    if (!f.ended) {
      f.waiting = true;
      return;
    }
    s.filling = null;
    if (f.failed) s.log(`remote stream: fill failed (${f.failed})`);
    s.post({ type: 'fillBatch', id: f.id, video: [], done: true, ...(f.failed ? { error: f.failed } : {}) });
    return;
  }
  if (
    s.pipe &&
    !s.pipe.admit(
      f,
      () => ({ rank: 'extra', aheadS: 1 }),
      () => s.fillMore(m),
    )
  )
    return;
  f.waiting = false;
  const video = vAll.slice(f.sent, end);
  f.sent = end;
  f.bytes += bytes;
  const done = f.ended && end === vAll.length;
  if (done) {
    s.filling = null;
    s.log(
      `remote stream: filled ${f.sent} frames behind the paused frame, ${(f.bytes / 1024).toFixed(0)} KiB in ${s.hostClock.now() - f.t0} ms` +
        `${f.failed ? ` (failed part way: ${f.failed})` : ''}`,
    );
  }
  s.post({ type: 'fillBatch', id: f.id, video, done, ...(done && f.failed ? { error: f.failed } : {}) });
}

export function stopFill(s: StreamView): void {
  const f = s.filling;
  if (!f) return;
  s.filling = null;
  s.pipe?.leave(f);
  f.slot.cancelled = true;
  s.host.fills.drop(f.slot);
  if (!f.ended) s.stopProcess(f.proc);
}
