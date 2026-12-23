import { describe, expect, it } from 'vitest';
import type { DecoderFacts, Have, PortReceipt, Want } from '../../media/playback/decoder-port';
import { OperationQueue, type OpRequest } from '../../media/playback/operation-queue';

const PAUSED: OpRequest = { playing: false, rate: 1, loop: false, follow: null, hidden: false };
const ACK_MS = 1000;

const FACTS: DecoderFacts = {
  gen: 1,
  ready: true,
  presented: true,
  shown: 10,
  shownCount: 1,
  op: 1,
  frame: 10,
  frames: 120,
  playing: false,
  phase: 'paused',
  pendingSeek: true,
  stale: true,
  owesFrame: true,
  busy: true,
  waitingPicture: false,
  previewReady: false,
  laterPicture: true,
  amendable: true,
  loop: false,
};

const receipt = (frame: number, pts = frame / 30): PortReceipt => ({
  pts,
  frame,
  quality: 'full',
  gen: 1,
  sink: 1,
  revision: frame + 1,
});

/** What a decoder answers that applied `want` (null: nothing yet), its position on `landed`. */
const have = (want: Want | null, landed: PortReceipt | null = null): Have => ({
  facts: { ...FACTS, pendingSeek: landed === null },
  applied: { controls: want?.gen ?? null, pos: landed ? (want?.pos?.gen ?? null) : null },
  landed,
  stage: landed,
});

function rig() {
  let gen = 0;
  const queue = new OperationQueue({ nextGen: () => ++gen, ackTimeoutMs: ACK_MS });
  /** A step asked while the decoder says whether the one on its way takes more. */
  const step = (steps: number, now = 0, amendable = true) =>
    queue.enqueue({ ...PAUSED, step: steps }, now, true, amendable);
  /** The first step: nothing is on its way. */
  const start = (steps: number) => sent(queue.enqueue({ ...PAUSED, step: steps }, 0));
  return { queue, step, start };
}

function sent(want: Want | null): Want {
  if (!want) throw new Error('nothing was sent');
  return want;
}

const stepsOf = (want: Want | null) => want?.pos?.step?.steps ?? null;

describe('a step grows while it is on its way (media/playback/operation-queue.ts)', () => {
  it('five notches back are one request, each sent at once, that lands once five pictures back', () => {
    const { queue, step, start } = rig();
    const wants = [start(-1), ...[10, 20, 30, 40].map((now) => sent(step(-1, now)))];
    expect(wants.map(stepsOf)).toEqual([-1, -2, -3, -4, -5]);
    expect(new Set(wants.map((w) => w.pos?.request)).size).toBe(1);
    expect(new Set(wants.map((w) => w.pos?.gen)).size).toBe(5);
    const { ackedPos, dispatch } = queue.poll(have(wants[4] ?? null, receipt(5)), 50);
    expect([ackedPos?.gen, ackedPos?.frame, dispatch]).toEqual([wants[4]?.pos?.gen, 5, null]);
    expect(queue.hasPendingPos).toBe(false);
  });

  it('the late landing of the step before it grew answers nothing', () => {
    const { queue, step, start } = rig();
    const first = start(-1);
    const grown = sent(step(-1));
    expect(queue.poll(have(first, receipt(9)), 10).ackedPos).toBeNull();
    expect(queue.pendingSteps).toEqual([-2]);
    expect(queue.poll(have(grown, receipt(8)), 20).ackedPos?.frame).toBe(8);
  });

  it('keeps the picture it counts from, and names the frame it now goes to', () => {
    const { queue, step } = rig();
    const seek = sent(queue.enqueue({ ...PAUSED, pos: { frame: 50 } }, 0));
    expect(step(-1, 0, false)).toBeNull();
    const at50 = receipt(50);
    const first = sent(queue.poll(have(seek, at50), 10).dispatch);
    const grown = sent(step(-2, 20));
    expect([first.pos?.step, grown.pos?.step]).toEqual([
      { steps: -1, from: at50 },
      { steps: -3, from: at50 },
    ]);
    expect([grown.pos?.frame, queue.maskedTarget()]).toEqual([47, 47]);
  });

  it('waits when the decoder cannot take more into the step on its way', () => {
    const { queue, step, start } = rig();
    const first = start(-1);
    expect([step(-1, 10, false), step(-1, 20, false)]).toEqual([null, null]);
    const next = queue.poll(have(first, receipt(9)), 30).dispatch;
    expect(next?.pos?.step).toEqual({ steps: -2, from: receipt(9) });
  });

  it('a step the other way never nets: -3, +1 goes as -3, then +1 from where that lands', () => {
    const { queue, step, start } = rig();
    start(-1);
    const back = sent(step(-2));
    expect(step(1)).toBeNull();
    // The held +1 keeps its place: a later -1 goes after it.
    expect(step(-1)).toBeNull();
    expect(queue.pendingSteps).toEqual([-3, 1, -1]);
    const forward = queue.poll(have(back, receipt(7)), 10).dispatch;
    expect(forward?.pos?.step).toEqual({ steps: 1, from: receipt(7) });
  });

  it('Play after the steps waits until the grown step lands', () => {
    const { queue, step, start } = rig();
    start(-1);
    const grown = sent(step(-4));
    expect(queue.enqueue({ ...PAUSED, playing: true }, 10)).toBeNull();
    expect(queue.poll(have({ ...grown, pos: null }), 20).dispatch).toBeNull();
    const { ackedPos, dispatch } = queue.poll(have(grown, receipt(5)), 30);
    expect([ackedPos?.frame, dispatch?.playing, dispatch?.pos]).toEqual([5, true, null]);
  });

  it('an explicit seek supersedes the grown step, held or at once', () => {
    for (const now of [false, true]) {
      const { queue, step, start } = rig();
      start(-1);
      const grown = sent(step(-1));
      const at = queue.enqueue({ ...PAUSED, pos: { frame: 40, now } }, 10, true);
      expect(at === null).toBe(!now);
      expect(step(1, 15)).toBeNull();
      const lands = queue.poll(have(grown, receipt(8)), 20);
      expect(lands.ackedPos === null).toBe(now);
      const seek = at ?? sent(lands.dispatch);
      expect([seek.pos?.frame, seek.pos?.step]).toEqual([40, undefined]);
      expect(queue.poll(have(seek, receipt(40)), 30).dispatch?.pos?.step).toEqual({ steps: 1, from: receipt(40) });
    }
  });

  it('never renews its deadline or its one retry, and retries as the whole step', () => {
    const { queue, step, start } = rig();
    const first = start(-1);
    step(-4, 900);
    const retry = queue.poll(have(null), ACK_MS);
    expect(retry.retried).toBe(true);
    expect([retry.dispatch?.pos?.step, retry.dispatch?.pos?.request]).toEqual([
      { steps: -5, from: null },
      first.pos?.request,
    ]);
    step(-1, 1900);
    expect(queue.poll(have(null), 2 * ACK_MS).timedOut).toBe(true);
  });

  it('a hidden page holds its steps, whatever the decoder says', () => {
    const { queue, start } = rig();
    start(-1);
    queue.enqueue({ ...PAUSED, hidden: true }, 10);
    expect(queue.enqueue({ ...PAUSED, hidden: true, step: -1 }, 20, true, true)).toBeNull();
    expect(queue.pendingSteps).toEqual([-2]);
  });

  it('carries a speed asked meanwhile, and hands the whole step to a decoder that replaces this one', () => {
    const { queue, start } = rig();
    start(-1);
    queue.enqueue({ ...PAUSED, rate: 2 }, 5);
    const grown = sent(queue.enqueue({ ...PAUSED, rate: 2, step: -4 }, 10, true, true));
    expect([grown.rate, stepsOf(grown)]).toEqual([2, -5]);
    expect(queue.remaining()).toEqual({ seek: null, steps: [-5] });
    queue.dispose();
    expect(queue.poll(have(grown, receipt(5)), 20).ackedPos).toBeNull();
    expect(start(-1).pos?.step).toEqual({ steps: -1, from: null });
  });
});
