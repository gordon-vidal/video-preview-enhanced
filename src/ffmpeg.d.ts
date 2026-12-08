export interface UrlInput {
  readonly url: string;
  readonly strictSSL?: boolean;
  readonly proxy?: string;
}

export type FfmpegInput = string | UrlInput;

/** code: null when killed, -1 when it did not start or was aborted. */
export interface RunOutput {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export function inputArgs(input: FfmpegInput): string[];

export function run(cmd: string, args: readonly string[], timeoutMs?: number, signal?: AbortSignal): Promise<RunOutput>;

export function isPlaylistFile(file: string): Promise<boolean>;

export function lowerPriority<P extends { readonly pid?: number | undefined } | null | undefined>(proc: P): P;
