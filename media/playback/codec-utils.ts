import { measureRate as measure, snapRate } from './timeline';

export { snapRate };

interface HdrApi {
  dolbyVision(dv: unknown): { label: string; base: string } | null;
  outputLabel(on: unknown): string;
}

export function taggedMatrix(tag: unknown): 0 | 601 | 709 | 2020 {
  switch (tag) {
    case 1:
    case 'bt709':
      return 709;
    case 5:
    case 6:
    case 'bt470bg':
    case 'smpte170m':
      return 601;
    case 9:
    case 10:
    case 'bt2020-ncl':
    case 'bt2020-cl':
      return 2020;
    default:
      return 0;
  }
}

const hex2 = (n: number) => (n & 255).toString(16).padStart(2, '0');

export interface H264Stream {
  readonly extradata?: Uint8Array | undefined;
  readonly width?: number;
  readonly height?: number;
  readonly profile?: number;
  readonly level?: number;
}

export function h264Config(v: H264Stream) {
  const ex = v.extradata;
  const size = { codedWidth: v.width, codedHeight: v.height };
  if (ex && ex.length > 4 && ex[0] === 1) {
    return { codec: `avc1.${hex2(ex[1]!)}${hex2(ex[2]!)}${hex2(ex[3]!)}`, description: ex, ...size };
  }
  // Annex B stream (AVI, TS): no description; parameter sets travel in-band.
  const profile = v.profile && v.profile > 0 ? v.profile : 100;
  const level = v.level && v.level > 0 ? v.level : 51;
  return { codec: `avc1.${hex2(profile)}00${hex2(level)}`, ...size };
}

export function hdrLabel(
  v: { readonly colorTrc?: number; readonly dv?: unknown } | null | undefined,
  out?: { readonly on?: unknown } | null,
  hdr: HdrApi | undefined = (globalThis as { VpeHdr?: HdrApi }).VpeHdr,
): string {
  const k = v?.colorTrc === 16 ? ' · HDR PQ' : v?.colorTrc === 18 ? ' · HDR HLG' : '';
  const dv = v?.dv && hdr ? hdr.dolbyVision(v.dv) : null;
  const d = dv ? ` · ${dv.label} (${dv.base} base layer)` : '';
  return k && out && hdr ? `${k} (${hdr.outputLabel(out.on)})${d}` : `${k}${d}`;
}

const CH_FC = 0x4;
const CH_LFE = 0x8;
const WEBAUDIO_LAYOUTS = new Set([0x3, 0x4, 0x33, 0x603, 0x3f, 0x60f]); // stereo, mono, quad, quad(side), 5.1, 5.1(side)
const DEFAULT_BITS = [0x1, 0x2, CH_FC, CH_LFE, 0x200, 0x400, 0x10, 0x20]; // FL FR FC LFE SL SR BL BR
const LEFT = 0x1 | 0x10 | 0x40 | 0x200 | 0x1000 | 0x8000; // FL BL FLC SL TFL TBL
const RIGHT = 0x2 | 0x20 | 0x80 | 0x400 | 0x4000 | 0x20000; // FR BR FRC SR TFR TBR

function channelBits(ch: number, mask: number): number[] {
  const bits: number[] = [];
  if (mask) for (let b = 0; b < 32 && bits.length < ch; b++) if (mask & (1 << b)) bits.push(1 << b);
  while (bits.length < ch) bits.push(ch < 4 && bits.length === 2 ? CH_FC : (DEFAULT_BITS[bits.length] ?? 0));
  return bits;
}

/** Left and right gain of a speaker position. */
function stereoGains(bit: number): [number, number] {
  const h = Math.SQRT1_2;
  const side = bit === 0x1 || bit === 0x2 ? 1 : h;
  if (bit & LEFT) return [side, bit & RIGHT ? side : 0];
  return bit & RIGHT ? [0, side] : [h, h];
}

// WebAudio downmixes only mono/stereo/quad/5.1; other layouts would keep just FL/FR and lose the centre (dialogue).
export function toWebAudio(planes: Float32Array[], mask: number): Float32Array[] {
  const ch = planes.length;
  if (ch <= 2 || (mask ? WEBAUDIO_LAYOUTS.has(mask) : ch === 4 || ch === 6)) return planes;
  const bits = channelBits(ch, mask);
  const n = planes[0]!.length;
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  planes.forEach((p, c) => {
    if (bits[c] === CH_LFE) return;
    const [gl, gr] = stereoGains(bits[c]!);
    for (let i = 0; i < n; i++) {
      l[i]! += gl * p[i]!;
      r[i]! += gr * p[i]!;
    }
  });
  return [l, r];
}

export const AUDIO_CODECS = { mp3: 'mp3', flac: 'flac', vorbis: 'vorbis', opus: 'opus', aac: 'mp4a.40.2' } as const;

export function speedText(r: number): string {
  if (!Number.isFinite(r) || r > 99) return '>99×';
  if (r >= 10) return `${r.toFixed(0)}×`;
  if (r >= 0.995) return `${r.toFixed(1)}×`;
  return r >= 0.01 ? `${r.toFixed(2)}×` : '<0.01×';
}

export function measureRate(timestamps: readonly number[]): number | undefined {
  return measure(timestamps)?.fps;
}

export function nv12ToI420(src: Uint8Array, lay: readonly { offset: number; stride: number }[], w: number, h: number) {
  const cw = (w + 1) >> 1;
  const ch = (h + 1) >> 1;
  const data = new Uint8Array(w * h + 2 * cw * ch);
  const [luma, chroma] = [lay[0]!, lay[1]!];
  for (let y = 0; y < h; y++) {
    const row = luma.offset + y * luma.stride;
    data.set(src.subarray(row, row + w), y * w);
  }
  const u = w * h;
  const v = u + cw * ch;
  for (let y = 0; y < ch; y++) {
    const row = chroma.offset + y * chroma.stride;
    for (let x = 0; x < cw; x++) {
      data[u + y * cw + x] = src[row + 2 * x]!;
      data[v + y * cw + x] = src[row + 2 * x + 1]!;
    }
  }
  const layout = [
    { offset: 0, stride: w },
    { offset: u, stride: cw },
    { offset: v, stride: cw },
  ];
  return { data, layout };
}
