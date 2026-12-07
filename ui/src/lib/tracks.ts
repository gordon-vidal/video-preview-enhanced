import type { ReadonlySignal } from '@preact/signals-core';

export interface AudioTrackItem {
  readonly id: string | number;
  readonly label: string;
  /** Short badge for the bar (e.g. "EN", "JA"). */
  readonly short?: string;
  /** Secondary detail (e.g. "AAC 5.1"). */
  readonly detail?: string;
}

export interface SubtitleTrackItem {
  readonly id: string | number;
  readonly label: string;
  /** Short badge for the bar (e.g. "EN", "JA"). */
  readonly short?: string;
  readonly detail?: string;
}

export interface TracksState {
  readonly audio: readonly AudioTrackItem[];
  readonly activeAudioId: string | number | null;
  readonly subtitles: readonly SubtitleTrackItem[];
  readonly activeSubtitleId: string | number | null;
  /** Subtitle offset in seconds. */
  readonly subtitleDelaySec: number;
}

export interface TrackControls {
  readonly state: ReadonlySignal<TracksState>;
  selectAudio(id: string | number): void;
  selectSubtitle(id: string | number | null): void;
  adjustSubtitleDelay(deltaSec: number): void;
  loadSubtitleFile?(): void;
}
