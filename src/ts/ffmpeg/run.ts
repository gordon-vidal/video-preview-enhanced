import { ProcessRunner, type RunResult } from '../process-runner';

// Below-normal priority: several decodes at normal made the cursor lag on Windows. Never for the speed checks (bench/).
export { lowerPriority } from '../platform/process/media-process-host';

/** code: null when killed, -1 when it did not start or was aborted. */
export interface RunOutput {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunTool = (
  cmd: string,
  args: readonly string[],
  timeoutMs?: number,
  signal?: AbortSignal,
) => Promise<RunOutput>;

/** Drops user info, query and fragment from every URL in an error text: signed links carry secrets there. */
export function redactErrorUrls(text: string): string {
  return text.replace(/\b([a-z][a-z\d+.-]*:\/\/)([^\s"<>]+)/gi, (_url, scheme: string, rest: string) => {
    // A single quote can appear inside a URL as well as around it in an error message.
    const quote = rest.endsWith("'") ? "'" : '';
    const address = quote ? rest.slice(0, -1) : rest;
    return scheme + (address.replace(/^[^/?#]*@/, '').split(/[?#]/, 1)[0] ?? '') + quote;
  });
}

/** The ProcessRunner outcome as the legacy { code, stdout, stderr } triple, with URLs redacted from stderr. */
export function toRunOutput(r: RunResult): RunOutput {
  switch (r.kind) {
    case 'exited':
      return { code: r.code, stdout: r.stdout, stderr: redactErrorUrls(r.stderr) };
    case 'spawnFailed':
      return { code: -1, stdout: r.stdout, stderr: redactErrorUrls(String(r.error)) };
    case 'aborted':
      return { code: -1, stdout: r.stdout, stderr: 'AbortError: The operation was aborted' };
    case 'timedOut':
    case 'outputLimit':
      return { code: null, stdout: r.stdout, stderr: redactErrorUrls(r.stderr) };
  }
}

// Built at load and again on activateRunner(): each runner takes child_process.spawn as it is at that moment.
let runner = new ProcessRunner();

/** For activate(): commands run on the returned runner until its dispose() kills them and refuses new ones. */
export function activateRunner(): ProcessRunner {
  runner = new ProcessRunner();
  return runner;
}

export async function run(
  cmd: string,
  args: readonly string[],
  timeoutMs = 30000,
  signal?: AbortSignal,
): Promise<RunOutput> {
  return toRunOutput(await runner.run({ command: cmd, args, timeoutMs, signal }));
}
