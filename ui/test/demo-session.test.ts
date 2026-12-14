import { describe, expect, it } from 'vitest';
import type { SessionCommand } from '../src/lib/session';
import { DemoSession } from '../src/workbench/demo';

const FPS = 24;
const LAST = 12 * FPS - 1;

function at(frame: number, playing: boolean): DemoSession {
  const session = new DemoSession(() => {});
  if (playing) session.execute({ type: 'play' });
  session.execute({ type: 'seekFrame', frame });
  expect(now(session)).toEqual([frame, playing]);
  return session;
}

const now = (session: DemoSession): [number, boolean] => [
  session.transportState.value.frame,
  session.transportState.value.playing,
];

describe('DemoSession transport, as the real session steps and skips', () => {
  it('a frame step pauses and truncates signed half and fractional deltas', () => {
    for (const playing of [false, true]) {
      for (const [frames, frame] of [
        [0.5, 100],
        [-0.5, 100],
        [1.5, 101],
        [-1.5, 99],
        [5, 105],
        [-5, 95],
      ] as const) {
        const session = at(100, playing);
        session.execute({ type: 'step', frames });
        expect(now(session), `step ${frames} from 100, ${playing ? 'playing' : 'paused'}`).toEqual([frame, false]);
        expect(session.transportState.value.time).toBe(frame / FPS);
      }
    }
  });

  it('a timed skip keeps playing or paused and rounds the resulting frame', () => {
    const half = 0.5 / FPS;
    for (const playing of [false, true]) {
      for (const [seconds, frame] of [
        [half, 101],
        [-half, 100],
        [0.03, 101],
        [-0.03, 99],
        [1, 124],
        [-1, 76],
        [5, 220],
        [-5, 0],
      ] as const) {
        const session = at(100, playing);
        session.execute({ type: 'skip', seconds });
        expect(now(session), `skip ${seconds} from 100, ${playing ? 'playing' : 'paused'}`).toEqual([frame, playing]);
        expect(session.transportState.value.time).toBe(frame / FPS);
      }
    }
  });

  it('stops steps and skips at the first and last frame, where a step still pauses', () => {
    const run = (session: DemoSession, command: SessionCommand): [number, boolean] => {
      session.execute(command);
      return now(session);
    };
    for (const playing of [false, true]) {
      const end = at(LAST, playing);
      expect(run(end, { type: 'skip', seconds: 10 })).toEqual([LAST, playing]);
      expect(run(end, { type: 'step', frames: 1 })).toEqual([LAST, false]);
      const start = at(0, playing);
      expect(run(start, { type: 'skip', seconds: -10 })).toEqual([0, playing]);
      expect(run(start, { type: 'step', frames: -1 })).toEqual([0, false]);
    }
  });
});
