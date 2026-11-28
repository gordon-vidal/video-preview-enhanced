import { atEnd, engineLoops, natural } from '../autoplay.js';

export type EndReason = 'natural' | 'stopped' | 'error';
export type EndReport = {
  reason: EndReason;
  natural: boolean;
  stopped: boolean;
  terminal: boolean;
  ran: number;
};

type Range = {
  a: number | null;
  b: number | null;
  wrapTarget(time: number, playing: boolean): number | null;
};

export function playbackPhase(s: {
  scrubbing: boolean; playing: boolean; follower: boolean; video: boolean;
  shown: boolean; seeking: boolean; waking: boolean;
}) {
  if (s.scrubbing) return 'scrubbing';
  if (!s.playing) return 'paused';
  if (s.follower) return 'playing';
  if (s.video && !s.shown) return 'loading';
  if (s.video && s.seeking) return 'seeking';
  if (s.waking) return 'waking';
  return 'playing';
}

export function decoderEnd(s: {
  playing: boolean; queued: boolean; pending: boolean; eof: boolean;
  now: number; decoded: number; declared: number; start: number; duration: number; fps: number;
}) {
  if (!s.playing || s.queued || s.pending) return null;
  const drained = s.eof && s.now >= s.decoded;
  if (!drained && !(s.now > s.declared + (s.eof ? 0.5 : 1.5))) return null;
  const at = drained ? s.decoded : s.declared;
  return { at, drained, reason: classifyEnd(at, s.start, s.duration, s.fps, s.eof) };
}

export function decodedEnd(start: number, fps: number, lastPicture?: number, audioEnd?: number): number {
  return Math.max(start, lastPicture === undefined ? -Infinity : lastPicture + 1 / fps, audioEnd ?? -Infinity);
}

export function classifyEnd(at: number, start: number, duration: number, fps: number, terminal: boolean): EndReason {
  return !terminal || (duration > 0 && at < start + duration - Math.max(2 / fps, 0.5)) ? 'stopped' : 'natural';
}

export function endReport(reason: EndReason, at: number, runFrom: number, terminal: boolean, hidden: boolean): EndReport {
  const ran = Number.isFinite(runFrom) ? at - runFrom : Infinity;
  return { reason, ran, terminal, stopped: reason !== 'natural',
    natural: reason === 'natural' && terminal && natural({ playing: true, ran, hidden }) };
}

export function reportedReason(info?: { reason?: EndReason; stopped?: boolean }): EndReason {
  return info?.reason ?? (info?.stopped ? 'stopped' : 'natural');
}

export function createErrorTracker() {
  let generation: number | undefined;
  let position: number | undefined;
  let count = 0;
  let stoppedGeneration: number | undefined;
  return {
    record(gen: number, spot: number | undefined) {
      if (stoppedGeneration === gen) return { count, action: 'ignore' } as const;
      count = generation === gen && position === spot ? count + 1 : 1;
      generation = gen;
      position = spot;
      if (count < 3) return { count, action: 'retry' } as const;
      stoppedGeneration = gen;
      return { count, action: 'stop' } as const;
    },
    stopped: (gen: number) => stoppedGeneration === gen,
  };
}

export function playFrom(s: {
  atEnd: boolean; pending: boolean; start: number; stop?: number; reason?: EndReason; playing?: boolean;
}): number | null {
  if (s.playing) return null;
  if (s.reason === 'error') return s.stop ?? null;
  if (s.pending) return null;
  if (s.reason === 'stopped') return s.stop ?? null;
  return s.atEnd || s.reason === 'natural' ? s.start : null;
}

export function decoderLoop(tiles: number, mode: string | boolean, rangeSet = false): boolean {
  return tiles < 2 && engineLoops(mode === true ? 'loop' : mode, rangeSet);
}

export function loopTime(now: number, start: number, end: number): number {
  return end > start ? start + (now - end) % (end - start) : start;
}

export function createLoopProgress() {
  let mark = 0;
  return (shown: number, hasAudio: boolean) => {
    const again = shown > mark || hasAudio;
    mark = shown;
    return again;
  };
}

export function abWrap(range: Range, time: number, playing: boolean): number | null {
  return range.wrapTarget(time, playing);
}

export function decoderRange(s: {
  range?: { start: number; end: number }; playing: boolean; follower: boolean; pending: boolean;
  now: number; next?: number; lastPicture?: number; eof: boolean; fps: number;
}) {
  if (!s.range || !s.playing || s.follower || s.pending) return { limit: Infinity, wrap: null };
  const limit = s.range.end + 1e-6;
  const next = s.next ?? (s.eof && s.lastPicture !== undefined
    ? Math.max(limit, s.lastPicture + 1 / s.fps) : Infinity);
  return { limit, wrap: (s.next === undefined || s.next > limit) && s.now >= next ? s.range.start : null };
}

export function endAction(reason: EndReason, mode: string, range: Range) {
  if (reason !== 'natural') return { action: 'stopped' } as const;
  const rangeEnd = atEnd({ mode, a: range.a, b: range.b, natural: false });
  if (rangeEnd.action === 'ab') return rangeEnd;
  if (mode === 'loop') return { action: 'loop', to: 0 } as const;
  return { action: 'end' } as const;
}

export function autoplayNext(s: { mode?: string; natural: boolean; visible?: boolean; rate?: number; file?: boolean }) {
  return atEnd({ mode: s.mode, a: null, b: null, natural: s.natural, hidden: !s.visible,
    rate: s.rate ?? 0, file: !!s.file }).action === 'next';
}

export function initialAutoplay(goto: boolean, fromNext: boolean, autoplay: boolean): boolean {
  return !goto && (fromNext || autoplay);
}

export function autoplayReady(pending: boolean, shown: boolean, isClock: boolean): boolean {
  return pending && shown && isClock;
}

export function createVisibilityPlayback(visible: boolean) {
  let autoPaused = false;
  return {
    update(next: boolean, playing: boolean): 'pause' | 'resume' | null {
      if (next === visible) return null;
      visible = next;
      if (!visible) {
        autoPaused = playing;
        return autoPaused ? 'pause' : null;
      }
      const resume = autoPaused;
      autoPaused = false;
      return resume ? 'resume' : null;
    },
    visible: () => visible,
    willResume: () => autoPaused,
    forgetResume() { autoPaused = false; },
  };
}
