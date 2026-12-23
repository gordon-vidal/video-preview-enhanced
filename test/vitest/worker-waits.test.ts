import { describe, expect, it } from 'vitest';
import { WorkerWaits } from '../../media/engine/index';
import type { WorkerEvent } from '../../media/engine/worker-protocol';

const audio = (id: number): WorkerEvent => ({ type: 'audioSelected', id, audio: 'soft', rewound: true });
const failed = (where: string): WorkerEvent => ({ type: 'error', where, message: `${where} failed` });

function setup() {
  const player = { disposed: false };
  const waits = new WorkerWaits(() => player.disposed);
  const dispose = () => {
    player.disposed = true;
    waits.dispose();
  };
  /** Runs an operation that asks for a sound track; `asked` settles once its request waits for the answer. */
  const select = () => {
    let begin = () => {};
    const asked = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const done = waits.run(() => {
      const reply = waits.wait('audioSelected', 'selectAudio');
      begin();
      return reply;
    });
    return { asked, done };
  };
  return { waits, dispose, select };
}

describe('WorkerWaits', () => {
  it('gives an answer to the oldest request for it and leaves the others waiting', async () => {
    const { waits } = setup();
    const first = waits.wait('audioSelected', 'selectAudio');
    const second = waits.wait('audioSelected', 'selectAudio');
    waits.settle(audio(1));
    expect(waits.pending).toBe(1);
    waits.settle(audio(2));
    expect([(await first).id, (await second).id]).toEqual([1, 2]);
  });

  it('rejects on the error of its own command only', async () => {
    const { waits } = setup();
    const sub = waits.wait('subSelected', 'selectSub');
    waits.settle(failed('selectAudio'));
    waits.settle({ type: 'log', msg: 'x' });
    expect(waits.pending).toBe(1);
    waits.settle(failed('selectSub'));
    await expect(sub).rejects.toThrow('selectSub failed');
  });

  it('runs operations one after another, also after one failed', async () => {
    const { waits, select } = setup();
    const order: string[] = [];
    const first = select();
    const second = waits.run(async () => order.push('second'));
    await first.asked;
    expect([waits.pending, order]).toEqual([1, []]);
    waits.settle(failed('selectAudio'));
    await expect(first.done).rejects.toThrow('selectAudio failed');
    await second;
    expect(order).toEqual(['second']);
  });

  it('dispose rejects the operation waiting for its answer and never starts the queued one', async () => {
    const { waits, dispose, select } = setup();
    let started = false;
    const first = select();
    const queued = waits.run(async () => {
      started = true;
    });
    await first.asked;
    expect(waits.pending).toBe(1);
    dispose();
    await expect(first.done).rejects.toMatchObject({ message: 'player disposed', disposed: true });
    await expect(queued).rejects.toMatchObject({ disposed: true });
    expect([started, waits.pending]).toEqual([false, 0]);
  });

  it('takes no request after dispose, and an operation then sees it at its next check', async () => {
    const { waits, dispose } = setup();
    expect(() => waits.assertLive()).not.toThrow();
    dispose();
    await expect(waits.wait('subSelected', 'selectSub')).rejects.toMatchObject({ disposed: true });
    expect(() => waits.assertLive()).toThrow('player disposed');
    expect(waits.pending).toBe(0);
  });
});
