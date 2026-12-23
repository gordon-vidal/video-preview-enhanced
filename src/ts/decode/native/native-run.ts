// One native ffmpeg run: started through the streaming-process port, its pipes read into pictures, stamps and sound.
import type { Readable } from 'node:stream';
import { bestEffort } from '../../best-effort';
import * as stamps from '../../nativepts';
import type { HostClock, TimerHandle } from '../../platform/clock';
import type { MediaProcess, MediaProcessHost } from '../../platform/process/media-process-host';
import { pushAudio } from './audio-pump';
import type { AudioView } from './audio-pump';
import { FrameAssembler, newPlacer } from './frame-assembler';
import type { BackLead, FrameEntry, FrameParts, StampRun } from './frame-assembler';
import { elapsedMs } from './frame-sender';
import type { DecodeStats } from './frame-sender';
import type { LaunchCommand } from './native-args';
import { appendStderr } from './native-exit';
import type { StderrTail } from './native-exit';

/** The child plus what it was started for, and its stamp and stderr state. */
export interface DecodeRun extends MediaProcess, StampRun {
  t: number;
  seekAt: number;
  stamped: boolean;
  method: string;
  gpuFilter: string;
  gpuFilterKey: string;
  deep: boolean;
  w: number;
  h: number;
  rate: number;
  read: number;
  err: StderrTail;
  adopted?: boolean;
  timer?: TimerHandle | null;
  stampWait?: boolean;
  silence?: TimerHandle | null;
  clearPartialFrame?: () => void;
}

const STANDBY_MS = 20000;

/** Keeps a prepared run for a loop's restart; it discards itself when it exits and is killed after STANDBY_MS. */
export function armStandby(view: { standby: DecodeRun | null; readonly clock: HostClock }, sb: DecodeRun): void {
  view.standby = sb;
  const discard = (): void => {
    if (view.standby !== sb) return;
    view.standby = null;
    view.clock.clear(sb.timer);
  };
  sb.on('error', discard);
  sb.on('close', discard);
  sb.timer = view.clock.set(() => {
    discard();
    bestEffort(() => sb.kill('SIGKILL'));
  }, STANDBY_MS);
}

/** What a run is started for, beside its command line. */
export interface RunTarget {
  readonly t: number;
  readonly seekAt: number;
  readonly method: string;
  readonly deep: boolean;
  readonly w: number;
  readonly h: number;
  readonly rate: number;
}

export function spawnRun(
  host: MediaProcessHost,
  clock: HostClock,
  ffmpeg: string,
  cmd: LaunchCommand,
  at: RunTarget,
): DecodeRun {
  const child = host.spawn({ command: ffmpeg, args: cmd.args, stdio: cmd.stdio, lowerPriority: true });
  const run: Partial<DecodeRun> = {
    ...at,
    stamped: cmd.stamped,
    timeBase: cmd.timeBase,
    gpuFilter: cmd.gpuFilter,
    gpuFilterKey: cmd.gpuFilterKey,
    startedAt: clock.now(),
    read: 0,
    err: { text: '', clipped: false },
  };
  const proc = Object.assign(child, run) as DecodeRun;
  (proc.stderr as Readable).on('data', (d: Buffer) => appendStderr(proc.err, d));
  return proc;
}

/** The decoder fields a run's readers read and move. */
export interface RunView extends AudioView {
  readonly proc: DecodeRun | null;
  readonly frames: FrameEntry[];
  readonly frameBytes: number;
  readonly frameIndex: number;
  readonly maxQueued: number;
  readonly fps: number;
  readonly stats: boolean;
  readonly st: DecodeStats | null;
  readonly spawnedAt: number;
  gotOutput: boolean;
  lastBackpressureAt: number;
  log(line: string): void;
  now(): number;
  picture(proc: DecodeRun, parts: FrameParts): void;
  pair(proc: DecodeRun): void;
  flushWaiting(): void;
}

/** stdout: whole pictures; reading pauses while maxQueued wait. A late chunk of a replaced run is dropped. */
export function readPictures(view: RunView, proc: DecodeRun): void {
  const frames = new FrameAssembler(() => view.frameBytes);
  proc.clearPartialFrame = () => frames.clear();
  const stdout = proc.stdout as Readable;
  stdout.on('data', (d: Buffer) => {
    if (proc !== view.proc) return;
    const h0 = view.stats ? process.hrtime.bigint() : 0n;
    frames.push(d, (parts) => {
      view.picture(proc, parts);
      if (!view.gotOutput && view.stats) view.log(`native: first frame ${view.now() - view.spawnedAt} ms after start`);
      view.gotOutput = true;
      proc.read++;
      if (view.st) view.st.read++;
    });
    if (view.frames.length >= view.maxQueued) {
      view.lastBackpressureAt = view.now();
      stdout.pause();
    }
    if (view.st) view.st.readMs += elapsedMs(h0);
    view.flushWaiting();
  });
}

/** fd 4: one stamp per picture, paired as both arrive. */
export function readStamps(view: RunView, proc: DecodeRun, lead: BackLead | null): void {
  proc.raw = [];
  proc.stampQ = [];
  proc.placed = 0;
  proc.resampler = newPlacer(view.fps, lead);
  const parser = new stamps.StampParser();
  const fd = proc.stdio[stamps.STAMP_FD] as Readable;
  fd.setEncoding('utf8');
  fd.on('data', (d: string) => {
    if (proc !== view.proc || proc.untrusted) return;
    proc.stampQ.push(...parser.push(d));
    view.pair(proc);
    view.flushWaiting();
  });
}

/** fd 3, always drained so ffmpeg never blocks on it. */
export function readAudio(view: RunView, proc: DecodeRun): void {
  (proc.stdio[3] as Readable).on('data', (d: Buffer) => {
    if (proc !== view.proc) return;
    pushAudio(view, d);
    // Not while a GPU filter is on trial: its retry would repeat the sound.
    if (!proc.gpuFilter || view.audioBytes > 2e6) view.gotOutput = true;
    // Before the first picture there may be no video callback to flush the audio.
    if (!view.frameIndex && !view.frames.length && view.gotOutput) view.flushWaiting();
  });
}
