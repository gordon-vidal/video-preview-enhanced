// Why a native ffmpeg run ended, and what the decoder tries next: resume, drop stamps, drop the GPU, or give up.
import type { DecoderFail, DecoderTools, ProbeResult } from '../contracts';
import { STAMP_FAILURE, toolMemory } from './native-args';
import { fpsOr } from '../../frame-rate';

const STDERR_KEEP = 2000;
/** A run that stops again within this many seconds of the last loss is not retried. */
export const LOSS_PROGRESS_S = 0.5;

/** The end of a run's stderr; `clipped` when its first line was cut. */
export interface StderrTail {
  text: string;
  clipped: boolean;
}

export function appendStderr(err: StderrTail, d: unknown): void {
  const text = err.text + String(d);
  const start = Math.max(0, text.length - STDERR_KEEP);
  if (start) err.clipped = text[start - 1] !== '\n';
  err.text = text.slice(start);
}

export interface ExitReport {
  readonly failed: boolean;
  /** The spawn error, signal or exit code. */
  readonly exit: string;
  /** The last two diagnostic lines, URLs redacted; the spawn error itself when it did not start. */
  readonly why: string;
}

export function describeExit(
  err: StderrTail,
  code: number | null,
  signal: string | null,
  error: Error | null,
  redact: (text: string) => string,
): ExitReport {
  const failed = !!error || code !== 0 || !!signal;
  const exit = error ? redact(error.message) : signal || `exit ${code}`;
  // A clipped first line may start halfway through a URL, so it cannot be safely redacted.
  const firstCompleteLine = err.clipped ? err.text.indexOf('\n') + 1 : 0;
  const diagnostic = err.clipped && !firstCompleteLine ? '' : err.text.slice(firstCompleteLine);
  const why = error ? exit : redact(diagnostic).trim().split(/\r?\n/).slice(-2).join(' | ');
  return { failed, exit, why };
}

export interface LossFacts {
  readonly hasVideo: boolean;
  /** The run's start and the seek it served. */
  readonly base: number;
  readonly t: number;
  readonly fps: number;
  readonly frameIndex: number;
  /** Pictures this run read. */
  readonly read: number;
  readonly samples: number;
  readonly rate: number;
  readonly audioBytes: number;
}

export interface LossPoint {
  /** Where a new run picks up what the page has not been sent. */
  readonly resume: number;
  /** How far ffmpeg got. */
  readonly reached: number;
  /** Where the sound sent so far ends. */
  readonly sentTo: number;
}

export function lossPoint(f: LossFacts): LossPoint {
  const rate = f.rate || 48000;
  const resume = f.hasVideo ? f.base + f.frameIndex / f.fps : f.base + f.samples / rate;
  const reached = f.hasVideo ? f.t + f.read / f.fps : resume + f.audioBytes / 8 / rate;
  return { resume, reached, sentTo: f.base + f.samples / rate };
}

export type ExitPlan = 'end' | 'no-stamps' | 'gpu-filter' | 'method' | 'fail';

export interface ExitFacts {
  readonly failed: boolean;
  /** Pictures or enough sound came out: the file decodes, this run just stopped. */
  readonly gotOutput: boolean;
  readonly stamped: boolean;
  readonly stderr: string;
  readonly gpuFilter: string;
  readonly method: string;
}

/** Each fallback drops one thing at a time: the timestamp filter, then the GPU scaler, then the GPU method. */
export function exitPlan(f: ExitFacts): ExitPlan {
  if (!f.failed || f.gotOutput) return 'end';
  if (f.stamped && STAMP_FAILURE.test(f.stderr)) return 'no-stamps';
  if (f.gpuFilter) return 'gpu-filter';
  return f.method !== 'none' ? 'method' : 'fail';
}

/** A spawn error or external kill says nothing about whether the media can be decoded. */
export function rejectedMedia(
  error: Error | null,
  pid: number | undefined,
  code: number | null,
  signal: string | null,
): boolean {
  return !error && !!pid && Number.isInteger(code) && (code ?? 0) > 0 && !signal;
}

/** The ended run's fields the recovery reads. */
export interface EndedRun {
  readonly pid?: number | undefined;
  readonly read: number;
  readonly stamped: boolean;
  readonly err: StderrTail;
  readonly gpuFilter: string;
  readonly gpuFilterKey: string;
  readonly lead: { readonly target: number } | null;
}

/** The decoder fields the recovery reads and moves. */
export interface ExitView<R> {
  readonly pr: ProbeResult | null;
  readonly tools: DecoderTools;
  readonly largeGrid: boolean;
  readonly proc: R | null;
  readonly onFail: DecoderFail;
  readonly base: number;
  readonly fps: number;
  readonly frameIndex: number;
  readonly samples: number;
  readonly rate: number;
  readonly audioBytes: number;
  readonly credits: number;
  gotOutput: boolean;
  lossAt: number;
  audioFrom: number;
  method: string;
  methodGuessed: boolean;
  noStamps: boolean;
  lead: unknown;
  failed: boolean;
  ended: boolean;
  log(line: string): void;
  takeStandby(t: number): unknown;
  startAt(t: number, credits?: number): void;
  pair(proc: R, flush?: boolean): void;
  flushWaiting(): void;
  prepareLoop(): void;
}

/** A run serving the seek at `t` ended: resume after a loss, fall back one step, report the failure, or end the file. */
export function runEnded<R extends EndedRun>(
  view: ExitView<R>,
  proc: R,
  t: number,
  end: { code: number | null; signal: NodeJS.Signals | null; error: Error | null },
  redact: (text: string) => string,
): void {
  const { code, signal, error } = end;
  const { failed, exit, why } = describeExit(proc.err, code, signal, error, redact);
  if (error) view.log(`native ffmpeg spawn failed: ${why}`);
  else if (failed) view.log(`native ffmpeg exited ${signal || code}: ${why}`);
  if (failed && view.gotOutput) {
    // Not the end of the file: that would make Loop restart into the same fault and Autoplay leave the file.
    const loss = lossPoint({
      hasVideo: !!view.pr?.video,
      base: view.base,
      t,
      fps: fpsOr(view.fps),
      frameIndex: view.frameIndex,
      read: proc.read,
      samples: view.samples,
      rate: view.rate,
      audioBytes: view.audioBytes,
    });
    if (!(loss.reached <= view.lossAt + LOSS_PROGRESS_S)) {
      view.lossAt = loss.reached;
      view.log(
        `native ffmpeg stopped at ${loss.reached.toFixed(3)} s, before the end of the file; decoding again from ${loss.resume.toFixed(3)} s`,
      );
      view.takeStandby(NaN);
      view.startAt(loss.resume, view.credits);
      view.audioFrom = Math.max(loss.sentTo, view.audioFrom);
      return;
    }
    view.log(`native ffmpeg stopped again at ${loss.reached.toFixed(3)} s`);
    view.gotOutput = false;
  }
  switch (
    exitPlan({
      failed,
      gotOutput: view.gotOutput,
      stamped: proc.stamped,
      stderr: proc.err.text,
      gpuFilter: proc.gpuFilter,
      method: view.method,
    })
  ) {
    case 'no-stamps': {
      view.log(`ffmpeg refused the timestamp filter (${why}); decoding without source timestamps`);
      view.noStamps = true;
      toolMemory.failStamps(view.tools);
      view.takeStandby(NaN);
      const restartAt = proc.lead ? proc.lead.target : t;
      view.lead = null;
      return view.startAt(restartAt, view.credits);
    }
    case 'gpu-filter':
      view.log(`${proc.gpuFilter} failed on this file; scaling in software with ${view.method} decoding`);
      toolMemory.failGpuFilter(view.tools, proc.gpuFilterKey);
      view.takeStandby(NaN);
      return view.startAt(t, view.credits);
    case 'method': {
      const next = view.methodGuessed ? 'auto' : 'none';
      view.log(
        `${view.method} failed on this file; ${next === 'auto' ? "decoding with ffmpeg's own pick (-hwaccel auto)" : 'decoding in software'}`,
      );
      if (view.methodGuessed && view.pr?.video) toolMemory.failGuessedMethod(view.tools, view.method, view.pr.video);
      view.methodGuessed = false;
      view.method = next;
      return view.startAt(t, view.credits);
    }
    case 'fail':
      view.failed = true;
      return view.onFail(why || exit, rejectedMedia(error, proc.pid, code, signal));
    case 'end':
      if (proc.stamped) view.pair(proc, true);
      view.ended = true;
      view.flushWaiting();
      // 16 waiting ffmpegs (one per tile) cost more than a loop's start-up saves.
      if (!failed && proc === view.proc && !view.largeGrid) view.prepareLoop();
      return undefined;
  }
}
