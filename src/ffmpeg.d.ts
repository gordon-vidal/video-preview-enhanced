export interface UrlInput {
  readonly url: string;
  readonly strictSSL?: boolean;
  readonly proxy?: string;
}

export type FfmpegInput = string | UrlInput;

export function inputArgs(input: FfmpegInput): string[];
