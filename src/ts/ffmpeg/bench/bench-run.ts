import type { Readable } from 'node:stream';
import {
  nodeMediaProcessHost,
  type MediaProcess,
  type MediaProcessHost,
} from '../../platform/process/media-process-host';
import { bestEffort } from '../../best-effort';
import { FRAME_BYTES, decodedPerInput, segmentOf, segmentSpeed, type BenchItem } from './bench-args';

const SEGMENT_LIMIT_MS = 2500;
const START_LIMIT_MS = 20000;
const REF_LIMIT_MS = 30000;
const STDERR_KEEP = 4e6;

export interface SpawnOptions {
  /** Extra output pipes from fd 3 on (raw check frames). */
  readonly pipes?: number;
  readonly onStdout?: (text: string) => void;
  readonly onStderr?: (text: string) => void;
  readonly onPipe?: (index: number, bytes: number) => void;
  readonly signal?: AbortSignal | undefined;
  readonly limitMs?: number;
  readonly host?: MediaProcessHost;
}

export interface SpawnResult {
  readonly code: number;
  readonly stderr: string;
  readonly pipes: Buffer[];
  readonly aborted: boolean;
  readonly killed: boolean;
}

export interface SpawnHandle {
  readonly done: Promise<SpawnResult>;
  kill(): void;
}

/** Runs one benchmark ffmpeg with live stderr and extra pipes; a time limit or the signal kills it. */
export function ffSpawn(ffmpeg: string, args: readonly string[], options: SpawnOptions = {}): SpawnHandle {
  const {
    pipes = 0,
    onStdout,
    onStderr,
    onPipe,
    signal,
    limitMs = REF_LIMIT_MS,
    host = nodeMediaProcessHost,
  } = options;
  let p: MediaProcess | undefined;
  let killed = false;
  const kill = (): void => {
    killed = true;
    bestEffort(() => p?.kill());
  };
  const done = new Promise<SpawnResult>((resolve) => {
    try {
      // Normal priority on purpose: a lowered child measures too slow and the stored choice would be wrong.
      p = host.spawn({
        command: ffmpeg,
        args,
        stdio: ['ignore', 'pipe', 'pipe', ...Array<'pipe'>(pipes).fill('pipe')],
        lowerPriority: false,
      });
    } catch (e) {
      resolve({ code: -1, stderr: String(e), pipes: [], aborted: false, killed: false });
      return;
    }
    const proc = p;
    const bufs = Array.from({ length: pipes }, (): Buffer[] => []);
    bufs.forEach((buf, i) => {
      (proc.stdio[3 + i] as Readable | null | undefined)?.on('data', (d: Buffer) => {
        buf.push(d);
        onPipe?.(i, d.length);
      });
    });
    let err = '';
    proc.stdout?.on('data', (d: Buffer) => {
      onStdout?.(d.toString());
    });
    proc.stderr?.on('data', (d: Buffer) => {
      onStderr?.(d.toString());
      if (err.length < STDERR_KEEP) err += d.toString();
    });
    proc.on('error', (e) => {
      err += String(e);
    });
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the run's own time limit: cleared on close
    const limit = setTimeout(kill, limitMs);
    const onAbort = (): void => kill();
    if (signal) {
      if (signal.aborted) kill();
      else signal.addEventListener('abort', onAbort);
    }
    proc.on('close', (code) => {
      clearTimeout(limit);
      signal?.removeEventListener('abort', onAbort);
      resolve({
        code: code === null ? -1 : code,
        stderr: err,
        pipes: bufs.map((b) => Buffer.concat(b)),
        aborted: !!signal?.aborted,
        killed,
      });
    });
  });
  return { done, kill };
}

export interface ReferenceResult {
  readonly code: number;
  readonly stderr: string;
  readonly aborted: boolean;
  /** The software-decoded check frame per input; null where it did not decode. */
  readonly frames: (Buffer | null)[];
}

export async function ffReference(
  ffmpeg: string,
  args: readonly string[],
  n: number,
  { signal, host }: { signal?: AbortSignal | undefined; host?: MediaProcessHost } = {},
): Promise<ReferenceResult> {
  const r = await ffSpawn(ffmpeg, args, { pipes: n, signal, host }).done;
  return {
    code: r.code,
    stderr: r.stderr,
    aborted: r.aborted,
    frames: r.pipes.map((b) => (b.length >= FRAME_BYTES ? b.subarray(0, FRAME_BYTES) : null)),
  };
}

export interface BenchRunResult {
  readonly code: number;
  readonly stderr: string;
  readonly fps: number[];
  readonly checks: (Buffer | null)[];
  /** Inputs whose timing is complete. */
  readonly done: boolean[];
  /** The input whose decoder failed, or -1. */
  readonly bad: number;
  /** The watchdog stopped a segment that took too long. */
  readonly slow: boolean;
  readonly aborted: boolean;
}

/** Times each input from the `vpe=<i>` metadata lines ffmpeg prints per frame. */
class FrameTimes {
  readonly times: number[][];
  cur = -1;
  curStart = 0;
  private buf = '';

  constructor(
    private readonly n: number,
    private readonly now: () => number,
  ) {
    this.times = Array.from({ length: n }, (): number[] => []);
  }

  add(text: string): void {
    this.buf += text;
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop() ?? '';
    const now = this.now();
    for (const l of lines) {
      const m = /vpe=(\d+)\s*$/.exec(l);
      if (!m) continue;
      const i = Number(m[1]);
      if (i >= this.n) continue;
      if (i !== this.cur) {
        this.cur = i;
        this.curStart = now;
      }
      this.times[i]?.push(now);
    }
  }
}

function failedInput(stderr: string): number {
  const dec = decodedPerInput(stderr);
  const bad = Object.keys(dec)
    .map(Number)
    .sort((a, b) => a - b)
    .find((i) => (dec[i]?.errors ?? 0) > 0);
  if (bad !== undefined) return bad;
  const m = /vist#(\d+):\d+[^\n]*(error|fail)/i.exec(stderr);
  return m ? Number(m[1]) : -1;
}

export async function ffRun(
  ffmpeg: string,
  args: readonly string[],
  items: readonly BenchItem[],
  { signal, host }: { signal?: AbortSignal | undefined; host?: MediaProcessHost } = {},
): Promise<BenchRunResult> {
  const n = items.length;
  const method = args.includes('-hwaccel') ? (args[args.indexOf('-hwaccel') + 1] ?? 'none') : 'none';
  const want = items.map((it) => segmentOf(it, method).frames);
  const ft = new FrameTimes(n, () => Date.now());
  let slow = false;
  const h = ffSpawn(ffmpeg, args, {
    signal,
    pipes: 1,
    onStderr: (text) => ft.add(text),
    limitMs: START_LIMIT_MS + n * SEGMENT_LIMIT_MS,
    host,
  });
  // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the run's own watchdog: cleared when the run ends
  const watchdog = setInterval(() => {
    const t = ft.times[ft.cur];
    if (ft.cur >= 0 && t && t.length < (want[ft.cur] ?? 0) && Date.now() - ft.curStart > SEGMENT_LIMIT_MS) {
      slow = true;
      h.kill();
    }
  }, 50);
  const r = await h.done;
  clearInterval(watchdog);
  const { times, cur, curStart } = ft;
  const fps = times.map((t) => Math.round(segmentSpeed(t) * 10) / 10);
  const done = times.map((_t, i) => i < cur || (i === cur && !r.killed && r.code === 0));
  let bad = -1;
  const t = times[cur];
  if (slow && cur >= 0 && t) {
    fps[cur] =
      t.length > 1
        ? Math.round((((t.length - 1) * 1000) / Math.max(1, (t[t.length - 1] ?? 0) - curStart)) * 10) / 10
        : 0.1;
    done[cur] = true;
  } else if (r.code !== 0 && !r.killed) {
    bad = failedInput(r.stderr);
    if (bad >= 0 && bad < n) for (let i = bad; i < n; i++) done[i] = false;
    else bad = -1;
  }
  // The check frames are picked by frame number: right only while every segment before had all its frames.
  const chk = r.pipes[0] || Buffer.alloc(0);
  const checks: (Buffer | null)[] = [];
  let shifted = false;
  for (let i = 0; i < n; i++) {
    checks.push(
      !shifted && chk.length >= (i + 1) * FRAME_BYTES ? chk.subarray(i * FRAME_BYTES, (i + 1) * FRAME_BYTES) : null,
    );
    if (shifted) done[i] = false;
    else if (done[i] && times[i]?.length !== want[i] && !(slow && i === cur)) shifted = true;
  }
  return { code: r.code, stderr: r.stderr, fps, checks, done, bad, slow, aborted: r.aborted };
}
