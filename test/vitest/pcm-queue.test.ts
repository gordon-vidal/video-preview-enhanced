import { describe, expect, it } from 'vitest';
import { keepInOrder, type PcmChunk, PcmQueue } from '../../media/playback/index';

const RATE = 100;
/** `s` seconds of samples counting up from `t * RATE`, so a cut shows where it starts. */
const planes = (t: number, s: number) => {
  const p = Float32Array.from({ length: Math.round(s * RATE) }, (_, i) => Math.round(t * RATE) + i);
  return [p, p.slice()];
};
const spans = (chunks: readonly PcmChunk[]) => chunks.map((c) => [c.t, Number((c.t + c.dur).toFixed(6))]);

/** A queue and the loop's sound kept beside it, as the engine fills both. */
function loop() {
  const pcm = new PcmQueue();
  const kept: PcmChunk[] = [];
  return {
    pcm,
    kept,
    push(t: number, s: number) {
      const added = pcm.push(t, RATE, planes(t, s));
      if (added) keepInOrder(kept, added.chunk);
    },
  };
}

describe('keepInOrder', () => {
  it('keeps the chunks a queue takes, in order', () => {
    const l = loop();
    l.push(0, 1);
    l.push(1, 1);
    expect(spans(l.kept)).toEqual([
      [0, 1],
      [1, 2],
    ]);
    expect(l.kept[0]).toBe(l.pcm.chunks[0]);
  });

  it('adds none of the sound a re-read brings again, and only the new part of a chunk that runs past it', () => {
    const l = loop();
    l.push(0, 1);
    l.push(1, 0.5);
    l.pcm.clear();
    l.push(0, 1);
    l.push(1, 1);
    expect(spans(l.kept)).toEqual([
      [0, 1],
      [1, 1.5],
      [1.5, 2],
    ]);
    expect(l.kept[2]?.buf.getChannelData(0)[0]).toBe(150);
    expect(l.kept[2]?.src).toBeNull();
  });

  it('says whether it kept any of the chunk: sound it already holds is not kept again', () => {
    const pcm = new PcmQueue();
    const kept: PcmChunk[] = [];
    const keep = (t: number, s: number) => {
      const added = pcm.push(t, RATE, planes(t, s));
      return added ? keepInOrder(kept, added.chunk) : null;
    };
    expect(keep(0, 1)).toBe(true);
    pcm.clear();
    expect(keep(0, 1)).toBe(false);
    expect(keep(1, 0.02)).toBe(true);
    expect(keep(1.02, 0.02)).toBe(true);
    expect(spans(kept)).toEqual([
      [0, 1],
      [1, 1.04],
    ]);
  });

  it('cuts a chunk again when a join grows it after it was cut', () => {
    const l = loop();
    l.push(0, 0.5);
    l.pcm.clear();
    l.push(0.48, 0.03);
    l.push(0.51, 0.03);
    expect(spans(l.kept)).toEqual([
      [0, 0.5],
      [0.5, 0.54],
    ]);
    expect(l.kept[1]?.buf.getChannelData(1)[0]).toBe(50);
  });
});
