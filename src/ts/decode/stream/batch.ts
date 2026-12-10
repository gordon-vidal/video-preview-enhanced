// The page's `more` and the batch that answers it: packets and sound up to the link's budget, then the pipes resume.
import { AUDIO_RATE, MAX_QUEUED_AUDIO } from '../../stream-buffer';
import type { VideoPacket } from '../../stream-buffer';
import { MAX_QUEUED_SECONDS } from './transitions';
import type { MoreRequest, StreamView } from './stream-view';

const AUDIO_LEAD_S = 2;
const MAX_AUDIO_BATCH = 256 * 1024;
const REMOTE_BATCH_BYTES = 128 * 1024;

export function more(s: StreamView, m: MoreRequest): void {
  if (s.disposed || m.gen !== s.gen) return;
  s.waiting = m;
  s.waitingSince = s.hostClock.now();
  s.answer();
}

/** A quick picture of this seek is due: the batch waits for it (or gives up on it after its hold). */
function heldForQuick(s: StreamView): boolean {
  const q = s.quick;
  if (!q || q.gen !== s.gen) return false;
  const left = q.holdMs - (s.hostClock.now() - q.t0);
  if (left > 0) {
    if (!q.timer)
      q.timer = s.hostClock.set(() => {
        q.timer = null;
        s.answer();
      }, left);
    return true;
  }
  s.log(`remote stream: quick picture not ready after ${Math.round(q.holdMs)} ms; the stream goes first`);
  s.stopQuick();
  return false;
}

interface Piece {
  readonly video: VideoPacket[];
  readonly fragment: { readonly offset: number; readonly total: number };
}

export function answer(s: StreamView): void {
  const m = s.waiting;
  if (!m) return;
  if (heldForQuick(s)) return;
  if (s.restored) s.continueRegion();
  if (s.failed) return;
  const gen = s.gen;
  // The pipe is a FIFO: a seek's reply waits behind every queued byte (4 Mb/s SSH: 384 KB x a few batches = seconds).
  const limit = Math.min(m.limit || 384 * 1024, s.tier || s.remote ? REMOTE_BATCH_BYTES : Infinity);
  const first = s.vAll[s.vNext];
  const fragment = s.videoFragment;
  // Leave the boundary frame unsent until the replacement can supply it.
  const boundary = s.overlap ? s.overlap.spliceT - 0.5 / s.fps : Infinity;
  if (first && first.t >= boundary) {
    s.overlapFallback('replacement missed the splice point');
    return;
  }
  let lastPiece: Piece | undefined;
  if (s.remote && first && first.data.byteLength > REMOTE_BATCH_BYTES) {
    // Pull one piece at a time so a seek only waits for the piece already on the FIFO.
    const offset = fragment?.packet === first ? fragment.offset : 0;
    const data = first.data.slice(offset, offset + REMOTE_BATCH_BYTES);
    const next = offset + data.byteLength;
    const done = next === first.data.byteLength;
    const piece: Piece = { video: [{ ...first, data }], fragment: { offset, total: first.data.byteLength } };
    if (!done) {
      s.videoFragment = { packet: first, offset: next };
      s.waiting = null;
      s.account(0, data.byteLength, []);
      s.post({ type: 'batch', gen, ...piece, audio: [], hostWaitMs: s.hostClock.now() - s.waitingSince });
      return;
    }
    lastPiece = piece;
  }
  s.videoFragment = null;
  const videoUntil = m.videoUntil ?? Infinity;
  // Even at the top tier, picture must not outrun the half second of Opus we can send per reply.
  const frameLimit = s.audioOn && (s.tier || s.audioEncoder) ? Math.max(1, Math.floor(s.fps / 2)) : Infinity;
  let end = s.vNext + (lastPiece ? 1 : 0);
  let bytes = lastPiece ? (lastPiece.video[0]?.data.byteLength ?? 0) : 0;
  for (
    let p = s.vAll[end];
    !lastPiece &&
    p &&
    p.t < boundary &&
    end - s.vNext < frameLimit &&
    (end === s.vNext || (p.t <= videoUntil && bytes + p.data.length <= limit));
    p = s.vAll[end]
  ) {
    bytes += p.data.length;
    end++;
  }
  noteKeyBytes(s, end);
  const last = s.vAll[end - 1];
  const vT = end > 0 && last ? last.t + 1 / s.fps : s.base;
  const tail = s.videoEnded && s.vNext === s.vAll.length;
  const aCap = tail
    ? s.aNext + Math.max(1, Math.floor(Math.min(limit, MAX_AUDIO_BATCH) / 4))
    : Math.round((vT + AUDIO_LEAD_S - s.base) * AUDIO_RATE);
  const aHi = !s.audioOn
    ? s.aNext
    : Math.min(
        s.aEnd,
        aCap,
        s.audioEncoder ? s.aNext + AUDIO_RATE / 2 : Infinity,
        s.tier ? s.aNext + Math.floor(MAX_AUDIO_BATCH / 4) : Infinity,
      );
  const canSendAudioTail = s.audioEnded || (s.restored && !s.audioProc);
  if (
    end === s.vNext &&
    (aHi - s.aNext < 1 || (s.audioEncoder && !canSendAudioTail && aHi - s.aNext < AUDIO_RATE / 2))
  ) {
    if (tail && s.audioEnded) {
      s.waiting = null;
      s.post({ type: 'batch', gen, eof: true, video: [], audio: [], hostWaitMs: s.hostClock.now() - s.waitingSince });
    }
    return;
  }
  s.waiting = null;
  const video = lastPiece ? lastPiece.video : s.vAll.slice(s.vNext, end);
  s.vNext = end;
  const audio = s.buf.takeAudio(aHi, canSendAudioTail);
  s.buf.trim();
  s.account(video.length, bytes, audio);
  resumePipes(s);
  s.post({
    type: 'batch',
    gen,
    video,
    ...(lastPiece ? { fragment: lastPiece.fragment } : {}),
    audio,
    videoEnd: s.videoEnded && s.vNext === s.vAll.length,
    hostWaitMs: s.hostClock.now() - s.waitingSince,
  });
}

/** The largest keyframe sent at this size: the ones right after a small first keyframe are still held down by the rate buffer. */
function noteKeyBytes(s: StreamView, end: number): void {
  const size = `${s.w}x${s.h}`;
  if (s.keyBytesFor !== size) {
    s.keyBytes = 0;
    s.keyBytesFor = size;
  }
  for (let i = s.vNext; i < end; i++) {
    const p = s.vAll[i] as (VideoPacket & { readonly small?: boolean }) | undefined;
    if (p && p.key && !p.small) s.keyBytes = Math.max(s.keyBytes, p.data.byteLength);
  }
}

function resumePipes(s: StreamView): void {
  if (s.proc && s.proc.stdout.isPaused() && s.vAll.length - s.vNext < (MAX_QUEUED_SECONDS * s.fps) / 2)
    s.proc.stdout.resume();
  if (s.audioProc && s.audioPaused && (s.aEnd - s.aNext) * 4 < MAX_QUEUED_AUDIO / 2) {
    s.audioPaused = false;
    s.audioProc.stdout.resume();
  }
}

/** Still sending what the page asked for (an update waits for it). */
export function busy(s: StreamView): boolean {
  return !!(s.proc || s.audioProc) && s.hostClock.now() - Math.max(s.sentAt || 0, (s.lastSpawnAt || 0) + 3000) < 1500;
}

export function account(s: StreamView, n: number, bytes: number): void {
  s.sentAt = s.hostClock.now();
  if (!s.stats) return;
  const now = s.sentAt;
  const st = s.st || (s.st = { t0: now, n: 0, bytes: 0 });
  st.n += n;
  st.bytes += bytes;
  const span = now - st.t0;
  if (span < 2000) return;
  const lastSent = s.vAll[s.vNext - 1];
  const vT = s.vNext > 0 && lastSent ? lastSent.t + 1 / s.fps : s.base;
  const aT = s.base + s.aNext / AUDIO_RATE;
  s.log(
    `remote stream stats: ${((st.n * 1000) / span).toFixed(1)} fps sent, video ${((st.bytes * 8) / span / 1000).toFixed(2)} Mb/s, ${s.w}x${s.h} ${s.videoEncoder} (${s.pipelineMode}), sent to ${vT.toFixed(2)} s video / ${s.pr.audio ? `${aT.toFixed(2)} s sound` : 'no sound'}, ffmpeg starts ${s.spawns}`,
  );
  s.st = { t0: now, n: 0, bytes: 0 };
}
