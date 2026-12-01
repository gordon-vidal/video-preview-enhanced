import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { win32 } from 'node:path';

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
  readonly signal?: AbortSignal | undefined;
}

export type Spawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface TreeKiller {
  readonly ownProcessGroup: boolean;
  kill(child: ChildProcess): void;
}

export interface RunLimits {
  readonly drainMs: number;
  readonly settleMs: number;
  readonly maxOutputBytes: number;
}

const DEFAULT_LIMITS: RunLimits = { drainMs: 1000, settleMs: 2000, maxOutputBytes: 256 * 1024 * 1024 };
const MAX_TIMER_MS = 2 ** 31 - 1;

export class PosixTreeKiller implements TreeKiller {
  readonly ownProcessGroup = true;

  kill(child: ChildProcess): void {
    if (child.pid !== undefined) {
      try {
        process.kill(-child.pid, 'SIGKILL');
        return;
      } catch {}
    }
    child.kill('SIGKILL');
  }
}

export class WindowsTreeKiller implements TreeKiller {
  readonly ownProcessGroup = false;
  private readonly taskkill: string;

  constructor(private readonly spawn: Spawn, systemRoot: string) {
    this.taskkill = win32.join(systemRoot, 'System32', 'taskkill.exe');
  }

  kill(child: ChildProcess): void {
    const fallback = (): void => { child.kill('SIGKILL'); };
    if (child.pid === undefined) return fallback();
    try {
      // Before child.kill(): taskkill /T finds the grandchildren through the still-running parent.
      const args = ['/T', '/F', '/PID', String(child.pid)];
      const killer = this.spawn(this.taskkill, args, { stdio: 'ignore', windowsHide: true });
      killer.once('error', fallback);
      killer.once('exit', (code) => { if (code !== 0) fallback(); });
    } catch {
      fallback();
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
  private killed = false;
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
    const { command, args, timeoutMs, signal } = this.request;
    if (signal?.aborted) return this.finish({ kind: 'aborted' });
    try {
      this.child = this.spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: this.killer.ownProcessGroup,
      });
    } catch (error) {
      return this.finish({ kind: 'spawnFailed', error: asError(error) });
    }
    const child = this.child;
    child.stdout?.on('data', (chunk: Buffer | string) => this.collect(this.stdout, chunk));
    child.stderr?.on('data', (chunk: Buffer | string) => this.collect(this.stderr, chunk));
    child.on('error', (error) => { if (child.pid === undefined) this.finish({ kind: 'spawnFailed', error }); });
    child.once('exit', (code, exitSignal) => this.exited(code, exitSignal));
    child.once('close', (code: number | null, exitSignal: NodeJS.Signals | null) => {
      this.exit ??= { code, signal: exitSignal };
      this.finish(this.outcome());
    });
    const deadline = Number.isFinite(timeoutMs) ? Math.min(Math.max(timeoutMs, 0), MAX_TIMER_MS) : MAX_TIMER_MS;
    this.after(deadline, () => this.stop('timedOut'));
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  stop(reason: StopReason): void {
    if (this.done || this.killed || !this.child) return;
    this.killed = true;
    if (!this.exit) this.stopReason = reason;
    this.killer.kill(this.child);
    this.after(this.limits.settleMs, () => this.abandon());
  }

  private collect(buffer: OutputBuffer, chunk: Buffer | string): void {
    this.outputSinceCheck = true;
    if (!buffer.add(chunk)) this.stop('outputLimit');
  }

  private exited(code: number | null, signal: NodeJS.Signals | null): void {
    this.exit = { code, signal };
    if (!this.stopReason) this.drain();
  }

  // Timers run before pending pipe reads in a busy event loop: only give up after a turn without output.
  private drain(): void {
    if (this.done) return;
    this.outputSinceCheck = false;
    this.after(this.limits.drainMs, () => setImmediate(() => (this.outputSinceCheck ? this.drain() : this.abandon())));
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
    const timer = setTimeout(() => { this.timers.delete(timer); fn(); }, ms);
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

export class ProcessRunner {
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

  dispose(): void {
    this.disposed = true;
    for (const run of this.running) run.stop('aborted');
  }
}
