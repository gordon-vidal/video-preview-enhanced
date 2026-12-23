export type ProcessResult = { readonly stdout: string; readonly stderr: string } & (
  | { readonly kind: 'exited'; readonly code: number | null; readonly signal: string | null }
  | { readonly kind: 'spawnFailed'; readonly error: Error }
  | { readonly kind: 'timedOut' | 'aborted' | 'outputLimit' }
);

/** What the oracle needs of src/ts/process-runner.ts, which test/engine's TypeScript may not import. */
export interface Runner {
  run(request: Omit<ProcessStep, 'label'>): Promise<ProcessResult>;
  dispose(): void;
}

export interface ProcessStep {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly timeoutMs: number;
  readonly cwd?: string;
}

const STDERR_TAIL = 4000;

/** The oracle's subprocesses: each bounded, none outliving a failed sibling. */
export class OracleProcesses {
  constructor(private readonly runner: Runner) {}

  async run({ label, ...request }: ProcessStep): Promise<{ stdout: string; stderr: string }> {
    const result = await this.runner.run(request);
    if (result.kind === 'exited' && result.code === 0) return result;
    const why =
      result.kind === 'exited'
        ? `exit ${result.code ?? result.signal}`
        : result.kind === 'timedOut'
          ? `timed out after ${request.timeoutMs} ms`
          : result.kind === 'spawnFailed'
            ? result.error.message
            : result.kind;
    throw new Error(`${label}: ${why}\n${result.stderr.slice(-STDERR_TAIL)}`.trimEnd());
  }

  /** Like Promise.all, but the first failure kills every child and the rest settle before it is thrown. */
  async together<T>(tasks: readonly Promise<T>[]): Promise<T[]> {
    let failure: { readonly error: unknown } | undefined;
    const guarded = tasks.map((task) =>
      task.catch((error: unknown) => {
        failure ??= { error };
        this.dispose();
        throw error;
      }),
    );
    await Promise.allSettled(guarded);
    if (failure) throw failure.error;
    return Promise.all(guarded);
  }

  dispose(): void {
    this.runner.dispose();
  }
}
