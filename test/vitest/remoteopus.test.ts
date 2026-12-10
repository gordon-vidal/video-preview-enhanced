import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { OggOpus } from '../../src/ts/remoteopus';
import type { OggOpusPacket } from '../../src/ts/remoteopus';

const EOS = 4;

/** One Ogg page carrying `packets` (lacing values split each packet into 255-byte segments). */
function page(packets: Buffer[], { flags = 0, granule = 0n }: { flags?: number; granule?: bigint } = {}): Buffer {
  const lacing: number[] = [];
  for (const p of packets) {
    let left = p.length;
    while (left >= 255) {
      lacing.push(255);
      left -= 255;
    }
    lacing.push(left);
  }
  const header = Buffer.alloc(27);
  header.write('OggS', 0, 'ascii');
  header[4] = 0;
  header[5] = flags;
  header.writeBigUInt64LE(granule, 6);
  header[26] = lacing.length;
  return Buffer.concat([header, Buffer.from(lacing), ...packets]);
}

function opusHead(preSkip: number, { channels = 2, family = 0, length = 19 } = {}): Buffer {
  const b = Buffer.alloc(length);
  b.write('OpusHead', 0, 'ascii');
  b[8] = 1;
  b[9] = channels;
  b.writeUInt16LE(preSkip, 10);
  b.writeUInt32LE(48000, 12);
  if (length > 18) b[18] = family;
  return b;
}

const opusTags = () => Buffer.concat([Buffer.from('OpusTags', 'ascii'), Buffer.alloc(8)]);
/** An Opus packet: TOC byte from `config` and frame-count `code`, optional frame-count byte, then filler. */
const audio = (config: number, code = 0, countByte?: number, filler = 3) =>
  Buffer.from([
    (config << 3) | code,
    ...(countByte === undefined ? [] : [countByte]),
    ...new Array<number>(filler).fill(0xaa),
  ]);
const CELT_20MS = 31; // 120 << 3 = 960 samples

function collect(): { ogg: OggOpus; packets: OggOpusPacket[] } {
  const packets: OggOpusPacket[] = [];
  return { ogg: new OggOpus((p) => packets.push(p)), packets };
}

const header = (preSkip = 312) => Buffer.concat([page([opusHead(preSkip)]), page([opusTags()])]);

describe('OggOpus header', () => {
  it('reads the pre-skip and keeps a head with the pre-skip zeroed', () => {
    const { ogg, packets } = collect();
    expect(ogg.head).toBeUndefined();
    ogg.push(header(312));
    expect(packets).toEqual([]);
    const head = ogg.head;
    expect(head).toBeInstanceOf(Uint8Array);
    expect(head?.length).toBe(19);
    expect(head?.[10]).toBe(0);
    expect(head?.[11]).toBe(0);
    expect(
      Buffer.from(head ?? [])
        .subarray(0, 8)
        .toString(),
    ).toBe('OpusHead');
  });

  it('refuses anything but a 19-byte stereo header with mapping family 0', () => {
    expect(() => collect().ogg.push(page([opusHead(0, { channels: 1 })]))).toThrow('Unsupported Opus header');
    expect(() => collect().ogg.push(page([opusHead(0, { family: 1 })]))).toThrow('Unsupported Opus header');
    expect(() => collect().ogg.push(page([opusHead(0, { length: 21 })]))).toThrow('Unsupported Opus header');
  });

  it('refuses audio before the header', () => {
    expect(() => collect().ogg.push(page([audio(CELT_20MS)]))).toThrow('Opus packet before header');
  });

  it('refuses a page that is not Ogg version 0', () => {
    const bad = page([opusHead(0)]);
    bad.write('Oggs', 0, 'ascii');
    expect(() => collect().ogg.push(bad)).toThrow('Invalid Ogg page');
    const version = page([opusHead(0)]);
    version[4] = 1;
    expect(() => collect().ogg.push(version)).toThrow('Invalid Ogg page');
  });
});

describe('OggOpus packets', () => {
  it('stamps each packet with its first sample after the pre-skip', () => {
    const { ogg, packets } = collect();
    ogg.push(header(312));
    ogg.push(page([audio(CELT_20MS), audio(CELT_20MS), audio(CELT_20MS)]));
    expect(packets.map(({ s, n }) => [s, n])).toEqual([
      [-312, 960],
      [648, 960],
      [1608, 960],
    ]);
    expect([...(packets[0]?.b ?? [])]).toEqual([...audio(CELT_20MS)]);
  });

  it.each([
    [0, 480],
    [1, 960],
    [2, 1920],
    [3, 2880],
    [11, 2880], // SILK: 10 / 20 / 40 / 60 ms
    [12, 480],
    [13, 960],
    [14, 480],
    [15, 960], // hybrid: 10 / 20 ms
    [16, 120],
    [17, 240],
    [18, 480],
    [19, 960],
    [31, 960], // CELT: 2.5 / 5 / 10 / 20 ms
  ])('config %i is %i samples a frame', (config, samples) => {
    const { ogg, packets } = collect();
    ogg.push(header(0));
    ogg.push(page([audio(config)]));
    expect(packets[0]?.n).toBe(samples);
  });

  it('counts two frames for codes 1 and 2 and the frame-count byte for code 3', () => {
    const { ogg, packets } = collect();
    ogg.push(header(0));
    ogg.push(page([audio(CELT_20MS, 1), audio(CELT_20MS, 2), audio(16, 3, 0x80 | 0x40 | 5)]));
    expect(packets.map((p) => p.n)).toEqual([1920, 1920, 600]);
  });

  it('refuses a packet of no or more than 120 ms', () => {
    const empty = collect();
    empty.ogg.push(header(0));
    expect(() => empty.ogg.push(page([audio(CELT_20MS, 3, 0)]))).toThrow('Invalid Opus duration');
    const long = collect();
    long.ogg.push(header(0));
    expect(() => long.ogg.push(page([audio(CELT_20MS, 3, 7)]))).toThrow('Invalid Opus duration');
    const max = collect();
    max.ogg.push(header(0));
    max.ogg.push(page([audio(CELT_20MS, 3, 6)]));
    expect(max.packets[0]?.n).toBe(5760);
    const code3NoCount = collect();
    code3NoCount.ogg.push(header(0));
    expect(() => code3NoCount.ogg.push(page([Buffer.from([(CELT_20MS << 3) | 3])]))).toThrow('Invalid Opus duration');
  });

  it('refuses an empty audio packet', () => {
    const { ogg } = collect();
    ogg.push(header(0));
    expect(() => ogg.push(page([Buffer.alloc(0)]))).toThrow('Opus packet before header');
  });

  it('joins a packet laced over several 255-byte segments and pages', () => {
    const big = audio(CELT_20MS, 0, undefined, 600);
    const { ogg, packets } = collect();
    ogg.push(header(0));
    ogg.push(page([big]));
    expect(packets).toHaveLength(1);
    expect(packets[0]?.b.equals(big)).toBe(true);

    // A packet continued on the next page: the first page ends on a 255 segment.
    const split = collect();
    split.ogg.push(header(0));
    const first = page([big.subarray(0, 510)]);
    expect(first[26]).toBe(3); // 255, 255, 0: the 0 would close the packet
    const open = Buffer.concat([first.subarray(0, 26), Buffer.from([2, 255, 255]), big.subarray(0, 510)]);
    split.ogg.push(open);
    expect(split.packets).toEqual([]);
    split.ogg.push(page([big.subarray(510)]));
    expect(split.packets).toHaveLength(1);
    expect(split.packets[0]?.b.equals(big)).toBe(true);
  });

  it('waits for the rest of a page that arrives in pieces', () => {
    const stream = Buffer.concat([
      header(312),
      page([audio(CELT_20MS), audio(CELT_20MS)]),
      page([audio(CELT_20MS)], { flags: EOS, granule: 2500n }),
    ]);
    const whole = collect();
    whole.ogg.push(stream);
    const bytes = collect();
    for (const byte of stream) bytes.ogg.push(Buffer.from([byte]));
    expect(bytes.packets.map(({ s, n }) => [s, n])).toEqual(whole.packets.map(({ s, n }) => [s, n]));
    expect(whole.packets).toHaveLength(3);
    const chunks = collect();
    chunks.ogg.push(new Uint8Array(stream.subarray(0, 20)));
    chunks.ogg.push(new Uint8Array(stream.subarray(20, 30)));
    chunks.ogg.push(stream.subarray(30));
    expect(chunks.packets.map(({ s, n }) => [s, n])).toEqual(whole.packets.map(({ s, n }) => [s, n]));
  });
});

describe('OggOpus final granule', () => {
  it('trims encoder padding from the last packet of the final page', () => {
    const { ogg, packets } = collect();
    ogg.push(header(312));
    ogg.push(page([audio(CELT_20MS), audio(CELT_20MS)], { flags: EOS, granule: 312n + 1500n }));
    expect(packets.map(({ s, n }) => [s, n])).toEqual([
      [-312, 960],
      [648, 852],
    ]);
    const last = packets.at(-1);
    expect((last?.s ?? 0) + (last?.n ?? 0)).toBe(1500);
  });

  it('ignores the granule on pages that are not the last', () => {
    const { ogg, packets } = collect();
    ogg.push(header(0));
    ogg.push(page([audio(CELT_20MS)], { granule: 10n }));
    expect(packets[0]?.n).toBe(960);
  });

  it('never trims more than the packet and never adds samples', () => {
    const short = collect();
    short.ogg.push(header(0));
    short.ogg.push(page([audio(CELT_20MS)]));
    short.ogg.push(page([audio(CELT_20MS)], { flags: EOS, granule: 100n }));
    expect(short.packets.map((p) => p.n)).toEqual([960, 0]);
    const long = collect();
    long.ogg.push(header(0));
    long.ogg.push(page([audio(CELT_20MS)], { flags: EOS, granule: 99999n }));
    expect(long.packets[0]?.n).toBe(960);
  });
});
