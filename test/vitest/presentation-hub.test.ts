/// <reference lib="dom" />
import { describe, expect, it } from 'vitest';
import { NullVideoSink, type PresentationMeta } from '../../media/engine/video-sink';
import { PresentationHub } from '../../media/page/PresentationHub';
import type { StepAdjacency } from '../../media/playback/decoder-port';

const META: PresentationMeta = {
  pts: 0,
  srcPts: null,
  sourceTime: 0,
  frame: 0,
  width: 1920,
  height: 1080,
  sourceWidth: 1920,
  sourceHeight: 1080,
  rotation: 0,
  quality: 'full',
  gen: 1,
};

class FakeDecoder {
  readonly sink = new NullVideoSink();
  constructor(private readonly stepAdjacency: StepAdjacency = 'exact') {}
  portInfo(): { stepAdjacency: StepAdjacency } {
    return { stepAdjacency: this.stepAdjacency };
  }
  onPresented(listener: () => void): () => void {
    return this.sink.onPresented(listener);
  }
  committedPicture() {
    return this.sink.committed();
  }
  show(meta: Partial<PresentationMeta> = {}): void {
    this.sink.presentYuv({ width: 2, height: 2 }, { ...META, ...meta });
  }
}

function rig() {
  const lines: string[] = [];
  const hub = new PresentationHub((line) => lines.push(line));
  const seen: (number | null)[] = [];
  const watch = (id = 'a') => hub.onPicture(id, () => seen.push(hub.picture(id)?.sourceTime ?? null));
  return { hub, seen, watch, lines };
}

describe('PresentationHub', () => {
  it('pokes in the turn a picture is drawn, when the committed picture is already the new one', () => {
    const { hub, seen, watch } = rig();
    const decoder = new FakeDecoder();
    hub.attach('a', decoder);
    watch();
    decoder.show({ sourceTime: 1 });
    decoder.show({ sourceTime: 2 });
    expect(seen).toEqual([1, 2]);
  });

  it('keeps a watcher through a decoder replacement: bare while there is none, then on the new one only', () => {
    const { hub, seen, watch } = rig();
    const old = new FakeDecoder();
    hub.attach('a', old);
    old.show({ sourceTime: 1 });
    watch();
    hub.detach('a');
    expect(hub.picture('a')).toBeNull();
    const next = new FakeDecoder();
    hub.attach('a', next);
    next.show({ sourceTime: 5 });
    old.show({ sourceTime: 9 });
    expect(seen).toEqual([null, null, 5]);
    expect(old.sink.listenerCount).toBe(0);
  });

  it('serves a watcher that came before the clip had a decoder, and only for its own clip', () => {
    const { hub, seen, watch } = rig();
    watch('b');
    const [a, b] = [new FakeDecoder(), new FakeDecoder()];
    hub.attach('a', a);
    hub.attach('b', b);
    seen.length = 0;
    a.show({ sourceTime: 1 });
    b.show({ sourceTime: 2 });
    expect(seen).toEqual([2]);
  });

  it.each([
    ['exact', null, 'source'],
    ['unavailable', null, 'source'],
    ['resampled', null, 'resampled'],
    ['resampled', 0.04, 'source'],
  ] as const)('calls %s stepping with source time %s "%s" timing', (adjacency, srcPts, timing) => {
    const { hub } = rig();
    const decoder = new FakeDecoder(adjacency);
    hub.attach('a', decoder);
    expect(hub.picture('a')).toBeNull();
    decoder.show({ srcPts });
    expect(hub.picture('a')?.timing).toBe(timing);
  });

  it('logs a watcher that throws and still tells the others', () => {
    const { hub, seen, watch, lines } = rig();
    const decoder = new FakeDecoder();
    hub.attach('a', decoder);
    hub.onPicture('a', () => {
      throw new Error('bad overlay');
    });
    watch();
    decoder.show({ sourceTime: 3 });
    expect(seen).toEqual([3]);
    expect(lines).toEqual(['picture watcher of a: Error: bad overlay']);
  });

  it('stops telling a watcher that left, also one that leaves during a poke', () => {
    const { hub, seen, watch } = rig();
    const decoder = new FakeDecoder();
    hub.attach('a', decoder);
    const off = watch();
    const once = hub.onPicture('a', () => once());
    decoder.show({ sourceTime: 1 });
    off();
    off();
    decoder.show({ sourceTime: 2 });
    expect(seen).toEqual([1]);
  });

  it('a dispose lets go of every decoder and watcher, twice over', () => {
    const { hub, seen, watch } = rig();
    const decoders = [new FakeDecoder(), new FakeDecoder()];
    decoders.forEach((d, i) => {
      hub.attach(String(i), d);
      watch(String(i));
    });
    hub.dispose();
    hub.dispose();
    for (const d of decoders) d.show();
    expect(seen).toEqual([]);
    expect(decoders.map((d) => d.sink.listenerCount)).toEqual([0, 0]);
    expect(hub.picture('0')).toBeNull();
  });
});
