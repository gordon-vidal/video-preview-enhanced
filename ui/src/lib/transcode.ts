import type { ReadonlySignal } from '@preact/signals-core';

export interface TranscodeStatus {
  readonly active: boolean;
  /** Current transcoded stream height (e.g. 1080); 0 when inactive. */
  readonly height: number;
  /** Locked target height (0 = Auto). */
  readonly resolution: number;
  readonly defaultResolution: number;
  readonly sourceHeight: number;
  /** Max bitrate cap in Mb/s (0 = Auto). Unclamped above slider max. */
  readonly maxBitrateMbps: number;
  /** Encoder/pipeline summary when active (e.g. "NVENC H.264 · 1080p · 8.2 Mb/s"). */
  readonly pipeline?: string;
}

export interface TranscodeControls {
  readonly state: ReadonlySignal<TranscodeStatus>;
  setResolution(height: number): void;
  saveDefaultResolution(height: number): void;
  setMaxBitrate(mbps: number): void;
  useOriginal(): void;
}

export const TRANSCODE_RESOLUTIONS = [0, 2160, 1440, 1080, 720, 480, 360, 240, 144] as const;
export const TRANSCODE_SLIDER_MIN = 1;
export const TRANSCODE_SLIDER_MAX = 60;
