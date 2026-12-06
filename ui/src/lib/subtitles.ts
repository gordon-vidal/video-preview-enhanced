import type { ReadonlySignal } from '@preact/signals-core';
import type { SubtitleBackground, SubtitleLook } from './session';

/** SessionPrefs.subSize's range; SubtitleSettings clamps every write, these only disable the stepper ends. */
export const SUB_SIZE_MIN = 50;
export const SUB_SIZE_MAX = 250;

/** The part of media/session/subtitles/SubtitleSettings.ts the ⚙ panel drives; subtitles are not a SessionCommand. */
export interface SubtitleControls {
  readonly state: ReadonlySignal<SubtitleLook>;
  adjustSize(steps: number): void;
  setBackground(background: SubtitleBackground): void;
}
