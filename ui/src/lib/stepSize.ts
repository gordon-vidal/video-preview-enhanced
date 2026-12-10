import type { SessionCommand } from './session';
import type { StepSizeValue } from './host';

/** What the bar's step badge shows: its own choice, else the Ctrl+arrow size when `stepButtons` is `jump`, else one frame. */
export function resolveStepSize(
  state: StepSizeValue | null,
  mode: 'frame' | 'jump',
  ctrlJump: 'frame' | number,
): StepSizeValue {
  return state ?? (mode === 'jump' ? ctrlJump : 'frame');
}

/** The seek a step size stands for, in the direction `dir`; the step buttons and the wheel send exactly this. */
export function stepCommand(size: StepSizeValue, dir: 1 | -1): SessionCommand {
  if (size === 'frame') return { type: 'step', frames: dir };
  if (size === 'frames5') return { type: 'step', frames: dir * 5 };
  return { type: 'skip', seconds: dir * size };
}
