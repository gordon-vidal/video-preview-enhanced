import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { STANDARD_DHT, fixJpeg, hasHuffmanTables, parseAvi, pcmWavParts, readPcmAsWav } from '../../src/ts/avi';
import type { PcmSource } from '../../src/ts/avi';

// ---- a tiny RIFF writer: enough AVI structure for the parser ----
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
};
const chunk = (id: string, data: Buffer | number[], declared?: number): Buffer => {
  const d = Buffer.from(data);
  return Buffer.concat([Buffer.from(id, 'latin1'), u32(declared ?? d.length), d, Buffer.alloc(d.length & 1)]);
};
const list = (type: string, ...kids: Buffer[]): Buffer =>
  chunk('LIST', Buffer.concat([Buffer.from(type, 'latin1'), ...kids]));
const riff = (type: string, ...kids: Buffer[]): Buffer =>
  chunk('RIFF', Buffer.concat([Buffer.from(type, 'latin1'), ...kids]));

const avih = (w: number, h: number, usPerFrame: number): Buffer => {
  const b = Buffer.alloc(56);
  b.writeUInt32LE(usPerFrame, 0);
  b.writeUInt32LE(7, 16);
  b.writeUInt32LE(w, 32);
  b.writeUInt32LE(h, 36);
  return chunk('avih', b);
};
const strh = (type: string, handler: string, scale: number, rate: number): Buffer => {
  const b = Buffer.alloc(56);
  b.write(type, 0, 'latin1');
  b.write(handler, 4, 'latin1');
  b.writeUInt32LE(scale, 20);
  b.writeUInt32LE(rate, 24);
  return chunk('strh', b);
};
const strfV = (w: number, h: number, comp: string): Buffer => {
  const b = Buffer.alloc(40);
  b.writeUInt32LE(40, 0);
  b.writeInt32LE(w, 4);
  b.writeInt32LE(h, 8);
  b.write(comp, 16, 'latin1');
  return chunk('strf', b);
};
const strfA = (ch: number, rate: number, bits: number, tag = 1): Buffer => {
  const b = Buffer.alloc(16);
  b.writeUInt16LE(tag, 0);
  b.writeUInt16LE(ch, 2);
  b.writeUInt32LE(rate, 4);
  b.writeUInt32LE((rate * ch * bits) / 8, 8);
  b.writeUInt16LE((ch * bits) / 8, 12);
  b.writeUInt16LE(bits, 14);
  return chunk('strf', b);
};
const hdrl = (...strls: Buffer[][]): Buffer =>
  list('hdrl', avih(320, 240, 40000), ...strls.map((s) => list('strl', ...s)));
const VIDEO = (comp = 'MJPG', handler = 'MJPG', h = 480): Buffer[] => [
  strh('vids', handler, 1, 25),
  strfV(640, h, comp),
];
const AUDIO = (tag = 1): Buffer[] => [strh('auds', '\0\0\0\0', 1, 8000), strfA(1, 8000, 8, tag)];

/** A baseline JPEG with quantisation tables and a scan but no Huffman tables. */
const jpegNoDht = Buffer.from([
  0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x01, 0x02, 0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9,
]);

let dir = '';
let n = 0;
const write = (buf: Buffer): string => {
  const f = path.join(dir, `a${n++}.avi`);
  fs.writeFileSync(f, buf);
  return f;
};

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe_avi_vitest_'));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseAvi', () => {
  it('reads an MJPEG file with PCM sound, drop frames and stray chunks', async () => {
    const f = write(
      riff(
        'AVI ',
        hdrl(VIDEO(), AUDIO()),
        list(
          'movi',
          chunk('00dc', jpegNoDht),
          chunk('01wb', Buffer.alloc(100, 1)),
          chunk('00dc', []),
          chunk('00dc', jpegNoDht.subarray(0, 11)),
          chunk('01wb', Buffer.alloc(50, 2)),
          chunk('junk', Buffer.alloc(8)),
          chunk('07dc', Buffer.alloc(8)),
        ),
      ),
    );
    const a = await parseAvi(f);
    expect(a).toMatchObject({
      width: 640,
      height: 480,
      fps: 25,
      compression: 'MJPG',
      isMjpeg: true,
      fileSize: fs.statSync(f).size,
    });
    expect(a.frames.map((c) => c.size)).toEqual([16, 16, 11]);
    expect(a.frames[0]).toBe(a.frames[1]);
    expect(a.audio).toMatchObject({
      tag: 1,
      channels: 1,
      sampleRate: 8000,
      byteRate: 8000,
      blockAlign: 1,
      bits: 8,
      pcm: true,
    });
    expect(a.audio?.chunks.map((c) => c.size)).toEqual([100, 50]);
    const first = a.audio?.chunks[0];
    expect(
      first &&
        fs
          .readFileSync(f)
          .subarray(first.offset, first.offset + first.size)
          .equals(Buffer.alloc(100, 1)),
    ).toBe(true);
  });

  it('skips the chunk list of a non-MJPEG file', async () => {
    const a = await parseAvi(
      write(
        riff(
          'AVI ',
          hdrl(VIDEO('H264', 'H264'), AUDIO()),
          list('movi', chunk('00dc', Buffer.alloc(10)), chunk('01wb', Buffer.alloc(10))),
        ),
      ),
    );
    expect(a).toMatchObject({ isMjpeg: false, compression: 'H264', frames: [] });
    expect(a.audio?.chunks).toEqual([]);
  });

  it('recognises MJPEG by the stream handler, in any case', async () => {
    const a = await parseAvi(write(riff('AVI ', hdrl(VIDEO('XXXX', 'mjpg')), list('movi', chunk('00dc', jpegNoDht)))));
    expect([a.isMjpeg, a.compression, a.frames.length]).toEqual([true, 'XXXX', 1]);
  });

  it('falls back to the main header for the rate and size', async () => {
    const a = await parseAvi(
      write(riff('AVI ', hdrl([strh('vids', 'MJPG', 0, 0)]), list('movi', chunk('00dc', jpegNoDht)))),
    );
    expect([a.fps, a.width, a.height, a.compression]).toEqual([25, 320, 240, '']);
    expect(a.isMjpeg).toBe(true);
    expect(a.audio).toBeNull();
  });

  it('reports zero sizes and rates for a file without headers', async () => {
    const a = await parseAvi(write(riff('AVI ', list('INFO', chunk('ISFT', Buffer.from('x\0'))))));
    expect(a).toMatchObject({ width: 0, height: 0, fps: 0, compression: '', isMjpeg: false, frames: [], audio: null });
  });

  it('reads a top-down bitmap height as positive', async () => {
    const a = await parseAvi(write(riff('AVI ', hdrl(VIDEO('MJPG', 'MJPG', -480)))));
    expect(a.height).toBe(480);
  });

  it('follows OpenDML extension RIFFs and rec lists', async () => {
    const f = write(
      Buffer.concat([
        riff(
          'AVI ',
          hdrl(VIDEO(), AUDIO()),
          list('odml', chunk('dmlh', u32(3))),
          list('movi', chunk('00dc', jpegNoDht)),
        ),
        riff(
          'AVIX',
          list(
            'movi',
            list('rec ', chunk('00dc', jpegNoDht), chunk('01wb', Buffer.alloc(3, 9))),
            chunk('00db', jpegNoDht),
          ),
        ),
      ]),
    );
    const a = await parseAvi(f);
    expect(a.frames).toHaveLength(3);
    expect(a.audio?.chunks.map((c) => c.size)).toEqual([3]);
  });

  it('keeps odd-sized chunks aligned', async () => {
    const odd = Buffer.concat([jpegNoDht, Buffer.from([0])]);
    const a = await parseAvi(
      write(riff('AVI ', hdrl(VIDEO()), list('movi', chunk('00dc', odd), chunk('00dc', jpegNoDht)))),
    );
    expect(a.frames.map((c) => c.size)).toEqual([17, 16]);
    const second = a.frames[1];
    expect(second && second.offset - (a.frames[0]?.offset ?? 0)).toBe(17 + 1 + 8);
  });

  it('keeps the frames of a crashed recorder’s truncated file', async () => {
    const whole = riff(
      'AVI ',
      hdrl(VIDEO()),
      list('movi', chunk('00dc', jpegNoDht), chunk('00dc', jpegNoDht), chunk('00dc', jpegNoDht)),
    );
    const a = await parseAvi(write(whole.subarray(0, whole.length - 6)));
    expect(a.frames).toHaveLength(2);
  });

  it('reads to the end of the file when the RIFF size is zero', async () => {
    const body = riff('AVI ', hdrl(VIDEO()), list('movi', chunk('00dc', jpegNoDht)));
    body.writeUInt32LE(0, 4);
    const a = await parseAvi(write(body));
    expect(a.frames).toHaveLength(1);
  });

  it('survives hostile sizes', async () => {
    const huge = chunk('00dc', jpegNoDht, 0xfffffff0);
    const a = await parseAvi(write(riff('AVI ', hdrl(VIDEO()), list('movi', chunk('00dc', jpegNoDht), huge))));
    expect(a.frames).toHaveLength(1);
  });

  it('marks non-PCM sound', async () => {
    const a = await parseAvi(
      write(riff('AVI ', hdrl(VIDEO(), AUDIO(0x55)), list('movi', chunk('01wb', Buffer.alloc(4))))),
    );
    expect(a.audio).toMatchObject({ tag: 0x55, pcm: false });
  });

  it('refuses files that are not RIFF AVI', async () => {
    await expect(parseAvi(write(riff('WAVE', chunk('fmt ', Buffer.alloc(16)))))).rejects.toThrow(/not a RIFF AVI/);
    await expect(parseAvi(write(Buffer.from('RIFF')))).rejects.toThrow(/not a RIFF AVI/);
  });

  it('recognises MJPEG by the compression alone, in any case', async () => {
    const a = await parseAvi(
      write(riff('AVI ', hdrl(VIDEO('mjpg', 'xxxx')), list('movi', chunk('00dc', Buffer.alloc(4))))),
    );
    expect(a.isMjpeg).toBe(true);
  });

  it('reads the headers of a file with sound only, or with no headers at all', async () => {
    const soundOnly = await parseAvi(write(riff('AVI ', hdrl(AUDIO()), list('movi', chunk('00wb', Buffer.alloc(4))))));
    expect([soundOnly.frames.length, soundOnly.fps > 0, soundOnly.isMjpeg]).toEqual([0, true, false]);
    expect(soundOnly.audio).not.toBeNull();
    const bare = await parseAvi(write(riff('AVI ')));
    expect([bare.width, bare.height, bare.fps, bare.frames.length, bare.audio]).toEqual([0, 0, 0, 0, null]);
  });

  it('derives the rate from the microseconds per frame when the stream has no scale or rate', async () => {
    const f = write(
      riff(
        'AVI ',
        list('hdrl', avih(1920, 1080, 20000), list('strl', strh('vids', 'H264', 0, 0), strfV(1920, 1080, 'H264'))),
        list('movi', chunk('00dc', Buffer.alloc(30))),
      ),
    );
    const a = await parseAvi(f);
    expect([a.fps, a.isMjpeg, a.frames.length, a.audio]).toEqual([50, false, 0, null]);
  });

  it('keeps every frame when the RIFF size is larger than the file', async () => {
    const whole = riff(
      'AVI ',
      hdrl(VIDEO()),
      list('movi', chunk('00dc', jpegNoDht), chunk('00dc', jpegNoDht), chunk('00dc', jpegNoDht)),
    );
    const lying = Buffer.from(whole);
    lying.writeUInt32LE(0x7ffffff0, 4);
    expect((await parseAvi(write(lying))).frames).toHaveLength(3);
  });

  it('counts only the whole chunks of a file cut inside a frame', async () => {
    const whole = riff(
      'AVI ',
      hdrl(VIDEO()),
      list(
        'movi',
        chunk('00dc', Buffer.alloc(100, 1)),
        chunk('00dc', Buffer.alloc(100, 2)),
        chunk('00dc', Buffer.alloc(100, 3)),
      ),
    );
    expect((await parseAvi(write(whole.subarray(0, whole.length - 150)))).frames).toHaveLength(1);
  });

  it('invents nothing from short or orphaned header chunks and cannot loop on a zero-size list', async () => {
    const evil = riff(
      'AVI ',
      list(
        'hdrl',
        chunk('avih', Buffer.alloc(8)),
        chunk('strf', Buffer.alloc(40)),
        list('strl', chunk('strh', Buffer.alloc(10)), strfV(10, 10, 'MJPG')),
      ),
      Buffer.concat([Buffer.from('LIST'), u32(2), Buffer.from('mo')]),
      chunk('JUNK', Buffer.alloc(3), 0xfffffff0),
    );
    const e = await parseAvi(write(evil));
    expect([e.width, e.height, e.fps, e.frames.length]).toEqual([0, 0, 0, 0]);
    await expect(
      parseAvi(write(riff('AVI ', Buffer.concat([Buffer.from('LIST'), u32(0), Buffer.alloc(12)])))),
    ).resolves.toBeDefined();
  });

  it('skips a chunk for a stream the headers do not declare', async () => {
    const a = await parseAvi(
      write(riff('AVI ', hdrl(VIDEO()), list('movi', chunk('99dc', Buffer.alloc(4)), chunk('00dc', Buffer.alloc(4))))),
    );
    expect(a.frames).toHaveLength(1);
  });

  it('refuses an empty file, a RIFF that is not AVI, and a missing file', async () => {
    await expect(parseAvi(write(Buffer.alloc(0)))).rejects.toThrow(/not a RIFF AVI/);
    await expect(parseAvi(write(Buffer.from('RIFF\0\0\0\0WAVE')))).rejects.toThrow(/not a RIFF AVI/);
    await expect(parseAvi(path.join(dir, 'missing.avi'))).rejects.toThrow(/ENOENT/);
  });

  it('stops when aborted', async () => {
    const f = write(riff('AVI ', hdrl(VIDEO()), list('movi', chunk('00dc', jpegNoDht))));
    const ac = new AbortController();
    ac.abort();
    await expect(parseAvi(f, ac.signal)).rejects.toThrow(/abort/i);
  });
});

describe('JPEG Huffman tables', () => {
  it('builds the standard ITU T.81 K.3 tables', () => {
    expect([...STANDARD_DHT.subarray(0, 4)]).toEqual([0xff, 0xc4, 0x01, 0xa2]);
    expect(STANDARD_DHT.length).toBe(420);
    expect([STANDARD_DHT[4], STANDARD_DHT[4 + 17 + 12], STANDARD_DHT[4 + 17 + 12 + 17 + 162]]).toEqual([
      0x00, 0x10, 0x01,
    ]);
  });

  it('finds tables before the scan and stops at the scan', () => {
    expect(hasHuffmanTables(jpegNoDht)).toBe(false);
    expect(hasHuffmanTables(fixJpeg(jpegNoDht))).toBe(true);
    expect(hasHuffmanTables(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xc4, 0x00, 0x02, 0xff, 0xda]))).toBe(true);
  });

  it('assumes tables are present when the stream is malformed or ends early', () => {
    expect(hasHuffmanTables(Buffer.from([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00]))).toBe(true);
    expect(hasHuffmanTables(Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 0x01, 0x02]))).toBe(true);
  });

  it('inserts the standard tables after SOI only when missing', () => {
    const fixed = fixJpeg(jpegNoDht);
    expect(fixed.length).toBe(jpegNoDht.length + STANDARD_DHT.length);
    expect(fixed.subarray(0, 2).equals(jpegNoDht.subarray(0, 2))).toBe(true);
    expect(fixed.subarray(2, 2 + STANDARD_DHT.length).equals(STANDARD_DHT)).toBe(true);
    expect(fixed.subarray(2 + STANDARD_DHT.length).equals(jpegNoDht.subarray(2))).toBe(true);
    expect(fixJpeg(fixed)).toBe(fixed);
  });

  it('writes a DHT segment whose length field covers the four standard tables', () => {
    expect(STANDARD_DHT.readUInt16BE(2)).toBe(STANDARD_DHT.length - 2);
    const fixed = fixJpeg(jpegNoDht);
    expect(fixed.subarray(fixed.length - 4).equals(jpegNoDht.subarray(jpegNoDht.length - 4))).toBe(true);
  });

  it('skips fill bytes before a marker and recognises a DHT marker or a bare SOI', () => {
    const fill = Buffer.from([
      0xff, 0xd8, 0xff, 0xff, 0xff, 0xdb, 0x00, 0x04, 0x01, 0x02, 0xff, 0xda, 0x00, 0x02, 0x11, 0x22,
    ]);
    expect(hasHuffmanTables(fill)).toBe(false);
    expect(hasHuffmanTables(Buffer.from([0xff, 0xd8, 0xff, 0xc4, 0x00, 0x04, 0, 0]))).toBe(true);
    expect(hasHuffmanTables(Buffer.from([0xff, 0xd8]))).toBe(true);
  });

  it('answers an empty buffer and a three-byte prefix as they are', () => {
    expect(fixJpeg(Buffer.alloc(0))).toHaveLength(0);
    const tiny = Buffer.from([0xff, 0xd8, 0xff]);
    expect(fixJpeg(tiny)).toBe(tiny);
  });

  it('leaves data that is not a JPEG untouched', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]);
    expect(fixJpeg(png)).toBe(png);
    const tiny = Buffer.from([0xff, 0xd8]);
    expect(fixJpeg(tiny)).toBe(tiny);
  });
});

describe('PCM sound as WAV', () => {
  let file = '';
  let audio: PcmSource = { channels: 0, sampleRate: 0, byteRate: 0, blockAlign: 0, bits: 0, chunks: [] };
  const samples = Buffer.concat([Buffer.alloc(100, 1), Buffer.alloc(57, 2), Buffer.alloc(300, 3)]);

  beforeAll(async () => {
    file = write(
      riff(
        'AVI ',
        hdrl(VIDEO(), [strh('auds', '\0\0\0\0', 1, 8000), strfA(2, 8000, 16)]),
        list(
          'movi',
          chunk('01wb', samples.subarray(0, 100)),
          chunk('00dc', jpegNoDht),
          chunk('01wb', samples.subarray(100, 157)),
          chunk('01wb', samples.subarray(157)),
        ),
      ),
    );
    const info = await parseAvi(file);
    if (!info.audio) throw new Error('the test file has sound');
    audio = info.audio;
  });

  it('writes a 44-byte PCM WAV header and the samples in order', async () => {
    const wav = await readPcmAsWav(file, audio);
    expect(wav.length).toBe(44 + samples.length);
    expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(36 + samples.length);
    expect(wav.toString('latin1', 8, 16)).toBe('WAVEfmt ');
    expect([
      wav.readUInt32LE(16),
      wav.readUInt16LE(20),
      wav.readUInt16LE(22),
      wav.readUInt32LE(24),
      wav.readUInt32LE(28),
      wav.readUInt16LE(32),
      wav.readUInt16LE(34),
    ]).toEqual([16, 1, 2, 8000, 32000, 4, 16]);
    expect(wav.toString('latin1', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(samples.length);
    expect(wav.subarray(44).equals(samples)).toBe(true);
  });

  it.each([1, 64, 100, 144, 4096])(
    'yields parts of at most max(%d, 64) bytes that join to the same WAV',
    async (size) => {
      const whole = await readPcmAsWav(file, audio);
      const parts: Buffer[] = [];
      for await (const p of pcmWavParts(file, audio, size)) parts.push(Buffer.from(p));
      expect(parts.every((p) => p.length <= Math.max(size, 64))).toBe(true);
      expect(Buffer.concat(parts).equals(whole)).toBe(true);
    },
  );

  it('writes a header-only WAV for no sound', async () => {
    const empty: PcmSource = { ...audio, chunks: [] };
    expect((await readPcmAsWav(file, empty)).length).toBe(44);
    const parts: Buffer[] = [];
    for await (const p of pcmWavParts(file, empty, 1000)) parts.push(p);
    expect(parts.map((p) => p.length)).toEqual([44]);
  });

  it('pads samples past the end of the file with silence', async () => {
    const size = fs.statSync(file).size;
    const beyond: PcmSource = { ...audio, chunks: [{ offset: size - 4, size: 10 }] };
    const parts: Buffer[] = [];
    for await (const p of pcmWavParts(file, beyond, 4096)) parts.push(p);
    const wav = Buffer.concat(parts);
    expect(wav.length).toBe(54);
    expect(wav.subarray(48).equals(Buffer.alloc(6))).toBe(true);
  });

  it('reads a chunk that runs past the end of the file as silence', async () => {
    const size = fs.statSync(file).size;
    const cut: PcmSource = { ...audio, chunks: [{ offset: size - 10, size: 40 }] };
    expect((await readPcmAsWav(file, cut)).length).toBe(44 + 40);
    const parts: Buffer[] = [];
    for await (const p of pcmWavParts(file, cut, 16)) parts.push(Buffer.from(p));
    const joined = Buffer.concat(parts);
    expect(joined.length).toBe(84);
    expect(joined.subarray(44 + 10).every((x) => x === 0)).toBe(true);
  });

  it('stops reading parts when aborted', async () => {
    const ac = new AbortController();
    const read = async () => {
      for await (const _ of pcmWavParts(file, audio, 64, ac.signal)) ac.abort();
    };
    await expect(read()).rejects.toThrow(/abort/i);
  });
});
