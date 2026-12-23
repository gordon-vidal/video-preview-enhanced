// The files' own timestamps behind the session's A–B marks (media/page/AbProvenance.ts), over the session's real owner
// of the marks (media/session/AbRangeManager.ts): what each export asks the host for.
import { describe, expect, it } from 'vitest';
import { type AbGroup, AbProvenance } from '../../media/page/AbProvenance';
import { type AbMarkInfo, captureAbMark, compareClipRanges } from '../../media/session/AbClipRanges';
import { AbRangeManager } from '../../media/session/AbRangeManager';
import type { AbEnd, ClipId } from '../../media/session/contracts';

const FPS = 25;
const FRAMES = 250;
type Tile = AbGroup['tiles'][number];
const tile = (clipId: ClipId, more: Partial<Tile> = {}): Tile => ({ clipId, offset: 0, fps: FPS, ...more });
/** A picture shown at `shownRel`, whose own timestamp in the file is `markRel`. */
const picture = (shownRel: number, markRel = shownRel, synthetic = false): AbMarkInfo => ({
  shownRel,
  markRel,
  synthetic,
  fps: FPS,
});

/** The page as WorkspaceBridge joins it: capture before the mark, prune after every change of the marks. */
class Bench {
  fps = FPS;
  clockId: ClipId | undefined = 'A';
  tiles: Tile[] = [tile('A')];
  readonly shown = new Map<ClipId, AbMarkInfo>();
  readonly marks = new AbRangeManager();
  readonly ab = new AbProvenance({
    sessionApi: { captureAbMark, compareClipRanges },
    engine: { markOf: (id) => this.shown.get(id) ?? null },
    marks: () => this.marks.view.peek(),
    group: () => ({ clockId: this.clockId, tiles: this.tiles }),
  });

  /** The A or B key at `frame`, with these pictures on screen. */
  press(end: AbEnd, frame: number, pictures: Readonly<Record<ClipId, AbMarkInfo>> = {}): void {
    this.shown.clear();
    for (const [id, p] of Object.entries(pictures)) this.shown.set(id, p);
    this.ab.capture(frame);
    this.change(() => this.marks.toggle(end, frame, this.fps));
  }

  /** A pin dragged to `frame`: the session marks it and no picture is captured. */
  drag(end: AbEnd, frame: number): void {
    this.change(() => this.marks.set(end, frame, this.fps));
  }

  /** The clock runs at another rate: the marks keep their moments. */
  retime(fps: number): void {
    this.fps = fps;
    this.change(() => this.marks.retime(fps, 10 * fps - 1));
  }

  clear(): void {
    this.change(() => this.marks.clear());
  }

  frames() {
    return this.ab.exportRange(this.fps, FRAMES);
  }

  private change(fn: () => void): void {
    fn();
    this.ab.prune();
  }
}

describe('exportRange: the frames between the marks', () => {
  it('names the marked frames, their clock times, the rate and the length', () => {
    const p = new Bench();
    p.press('a', 25);
    p.press('b', 50);
    expect(p.frames()).toEqual({ fa: 25, fb: 50, fps: 25, n: 250, a: 1, b: 2 });
    expect(p.ab.exportRange(25, Number.NaN)?.n).toBe(0);
  });

  it('orders marks pressed in reverse', () => {
    const p = new Bench();
    p.press('a', 75);
    p.press('b', 25);
    expect(p.frames()).toMatchObject({ fa: 25, fb: 75, a: 1, b: 3 });
  });

  it('is one frame when both marks are on it', () => {
    const p = new Bench();
    p.press('a', 25);
    p.press('b', 25);
    expect(p.frames()).toMatchObject({ fa: 25, fb: 25, a: 1, b: 1 });
  });

  it('is null without both marks, and the same key again clears its end', () => {
    const p = new Bench();
    const none = () => [p.frames(), p.ab.presentationRange(), p.ab.clipRanges()];
    p.tiles = [tile('A'), tile('B')];
    expect(none()).toEqual([null, null, null]);
    p.press('b', 50);
    expect(none()).toEqual([null, null, null]);
    p.press('a', 25);
    expect(p.frames()).not.toBeNull();
    p.press('a', 100);
    expect(p.marks.view.peek()).toMatchObject({ a: null, b: { frame: 50 } });
    expect(none()).toEqual([null, null, null]);
  });
});

describe("presentationRange: the pictures' own timestamps", () => {
  it("is the timestamps the source has, not the clock's slots (VFR)", () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1.004, 0.987) });
    p.press('b', 50, { A: picture(2.011, 1.996) });
    expect(p.ab.presentationRange()).toEqual({ a: 0.987, b: 1.996, early: 0 });
    expect(p.frames()).toMatchObject({ a: 1, b: 2 });
  });

  it('orders marks pressed in reverse, each with its own timestamp', () => {
    const p = new Bench();
    p.press('a', 50, { A: picture(2, 1.996) });
    p.press('b', 25, { A: picture(1, 0.987) });
    expect(p.ab.presentationRange()).toEqual({ a: 0.987, b: 1.996, early: 0 });
  });

  it('orders by timestamp when a mark was set before its seek landed on a later picture', () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1, 2.5) });
    p.press('b', 50, { A: picture(2, 2) });
    expect(p.ab.presentationRange()).toEqual({ a: 2, b: 2.5, early: 0 });
  });

  it('is one moment when both marks are on one picture', () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1, 0.987) });
    p.press('b', 25, { A: picture(1, 0.987) });
    expect(p.ab.presentationRange()).toEqual({ a: 0.987, b: 0.987, early: 0 });
  });

  it("says native when either end's time is not the file's own, also after the ends swap", () => {
    const p = new Bench();
    p.press('a', 50, { A: picture(2, 2, true) });
    p.press('b', 25, { A: picture(1) });
    expect(p.ab.presentationRange()).toEqual({ a: 1, b: 2, early: 0, native: true });
    p.press('b', 50);
    p.press('b', 75, { A: picture(3) });
    expect(p.ab.presentationRange()).toEqual({ a: 1, b: 3, early: 0 });
  });

  it("counts a mark without a picture or without a clock at its frame's time", () => {
    const p = new Bench();
    p.press('a', 25);
    p.clockId = undefined;
    p.press('b', 50, { A: picture(2, 1.996) });
    expect(p.ab.presentationRange()).toEqual({ a: 1, b: 2, early: 0 });
  });

  it('drops what an earlier picture said when the frame is marked again without one', () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1, 0.987, true) });
    p.press('b', 25);
    expect(p.ab.presentationRange()).toEqual({ a: 1, b: 1, early: 0 });
  });
});

describe('pins dragged by the pointer', () => {
  it("count at the frame's time, and the other end keeps its picture's", () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1, 0.987, true) });
    p.press('b', 50, { A: picture(2, 1.996) });
    p.drag('b', 75);
    expect(p.ab.presentationRange()).toEqual({ a: 0.987, b: 3, early: 0, native: true });
    p.drag('a', 100);
    expect(p.frames()).toMatchObject({ fa: 75, fb: 100 });
    expect(p.ab.presentationRange()).toEqual({ a: 3, b: 4, early: 0 });
  });

  it("dragged onto the other mark's frame, share its picture", () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1, 0.987) });
    p.drag('b', 25);
    expect(p.ab.presentationRange()).toEqual({ a: 0.987, b: 0.987, early: 0 });
  });

  it('do not find the picture of a mark that is gone', () => {
    const p = new Bench();
    p.press('a', 25, { A: picture(1, 0.987) });
    p.clear();
    p.drag('a', 25);
    p.drag('b', 50);
    expect(p.ab.presentationRange()).toEqual({ a: 1, b: 2, early: 0 });
  });
});

describe('a clock at another frame rate', () => {
  it("renumbers the marks, which then count at their frames' times", () => {
    const p = new Bench();
    p.press('a', 30, { A: picture(1.2, 1.187, true) });
    p.press('b', 50, { A: picture(2, 1.996) });
    p.retime(50);
    expect(p.frames()).toMatchObject({ fa: 60, fb: 100, fps: 50, a: 1.2, b: 2 });
    expect(p.ab.presentationRange()).toEqual({ a: 1.2, b: 2, early: 0 });
  });

  it('keeps the pictures while the frame numbers stay (23.976 measured as 24)', () => {
    const p = new Bench();
    p.fps = 24;
    p.press('a', 24, { A: picture(1, 1.001) });
    p.press('b', 48, { A: picture(2, 2.002) });
    p.retime(24000 / 1001);
    expect(p.frames()).toMatchObject({ fa: 24, fb: 48 });
    expect(p.ab.presentationRange()).toEqual({ a: 1.001, b: 2.002, early: 0 });
  });

  // As in 0.16.0: B lands on the frame number A had, and takes A's timestamp.
  it('gives a renumbered mark the picture captured at its new number', () => {
    const p = new Bench();
    p.fps = 50;
    p.press('a', 50, { A: picture(1, 1.003) });
    p.press('b', 100, { A: picture(2, 1.996) });
    p.retime(25);
    expect(p.frames()).toMatchObject({ fa: 25, fb: 50, a: 1, b: 2 });
    expect(p.ab.presentationRange()).toEqual({ a: 1, b: 1.003, early: 0 });
  });
});

describe('clipRanges: one range per Compare tile', () => {
  const compare = (): Bench => {
    const p = new Bench();
    p.tiles = [tile('A'), tile('B', { offset: 0.08, fps: 50 })];
    return p;
  };

  it('is null with one tile', () => {
    const p = new Bench();
    p.press('a', 25);
    p.press('b', 50);
    expect(p.ab.clipRanges()).toBeNull();
  });

  it("is each tile's own timestamps when both marks saw its pictures", () => {
    const p = compare();
    p.press('a', 25, { A: picture(1, 0.987), B: picture(1.08, 1.071) });
    p.press('b', 50, { A: picture(2, 1.996), B: picture(2.08, 2.083, true) });
    expect(p.ab.clipRanges()).toEqual([
      { clipId: 'A', range: { a: 0.987, b: 1.996, early: 0 } },
      { clipId: 'B', range: { a: 1.071, b: 2.083, early: 0, native: true } },
    ]);
  });

  it("keeps each end's pictures together when the marks were pressed in reverse", () => {
    const p = compare();
    p.press('a', 50, { A: picture(2, 1.996), B: picture(2.08, 2.083) });
    p.press('b', 25, { A: picture(1, 0.987), B: picture(1.08, 1.071) });
    expect(p.ab.clipRanges()?.map((x) => [x.range.a, x.range.b])).toEqual([
      [0.987, 1.996],
      [1.071, 2.083],
    ]);
  });

  it("moves the clock's range by the offset, half a frame early, for a tile that showed another moment", () => {
    const p = compare();
    p.press('a', 25, { A: picture(1, 0.987), B: picture(1.08, 1.071) });
    p.press('b', 50, { A: picture(2, 1.996), B: picture(1.5) });
    expect(p.ab.clipRanges()?.[1]).toEqual({ clipId: 'B', range: { a: 0.987 + 0.08, b: 1.996 + 0.08, early: 0.01 } });
  });

  it("takes the clock's offset off the shared range", () => {
    const p = compare();
    p.clockId = 'B';
    p.press('a', 25, { B: picture(1.08) });
    p.press('b', 50, { B: picture(2.08) });
    expect(p.ab.presentationRange()?.a).toBeCloseTo(1, 9);
    expect(p.ab.presentationRange()?.b).toBeCloseTo(2, 9);
    expect(p.ab.clipRanges()?.[1]).toEqual({ clipId: 'B', range: { a: 1.08, b: 2.08, early: 0 } });
  });

  it('uses the offset of now for a dragged pin, not the one at the first mark', () => {
    const p = compare();
    p.press('a', 25, { A: picture(1), B: picture(1.08) });
    p.press('b', 50, { A: picture(2), B: picture(2.08) });
    p.tiles = [tile('A'), tile('B', { offset: 0.2, fps: 50 })];
    expect(p.ab.clipRanges()?.[1]?.range).toEqual({ a: 1.08, b: 2.08, early: 0 });
    p.drag('b', 75);
    expect(p.ab.clipRanges()?.[1]?.range).toEqual({ a: 1.2, b: 3.2, early: 0.01 });
  });

  it('gives a clip that replaced a tile the shared range, native when its pictures now are', () => {
    const p = compare();
    p.press('a', 25, { A: picture(1), B: picture(1.08, 1.071) });
    p.press('b', 50, { A: picture(2), B: picture(2.08, 2.083) });
    p.tiles = [tile('A'), tile('C')];
    expect(p.ab.clipRanges()?.[1]).toEqual({ clipId: 'C', range: { a: 1, b: 2, early: 0.02 } });
    p.shown.set('C', picture(2, 2, true));
    expect(p.ab.clipRanges()).toEqual([
      { clipId: 'A', range: { a: 1, b: 2, early: 0 } },
      { clipId: 'C', range: { a: 1, b: 2, early: 0.02, native: true } },
    ]);
  });
});

describe("the marks' owner", () => {
  it('setting an end twice moves it, and dragged past the other end the two swap', () => {
    const p = new Bench();
    p.drag('a', 30);
    p.drag('a', 45);
    expect(p.marks.view.peek()).toMatchObject({ a: { frame: 45, time: 1.8 }, b: null, isRange: false });
    p.drag('b', 60);
    p.drag('a', 90);
    expect(p.marks.view.peek()).toMatchObject({ a: { frame: 60 }, b: { frame: 90 }, isRange: true });
  });
});
