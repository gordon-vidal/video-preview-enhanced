import type { PlaybackClockSnapshot } from '../../lib/clock';
import { effectiveDuration, formatClock, formatTimecode } from '../../lib/clock';
import type { StepSizeControls } from '../../lib/host';
import { currentStepSize, ownStepSize, STEP_CHOICES, stepChoice } from '../../lib/transport';

/** The touch bar's optional controls, most important first: this order decides what moves to the sheet. */
export const TOUCH_CONTROLS = ['time', 'step', 'volume', 'full', 'zoom', 'speed', 'ruler'] as const;
export type TouchControlId = (typeof TOUCH_CONTROLS)[number];

export const UPPER_ROW: ReadonlySet<TouchControlId> = new Set(['time', 'step', 'zoom', 'speed']);

const READOUTS = ['Time', 'Timecode', 'Frames'] as const;

/** What the bar and the sheet share, so a control behaves the same wherever it has room. */
export class TouchControls {
  readonly steps: StepSizeControls = ownStepSize();
  readonly #feedback: (label: string) => void;
  #readout = $state<0 | 1 | 2>(0);
  /** null: open where it does not cover the picture. */
  #rulerWanted = $state<boolean | null>(null);
  readonly #rulerFits: () => boolean;
  readonly #rulerReplaced: () => boolean;
  /** The match bar has the ruler's place. */
  readonly rulerReplaced = $derived.by(() => this.#rulerReplaced());
  readonly rulerOpen = $derived.by(() => !this.rulerReplaced && (this.#rulerWanted ?? this.#rulerFits()));

  constructor(feedback: (label: string) => void, rulerFits: () => boolean, rulerReplaced: () => boolean) {
    this.#feedback = feedback;
    this.#rulerFits = rulerFits;
    this.#rulerReplaced = rulerReplaced;
  }

  readonly feedback = (label: string): void => this.#feedback(label);

  toggleRuler(): void {
    this.#rulerWanted = !this.rulerOpen;
  }

  nextStepSize(): void {
    const next = STEP_CHOICES[(STEP_CHOICES.indexOf(currentStepSize(this.steps)) + 1) % STEP_CHOICES.length]!;
    this.steps.set(next);
    this.#feedback(`Step ${stepChoice(next).name}`);
  }

  nextReadout(): void {
    this.#readout = ((this.#readout + 1) % 3) as 0 | 1 | 2;
    this.#feedback(`Readout: ${READOUTS[this.#readout]}`);
  }

  readout(snap: PlaybackClockSnapshot): string {
    if (this.#readout === 1)
      return `${formatTimecode(snap.frame, snap.fps)} / ${formatTimecode(Math.max(0, snap.frames - 1), snap.fps)}`;
    if (this.#readout === 2) return `f${Math.round(snap.frame)} / ${Math.round(snap.frames)}`;
    return `${formatClock(snap.time)} / ${formatClock(effectiveDuration(snap))}`;
  }
}
