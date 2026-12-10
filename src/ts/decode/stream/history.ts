// Seeks: answered from the joint audio+video history (SeekHistoryBuffer) when it holds the target, else a new start.
import { stillRunning } from '../../platform/process/media-process-host';
import { AUDIO_RATE } from '../../stream-buffer';
import { stepBackStart } from './output-size';
import type { HeldPackets, StreamSeek } from '../contracts';
import type { StreamView } from './stream-view';

const SEEK_QUIET_MS = 60;
const SPAWN_GAP_MS = 200;
const SEEK_MAX_DEFER_MS = 400;

/** The page's tile role and test hooks ride on each seek. */
function takeSeekFlags(s: StreamView, m: StreamSeek): void {
  if (m.fastFirst !== undefined) s.fastFirstHook = !!m.fastFirst;
  if (m.quick !== undefined) s.quickHook = m.quick === null ? undefined : !!m.quick;
  if (m.warm !== undefined) s.setWarmWanted(!!m.warm);
  if (m.clock !== undefined) s.clockTile = !!m.clock;
  if (m.priority !== undefined) s.priorityTile = !!m.priority;
}

export function seek(s: StreamView, m: StreamSeek): void {
  if (s.disposed) return;
  s.stopFill();
  s.stopSharp();
  s.stopQuick();
  s.cancelAdmission();
  takeSeekFlags(s, m);
  s.videoFragment = null;
  const interruptedOverlap = !!s.overlap;
  s.cancelOverlap();
  if (m.playing !== undefined) s.playing = !!m.playing;
  s.gen = m.gen;
  s.link.resetForSeek(s.hostClock.now()); // the buffer refills after any seek, from memory or not
  const idx = Math.max(0, Math.floor(m.t * s.fps + 1e-6));
  const t = idx / s.fps;
  s.seekT = t;
  const now = s.hostClock.now();
  const quiet = now - s.lastSeekAt >= SEEK_QUIET_MS;
  s.lastSeekAt = now;
  const startingHere =
    !!s.proc && stillRunning(s.proc) && !s.gotOutput && s.aNext === 0 && t === s.base && t === s.vBase;
  if (!interruptedOverlap && !s.resizePending && (startingHere || s.reuseHistory(t))) {
    s.waiting = null;
    const have = !startingHere && s.skipHeld(m.have);
    s.post({ type: 'seeked', gen: m.gen, t, ...(have ? { have: true } : {}) });
    return;
  }
  const from = s.vAll[0]?.t ?? s.base;
  const start = stepBackStart(t, { from, base: s.base, hasPackets: s.vAll.length > 0, fps: s.fps, remote: s.remote });
  if (!interruptedOverlap && !s.resizePending && s.buf.configuration === s.cacheConfiguration()) {
    s.buf.archive(s.videoEnded, s.audioEnded);
  }
  s.sizeVideo();
  s.reset(start);
  s.seekStart = true;
  s.aNext = Math.max(0, Math.round((t - start) * AUDIO_RATE));
  s.post({ type: 'seeked', gen: m.gen, t });
  s.hostClock.clear(s.startTimer);
  s.startTimer = null;
  if (s.hidden && (!s.spawns || s.hiddenRefresh)) {
    s.hiddenRefresh = false;
    return;
  }
  const due = s.lastSpawnAt + SPAWN_GAP_MS;
  if (quiet && now >= due) {
    s.spawnNow();
    return;
  }
  if (s.deferredSince === null) s.deferredSince = now;
  const at = Math.min(Math.max(due, now + SEEK_QUIET_MS), s.deferredSince + SEEK_MAX_DEFER_MS);
  s.startTimer = s.hostClock.set(
    () => {
      s.startTimer = null;
      if (!s.disposed && !s.proc) s.spawnNow();
    },
    Math.max(0, at - now),
  );
}

const isHeld = (have: unknown): have is HeldPackets =>
  !!have &&
  typeof have === 'object' &&
  Number.isFinite((have as HeldPackets).keyT) &&
  Number.isFinite((have as HeldPackets).lastT);

/** Skips the packets the page still holds from this very encode (another encode's would decode corrupt after them). */
export function skipHeld(s: StreamView, have: unknown): boolean {
  if (!isHeld(have)) return false;
  const eps = 1e-4;
  const k = s.vNext;
  const first = s.vAll[k];
  // Another encode of the same frames has other reference pictures: the frames after them would decode corrupt.
  if (!first || !first.key || Math.abs(first.t - have.keyT) > eps || first.enc !== have.enc) return false;
  let j = k + 1;
  for (let p = s.vAll[j]; p && !p.key && p.t <= have.lastT + eps; p = s.vAll[j]) j++;
  const last = s.vAll[j - 1];
  if (!last || Math.abs(last.t - have.lastT) > eps) return false;
  for (let i = k + 1; i < j; i++) if (s.vAll[i]?.enc !== have.enc) return false;
  s.vNext = j;
  let sound = '';
  if (have.audioUntil !== undefined && Number.isFinite(have.audioUntil) && s.audioOn) {
    const to = Math.min(Math.round((have.audioUntil - s.base) * AUDIO_RATE), s.aEnd);
    if (to > s.aNext) {
      s.aNext = to;
      sound = ` and sound to ${(s.base + to / AUDIO_RATE).toFixed(3)} s`;
    }
  }
  s.log(
    `remote stream: the page holds ${j - k} packets (${have.keyT.toFixed(3)}-${have.lastT.toFixed(3)} s)${sound}; sending from the next`,
  );
  return true;
}

/** Plays `t` from the running encode's history or an archived region (which stops the processes); false: start anew. */
export function reuseHistory(s: StreamView, t: number): boolean {
  if (s.buf.configuration && s.buf.configuration !== s.cacheConfiguration()) return false;
  if (s.mixedHistoryFrom !== null && s.mixedHistoryFrom !== undefined && t < s.mixedHistoryFrom - 0.25 / s.fps)
    return false;
  const proc = s.proc;
  const running = !!proc && stillRunning(proc);
  let at = s.buf.reuse(t, {
    hasProc: !!proc,
    running,
    videoEnded: s.videoEnded,
    detached: s.restored && !s.audioProc,
    restored: s.restored,
  });
  if (at === null) {
    const region = s.buf.restore(t, s.videoEnded, s.audioEnded);
    if (!region) return false;
    s.kill();
    s.takeStandby(NaN);
    s.hostClock.clear(s.startTimer);
    s.startTimer = null;
    s.cancelAdmission();
    s.deferredSince = null;
    s.restored = true;
    s.videoEnded = region.videoEnded;
    s.audioEnded = !s.audioOn || region.audioEnded;
    s.audioPaused = false;
    at = region.at;
  }
  s.waiting = null;
  s.log(`remote stream: seek to ${t.toFixed(3)} s from memory (keyframe at ${at.toFixed(3)} s), no restart`);
  return true;
}

/** A restored region played out: encodes continue from where it ends. */
export function continueRegion(s: StreamView): void {
  if (!s.proc && !s.videoEnded && s.vNext === s.vAll.length) {
    s.vBase = s.nextVideoTime();
    s.frameIndex = 0;
    s.gotOutput = false;
    if (!s.spawnVideo()) return;
  }
  if (!s.audioProc && !s.audioEnded && s.aNext >= s.aEnd) {
    s.buf.resumeAudio(s.aNext);
    s.spawnAudio(s.base + s.aNext / AUDIO_RATE, true);
  }
  if ((s.proc || s.videoEnded) && (s.audioProc || s.audioEnded)) s.restored = false;
}
