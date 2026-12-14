import { signal } from '@preact/signals-core';
import { describe, expect, it } from 'vitest';
import type { StepSizeControls, StepSizeValue } from '../src/lib/host';
import type { SessionCommand } from '../src/lib/session';
import { bindTransport, ownStepSize, STEP_CHOICES, stepChoice, stepCommand } from '../src/lib/transport';
import { clockAt } from './fixtures/fakeSession';

function pageStep(state: StepSizeValue | null, mode: 'frame' | 'jump' = 'frame', ctrl: 'frame' | number = 'frame') {
  const sets: StepSizeValue[] = [];
  const controls = {
    state: signal(state),
    mode: signal(mode),
    ctrlJump: signal(ctrl),
    set: (size: StepSizeValue) => {
      sets.push(size);
      controls.state.value = size;
    },
  } satisfies StepSizeControls;
  return { controls, sets };
}

function bind(stepSize: StepSizeControls, neighbour = false, playing = false) {
  const commands: SessionCommand[] = [];
  const feedback: [string, string | undefined][] = [];
  const neighbours: number[] = [];
  const clock = signal(clockAt(2.5, { playing }));
  const binding = bindTransport({
    session: { execute: (command) => void commands.push(command) },
    clock,
    stepSize,
    onNeighbour: neighbour ? (d) => void neighbours.push(d) : undefined,
    onFeedback: (label, shortcut) => void feedback.push([label, shortcut]),
  });
  return { binding, clock, commands, feedback, neighbours };
}

describe('transport binding', () => {
  it('reads playing from the page clock as it changes, with no clock of its own', () => {
    const { binding, clock, commands } = bind(ownStepSize());
    const seen: boolean[] = [];
    const stop = binding.state.subscribe((s) => void seen.push(s.playing));
    clock.value = { ...clock.value, playing: true };
    clock.value = { ...clock.value, time: 3, frame: 72 };
    clock.value = { ...clock.value, playing: false };
    stop();
    expect(seen).toEqual([false, true, true, false]);
    expect(commands).toEqual([]);
  });

  it('names the action by the clock at the moment of the click', () => {
    const { binding, clock, commands, feedback } = bind(ownStepSize());
    binding.togglePlay();
    clock.value = { ...clock.value, playing: true };
    binding.togglePlay();
    expect(commands).toEqual([{ type: 'togglePlay' }, { type: 'togglePlay' }]);
    expect(feedback).toEqual([
      ['Playing', 'Space'],
      ['Paused', 'Space'],
    ]);
  });

  it.each([
    ['frame', { type: 'step', frames: 1 }, '1f', '1 frame'],
    ['frames5', { type: 'step', frames: 5 }, '5f', '5 frames'],
    [1, { type: 'skip', seconds: 1 }, '1s', '1 second'],
    [5, { type: 'skip', seconds: 5 }, '5s', '5 seconds'],
    [10, { type: 'skip', seconds: 10 }, '10s', '10 seconds'],
  ] as const)('a %s step sends %o, shows %s and says %s', (size, command, text, name) => {
    expect(stepCommand(size, 1)).toEqual(command);
    expect(stepChoice(size)).toEqual({ value: size, text, name });
    const { binding, commands, feedback } = bind(pageStep(size).controls);
    binding.step(-1);
    binding.step(1);
    expect(commands).toEqual([stepCommand(size, -1), command]);
    expect(feedback).toEqual([
      [`Back ${name}`, ','],
      [`Forward ${name}`, '.'],
    ]);
  });

  it('takes the page-held size first, then the Ctrl+arrow size when stepButtons is jump, else one frame', () => {
    const { controls } = pageStep(null, 'jump', 5);
    const { binding } = bind(controls);
    expect(binding.state.value.step.value).toBe(5);
    controls.state.value = 'frames5';
    expect(binding.state.value.step.value).toBe('frames5');
    controls.state.value = null;
    controls.mode.value = 'frame';
    expect(binding.state.value.step.value).toBe('frame');
  });

  it('cycles the five sizes in order and hands each to the page', () => {
    const { controls, sets } = pageStep(null);
    const { binding, feedback } = bind(controls);
    for (let i = 0; i < STEP_CHOICES.length; i++) binding.cycleStepSize();
    expect(sets).toEqual(['frames5', 1, 5, 10, 'frame']);
    expect(feedback.map(([label]) => label)).toEqual([
      'Step 5 frames',
      'Step 1 second',
      'Step 5 seconds',
      'Step 10 seconds',
      'Step 1 frame',
    ]);
  });

  it('starts the cycle over from a Ctrl+arrow size that is not one of the five', () => {
    const { controls, sets } = pageStep(null, 'jump', 2);
    const { binding } = bind(controls);
    expect(binding.state.value.step).toEqual({ value: 2, text: '2s', name: '2 seconds' });
    binding.cycleStepSize();
    expect(sets).toEqual(['frame']);
  });

  it('keeps its own size when the page lends none, one frame to start', () => {
    const own = ownStepSize();
    const { binding, commands } = bind(own);
    binding.cycleStepSize();
    binding.step(1);
    expect(own.state.value).toBe('frames5');
    expect(commands).toEqual([{ type: 'step', frames: 5 }]);
  });

  it('goes to the folder neighbour through the host, or says there is none', () => {
    const withFolder = bind(ownStepSize(), true);
    withFolder.binding.neighbour(-1);
    withFolder.binding.neighbour(1);
    expect(withFolder.neighbours).toEqual([-1, 1]);
    expect(withFolder.commands).toEqual([]);
    expect(withFolder.feedback).toEqual([
      ['Previous video in folder', 'Shift+P'],
      ['Next video in folder', 'Shift+N'],
    ]);
    const without = bind(ownStepSize());
    without.binding.neighbour(1);
    expect(without.commands).toEqual([]);
    expect(without.feedback).toEqual([['No next video in this folder', undefined]]);
  });
});
