/** Cap: a file of tiny boxes would otherwise keep the moov search reading header after header. */
export const MAX_TOP_BOXES = 1024;
const MAX_MOOV_BYTES = 64 * 1024 * 1024;
const MP4_FAMILY = /\.(mp4|m4v|mov|3gp|3g2)$/i;

/** A file read by range: each host's own (a file handle, a Blob); never the whole file. */
export interface RangeReader {
  readonly size: number;
  /** Shorter only at the end of the file. */
  read(pos: number, len: number): Promise<Uint8Array>;
}

interface Box {
  readonly type: string;
  /** The payload start, after the box header. */
  readonly start: number;
  readonly end: number;
}

export function mayCarryRotation(name: string): boolean {
  return MP4_FAMILY.test(name);
}

/**
 * Degrees clockwise (0, 90, 180 or 270) to turn the first video track's decoded picture for display, from its track
 * header matrix; 0 when the file has none. Reads the top-level box headers and the moov only, wherever it sits.
 * A failed read rejects, so the caller decides whether to remember the answer.
 */
export async function mp4Rotation(file: RangeReader): Promise<number> {
  const moov = await readMoov(file);
  return moov ? rotationIn(moov) : 0;
}

const viewOf = (b: Uint8Array): DataView => new DataView(b.buffer, b.byteOffset, b.byteLength);
const typeAt = (b: Uint8Array, p: number): string => String.fromCharCode(...b.subarray(p, p + 4));

function* boxes(buf: Uint8Array, start: number, end: number): Generator<Box> {
  const view = viewOf(buf);
  let p = start;
  while (p + 8 <= end) {
    let size = view.getUint32(p);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(view.getBigUint64(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    yield { type: typeAt(buf, p + 4), start: p + hdr, end: p + size };
    p += size;
  }
}

function topLevelBoxSize(h: Uint8Array, remaining: number): number {
  if (h.length < 8) return 0;
  const view = viewOf(h);
  let size = view.getUint32(0);
  if (size === 1) {
    if (h.length < 16) return 0;
    size = Number(view.getBigUint64(8));
    if (size < 16) return 0;
  } else if (size === 0) size = remaining;
  return size >= 8 && size <= remaining ? size : 0;
}

async function readMoov(file: RangeReader): Promise<Uint8Array | null> {
  let p = 0;
  for (let n = 0; n < MAX_TOP_BOXES && p + 8 <= file.size; n++) {
    const h = await file.read(p, 16);
    const size = topLevelBoxSize(h, file.size - p);
    if (!size) return null;
    if (typeAt(h, 4) === 'moov') {
      if (size > MAX_MOOV_BYTES) return null;
      const moov = await file.read(p, size);
      return moov.length === size ? moov : null;
    }
    p += size;
  }
  return null;
}

function isVideo(moov: Uint8Array, mdia: Box): boolean {
  for (const m of boxes(moov, mdia.start, mdia.end)) {
    if (m.type === 'hdlr' && typeAt(moov, m.start + 8) === 'vide') return true;
  }
  return false;
}

/** The first video track's turn, or null for a track that is not video or has no header. */
function trackRotation(moov: Uint8Array, trak: Box): number | null {
  let tkhd: Box | null = null;
  let video = false;
  for (const b of boxes(moov, trak.start, trak.end)) {
    if (b.type === 'tkhd') tkhd = b;
    if (b.type === 'mdia' && isVideo(moov, b)) video = true;
  }
  if (!video || !tkhd) return null;
  const mat = tkhd.start + (moov[tkhd.start] === 1 ? 52 : 40);
  if (mat + 16 > tkhd.end) return 0;
  const view = viewOf(moov);
  const deg = Math.round((Math.atan2(view.getInt32(mat + 4), view.getInt32(mat)) * 180) / Math.PI);
  return (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
}

function rotationIn(moov: Uint8Array): number {
  const header = viewOf(moov).getUint32(0) === 1 ? 16 : 8;
  for (const trak of boxes(moov, header, moov.length)) {
    if (trak.type !== 'trak') continue;
    const rotation = trackRotation(moov, trak);
    if (rotation !== null) return rotation;
  }
  return 0;
}
