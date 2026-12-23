// The picture size an H.264 sequence parameter set states (ITU-T H.264, 7.3.2.1.1).

/** Profiles whose SPS carries the chroma format and bit depths. */
const HIGH_PROFILES: ReadonlySet<number> = new Set([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244]);
const YUV420 = 1;
const MB = 16;

class BitReader {
  private bit = 0;
  constructor(private readonly bytes: readonly number[]) {}

  u(count: number): number {
    let v = 0;
    for (let i = 0; i < count; i++, this.bit++) {
      const byte = this.bytes[this.bit >> 3];
      if (byte === undefined) throw new RangeError('past the end');
      v = v * 2 + ((byte >> (7 - (this.bit & 7))) & 1);
    }
    return v;
  }

  /** Exp-Golomb. The signed form takes the same bits. */
  ue(): number {
    let zeros = 0;
    while (this.u(1) === 0) if (++zeros > 31) throw new RangeError('no Exp-Golomb code');
    return 2 ** zeros - 1 + this.u(zeros);
  }
}

/** The payload without the bytes that keep start codes out of it. */
function unescaped(nal: Uint8Array): number[] {
  const out: number[] = [];
  let zeros = 0;
  for (const b of nal) {
    if (zeros >= 2 && b === 3) {
      zeros = 0;
      continue;
    }
    zeros = b === 0 ? zeros + 1 : 0;
    out.push(b);
  }
  return out;
}

/** False: a format this does not read further (4:4:4, scaling matrices). */
function skipColour(r: BitReader): boolean {
  if (r.ue() !== YUV420) return false;
  r.ue();
  r.ue();
  r.u(1);
  return r.u(1) === 0;
}

function skipPictureOrder(r: BitReader): void {
  const type = r.ue();
  if (type === 0) r.ue();
  if (type !== 1) return;
  r.u(1);
  r.ue();
  r.ue();
  for (let n = r.ue(); n > 0; n--) r.ue();
}

/** `nal`: from its type byte on. '576x324' as shown (cropping applied); null when it cannot be read. */
export function spsSize(nal: Uint8Array): string | null {
  try {
    const r = new BitReader(unescaped(nal.subarray(1)));
    const profile = r.u(8);
    r.u(16);
    r.ue();
    if (HIGH_PROFILES.has(profile) && !skipColour(r)) return null;
    r.ue();
    skipPictureOrder(r);
    r.ue();
    r.u(1);
    const w = (r.ue() + 1) * MB;
    const mapUnits = (r.ue() + 1) * MB;
    const fields = r.u(1) === 0 ? 2 : 1;
    if (fields === 2) r.u(1);
    r.u(1);
    const [left, right, top, bottom] = r.u(1) ? [r.ue(), r.ue(), r.ue(), r.ue()] : [0, 0, 0, 0];
    return `${w - 2 * (left + right)}x${mapUnits * fields - 2 * fields * (top + bottom)}`;
  } catch {
    return null;
  }
}
