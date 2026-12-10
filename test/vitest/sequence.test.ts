import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IMAGE_EXT, findSequence } from '../../src/ts/sequence';

let dir = '';

const touch = (...names: string[]): void => {
  for (const name of names) fs.writeFileSync(path.join(dir, name), '');
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-sequence-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('IMAGE_EXT', () => {
  it.each(['a.png', 'a.jpg', 'a.jpeg', 'a.webp', 'a.bmp', 'a.gif', 'a.avif', 'A.PNG', 'a.JpEg'])(
    'matches %s',
    (name) => {
      expect(IMAGE_EXT.test(name)).toBe(true);
    },
  );

  it.each(['a.tif', 'a.exr', 'a.png.txt', 'a.mp4', 'png', 'a.jpgx'])('refuses %s', (name) => {
    expect(IMAGE_EXT.test(name)).toBe(false);
  });
});

describe('findSequence', () => {
  it('turns a numbered file into its whole sequence in frame order, named after the first frame', async () => {
    touch('shot_10.png', 'shot_9.png', 'shot_11.png', 'other.png', 'notes.txt');
    expect(await findSequence(path.join(dir, 'shot_10.png'))).toEqual({
      dir,
      name: 'shot_#.png',
      files: ['shot_9.png', 'shot_10.png', 'shot_11.png'].map((n) => path.join(dir, n)),
    });
  });

  it('writes one # per digit of the first frame', async () => {
    touch('f0001.jpg', 'f0002.jpg', 'f0003.jpg');
    const seq = await findSequence(path.join(dir, 'f0002.jpg'));
    expect(seq?.name).toBe('f####.jpg');
    expect(seq?.files[0]).toBe(path.join(dir, 'f0001.jpg'));
  });

  it('keeps the digits of a prefix and numbers only the last run', async () => {
    touch('cam2_take1_001.png', 'cam2_take1_002.png');
    expect((await findSequence(path.join(dir, 'cam2_take1_001.png')))?.name).toBe('cam2_take1_###.png');
  });

  it('groups extensions without regard to case', async () => {
    touch('a1.png', 'a2.PNG', 'a3.png');
    const seq = await findSequence(path.join(dir, 'a2.PNG'));
    expect(seq?.files.map((f) => path.basename(f))).toEqual(['a1.png', 'a2.PNG', 'a3.png']);
    expect(seq?.name).toBe('a#.png');
  });

  it('keeps different prefixes and different image types apart', async () => {
    touch('a1.png', 'a2.png', 'b1.png', 'b2.png', 'b3.png', 'a3.jpg');
    const seq = await findSequence(path.join(dir, 'a1.png'));
    expect(seq?.files.map((f) => path.basename(f))).toEqual(['a1.png', 'a2.png']);
  });

  it('picks the largest sequence for a folder', async () => {
    touch('a1.png', 'a2.png', 'b1.png', 'b2.png', 'b3.png');
    const seq = await findSequence(dir);
    expect(seq).toMatchObject({ dir, name: 'b#.png' });
    expect(seq?.files).toHaveLength(3);
    touch('a3.png', 'a4.png');
    expect((await findSequence(dir))?.name).toBe('a#.png');
  });

  it('needs at least two frames', async () => {
    touch('only1.png', 'x.png');
    expect(await findSequence(path.join(dir, 'only1.png'))).toBeNull();
    expect(await findSequence(dir)).toBeNull();
  });

  it('returns null for a file without a frame number or outside the image types', async () => {
    touch('still.png', 'clip1.mp4', 'clip2.mp4', 'a1.png', 'a2.png');
    expect(await findSequence(path.join(dir, 'still.png'))).toBeNull();
    expect(await findSequence(path.join(dir, 'clip1.mp4'))).toBeNull();
  });

  it('returns null for an empty folder', async () => {
    expect(await findSequence(dir)).toBeNull();
  });

  it('rejects when the target does not exist', async () => {
    await expect(findSequence(path.join(dir, 'missing1.png'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('sorts by frame value, not by name', async () => {
    touch('f100.png', 'f2.png', 'f0010.png', 'f1.png');
    const seq = await findSequence(dir);
    expect(seq?.files.map((f) => path.basename(f))).toEqual(['f1.png', 'f2.png', 'f0010.png', 'f100.png']);
    expect(seq?.name).toBe('f#.png');
  });
});
