import { computed } from '@preact/signals-core';
import { describe, expect, it } from 'vitest';
import type { StepSizeControls, StepSizeValue } from '../src/lib/host';
import type { SessionCommand } from '../src/lib/session';
import { StageWheel } from '../src/lib/stageWheel';
import {
  bindTransport,
  currentStepSize,
  ownStepSize,
  STEP_CHOICES,
  stepChoice,
  stepCommand,
} from '../src/lib/transport';
import { clockAt, fakeSession } from './fixtures/fakeSession';
import { pageSignal } from './fixtures/pageSignals';

function pageStep(state: StepSizeValue | null, mode: 'frame' | 'jump' = 'frame', ctrl: 'frame' | number = 'frame') {
  const sets: StepSizeValue[] = [];
  const controls = {
    state: pageSignal(state),
    mode: pageSignal(mode),
    ctrlJump: pageSignal(ctrl),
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
  const clock = pageSignal(clockAt(2.5, { playing }));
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
  it('runs against signals the page owns, which a UI computed cannot track', () => {
    const clock = pageSignal(clockAt(0));
    const playing = computed(() => clock.value.playing);
    expect(playing.value).toBe(false);
    clock.value = { ...clock.value, playing: true };
    expect(playing.value).toBe(false);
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

  it('steps by the page-held size first, then the Ctrl+arrow size when stepButtons is jump, else one frame', () => {
    const { controls } = pageStep(null, 'jump', 5);
    const { binding, commands } = bind(controls);
    expect(currentStepSize(controls)).toBe(5);
    binding.step(1);
    controls.state.value = 'frames5';
    expect(currentStepSize(controls)).toBe('frames5');
    binding.step(1);
    controls.state.value = null;
    controls.mode.value = 'frame';
    expect(currentStepSize(controls)).toBe('frame');
    binding.step(1);
    expect(commands).toEqual([
      { type: 'skip', seconds: 5 },
      { type: 'step', frames: 5 },
      { type: 'step', frames: 1 },
    ]);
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
    expect(stepChoice(currentStepSize(controls))).toEqual({ value: 2, text: '2s', name: '2 seconds' });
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

const NTSC = 30000 / 1001;

/** The real session at 29.97 fps, 300 frames, at `frame`, playing or paused. */
function realAt(frame: number, playing: boolean) {
  const session = fakeSession({ fps: NTSC, frames: 300 });
  if (playing) session.apply({ type: 'play' });
  session.apply({ type: 'seekFrame', frame });
  const clock = computed(() => {
    const t = session.transport.value;
    return clockAt(t.time, { frame: t.frame, fps: t.fps, playing: t.playing, frames: t.maxFrame + 1 });
  });
  const now = () => [session.transport.value.frame, session.transport.value.playing];
  expect(now()).toEqual([frame, playing]);
  return { session, clock, now };
}

/** A session whose `execute` needs its receiver, as a class-based controller does. */
class ReceiverSession {
  constructor(private readonly inner: { apply(command: SessionCommand): void }) {}
  execute(command: SessionCommand): void {
    this.inner.apply(command);
  }
}

function wheelAt(frame: number, playing: boolean, size: StepSizeValue | null, shift = false, deltaY = 40) {
  const real = realAt(frame, playing);
  const event = new WheelEvent('wheel', { deltaY, shiftKey: shift, cancelable: true });
  new StageWheel().handle(event, 'editor', {
    kind: 'single',
    dragging: false,
    transport: real.session.transport.value,
    jump: { wheel: 'frame', wheelShift: size === 'frames5' || size === null ? 'frame' : size },
    barStep: (dir) => (size === null ? null : stepCommand(size, dir)),
    geometry: { zoomAt: () => {}, overPicture: () => true },
    execute: (command) => real.session.execute(command),
  });
  return real;
}

describe('transport on the real session at 29.97 fps', () => {
  it.each([
    ['frame', false, [101, false], [99, false]],
    ['frame', true, [101, false], [99, false]],
    ['frames5', true, [105, false], [95, false]],
    [1, false, [130, false], [70, false]],
    [1, true, [130, true], [70, true]],
    [5, true, [250, true], [0, true]],
    [10, false, [299, false], [0, false]],
  ] as const)('a %s step from frame 100 (playing %s) lands on %o forward and %o back', (size, playing, fwd, back) => {
    for (const [dir, expected] of [
      [1, fwd],
      [-1, back],
    ] as const) {
      const real = realAt(100, playing);
      const { step } = bindTransport({
        session: new ReceiverSession(real.session),
        clock: real.clock,
        stepSize: pageStep(size).controls,
      });
      step(dir);
      expect(real.now()).toEqual(expected);
    }
  });

  it.each([
    ['frame', 101, 99],
    ['frames5', 105, 95],
    [1, 130, 70],
    [5, 250, 0],
    [10, 299, 0],
  ] as const)('the paused wheel at a %s bar step lands where the bar does: %i down, %i up', (size, down, up) => {
    expect(wheelAt(100, false, size).now()).toEqual([down, false]);
    expect(wheelAt(100, false, size, false, -40).now()).toEqual([up, false]);
  });

  it('stops at the first and last frame; a frame step there still pauses', () => {
    for (const [frame, dir] of [
      [299, 1],
      [0, -1],
    ] as const) {
      const skip = realAt(frame, true);
      bindTransport({ session: skip.session, clock: skip.clock, stepSize: pageStep(10).controls }).step(dir);
      expect(skip.now()).toEqual([frame, true]);
      const step = realAt(frame, true);
      bindTransport({ session: step.session, clock: step.clock, stepSize: pageStep('frame').controls }).step(dir);
      expect(step.now()).toEqual([frame, false]);
    }
  });

  it('plays and pauses through its receiver and names the action by the session clock', () => {
    const real = realAt(100, false);
    const feedback: string[] = [];
    const { togglePlay } = bindTransport({
      session: new ReceiverSession(real.session),
      clock: real.clock,
      stepSize: ownStepSize(),
      onFeedback: (label) => void feedback.push(label),
    });
    togglePlay();
    expect(real.now()).toEqual([100, true]);
    togglePlay();
    expect(real.now()).toEqual([100, false]);
    expect(feedback).toEqual(['Playing', 'Paused']);
  });

  it('Shift+wheel skips by jump.wheelShift and keeps playing, or steps a frame and pauses', () => {
    expect(wheelAt(100, true, 1, true).now()).toEqual([130, true]);
    expect(wheelAt(100, true, 1, true, -40).now()).toEqual([70, true]);
    expect(wheelAt(100, true, 'frame', true).now()).toEqual([101, false]);
    expect(wheelAt(100, false, null).now()).toEqual([101, false]);
  });
});
