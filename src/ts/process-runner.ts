import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { win32 } from 'node:path';
import type { Disposable } from './disposable';

export type RunOutcome =
  | { readonly kind: 'exited'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly kind: 'timedOut' }
  | { readonly kind: 'aborted' }
  | { readonly kind: 'outputLimit' }
  | { readonly kind: 'spawnFailed'; readonly error: Error };

export type RunResult = RunOutcome & { readonly stdout: string; readonly stderr: string };

export interface RunRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly cwd?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

export type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
export type SendSignal = (pid: number, signal: NodeJS.Signals) => void;

export interface TreeKiller {
  /** The child leads its own process group, whose id stays reserved after the child exits while a member lives. */
  readonly ownProcessGroup: boolean;
  terminate(child: ChildProcess): void;
  kill(child: ChildProcess): void;
}

export interface RunLimits {
  readonly drainMs: number;
  readonly graceMs: number;
  readonly settleMs: number;
  readonly maxOutputBytes: number;
}

const DEFAULT_LIMITS: RunLimits = { drainMs: 1000, graceMs: 1000, settleMs: 2000, maxOutputBytes: 256 * 1024 * 1024 };
const MAX_TIMER_MS = 2 ** 31 - 1;

export class PosixTreeKiller implements TreeKiller {
  readonly ownProcessGroup = true;

  constructor(
    private readonly sendSignal: SendSignal = (pid, signal) => {
      process.kill(pid, signal);
    },
  ) {}

  terminate(child: ChildProcess): void {
    this.send(child, 'SIGTERM');
  }

  kill(child: ChildProcess): void {
    this.send(child, 'SIGKILL');
  }

  private send(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) {
      child.kill(signal);
      return;
    }
    try {
      this.sendSignal(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  }
}

export class WindowsTreeKiller implements TreeKiller {
  readonly ownProcessGroup = false;
  private readonly taskkill: string;

  constructor(
    private readonly spawn: Spawn,
    systemRoot: string,
  ) {
    this.taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe');
  }

  terminate(child: ChildProcess): void {
    if (child.pid !== undefined) this.run(['/T', '/PID', String(child.pid)], () => {});
  }

  kill(child: ChildProcess): void {
    const fallback = (): void => {
      child.kill('SIGKILL');
    };
    if (child.pid === undefined) return fallback();
    // Before child.kill(): taskkill /T finds the grandchildren through the still-running parent.
    this.run(['/T', '/F', '/PID', String(child.pid)], fallback);
  }

  private run(args: readonly string[], onFailure: () => void): void {
    try {
      const taskkill = this.spawn(this.taskkill, args, { stdio: 'ignore', windowsHide: true });
      taskkill.once('error', onFailure);
      taskkill.once('exit', (code) => {
        if (code !== 0) onFailure();
      });
    } catch {
      onFailure();
    }
  }
}

export function treeKillerFor(platform: NodeJS.Platform, spawn: Spawn, env = process.env): TreeKiller {
  if (platform !== 'win32') return new PosixTreeKiller();
  return new WindowsTreeKiller(spawn, env['SystemRoot'] || 'C:\\Windows');
}

class OutputBuffer {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;

  constructor(private readonly limit: number) {}

  add(chunk: Buffer | string): boolean {
    if (this.bytes >= this.limit) return false;
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    const room = this.limit - this.bytes;
    this.chunks.push(data.length > room ? data.subarray(0, room) : data);
    this.bytes += Math.min(data.length, room);
    return data.length <= room;
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

type StopReason = 'timedOut' | 'aborted' | 'outputLimit';

class ProcessRun {
  private readonly stdout: OutputBuffer;
  private readonly stderr: OutputBuffer;
  private readonly timers = new Set<NodeJS.Timeout>();
  private child: ChildProcess | undefined;
  private exit: { readonly code: number | null; readonly signal: NodeJS.Signals | null } | undefined;
  private stopReason: StopReason | undefined;
  private stopping = false;
  private hardKilled = false;
  private outputSinceCheck = false;
  private done = false;
  private readonly onAbort = (): void => this.stop('aborted');

  constructor(
    private readonly spawn: Spawn,
    private readonly killer: TreeKiller,
    private readonly limits: RunLimits,
    private readonly request: RunRequest,
    private readonly settle: (result: RunResult) => void,
  ) {
    this.stdout = new OutputBuffer(limits.maxOutputBytes);
    this.stderr = new OutputBuffer(limits.maxOutputBytes);
  }

  start(): void {
    const { command, args, timeoutMs, cwd, signal } = this.request;
    if (signal?.aborted) return this.finish({ kind: 'aborted' });
    try {
      this.child = this.spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: this.killer.ownProcessGroup,
        ...(cwd === undefined ? {} : { cwd }),
      });
    } catch (error) {
      return this.finish({ kind: 'spawnFailed', error: asError(error) });
    }
    const child = this.child;
    child.stdout?.on('data', (chunk: Buffer | string) => this.collect(this.stdout, chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => this.collect(this.stderr, chunk));
    child.on('error', (error) => {
      if (child.pid === undefined) this.finish({ kind: 'spawnFailed', error });
    });
    child.once('exit', (code, exitSignal) => this.exited(code, exitSignal));
    child.once('close', (code: number | null, exitSignal: NodeJS.Signals | null) => {
      this.exit ??= { code, signal: exitSignal };
      this.finish(this.outcome());
    });
    const deadline = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 0), MAX_TIMER_MS) : MAX_TIMER_MS;
    this.after(deadline, () => this.stop('timedOut'));
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  stop(reason: StopReason, now = false): void {
    if (this.done || !this.child) return;
    if (this.stopping) {
      if (now) this.hardKill();
      return;
    }
    if (!this.exit) this.stopReason = reason;
    this.endTree(now ? 0 : this.limits.graceMs);
  }

  private collect(buffer: OutputBuffer, chunk: Buffer | string): void {
    this.outputSinceCheck = true;
    if (!buffer.add(chunk)) this.stop('outputLimit');
  }

  private exited(code: number | null, signal: NodeJS.Signals | null): void {
    this.exit = { code, signal };
    if (!this.stopping) this.drain();
  }

  // Timers run before pending pipe reads in a busy event loop: only give up after a turn without output.
  private drain(): void {
    if (this.done) return;
    this.outputSinceCheck = false;
    this.after(this.limits.drainMs, () =>
      setImmediate(() => {
        if (this.done || this.stopping) return;
        if (this.outputSinceCheck) this.drain();
        else this.endTree(this.limits.graceMs);
      }),
    );
  }

  private endTree(graceMs: number): void {
    this.stopping = true;
    if (!this.child || !this.reachable()) return this.abandon();
    if (graceMs > 0) {
      this.killer.terminate(this.child);
      this.after(graceMs, () => this.hardKill());
    } else {
      this.hardKill();
    }
    this.after(graceMs + this.limits.settleMs, () => this.abandon());
  }

  private hardKill(): void {
    if (this.hardKilled || this.done || !this.child) return;
    this.hardKilled = true;
    if (!this.reachable()) return this.abandon();
    this.killer.kill(this.child);
  }

  // After exit a Windows PID may already belong to another process; a still-held POSIX group id cannot be reused.
  private reachable(): boolean {
    return !this.exit || this.killer.ownProcessGroup;
  }

  private abandon(): void {
    if (this.done) return;
    this.child?.stdout?.destroy();
    this.child?.stderr?.destroy();
    this.child?.unref();
    this.finish(this.outcome());
  }

  private outcome(): RunOutcome {
    if (this.stopReason) return { kind: this.stopReason };
    return { kind: 'exited', code: this.exit?.code ?? null, signal: this.exit?.signal ?? null };
  }

  private after(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
  }

  private finish(outcome: RunOutcome): void {
    if (this.done) return;
    this.done = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.request.signal?.removeEventListener('abort', this.onAbort);
    this.settle({ ...outcome, stdout: this.stdout.text(), stderr: this.stderr.text() });
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class ProcessRunner implements Disposable {
  private readonly running = new Set<ProcessRun>();
  private disposed = false;

  constructor(
    private readonly spawn: Spawn = nodeSpawn,
    private readonly killer: TreeKiller = treeKillerFor(process.platform, spawn),
    private readonly limits: RunLimits = DEFAULT_LIMITS,
  ) {}

  run(request: RunRequest): Promise<RunResult> {
    if (this.disposed) return Promise.resolve({ kind: 'aborted', stdout: '', stderr: '' });
    return new Promise((resolve) => {
      const run: ProcessRun = new ProcessRun(this.spawn, this.killer, this.limits, request, (result) => {
        this.running.delete(run);
        resolve(result);
      });
      this.running.add(run);
      run.start();
    });
  }

  /** Kills at once, without a grace period: the extension host may be about to exit. */
  dispose(): void {
    this.disposed = true;
    for (const run of this.running) run.stop('aborted', true);
  }
}
