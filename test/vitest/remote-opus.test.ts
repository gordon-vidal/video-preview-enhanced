import { describe, expect, it, vi } from 'vitest';
import { RemoteOpusDecoder } from '../../media/engine/index';
import type { OpusBoot, OpusWorker } from '../../media/engine/remote-opus';
import type { RemoteAudioItem } from '../../media/engine/worker-protocol';

const opus = (t: number): RemoteAudioItem => ({
  kind: 'opus',
  t,
  head: new Uint8Array(1),
  packets: [],
  skip: 0,
  samples: 960,
});

type Ask = Parameters<OpusWorker['postMessage']>[0];

class FakeWorker implements OpusWorker {
  readonly asks: Ask[] = [];
  onmessage: OpusWorker['onmessage'] = null;
  onerror: OpusWorker['onerror'] = null;
  onAsk: () => void = () => {};
  postMessage(m: Ask): void {
    this.asks.push(m);
    this.onAsk();
  }
}

/** A decoder start that a test finishes itself; like bootDecoder, dropping it before then fails it. */
class FakeBoot implements OpusBoot {
  readonly worker = new FakeWorker();
  drops = 0;
  up!: () => void;
  private fail!: (e: Error) => void;
  readonly promise = new Promise<{ worker: OpusWorker }>((resolve, reject) => {
    this.up = () => resolve({ worker: this.worker });
    this.fail = reject;
  });
  drop(): void {
    this.drops++;
    this.fail(new Error('aborted'));
  }
}

function setup() {
  const boots: FakeBoot[] = [];
  const log = vi.fn();
  const boot = () => {
    const b = new FakeBoot();
    boots.push(b);
    return b;
  };
  return { decoder: new RemoteOpusDecoder({ boot, log }), boots, log };
}

/** A decoder whose worker runs and has `asks` decodes in flight. */
async function running(asks: number) {
  const made = setup();
  const results = Array.from({ length: asks }, (_, i) => made.decoder.decode([opus(i)]));
  const [boot] = made.boots;
  if (!boot) throw new Error('no worker started');
  const { worker } = boot;
  const allAsked = new Promise<void>((resolve) => {
    worker.onAsk = () => {
      if (worker.asks.length === asks) resolve();
    };
  });
  boot.up();
  await allAsked;
  return { ...made, boot, worker, results };
}

describe('RemoteOpusDecoder', () => {
  it('starts one worker, with the first sound', async () => {
    const { decoder, boots } = setup();
    expect(boots).toHaveLength(0);
    void decoder.decode([opus(0)]);
    void decoder.decode([opus(1)]);
    expect(boots).toHaveLength(1);
  });

  it('gives each caller the answer to its own request, in any order', async () => {
    const { worker, results, log } = await running(2);
    worker.onmessage?.({ data: { type: 'remoteAudio', id: 2, audio: ['second'] } });
    worker.onmessage?.({ data: { type: 'remoteAudio', id: 1, audio: ['first'] } });
    expect(await Promise.all(results)).toEqual([['first'], ['second']]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('fails only the request the worker reports, and ignores answers nobody waits for', async () => {
    const { worker, results } = await running(2);
    worker.onmessage?.({ data: { type: 'error', where: 'remoteAudio', id: 1, message: 'bad packet' } });
    worker.onmessage?.({ data: { type: 'log', msg: 'x' } });
    worker.onmessage?.({ data: { type: 'remoteAudio', id: 9, audio: [] } });
    worker.onmessage?.({ data: { type: 'remoteAudio', id: 2, audio: ['ok'] } });
    await expect(results[0]).rejects.toThrow('bad packet');
    expect(await results[1]).toEqual(['ok']);
  });

  it('fails every request in flight when the worker itself fails', async () => {
    const { worker, results } = await running(2);
    worker.onerror?.({ message: 'crashed' });
    const settled = await Promise.allSettled(results);
    expect(settled.map((r) => r.status)).toEqual(['rejected', 'rejected']);
  });

  it('dispose drops the worker once and answers what is in flight with no sound', async () => {
    const { decoder, boot, results } = await running(2);
    decoder.dispose();
    decoder.dispose();
    expect(await Promise.all(results)).toEqual([[], []]);
    expect(boot.drops).toBe(1);
    expect(await decoder.decode([opus(3)])).toEqual([]);
  });

  it('dispose while the worker is ready but not yet asked: no request goes out', async () => {
    const { decoder, boots } = setup();
    const result = decoder.decode([opus(0)]);
    boots[0]?.up();
    decoder.dispose();
    expect(await result).toEqual([]);
    expect(boots[0]?.worker.asks).toEqual([]);
  });

  it('dispose during the start aborts it, and dispose without any sound starts nothing', async () => {
    const { decoder, boots } = setup();
    const result = decoder.decode([opus(0)]);
    decoder.dispose();
    await expect(result).rejects.toThrow('aborted');
    const idle = setup();
    idle.decoder.dispose();
    expect([boots.length, idle.boots.length]).toEqual([1, 0]);
  });
});
