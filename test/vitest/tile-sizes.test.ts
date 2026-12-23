import { beforeEach, describe, expect, it } from 'vitest';
import { readPageMessage, type PageToHostRead } from '../../src/ts/host-wire';
import { TileSizeBook } from '../../src/ts/tile-sizes';

type TileSizeMessage = Extract<PageToHostRead, { type: 'tileSize' }>;

/** As the session gets it: read by the wire schema first. */
function message(fields: Record<string, unknown>): TileSizeMessage {
  const { message: m } = readPageMessage({ type: 'tileSize', ...fields });
  if (m?.type !== 'tileSize') throw new Error('the wire schema refused the tileSize message');
  return m;
}

const isShown = (id: unknown): id is string => id === 'a' || id === 'b';

describe('TileSizeBook', () => {
  let book: TileSizeBook;
  const report = (fields: Record<string, unknown>) => book.record(message(fields), isShown);

  beforeEach(() => {
    book = new TileSizeBook();
  });

  it('starts with no size', () => {
    expect(book.last).toBeNull();
    expect(book.get('a')).toBeNull();
  });

  it('records a tile under its clip, keeping only the known fields of the right type', () => {
    const size = report({
      clipId: 'a',
      tile: { w: '800', h: 450, n: 2, zoom: Infinity, rate: '1', layout: 'grid', actual: true, other: 1 },
    });
    expect(size).toEqual({ w: 800, h: 450, n: 2, layout: 'grid', actual: true });
    expect(book.get('a')).toEqual(size);
    expect(book.last).toEqual(size);
  });

  it('reads the size older pages put on the message itself', () => {
    expect(report({ clipId: 'a', w: 320, h: 180 })).toEqual({ w: 320, h: 180 });
  });

  it('records a size that names no clip as the last one only', () => {
    report({ tile: { w: 800, h: 450 } });
    expect(book.last).toEqual({ w: 800, h: 450 });
    expect(book.get('a')).toBeNull();
  });

  it.each([
    ['a zero width', { clipId: 'a', w: 0, h: 450 }],
    ['an infinite height', { clipId: 'a', w: 800, h: Infinity }],
    ['no size', { clipId: 'a' }],
    ['a clip that is not shown', { clipId: 'stale', w: 1, h: 1 }],
  ])('refuses %s and keeps what it had', (_name, fields) => {
    report({ clipId: 'a', w: 320, h: 180 });
    expect(report(fields)).toBeNull();
    expect(book.get('a')).toEqual({ w: 320, h: 180 });
    expect(book.get('stale')).toBeNull();
    expect(book.last).toEqual({ w: 320, h: 180 });
  });

  it('gives each shown tile its own cell with the shared fields, skipping stale and malformed cells', () => {
    const tiles = [{ clipId: 'a', w: 400, h: 225 }, null, { clipId: 'stale', w: 9, h: 9 }, { clipId: 'b', w: 0, h: 9 }];
    report({ tile: { w: 800, h: 450, zoom: 2, tiles } });
    expect(book.get('a')).toEqual({ w: 400, h: 225, zoom: 2 });
    expect(book.get('b')).toBeNull();
    expect(book.get('stale')).toBeNull();
    expect(book.last).toEqual({ w: 800, h: 450, zoom: 2 });
  });

  it('reads at most 64 cells', () => {
    const filler = Array.from({ length: 63 }, () => ({ clipId: 'stale', w: 1, h: 1 }));
    const tiles = [...filler, { clipId: 'a', w: 2, h: 2 }, { clipId: 'b', w: 2, h: 2 }];
    report({ tile: { w: 800, h: 450, tiles } });
    expect(book.get('a')).toEqual({ w: 2, h: 2 });
    expect(book.get('b')).toBeNull();
  });

  it('moves a size to the new id, leaves one kept under the same id, and moves nothing for an unknown id', () => {
    report({ clipId: 'a', w: 320, h: 180 });
    book.rekey('a', 'a');
    expect(book.get('a')).toEqual({ w: 320, h: 180 });
    book.rekey('a', 'a2');
    expect(book.get('a')).toBeNull();
    expect(book.get('a2')).toEqual({ w: 320, h: 180 });
    book.rekey('unknown', 'a2');
    expect(book.get('a2')).toEqual({ w: 320, h: 180 });
  });

  it('retains only the listed tiles', () => {
    report({ clipId: 'a', w: 320, h: 180 });
    report({ clipId: 'b', w: 640, h: 360 });
    book.retain(['b', 'unknown']);
    expect(book.get('a')).toBeNull();
    expect(book.get('b')).toEqual({ w: 640, h: 360 });
  });

  it('keeps the last size after its tile is moved, dropped or not retained', () => {
    report({ clipId: 'a', w: 320, h: 180 });
    book.rekey('a', 'b');
    book.drop('b');
    book.retain([]);
    expect(book.get('b')).toBeNull();
    expect(book.last).toEqual({ w: 320, h: 180 });
  });
});
