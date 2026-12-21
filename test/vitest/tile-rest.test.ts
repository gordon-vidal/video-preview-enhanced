import { describe, expect, it } from 'vitest';
import type { DecoderFacts, Have, PictureQuality, PortReceipt } from '../../media/playback/decoder-port';
import { TileCourse, TilePlayback } from '../../media/playback/tile-playback';

const START_T = 10;

function facts(over: Partial<DecoderFacts> = {}): DecoderFacts {
  return {
    gen: 3,
    ready: true,
    presented: true,
    shown: 77,
    shownCount: 9,
    op: 1,
    frame: 77,
    frames: 120,
    playing: false,
    phase: 'paused',
    pendingSeek: false,
    stale: false,
    owesFrame: false,
    busy: false,
    waitingPicture: false,
    previewReady: false,
    laterPicture: true,
    loop: false,
    ...over,
  };
}

function receipt(pts: number, quality: PictureQuality = 'full', gen = 3): PortReceipt {
  return { pts: START_T + pts, frame: 77, quality, gen, sink: 1, revision: 4 };
}

const have = (stage: PortReceipt | null, over: Partial<DecoderFacts> = {}): Have => ({
  facts: facts(over),
  applied: { controls: null, pos: null },
  landed: null,
  stage,
});

/** A running tile of `course`, as one that opened and played. */
function running(course = new TileCourse()): TilePlayback {
  const tile = new TilePlayback('A', null, course, { nextGen: () => 1, now: 0 });
  tile.lifecycle = { kind: 'running' };
  return tile;
}

const owedPicture = (course: TileCourse) => course.take()?.seek?.picture ?? null;

describe('the paused picture a replaced decoder hands on (media/playback/tile-playback.ts)', () => {
  it('a settled, full picture shown paused is the picture a replacement resumes, by its own time', () => {
    const tile = running();
    tile.observe(have(receipt(2.566667)), START_T);
    const picture = owedPicture(tile.retire());
    expect(picture?.anchor.pts).toBeCloseTo(2.566667, 9);
    expect([picture?.frame, picture?.later]).toEqual([77, true]);
  });

  it('a quick picture, a seek on its way, a stale picture or one of an older generation is never the paused picture', () => {
    for (const h of [
      have(receipt(1, 'quick')),
      have(receipt(1), { pendingSeek: true }),
      have(receipt(1), { stale: true }),
      have(receipt(1, 'full', 2)),
      have(null),
    ]) {
      const tile = running();
      tile.observe(h, START_T);
      expect(owedPicture(tile.retire())).toBeNull();
    }
  });

  it('playing forgets the paused picture: Play replaced mid-run resumes the tab, not where it paused before', () => {
    const tile = running();
    tile.observe(have(receipt(1)), START_T);
    tile.observe(have(receipt(1.5), { playing: true }), START_T);
    expect(owedPicture(tile.retire())).toBeNull();
  });

  it('a landing after the paused picture wins: the course resumes what it confirmed', () => {
    const tile = running();
    tile.observe(have(receipt(1)), START_T);
    tile.land({ gen: 2, request: 1, frame: 90, receipt: receipt(3) }, START_T);
    const picture = owedPicture(tile.retire());
    expect([picture?.anchor.pts, picture?.frame]).toEqual([3, 90]);
  });

  it('an opening decoder hands on nothing of its own: the course keeps what it owed', () => {
    const course = new TileCourse();
    const tile = new TilePlayback('A', null, course, { nextGen: () => 1, now: 0 });
    tile.observe(have(receipt(1)), START_T);
    expect(tile.retire().owed).toBeNull();
  });
});
