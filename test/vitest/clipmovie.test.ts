import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { trimMovie } from '../../src/ts/clipmovie';

const dir = mkdtempSync(join(tmpdir(), 'vpe-clipmovie-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let files = 0;

const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n: number): Buffer => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const box = (type: string, ...body: Buffer[]): Buffer => {
  const payload = Buffer.concat(body);
  return Buffer.concat([u32(payload.length + 8), Buffer.from(type, 'ascii'), payload]);
};
const full = (type: string, version: number, ...body: Buffer[]): Buffer =>
  box(type, Buffer.from([version, 0, 0, 0]), ...body);

const mvhd = (scale: number, duration: number, v = 0): Buffer =>
  v
    ? full('mvhd', 1, u64(0), u64(0), u32(scale), u64(duration), Buffer.alloc(80))
    : full('mvhd', 0, u32(0), u32(0), u32(scale), u32(duration), Buffer.alloc(80));
const tkhd = (duration: number, v = 0): Buffer =>
  v
    ? full('tkhd', 1, u64(0), u64(0), u32(1), u32(0), u64(duration), Buffer.alloc(52))
    : full('tkhd', 0, u32(0), u32(0), u32(1), u32(0), u32(duration), Buffer.alloc(52));
const elst = (segments: readonly number[], v = 0): Buffer =>
  full(
    'elst',
    v,
    u32(segments.length),
    ...segments.map((s) =>
      v ? Buffer.concat([u64(s), u64(0), u32(0x10000)]) : Buffer.concat([u32(s), u32(0), u32(0x10000)]),
    ),
  );
const stss = (samples: readonly number[]): Buffer => full('stss', 0, u32(samples.length), ...samples.map(u32));
const media = (handler: string, sync?: Buffer): Buffer =>
  box(
    'mdia',
    full('mdhd', 0, Buffer.alloc(20)),
    full('hdlr', 0, u32(0), Buffer.from(handler, 'ascii'), Buffer.alloc(12)),
    box('minf', box('stbl', ...(sync ? [sync] : []))),
  );

interface TrackSpec {
  readonly duration: number;
  readonly edits?: readonly number[];
  readonly handler?: string;
  readonly sync?: Buffer;
  readonly v?: number;
}

const trak = ({ duration, edits, handler = 'vide', sync, v = 0 }: TrackSpec): Buffer =>
  box('trak', tkhd(duration, v), ...(edits ? [box('edts', elst(edits, v))] : []), media(handler, sync));

const moov = (scale: number, tracks: readonly TrackSpec[], v = 0): Buffer =>
  box('moov', mvhd(scale, 0, v), ...tracks.map(trak));
const ftyp = box('ftyp', Buffer.from('isom'), u32(0x200), Buffer.from('isomiso2avc1mp41'));
const mdat = box('mdat', Buffer.alloc(64, 0xab));

function write(...parts: Buffer[]): string {
  const file = join(dir, `m${files++}.mp4`);
  writeFileSync(file, Buffer.concat(parts));
  return file;
}

/** The payload of the first box of `type` under the box path, searching depth-first from the file. */
function find(buf: Buffer, ...path: string[]): Buffer {
  let start = 0;
  let end = buf.length;
  for (const type of path) {
    let found = false;
    for (let at = start; at + 8 <= end; ) {
      const size = buf.readUInt32BE(at);
      const header = size === 1 ? 16 : 8;
      const length = size === 1 ? Number(buf.readBigUInt64BE(at + 8)) : size || end - at;
      if (buf.toString('ascii', at + 4, at + 8) === type) {
        start = at + header;
        end = at + length;
        found = true;
        break;
      }
      at += length;
    }
    if (!found) throw new Error(`no ${path.join('/')}`);
  }
  return buf.subarray(start, end);
}

const all = (buf: Buffer, type: string): Buffer[] => {
  const out: Buffer[] = [];
  const m = find(buf, 'moov');
  for (let at = 0; at + 8 <= m.length; ) {
    const size = m.readUInt32BE(at);
    if (m.toString('ascii', at + 4, at + 8) === type) out.push(m.subarray(at + 8, at + size));
    at += size;
  }
  return out;
};

const movieDuration = (buf: Buffer): number => {
  const m = find(buf, 'moov', 'mvhd');
  return m[0] === 1 ? Number(m.readBigUInt64BE(24)) : m.readUInt32BE(16);
};
const trackDuration = (t: Buffer): number => {
  const h = find(t, 'tkhd');
  return h[0] === 1 ? Number(h.readBigUInt64BE(28)) : h.readUInt32BE(20);
};
const edits = (t: Buffer): number[] => {
  const e = find(t, 'edts', 'elst');
  const wide = e[0] === 1;
  return Array.from({ length: e.readUInt32BE(4) }, (_, i) =>
    wide ? Number(e.readBigUInt64BE(8 + i * 20)) : e.readUInt32BE(8 + i * 12),
  );
};
const syncCount = (t: Buffer): number => find(t, 'mdia', 'minf', 'stbl', 'stss').readUInt32BE(4);

describe('trimMovie', () => {
  it('cuts the edit list, track and movie durations in place and leaves the other bytes alone', async () => {
    const file = write(ftyp, moov(1000, [{ duration: 10000, edits: [10000] }]), mdat);
    const before = readFileSync(file);
    await trimMovie(file, 2.5);
    const after = readFileSync(file);
    expect(after.length).toBe(before.length);
    const [track] = all(after, 'trak');
    expect(track && edits(track)).toEqual([2500]);
    expect(track && trackDuration(track)).toBe(2500);
    expect(movieDuration(after)).toBe(2500);
    expect(find(after, 'ftyp').equals(find(before, 'ftyp'))).toBe(true);
    expect(find(after, 'mdat').equals(find(before, 'mdat'))).toBe(true);
  });

  it('rounds the limit to the movie timescale', async () => {
    const file = write(ftyp, moov(90000, [{ duration: 900000, edits: [900000] }]));
    await trimMovie(file, 1 / 3);
    expect(movieDuration(readFileSync(file))).toBe(30000);
  });

  it('fills edits in order up to the limit and zeroes the rest', async () => {
    const file = write(ftyp, moov(1000, [{ duration: 4500, edits: [1000, 3000, 500] }]));
    await trimMovie(file, 2);
    const [track] = all(readFileSync(file), 'trak');
    expect(track && edits(track)).toEqual([1000, 1000, 0]);
    expect(track && trackDuration(track)).toBe(2000);
  });

  it('keeps edits already inside the limit, so the track may end earlier', async () => {
    const file = write(ftyp, moov(1000, [{ duration: 1500, edits: [1500] }]));
    await trimMovie(file, 2);
    const buf = readFileSync(file);
    expect(movieDuration(buf)).toBe(1500);
  });

  it('sets the movie duration to the longest track and keeps a short track without an edit list', async () => {
    const file = write(
      ftyp,
      moov(1000, [
        { duration: 9000, edits: [9000] },
        { duration: 1200, handler: 'soun' },
      ]),
    );
    await trimMovie(file, 3);
    const buf = readFileSync(file);
    const [video, audio] = all(buf, 'trak');
    expect(video && trackDuration(video)).toBe(3000);
    expect(audio && trackDuration(audio)).toBe(1200);
    expect(movieDuration(buf)).toBe(3000);
  });

  it('handles version 1 (64-bit) movie, track and edit list boxes', async () => {
    const big = 2 ** 33;
    const file = write(ftyp, moov(1000, [{ duration: big, edits: [big], v: 1 }], 1));
    await trimMovie(file, 5);
    const buf = readFileSync(file);
    const [track] = all(buf, 'trak');
    expect(track && edits(track)).toEqual([5000]);
    expect(track && trackDuration(track)).toBe(5000);
    expect(movieDuration(buf)).toBe(5000);
  });

  it('finds a moov with a 64-bit size and one that runs to the end of the file', async () => {
    const plain = moov(1000, [{ duration: 8000, edits: [8000] }]);
    const payload = plain.subarray(8);
    const large = Buffer.concat([u32(1), Buffer.from('moov'), u64(payload.length + 16), payload]);
    const toEnd = Buffer.concat([u32(0), Buffer.from('moov'), payload]);
    const a = write(ftyp, large, mdat);
    const b = write(ftyp, mdat, toEnd);
    await trimMovie(a, 1);
    await trimMovie(b, 1);
    expect(movieDuration(readFileSync(a))).toBe(1000);
    expect(movieDuration(readFileSync(b))).toBe(1000);
  });

  it('keeps only the first sync sample of video tracks when asked', async () => {
    const tracks = [
      { duration: 5000, edits: [5000], sync: stss([1, 31, 61]) },
      { duration: 5000, edits: [5000], handler: 'soun', sync: stss([1, 2]) },
    ];
    const keep = write(ftyp, moov(1000, tracks));
    await trimMovie(keep, 1);
    const [v1, a1] = all(readFileSync(keep), 'trak');
    expect(v1 && syncCount(v1)).toBe(3);
    expect(a1 && syncCount(a1)).toBe(2);

    const single = write(ftyp, moov(1000, tracks));
    await trimMovie(single, 1, true);
    const [v2, a2] = all(readFileSync(single), 'trak');
    expect(v2 && syncCount(v2)).toBe(1);
    expect(a2 && syncCount(a2)).toBe(2);
  });

  it('accepts a video track without a sync table or with a single sync sample', async () => {
    const file = write(
      ftyp,
      moov(1000, [
        { duration: 5000, edits: [5000] },
        { duration: 5000, edits: [5000], sync: stss([1]) },
      ]),
    );
    await trimMovie(file, 1, true);
    const [, second] = all(readFileSync(file), 'trak');
    expect(second && syncCount(second)).toBe(1);
  });

  it.each([
    ['no moov box', [ftyp, mdat], 1, 'Could not update the movie edit list'],
    [
      'a truncated top-level box',
      [ftyp, Buffer.concat([u32(1000), Buffer.from('moov')])],
      1,
      'Could not update the movie edit list',
    ],
    ['a moov without a movie header', [ftyp, box('moov', box('trak'))], 1, 'Missing movie header'],
    [
      'a clip shorter than one tick',
      [ftyp, moov(1000, [{ duration: 1000, edits: [1000] }])],
      0.0004,
      'Invalid clip duration',
    ],
    [
      'a track without a header',
      [ftyp, box('moov', mvhd(1000, 0), box('trak', media('vide')))],
      1,
      'Missing track header',
    ],
    ['a long track without an edit list', [ftyp, moov(1000, [{ duration: 5000 }])], 1, 'Missing track edit list'],
    [
      'a child box past its parent',
      [ftyp, box('moov', mvhd(1000, 0), Buffer.concat([u32(4000), Buffer.from('trak')]))],
      1,
      'Invalid movie metadata',
    ],
    [
      'a child box smaller than its header',
      [ftyp, box('moov', mvhd(1000, 0), Buffer.concat([u32(4), Buffer.from('trak')]))],
      1,
      'Invalid movie metadata',
    ],
    [
      'an edit list longer than its box',
      [ftyp, box('moov', mvhd(1000, 0), box('trak', tkhd(5000), box('edts', full('elst', 0, u32(9)))))],
      1,
      'Invalid movie edit list',
    ],
  ])('rejects %s', async (_name, parts, duration, message) => {
    const file = write(...parts);
    const before = readFileSync(file);
    await expect(trimMovie(file, duration)).rejects.toThrow(message);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('rejects a broken sync table only when it must rewrite it', async () => {
    const short = full('stss', 0);
    const long = full('stss', 0, u32(5), u32(1));
    for (const sync of [short, long]) {
      const tracks = [{ duration: 5000, edits: [5000], sync }];
      await expect(trimMovie(write(ftyp, moov(1000, tracks)), 1, true)).rejects.toThrow('Invalid movie sync table');
      await expect(trimMovie(write(ftyp, moov(1000, tracks)), 1)).resolves.toBeUndefined();
    }
  });

  it('rejects a missing file', async () => {
    await expect(trimMovie(join(dir, 'missing.mp4'), 1)).rejects.toThrow(/ENOENT/);
  });
});
