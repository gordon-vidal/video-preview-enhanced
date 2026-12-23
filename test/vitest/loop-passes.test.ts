import { describe, expect, it } from 'vitest';
import { judgeLoop } from '../lib/loop-passes.js';

const A = 15;
const B = 18;
const FRAME_MS = 100;
const WINDOW_MS = 150;

interface Draw {
  n: number | null;
  ms: number;
  windowMs: number;
  loudest: boolean;
}

/** Passes A..B; `pass` may change one pass's frames or sound. The analyser hears the last WINDOW_MS. */
function drawn(
  passes: number,
  pass: (i: number) => { frames?: (number | null)[]; silent?: boolean } = () => ({}),
): Draw[] {
  const out: Draw[] = [];
  let tail = false;
  for (let i = 0; i < passes; i++) {
    const { frames = [15, 16, 17, 18], silent = false } = pass(i);
    for (const [k, n] of frames.entries()) {
      out.push({
        n,
        ms: out.length * FRAME_MS,
        windowMs: WINDOW_MS,
        loudest: !silent || (tail && k * FRAME_MS < WINDOW_MS),
      });
    }
    tail = !silent;
  }
  return out;
}

const judge = (presented: Draw[], screen: number[] = [A, B]) =>
  judgeLoop({ a: A, b: B, passes: 3, presented, screen, heard: (s: boolean) => s });

describe('A–B loop verdict', () => {
  it('passes whole passes that start on A, end on B and sound', () => {
    expect(() => judge(drawn(5))).not.toThrow();
  });
  it('does not count the paused picture at B drawn again before the first pass', () => {
    expect(() => judge([{ n: B, ms: -FRAME_MS, windowMs: WINDOW_MS, loudest: false }, ...drawn(5)])).not.toThrow();
  });
  it('passes a pass that dropped a middle frame', () => {
    expect(() => judge(drawn(5, (i) => (i === 2 ? { frames: [15, 17, 18] } : {})))).not.toThrow();
  });
  it.each([0, 2])('fails a pass %i drawn without its first frame', (bad) => {
    expect(() => judge(drawn(5, (i) => (i === bad ? { frames: [16, 17, 18] } : {})))).toThrow(
      `pass ${bad + 1} runs 16,17,18`,
    );
  });
  it('fails a pass drawn without its last frame', () => {
    expect(() => judge(drawn(5, (i) => (i === 2 ? { frames: [15, 16, 17] } : {})))).toThrow('pass 3 runs 15,16,17');
  });
  it.each([14, 19, null])('fails a drawn picture %s', (n) => {
    expect(() => judge(drawn(5, (i) => (i === 2 ? { frames: [15, 16, n, 18] } : {})))).toThrow(
      'drawn pictures outside 15..18',
    );
  });
  it('fails a screen picture outside the range', () => {
    expect(() => judge(drawn(5), [A, B + 1])).toThrow('screen pictures outside 15..18');
  });
  it('fails a silent pass even while the analyser still hears the pass before it', () => {
    expect(() => judge(drawn(5, (i) => (i === 2 ? { silent: true } : {})))).toThrow('pass 3 is silent');
  });
  it('fails when too few whole passes were drawn', () => {
    expect(() => judge(drawn(3))).toThrow('2 whole passes drawn');
  });
});
