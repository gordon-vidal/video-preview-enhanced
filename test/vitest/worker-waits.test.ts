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
  return { waits, dispose };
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
    const { waits } = setup();
    const order: string[] = [];
    const first = waits.run(async () => {
      order.push('first');
      await waits.wait('audioSelected', 'selectAudio');
      order.push('first done');
      throw new Error('no');
    });
    const second = waits.run(async () => order.push('second'));
    await Promise.resolve();
    await expect.poll(() => waits.pending).toBe(1);
    expect(order).toEqual(['first']);
    waits.settle(audio(1));
    await expect(first).rejects.toThrow('no');
    await second;
    expect(order).toEqual(['first', 'first done', 'second']);
  });

  it('dispose rejects the operation waiting for its answer and never starts the queued one', async () => {
    const { waits, dispose } = setup();
    let started = false;
    const first = waits.run(() => waits.wait('audioSelected', 'selectAudio'));
    const queued = waits.run(async () => {
      started = true;
    });
    await expect.poll(() => waits.pending).toBe(1);
    dispose();
    await expect(first).rejects.toMatchObject({ message: 'player disposed', disposed: true });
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
