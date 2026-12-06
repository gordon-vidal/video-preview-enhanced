import type { ReadonlySignal } from '@preact/signals-core';
import type { SubtitleBackground, SubtitleLook } from './session';

export { SUB_SIZE_MAX, SUB_SIZE_MIN, SUB_SIZE_STEP } from '../../../media/session/subtitles/SubtitleSettings';

/** The part of media/session/subtitles/SubtitleSettings.ts the ⚙ panel drives; subtitles are not a SessionCommand. */
export interface SubtitleControls {
  readonly state: ReadonlySignal<SubtitleLook>;
  adjustSize(steps: number): void;
  setBackground(background: SubtitleBackground): void;
}
