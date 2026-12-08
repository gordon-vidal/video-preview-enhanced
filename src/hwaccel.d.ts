export interface BitrateVideo {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly bitRate?: number;
}

export const CLASS_PIXELS: Readonly<Record<string, number | undefined>>;
export const TYPICAL_BPP: number;
export function depthOf(pixFmt: string | undefined, codec: string | undefined): number;
export function classOf(codec: string | undefined, depth: number, width: number, height: number): string;
export function videoBpp(v: BitrateVideo): number;
export function bitrateFactor(method: string, clipBpp: number | undefined, v: BitrateVideo): number;
