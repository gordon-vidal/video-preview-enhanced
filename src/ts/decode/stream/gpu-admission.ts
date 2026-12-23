// The stream's GPU encoder session: held while it encodes, given back when the last process that used it has closed.
import type { Admission, GpuToken } from '../../gpu-session-arbiter';
import { decodeWithoutSession, isGpuEncoder } from '../../transcode_args';
import type { StreamProc, StreamView } from './stream-view';

/** Takes a session for the video encode, or encodes on the CPU until one is free. */
export function holdGpu(s: StreamView): void {
  if (s.gpuToken || !isGpuEncoder(s.encoder) || s.pipelineMode === 'direct-stream' || s.useDirectStream()) return;
  s.gpuToken = s.gpu.acquire(s.gpuPriority);
  if (s.gpuToken || !s.cpuEncoder || !s.allowSoftwareFallback) return; // no CPU encoder: try the GPU anyway
  const enc = s.encoder;
  const name = String(s.file || '')
    .split(/[\\/]/)
    .pop();
  s.log(
    `live transcode: all ${s.gpu.limit} GPU encoder sessions on this host are in use (${JSON.stringify(s.gpu.counts())}); ` +
      `encoding with ${s.cpuEncoder} instead of ${enc} until one is free (videoPreviewEnhanced.gpuEncoderSessions)`,
  );
  s.gpuFallback = { encoder: enc, decodeMethod: s.decodeMethod, device: s.device };
  s.encoder = s.cpuEncoder;
  s.decodeMethod = decodeWithoutSession(enc, s.decodeMethod);
  s.device = undefined;
  s.pipelineMode = s.defaultPipelineMode();
  if (s.gpu.firstNotice()) {
    s.post({
      type: 'remoteNotice',
      kind: 'gpuSessions',
      text:
        `${name} is transcoded on the processor for now: all ` +
        `${s.gpu.limit} GPU encoder sessions here are in use. It may play less smoothly until one is free. Settings: GPU Encoder Sessions.`,
    });
  }
}

/** Back to the GPU encoder a busy host moved this stream off, once a session is free. */
export function regainGpu(s: StreamView): void {
  const f = s.gpuFallback;
  if (!f || (!s.gpuToken && s.gpu.used >= s.gpu.limit)) return;
  s.gpuFallback = null;
  s.encoder = f.encoder;
  s.decodeMethod = f.decodeMethod;
  s.device = f.device;
  s.pipelineMode = s.defaultPipelineMode();
  s.log(`live transcode: a GPU encoder session is free again; encoding with ${f.encoder}`);
}

export function releaseGpu(s: StreamView): void {
  const token = s.gpuToken;
  s.gpuToken = null;
  if (token && !s.gpuProcs.has(token)) s.gpu.release(token); // else when its last process exits
}

/** The session stays held until every process that encoded with it has closed (the GPU frees it only then). */
export function trackGpu(s: StreamView, proc: StreamProc, token: GpuToken): void {
  let procs = s.gpuProcs.get(token);
  if (!procs) s.gpuProcs.set(token, (procs = new Set()));
  const held = procs;
  held.add(proc);
  proc.gpuToken = token;
  proc.once('close', () => {
    held.delete(proc);
    token.spawned();
    if (held.size) return;
    s.gpuProcs.delete(token);
    if (token !== s.gpuToken) s.gpu.release(token);
  });
}

/**
 * A seek's encoder start asks the arbiter first: a session (the clock tile ahead of the others, a paused job stopped
 * for it when all are held) and a spawn slot. True while it waits; the answer calls `then` (default: spawnNow).
 */
export function waitForGpu(s: StreamView, then: () => void): boolean {
  if (s.admission) return true;
  s.gpuAdmission = null;
  const gpuWanted = isGpuEncoder(s.encoder) || (!!s.gpuFallback && isGpuEncoder(s.gpuFallback.encoder));
  if (!gpuWanted || s.useDirectStream()) return false;
  const sb = s.standby;
  if (sb && sb.t === s.vBase) return false;
  if ((!s.playing || s.group) && s.warmWanted && !s.warmRefusal() && s.warmHasSession()) return false;
  const ticket = s.gpu.request(s.gpuPriority, { token: s.gpuToken });
  if (ticket.result) {
    s.admit(ticket.result);
    return false;
  }
  s.admission = ticket;
  ticket.onSettle((a) => {
    if (s.admission !== ticket) return;
    s.admission = null;
    s.admit(a);
    then();
  });
  return true;
}

export function admit(s: StreamView, a: Admission): void {
  s.gpuAdmission = {
    waitMs: Math.round(a.waitedMs),
    preempted: a.preempted,
    outcome: a.state === 'granted' ? 'granted' : a.reason,
  };
  if (a.state !== 'granted') return; // launch() then encodes on the CPU unless a session is free by then
  if (s.gpuToken !== a.token) s.gpu.release(s.gpuToken);
  s.gpuToken = a.token;
  s.regainGpu();
}

/** A waiting start is dropped (seek, hide, dispose): its session goes back and its answer never comes. */
export function cancelAdmission(s: StreamView): void {
  const ticket = s.admission;
  s.admission = null;
  s.admitted = false;
  if (ticket) ticket.cancel();
}
