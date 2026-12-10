import { describe, expect, it } from 'vitest';
import { isValidRange, readFileBlock, serveBlock } from '../../src/ts/read-block';
import type { BlockReader, BlockReply, ReadBlockRequest } from '../../src/ts/read-block';

/** A reader over `bytes` that records every call and returns at most `chunk` bytes per read. */
const readerOf = (bytes: Uint8Array, chunk = Infinity): { fh: BlockReader; calls: [number, number, number][] } => {
  const calls: [number, number, number][] = [];
  const fh: BlockReader = {
    read: async (buf, offset, length, position) => {
      calls.push([offset, length, position]);
      const part = bytes.subarray(position, position + Math.min(length, chunk));
      buf.set(part, offset);
      return { bytesRead: part.length };
    },
  };
  return { fh, calls };
};

const request = (page: number, pos: number, len: number): ReadBlockRequest => ({ type: 'readBlock', page, pos, len });
const bytes = Uint8Array.from({ length: 100 }, (_, i) => i);

describe('isValidRange', () => {
  it.each([
    [0, 0],
    [0, 10],
    [5, 5],
    [Number.MAX_SAFE_INTEGER, 1],
  ])('accepts %s, %s', (pos, len) => {
    expect(isValidRange(pos, len)).toBe(true);
  });

  it.each([
    [-1, 5],
    [0, -1],
    [1.5, 1],
    [1, 0.5],
    [NaN, 1],
    [1, NaN],
    [Infinity, 1],
    [1, Infinity],
    [Number.MAX_SAFE_INTEGER + 1, 1],
    ['1', 1],
    [1, '1'],
    [null, 1],
    [undefined, 1],
    [1, undefined],
    [{}, []],
  ])('refuses %s, %s', (pos, len) => {
    expect(isValidRange(pos, len)).toBe(false);
  });
});

describe('readFileBlock', () => {
  it('reads the requested window', async () => {
    const { fh, calls } = readerOf(bytes);
    expect([...(await readFileBlock(fh, 100, 10, 4, 1000))]).toEqual([10, 11, 12, 13]);
    expect(calls).toEqual([[0, 4, 10]]);
  });

  it('caps the length at max and at the end of the file', async () => {
    expect(await readFileBlock(readerOf(bytes).fh, 100, 0, 50, 8)).toHaveLength(8);
    expect([...(await readFileBlock(readerOf(bytes).fh, 100, 97, 50, 1000))]).toEqual([97, 98, 99]);
  });

  it('returns an empty block without touching the file when nothing is left or the range is invalid', async () => {
    const { fh, calls } = readerOf(bytes);
    expect(await readFileBlock(fh, 100, 100, 10, 1000)).toHaveLength(0);
    expect(await readFileBlock(fh, 100, 500, 10, 1000)).toHaveLength(0);
    expect(await readFileBlock(fh, 100, 0, 0, 1000)).toHaveLength(0);
    expect(await readFileBlock(fh, 100, 10, 10, 0)).toHaveLength(0);
    expect(await readFileBlock(fh, 100, -1, 10, 1000)).toHaveLength(0);
    expect(await readFileBlock(fh, 100, 0.5, 10, 1000)).toHaveLength(0);
    expect(await readFileBlock(fh, 100, NaN, 10, 1000)).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it('trims a short read to the bytes that arrived', async () => {
    const { fh } = readerOf(bytes, 3);
    expect([...(await readFileBlock(fh, 100, 20, 10, 1000))]).toEqual([20, 21, 22]);
  });

  it('lets a failing read reject', async () => {
    const fh: BlockReader = {
      read: async () => {
        throw new Error('EIO');
      },
    };
    await expect(readFileBlock(fh, 100, 0, 10, 1000)).rejects.toThrow('EIO');
  });
});

describe('serveBlock', () => {
  const run = async (
    req: ReadBlockRequest,
    isCurrent: (p: number) => boolean,
    read: (pos: number, len: number) => Promise<Uint8Array | undefined>,
  ): Promise<BlockReply[]> => {
    const posted: BlockReply[] = [];
    await serveBlock(req, isCurrent, read, (r) => posted.push(r));
    return posted;
  };

  it('posts the data it read for the current page', async () => {
    const asked: [number, number][] = [];
    const posted = await run(
      request(3, 8, 2),
      (p) => p === 3,
      async (pos, len) => {
        asked.push([pos, len]);
        return Uint8Array.of(8, 9);
      },
    );
    expect(asked).toEqual([[8, 2]]);
    expect(posted).toEqual([{ type: 'block', page: 3, pos: 8, data: Uint8Array.of(8, 9) }]);
  });

  it('stays silent for a replaced page and never reads', async () => {
    let reads = 0;
    const posted = await run(
      request(2, 0, 4),
      () => false,
      async () => {
        reads++;
        return Uint8Array.of(1);
      },
    );
    expect(posted).toEqual([]);
    expect(reads).toBe(0);
  });

  it('answers a malformed range with an empty block and an error, without reading', async () => {
    let reads = 0;
    const read = async (): Promise<Uint8Array> => {
      reads++;
      return Uint8Array.of(1);
    };
    for (const [pos, len] of [
      [-1, 4],
      [0, -4],
      [0.5, 4],
      [NaN, 4],
    ] as const) {
      const posted = await run(request(1, pos, len), () => true, read);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ type: 'block', page: 1, error: 'invalid range' });
      expect(posted[0]?.data).toHaveLength(0);
    }
    expect(reads).toBe(0);
  });

  it('drops the reply when the reader has nothing or the page was replaced meanwhile', async () => {
    expect(
      await run(
        request(1, 0, 4),
        () => true,
        async () => undefined,
      ),
    ).toEqual([]);
    let current = true;
    const posted = await run(
      request(1, 0, 4),
      () => current,
      async () => {
        current = false;
        return Uint8Array.of(1);
      },
    );
    expect(posted).toEqual([]);
  });

  it('posts an empty but defined read (end of file) as a block', async () => {
    const posted = await run(
      request(1, 99, 4),
      () => true,
      async () => new Uint8Array(0),
    );
    expect(posted).toHaveLength(1);
    expect(posted[0]?.data).toHaveLength(0);
    expect(posted[0]).not.toHaveProperty('error');
  });

  it('lets a failing read reject', async () => {
    await expect(
      run(
        request(1, 0, 4),
        () => true,
        async () => {
          throw new Error('EIO');
        },
      ),
    ).rejects.toThrow('EIO');
  });
});
