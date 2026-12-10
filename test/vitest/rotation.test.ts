import { mkdirSync, mkdtempSync, promises as fsp, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { MAX_TOP_BOXES, rotationOf } from '../../src/ts/rotation';

const box = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
};

/** A box whose size is the 64-bit form (size field 1). */
const bigBox = (type: string, ...payload: Buffer[]): Buffer => {
  const body = Buffer.concat(payload);
  const head = Buffer.alloc(16);
  head.writeUInt32BE(1, 0);
  head.write(type, 4, 'latin1');
  head.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return Buffer.concat([head, body]);
};

const fixed = (n: number): number => Math.round(n * 0x10000);

/** The 3x3 display matrix of a clockwise turn by `deg`: a, b, u, c, d, v, x, y, w as 16.16 / 2.30 fixed point. */
const matrix = (deg: number): Buffer => {
  const rad = (deg * Math.PI) / 180;
  const m = Buffer.alloc(36);
  const values = [Math.cos(rad), Math.sin(rad), 0, -Math.sin(rad), Math.cos(rad), 0, 0, 0, 1];
  values.forEach((v, i) => m.writeInt32BE(i === 8 ? 0x40000000 : fixed(v), i * 4));
  return m;
};

/** Everything before the matrix is 40 bytes in a version 0 header and 52 in version 1; width and height follow it. */
const tkhd = (deg: number, version: 0 | 1 = 0): Buffer => {
  const head = Buffer.alloc(version === 1 ? 52 : 40);
  head[0] = version;
  return box('tkhd', head, matrix(deg), Buffer.alloc(8));
};

const hdlr = (handler: string): Buffer => {
  const payload = Buffer.alloc(24);
  payload.write(handler, 8, 'latin1');
  return box('hdlr', payload);
};

const trak = (handler: string, deg: number, version: 0 | 1 = 0): Buffer =>
  box('trak', tkhd(deg, version), box('mdia', hdlr(handler)));
const ftyp = (): Buffer => box('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1'));

describe('rotationOf', () => {
  let dir = '';
  let n = 0;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'vpe_rot_'));
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (data: Buffer, ext = 'mp4'): string => {
    const file = join(dir, `f${++n}.${ext}`);
    writeFileSync(file, data);
    return file;
  };

  it('reads each quarter turn from a version 0 track header', async () => {
    for (const deg of [0, 90, 180, 270]) {
      expect(await rotationOf(write(Buffer.concat([ftyp(), box('moov', trak('vide', deg))]))), `${deg}`).toBe(deg);
    }
  });

  it('reads a version 1 track header', async () => {
    expect(await rotationOf(write(Buffer.concat([ftyp(), box('moov', trak('vide', 90, 1))])))).toBe(90);
  });

  it('turns a counter-clockwise matrix into the clockwise angle', async () => {
    expect(await rotationOf(write(box('moov', trak('vide', -90))))).toBe(270);
    expect(await rotationOf(write(box('moov', trak('vide', -180))))).toBe(180);
  });

  it('rounds an odd angle to the nearest quarter turn', async () => {
    expect(await rotationOf(write(box('moov', trak('vide', 80))))).toBe(90);
    expect(await rotationOf(write(box('moov', trak('vide', 10))))).toBe(0);
  });

  it('takes the first video track and skips audio tracks', async () => {
    const moov = box('moov', trak('soun', 180), trak('vide', 90), trak('vide', 270));
    expect(await rotationOf(write(moov))).toBe(90);
  });

  it('answers 0 when the only track is not video', async () => {
    expect(await rotationOf(write(box('moov', trak('soun', 90))))).toBe(0);
  });

  it('reads a moov that comes after other boxes, or in 64-bit form', async () => {
    expect(
      await rotationOf(
        write(
          Buffer.concat([
            ftyp(),
            box('free', Buffer.alloc(100)),
            box('mdat', Buffer.alloc(5000)),
            box('moov', trak('vide', 270)),
          ]),
        ),
      ),
    ).toBe(270);
    expect(await rotationOf(write(Buffer.concat([ftyp(), bigBox('moov', trak('vide', 90))])))).toBe(90);
  });

  it('reads a moov that runs to the end of the file (size 0)', async () => {
    const moov = box('moov', trak('vide', 180));
    moov.writeUInt32BE(0, 0);
    expect(await rotationOf(write(Buffer.concat([ftyp(), moov])))).toBe(180);
  });

  it('answers 0 for a file with no moov, a truncated moov or no tracks', async () => {
    expect(await rotationOf(write(Buffer.concat([ftyp(), box('mdat', Buffer.alloc(64))])))).toBe(0);
    const moov = box('moov', trak('vide', 90));
    expect(await rotationOf(write(moov.subarray(0, moov.length - 10)))).toBe(0);
    expect(await rotationOf(write(box('moov')))).toBe(0);
  });

  it('answers 0 for a video track whose header is too short for a matrix', async () => {
    const shortTkhd = box('tkhd', Buffer.alloc(20));
    expect(await rotationOf(write(box('moov', box('trak', shortTkhd, box('mdia', hdlr('vide'))))))).toBe(0);
  });

  it('answers 0 for a video track without a track header', async () => {
    expect(await rotationOf(write(box('moov', box('trak', box('mdia', hdlr('vide'))))))).toBe(0);
  });

  it('answers 0 for garbage, an empty file and a size field that points past the end', async () => {
    expect(await rotationOf(write(Buffer.from('not an mp4 at all, just text')))).toBe(0);
    expect(await rotationOf(write(Buffer.alloc(0)))).toBe(0);
    const lying = box('moov', trak('vide', 90));
    lying.writeUInt32BE(lying.length + 50, 0);
    expect(await rotationOf(write(lying))).toBe(0);
  });

  it('skips files that are not an MP4 family extension without reading them', async () => {
    const file = write(Buffer.concat([ftyp(), box('moov', trak('vide', 90))]), 'mkv');
    const open = vi.spyOn(fsp, 'open');
    expect(await rotationOf(file)).toBe(0);
    expect(open).not.toHaveBeenCalled();
    for (const ext of ['MOV', 'm4v', '3gp', '3g2', 'MP4']) {
      expect(await rotationOf(write(box('moov', trak('vide', 90)), ext)), ext).toBe(90);
    }
  });

  it('answers 0 for a missing file and a directory with a video name', async () => {
    expect(await rotationOf(join(dir, 'missing.mp4'))).toBe(0);
    const folder = join(dir, 'folder.mp4');
    mkdirSync(folder);
    expect(await rotationOf(folder)).toBe(0);
  });

  it(`gives up after ${MAX_TOP_BOXES} top-level boxes without a moov`, async () => {
    const free = box('free');
    const within = Buffer.concat([
      ...Array.from({ length: MAX_TOP_BOXES - 1 }, () => free),
      box('moov', trak('vide', 90)),
    ]);
    const beyond = Buffer.concat([...Array.from({ length: MAX_TOP_BOXES }, () => free), box('moov', trak('vide', 90))]);
    expect(await rotationOf(write(within))).toBe(90);
    expect(await rotationOf(write(beyond))).toBe(0);
  });

  it('reads a file once while it is unchanged and again after it changes', async () => {
    const file = write(box('moov', trak('vide', 90)));
    const open = vi.spyOn(fsp, 'open');
    expect(await rotationOf(file)).toBe(90);
    expect(await rotationOf(file)).toBe(90);
    expect(open).toHaveBeenCalledTimes(1);
    writeFileSync(file, Buffer.concat([box('free', Buffer.alloc(16)), box('moov', trak('vide', 180))]));
    expect(await rotationOf(file)).toBe(180);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('re-reads when only the modification time moved', async () => {
    const file = write(box('moov', trak('vide', 90)));
    const open = vi.spyOn(fsp, 'open');
    await rotationOf(file);
    const later = new Date(Date.now() + 60_000);
    utimesSync(file, later, later);
    await rotationOf(file);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('shares one read between concurrent callers', async () => {
    const file = write(box('moov', trak('vide', 270)));
    const open = vi.spyOn(fsp, 'open');
    expect(await Promise.all([rotationOf(file), rotationOf(file), rotationOf(file)])).toEqual([270, 270, 270]);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed read', async () => {
    const file = write(box('moov', trak('vide', 90)));
    vi.spyOn(fsp, 'open').mockRejectedValueOnce(Object.assign(new Error('EMFILE'), { code: 'EMFILE' }));
    expect(await rotationOf(file)).toBe(0);
    expect(await rotationOf(file)).toBe(90);
  });

  it('closes the file handle it opened', async () => {
    const file = write(box('moov', trak('vide', 90)));
    const real = fsp.open.bind(fsp);
    const closed: string[] = [];
    vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const fh = await real(...args);
      const close = fh.close.bind(fh);
      fh.close = async () => {
        closed.push('closed');
        await close();
      };
      return fh;
    });
    await rotationOf(file);
    expect(closed).toEqual(['closed']);
  });

  it('keeps answering correctly once more than 128 files are cached', async () => {
    const files = Array.from({ length: 130 }, (_, i) => write(box('moov', trak('vide', i % 2 ? 90 : 270))));
    for (const f of files) await rotationOf(f);
    const open = vi.spyOn(fsp, 'open');
    expect(await rotationOf(files[129] as string)).toBe(90);
    expect(open).not.toHaveBeenCalled();
    expect(await rotationOf(files[0] as string)).toBe(270);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
