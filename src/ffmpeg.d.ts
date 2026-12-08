export interface UrlInput {
  readonly url: string;
  readonly strictSSL?: boolean;
  readonly proxy?: string;
}

export type FfmpegInput = string | UrlInput;

export function inputArgs(input: FfmpegInput): string[];

/** A finished command: `code` -1 when it could not start or was aborted, null when it timed out or overflowed. */
export interface RunOutput {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function run(cmd: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<RunOutput>;
