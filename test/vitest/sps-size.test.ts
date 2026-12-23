import { describe, expect, it } from 'vitest';
import { PacketCache } from '../../media/engine/index';
import { spsSize } from '../../media/engine/sps-size';

const bytes = (hex: string): Uint8Array => new Uint8Array((hex.match(/../g) ?? []).map((x) => Number.parseInt(x, 16)));

/** As ffmpeg 8.1 wrote them: h264_nvenc (high profile, escaped bytes) and libopenh264 (baseline). */
const NVENC_324 = '674d40159652812057f3e022000007d000017701c0000061a800003d0905de511f1c2596';
const NVENC_216 = '674d401596528303bf2e022000007d000017701c0000061a800003d0905de511f1c25960';
const NVENC_1080 = '674d4028965280f0044fcb808800001f400005dc0700000300b71b00003d0905de511f1c2996';
const OPENH264_324 = '6742c0158c680902b79f0101e1108d40';
const OPENH264_1080 = '6742c0288c680780227e5c0407844235';

describe('spsSize', () => {
  it.each([
    [NVENC_324, '576x324'],
    [NVENC_216, '384x216'],
    [NVENC_1080, '1920x1080'],
    [OPENH264_324, '576x324'],
    [OPENH264_1080, '1920x1080'],
  ])('reads %s as %s', (sps, size) => {
    expect(spsSize(bytes(sps))).toBe(size);
  });

  it('is null for one cut short', () => {
    expect(spsSize(bytes(NVENC_324.slice(0, 12)))).toBeNull();
    expect(spsSize(new Uint8Array())).toBeNull();
  });
});

describe('PacketCache and another encoder', () => {
  const PPS = '0000000168ce3c80';
  const idr = (sps: string): Uint8Array => bytes(`00000001${sps}${PPS}00000165888400`);
  const gop = (cache: PacketCache, run: string, from: number, sps: string, enc: number): void => {
    cache.add(run, { t: from, key: true, idr: true, data: idr(sps), enc });
    for (let i = 1; i < 12; i++) cache.add(run, { t: from + i / 24, key: false, data: new Uint8Array(8), enc });
  };

  it('keeps what a GPU encoder sent when the pictures behind it come from the CPU one, at the same size', () => {
    const cache = new PacketCache({ order: 'monotonic' });
    gop(cache, 'seek:1', 70, NVENC_324, 1);
    gop(cache, 'seek:2', 40, NVENC_324, 2);
    gop(cache, 'fill:1', 38, OPENH264_324, 3);
    expect([70, 40, 38].map((t) => cache.find(t)?.enc)).toEqual([1, 2, 3]);
  });

  it('drops the smaller pictures once larger ones come', () => {
    const cache = new PacketCache({ order: 'monotonic' });
    gop(cache, 'seek:1', 70, NVENC_216, 1);
    gop(cache, 'seek:2', 40, NVENC_324, 2);
    expect(cache.find(70)).toBeNull();
    expect(cache.find(40)?.enc).toBe(2);
  });
});
