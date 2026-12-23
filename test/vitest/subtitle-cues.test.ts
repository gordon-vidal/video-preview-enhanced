import { describe, expect, it, vi } from 'vitest';
import { SubtitleCues } from '../../media/engine/index';
import type { PlayerCue, SubsMessage } from '../../media/engine/subtitle-cues';

const START_T = 10;
const text = (id: number, ...starts: number[]): SubsMessage => ({
  id,
  cues: starts.map((start) => ({ start, end: start + 1, text: `cue ${start}` })),
});

function setup(selected: number | null = 4, loading = false) {
  const player = { selected, loading };
  const out: PlayerCue[] = [];
  const log = vi.fn();
  const deliver = vi.fn((cue: PlayerCue): void => {
    out.push(cue);
  });
  const cues = new SubtitleCues({
    selected: () => player.selected,
    holding: () => player.loading,
    rel: (t) => t - START_T,
    deliver,
    log,
  });
  return { player, cues, out, deliver, log };
}

describe('SubtitleCues', () => {
  it('delivers the chosen track, counted from the first picture, each cue once', () => {
    const { cues, out } = setup();
    cues.receive(text(4, 12));
    cues.receive(text(4, 12, 14));
    cues.receive(text(5, 13));
    expect(out).toEqual([
      { start: 2, end: 3, text: 'cue 12', track: 4 },
      { start: 4, end: 5, text: 'cue 14', track: 4 },
    ]);
  });

  it('keeps an ASS cue apart from another at the same time and passes its line on', () => {
    const { cues, out } = setup();
    const at = { start: 12, end: 13, text: 'same' };
    cues.receive({
      id: 4,
      cues: [
        { ...at, ass: 'a' },
        { ...at, ass: 'b' },
      ],
    });
    expect(out).toEqual([
      { start: 2, end: 3, text: 'same', track: 4, ass: 'a' },
      { start: 2, end: 3, text: 'same', track: 4, ass: 'b' },
    ]);
  });

  it('replays a track read earlier in time order, and lists it', () => {
    const { player, cues, out } = setup();
    cues.receive(text(5, 15, 11));
    player.selected = 5;
    cues.replay(5);
    expect(out.map((c) => c.start)).toEqual([1, 5]);
    expect(cues.list()).toEqual(out);
    player.selected = null;
    cues.replay(null);
    expect([out.length, cues.list()]).toEqual([2, []]);
  });

  it('holds cues until the first picture, then delivers only those of the track still chosen', () => {
    const { player, cues, out } = setup(4, true);
    cues.receive(text(4, 12));
    player.selected = 5;
    cues.receive(text(5, 13));
    expect([out, cues.list()]).toEqual([[], []]);
    player.loading = false;
    cues.release();
    cues.release();
    expect(out).toEqual([{ start: 3, end: 4, text: 'cue 13', track: 5 }]);
  });

  it('a track change while cues wait drops the earlier ones', () => {
    const { player, cues, out } = setup(4, true);
    cues.receive({ id: 4, bitmap: true, span: 1, gen: 1, cues: [] });
    cues.replay(4);
    player.loading = false;
    cues.release();
    expect(out).toEqual([]);
  });

  it('pictures clear their span first, keep the gen they were read in, and are not kept', () => {
    const { cues, out } = setup();
    const rects = [{ x: 1 }];
    cues.receive({
      id: 4,
      bitmap: true,
      span: 2,
      gen: 7,
      cues: [
        { start: 12, end: null, rects, frame: [320, 180] },
        { start: 13, end: 14, rects: null },
      ],
    });
    cues.receive({ id: 5, bitmap: true, span: 1, gen: 7, cues: [{ start: 12, end: 13, rects }] });
    const span = { track: 4, span: 2, gen: 7 };
    expect(out).toEqual([
      { ...span, rects: null },
      { ...span, rects, start: 2, end: null, frame: [320, 180] },
      { ...span, rects: null },
    ]);
    expect(cues.list()).toEqual([]);
  });

  it('a page that fails on one cue still gets the next', () => {
    const { cues, out, deliver, log } = setup();
    deliver.mockImplementationOnce(() => {
      throw new Error('gone');
    });
    cues.receive(text(4, 12, 14));
    expect(out.map((c) => c.start)).toEqual([4]);
    expect(log).toHaveBeenCalledWith('onSubCue: gone');
  });
});
