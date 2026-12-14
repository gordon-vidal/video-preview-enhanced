import { computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { PlaybackClockSnapshot } from './clock';
import type { StepSizeControls, StepSizeValue } from './host';
import type { Direction, ISessionController, SessionCommand } from './session';
import { SHORTCUT_LABELS } from './shortcuts';

/** What the bar's step badge shows: its own choice, else the Ctrl+arrow size when `stepButtons` is `jump`, else one frame. */
export function resolveStepSize(
  state: StepSizeValue | null,
  mode: 'frame' | 'jump',
  ctrlJump: 'frame' | number,
): StepSizeValue {
  return state ?? (mode === 'jump' ? ctrlJump : 'frame');
}

/** The seek a step size stands for, in the direction `dir`; the step buttons and the wheel send exactly this. */
export function stepCommand(size: StepSizeValue, dir: Direction): SessionCommand {
  if (size === 'frame') return { type: 'step', frames: dir };
  if (size === 'frames5') return { type: 'step', frames: dir * 5 };
  return { type: 'skip', seconds: dir * size };
}

/** The step badge cycles through these, in order. */
export const STEP_CHOICES: readonly StepSizeValue[] = ['frame', 'frames5', 1, 5, 10];

export interface StepChoice {
  readonly value: StepSizeValue;
  /** The badge: `1f`, `5f`, `1s`. */
  readonly text: string;
  /** Spoken and shown in feedback: `1 frame`, `5 seconds`. */
  readonly name: string;
}

export function stepChoice(value: StepSizeValue): StepChoice {
  if (value === 'frame') return { value, text: '1f', name: '1 frame' };
  if (value === 'frames5') return { value, text: '5f', name: '5 frames' };
  return { value, text: `${value}s`, name: value === 1 ? '1 second' : `${value} seconds` };
}

/** A step size the bar keeps for itself when the page lends none: one frame until the badge changes it. */
export function ownStepSize(): StepSizeControls {
  const state = signal<StepSizeValue | null>(null);
  return {
    state,
    mode: signal<'frame' | 'jump'>('frame'),
    ctrlJump: signal<'frame' | number>('frame'),
    set: (size) => {
      state.value = size;
    },
  };
}

export interface TransportControlsState {
  /** The page's playback clock says so: the binding keeps no clock of its own. */
  readonly playing: boolean;
  readonly step: StepChoice;
}

export interface TransportBindingDeps {
  readonly session: Pick<ISessionController, 'execute'>;
  readonly clock: ReadonlySignal<PlaybackClockSnapshot>;
  readonly stepSize: StepSizeControls;
  /** The previous (-1) or next (1) video in the folder; absent when there is none. */
  readonly onNeighbour?: ((direction: Direction) => void) | undefined;
  readonly onFeedback?: ((label: string, shortcut?: string) => void) | undefined;
}

/** Play, pause, step and the folder neighbours: what any transport control reads and runs. */
export interface TransportBinding {
  readonly state: ReadonlySignal<TransportControlsState>;
  togglePlay(): void;
  step(direction: Direction): void;
  cycleStepSize(): void;
  neighbour(direction: Direction): void;
}

export function bindTransport(deps: TransportBindingDeps): TransportBinding {
  const { session, clock, stepSize, onNeighbour, onFeedback } = deps;
  const size = computed(() => resolveStepSize(stepSize.state.value, stepSize.mode.value, stepSize.ctrlJump.value));
  const state = computed<TransportControlsState>(() => ({
    playing: clock.value.playing,
    step: stepChoice(size.value),
  }));
  return {
    state,
    togglePlay: () => {
      const label = clock.peek().playing ? 'Paused' : 'Playing';
      session.execute({ type: 'togglePlay' });
      onFeedback?.(label, SHORTCUT_LABELS.playPause);
    },
    step: (direction) => {
      const current = size.peek();
      session.execute(stepCommand(current, direction));
      const name = stepChoice(current).name;
      if (direction === 1) onFeedback?.(`Forward ${name}`, SHORTCUT_LABELS.stepForward);
      else onFeedback?.(`Back ${name}`, SHORTCUT_LABELS.stepBack);
    },
    cycleStepSize: () => {
      const next = STEP_CHOICES[(STEP_CHOICES.indexOf(size.peek()) + 1) % STEP_CHOICES.length]!;
      stepSize.set(next);
      onFeedback?.(`Step ${stepChoice(next).name}`);
    },
    neighbour: (direction) => {
      const word = direction === 1 ? 'Next' : 'Previous';
      if (!onNeighbour) {
        onFeedback?.(`No ${word.toLowerCase()} video in this folder`);
        return;
      }
      onNeighbour(direction);
      onFeedback?.(
        `${word} video in folder`,
        direction === 1 ? SHORTCUT_LABELS.nextVideo : SHORTCUT_LABELS.previousVideo,
      );
    },
  };
}
