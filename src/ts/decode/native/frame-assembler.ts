// Raw pictures from ffmpeg's stdout, paired with the timestamps it prints on fd 4, placed on the page's frame grid.
import { LeadResampler } from '../../back-lead';
import * as stamps from '../../nativepts';
import type { Stamp, TimeBase } from '../../nativepts';
import type { HostClock, TimerHandle } from '../../platform/clock';
import { fpsOr } from '../../frame-rate';

/** A picture as the ~64 KB pipe chunks it arrived in: the frame server writes them with one writev, uncopied. */
export type FrameParts = Buffer[];

/** A picture waiting for credits: `left` slots it still fills, `src` its source time (NaN unknown). */
export interface FrameEntry {
  readonly parts: FrameParts;
  readonly src: number;
  left: number;
}

// About two frames of timestamp skew are normal.
export const MAX_UNPAIRED = 16;
export const STAMP_SKEW = 8;
export const STAMP_SILENCE_MS = 3000;

/** Cuts stdout into whole pictures of the run's frame size, keeping the chunks as they came. */
export class FrameAssembler {
  private parts: FrameParts = [];
  private have = 0;

  constructor(private readonly frameBytes: () => number) {}

  /** Calls `picture` for each completed frame; a partial one waits for the next chunk. */
  push(d: Buffer, picture: (parts: FrameParts) => void): void {
    let off = 0;
    while (off < d.length) {
      const take = Math.min(d.length - off, this.frameBytes() - this.have);
      this.parts.push(off === 0 && take === d.length ? d : d.subarray(off, off + take));
      off += take;
      this.have += take;
      if (this.have < this.frameBytes()) break;
      const parts = this.parts;
      picture(parts);
      this.parts = [];
      this.have = 0;
    }
  }

  clear(): void {
    this.parts = [];
    this.have = 0;
  }
}

/** A run decoded from before a paused step back (media/engine/back-lead.ts): its first `slots` fill the page's memory. */
export interface BackLead {
  readonly start: number;
  readonly target: number;
  readonly slots: number;
}

export interface FramePlacer {
  place(seconds: number, src: number): { readonly hold: number } | null;
}

/** An input -ss that overshot: decode again from `seekAt`, doubling `backoff` each time. */
export interface SeekRetry {
  readonly seekAt: number;
  readonly backoff: number;
  readonly overshotSrc: number;
}

/** The stamp state of one ffmpeg run. */
export interface StampRun {
  readonly t: number;
  readonly seekAt: number;
  readonly timeBase: TimeBase | null;
  lead: BackLead | null;
  backoff: number;
  overshotSrc: number;
  awaitingTarget: boolean;
  raw: FrameParts[];
  stampQ: Stamp[];
  placed: number;
  resampler: FramePlacer | null;
  untrusted?: boolean | undefined;
  last?: FrameEntry | null | undefined;
}

/** The decoder fields pairing reads and moves. */
export interface PairView {
  readonly fps: number;
  readonly frameIndex: number;
  readonly frames: FrameEntry[];
  stampOrigin: number;
  seekBackoff: number;
}

/** Pairing stopped for a restart: from a lead's target without stamps, or further back after an overshot seek. */
export type PairRestart =
  | { readonly kind: 'lead'; readonly target: number }
  | { readonly kind: 'overshoot'; readonly src: number; readonly retry: SeekRetry };

export function newPlacer(fps: number, lead: BackLead | null): FramePlacer {
  return lead ? new LeadResampler(fps, lead.slots, lead.target) : new stamps.Resampler(fps);
}

/** Queues each picture with its stamp (or none, when flushing or untrusted); returns a restart the caller must run. */
export function pairStamps(run: StampRun, view: PairView, flush: boolean): PairRestart | null {
  while (run.raw.length && (run.stampQ.length || flush || run.untrusted)) {
    const parts = run.raw.shift();
    if (parts === undefined) break;
    const stamp = run.stampQ.shift();
    // The count printed with each stamp must follow the pictures; else this run's stamps are not trusted.
    if (stamp && stamp.n !== run.placed) {
      run.untrusted = true;
      if (run.lead && view.frameIndex < run.lead.slots) return { kind: 'lead', target: run.lead.target };
    }
    run.placed++;
    const seconds = stamp && !run.untrusted ? stamps.stampSeconds(stamp, run.timeBase) : NaN;
    // A declared start_time can disagree with the first picture (AVI with B-frames).
    if (Number.isFinite(seconds) && run.t === 0 && run.placed === 1) view.stampOrigin = seconds;
    const src = Number.isFinite(seconds) && Number.isFinite(view.stampOrigin) ? seconds - view.stampOrigin : NaN;
    if (run.awaitingTarget) {
      const half = 0.5 / fpsOr(view.fps) + 1e-4;
      if (Number.isFinite(src) && src < run.t - 0.0005) continue; // drop pre-target pictures (matches -ss)
      run.awaitingTarget = false;
      if (Number.isFinite(src) && run.seekAt > 0 && src > run.t + half) {
        // Input -ss overshot (e.g. unindexed MPEG-PS/TS): back off and decode forward to the target.
        const backoff = run.backoff > 0 ? run.backoff * 2 : Math.max(1, Math.ceil((src - run.t) * 2));
        return {
          kind: 'overshoot',
          src,
          retry: {
            seekAt: Math.max(0, run.t - backoff),
            backoff,
            overshotSrc: Number.isFinite(run.overshotSrc) ? Math.min(run.overshotSrc, src) : src,
          },
        };
      }
      // Remember backoff only when a retry actually found an earlier picture (not a true VFR gap).
      if (Number.isFinite(src) && Number.isFinite(run.overshotSrc) && src < run.overshotSrc - 1e-4) {
        view.seekBackoff = Math.max(view.seekBackoff || 0, run.backoff);
      }
    }
    const slot = run.resampler?.place(seconds, src);
    if (!slot) continue;
    if (slot.hold && run.last) view.frames.push({ ...run.last, left: slot.hold });
    // A run's first picture after empty lead slots fills them itself: labels count pictures sent.
    const entry: FrameEntry = { parts, src, left: 1 + (slot.hold && !run.last ? slot.hold : 0) };
    run.last = entry;
    view.frames.push(entry);
  }
  return null;
}

/** A run's stdout and its wait for the stamp pipe to catch up. */
export interface PictureRun extends StampRun {
  readonly stamped: boolean;
  readonly stdout: { isPaused(): boolean; pause(): unknown; resume(): unknown } | null;
  stampWait?: boolean | undefined;
  silence?: TimerHandle | null | undefined;
}

/** The decoder fields queueing a picture reads, and the steps it calls back. */
export interface PictureView<R extends PictureRun> {
  readonly proc: R | null;
  readonly frames: FrameEntry[];
  readonly maxQueued: number;
  readonly clock: HostClock;
  readonly stampSilenceMs?: number | undefined;
  pair(proc: R, flush?: boolean): void;
  dropStamps(proc: R): void;
  flushWaiting(): void;
}

/** Unstamped pictures queue at once; stamped ones wait for their stamp, never past MAX_UNPAIRED or STAMP_SILENCE_MS. */
export function queuePicture<R extends PictureRun>(view: PictureView<R>, proc: R, parts: FrameParts): void {
  if (!proc.stamped) {
    view.frames.push({ parts, src: NaN, left: 1 });
    return;
  }
  proc.raw.push(parts);
  view.pair(proc, !!proc.untrusted);
  // Waiting for stamps that stopped would fill memory (12 MB a picture at 4K) and stall playback.
  if (proc.raw.length > MAX_UNPAIRED && !proc.untrusted) {
    view.dropStamps(proc);
    view.pair(proc, true);
  }
  if (!proc.untrusted && proc.raw.length >= STAMP_SKEW && !proc.stampWait) {
    // The stamp pipe is read a little behind the pictures: let it catch up before reading more.
    proc.stampWait = true;
    if (proc.stdout && !proc.stdout.isPaused()) proc.stdout.pause();
    proc.silence = view.clock.set(
      () => {
        if (proc === view.proc && proc.stampWait) {
          view.dropStamps(proc);
          view.pair(proc, true);
          view.flushWaiting();
        }
      },
      view.stampSilenceMs ?? STAMP_SILENCE_MS,
      true,
    );
  }
}

export function endStampWait(
  view: Pick<PictureView<PictureRun>, 'clock' | 'frames' | 'maxQueued'>,
  proc: PictureRun,
): void {
  proc.stampWait = false;
  view.clock.clear(proc.silence);
  if (proc.stdout && proc.stdout.isPaused() && view.frames.length < view.maxQueued) proc.stdout.resume();
}
