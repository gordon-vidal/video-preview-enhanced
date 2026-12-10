import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import * as os from 'node:os';
import type { Readable, Writable } from 'node:stream';

export type MediaSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** Below-normal OS priority for a started child; best-effort (ignores permission/exit errors). */
export function lowerPriority<P extends { readonly pid?: number | undefined } | null | undefined>(proc: P): P {
  if (proc && typeof proc.pid === 'number') {
    try {
      os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* exited or denied */
    }
  }
  return proc;
}

export type MediaStdioSlot = 'pipe' | 'ignore' | 'inherit';

/** A long-lived streaming child (decoder, frame server, probe), unlike ProcessRunner's bounded text commands. */
export interface MediaSpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  /** One slot per fd; slots past 2 become `stdio[n]` pipes (fd 3 carries native timestamps). Node's default when absent. */
  readonly stdio?: readonly MediaStdioSlot[] | undefined;
  /** Below-normal OS priority for decodes; leave off for speed probes. */
  readonly lowerPriority?: boolean | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly cwd?: string | undefined;
}

export type MediaExitListener = (code: number | null, signal: NodeJS.Signals | null) => void;
export type MediaErrorListener = (error: Error) => void;

/**
 * The spawned child itself, typed: its streams, `exit`-before-`close` order, paused-stdout drain and kill are Node's.
 * The host adds no kill, drain or teardown semantics of its own.
 */
export interface MediaProcess {
  readonly pid?: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdio: readonly (Readable | Writable | null | undefined)[];
  readonly exitCode: number | null;
  readonly signalCode?: NodeJS.Signals | null | undefined;
  readonly killed: boolean;
  /** `Date.now()` right after spawn. */
  readonly startedAt: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'exit' | 'close', listener: MediaExitListener): this;
  on(event: 'error', listener: MediaErrorListener): this;
  once(event: 'exit' | 'close', listener: MediaExitListener): this;
  once(event: 'error', listener: MediaErrorListener): this;
  off(event: 'exit' | 'close', listener: MediaExitListener): this;
  off(event: 'error', listener: MediaErrorListener): this;
}

export interface ExitState {
  readonly exitCode: number | null;
  readonly signalCode?: string | null | undefined;
}

export function stillRunning(p: ExitState): boolean {
  return p.exitCode === null && !p.signalCode;
}

export interface MediaProcessHost {
  spawn(spec: MediaSpawnSpec): MediaProcess;
}

export type PriorityLowerer = (child: ChildProcess) => void;

export class NodeMediaProcessHost implements MediaProcessHost {
  constructor(
    private readonly spawnChild: MediaSpawn = nodeSpawn,
    private readonly lower: PriorityLowerer = (child) => {
      lowerPriority(child);
    },
  ) {}

  spawn(spec: MediaSpawnSpec): MediaProcess {
    const options: SpawnOptions = { windowsHide: true };
    if (spec.stdio) options.stdio = [...spec.stdio];
    if (spec.env) options.env = spec.env;
    if (spec.cwd !== undefined) options.cwd = spec.cwd;
    const child = this.spawnChild(spec.command, spec.args, options);
    const startedAt = Date.now();
    if (spec.lowerPriority) this.lower(child);
    // The child itself, not a wrapper: callers rely on its exact event order and stream objects.
    return Object.assign(child, { startedAt });
  }
}

export const nodeMediaProcessHost: MediaProcessHost = new NodeMediaProcessHost();

/**
 * A host bound to `child_process.spawn` as it is at this call: legacy host tests swap `spawn` around a module's
 * first require and expect that module to keep the one it saw.
 */
export function boundMediaProcessHost(): MediaProcessHost {
  return new NodeMediaProcessHost(nodeSpawn);
}
