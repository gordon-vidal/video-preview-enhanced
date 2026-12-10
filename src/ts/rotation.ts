import { promises as fsp } from 'node:fs';

// Returns 0, 90, 180 or 270: degrees clockwise to turn the decoded picture for display.

// Cap: a file of tiny boxes would otherwise keep this synchronous walk busy on the extension host thread.
export const MAX_TOP_BOXES = 1024;

interface Box {
  readonly type: string;
  /** The payload start, after the box header. */
  readonly start: number;
  readonly end: number;
}

interface FileReader {
  read(buf: Buffer, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
}

function* boxes(buf: Buffer, start: number, end: number): Generator<Box> {
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let hdr = 8;
    if (size === 1) {
      if (p + 16 > end) break;
      size = Number(buf.readBigUInt64BE(p + 8));
      hdr = 16;
    } else if (size === 0) size = end - p;
    if (size < hdr || p + size > end) break;
    yield { type, start: p + hdr, end: p + size };
    p += size;
  }
}

function topLevelBoxSize(h: Buffer, remaining: number): number {
  if (h.length < 8) return 0;
  let size = h.readUInt32BE(0);
  if (size === 1) {
    if (h.length < 16) return 0;
    size = Number(h.readBigUInt64BE(8));
    if (size < 16) return 0;
  } else if (size === 0) size = remaining;
  return size >= 8 && size <= remaining ? size : 0;
}

async function readMoov(fd: FileReader, fileSize: number, maxBoxes: number, maxBytes: number): Promise<Buffer | null> {
  const read = async (pos: number, len: number): Promise<Buffer> => {
    const b = Buffer.alloc(len);
    let n = 0;
    while (n < len) {
      const { bytesRead } = await fd.read(b, n, len - n, pos + n);
      if (!bytesRead) break;
      n += bytesRead;
    }
    return b.subarray(0, n);
  };
  let p = 0;
  for (let n = 0; n < maxBoxes && p + 8 <= fileSize; n++) {
    const h = await read(p, 16);
    const size = topLevelBoxSize(h, fileSize - p);
    if (!size) return null;
    if (h.toString('latin1', 4, 8) === 'moov') {
      if (size > maxBytes) return null;
      const moov = await read(p, size);
      return moov.length === size ? moov : null;
    }
    p += size;
  }
  return null;
}

interface CacheEntry {
  readonly stamp: string;
  readonly result: Promise<number>;
}

const rotationCache = new Map<string, CacheEntry>();
const ROTATION_CACHE_SIZE = 128;

export async function rotationOf(file: string): Promise<number> {
  if (!/\.(mp4|m4v|mov|3gp|3g2)$/i.test(file)) return 0;
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) return 0;
    const stamp = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
    const cached = rotationCache.get(file);
    if (cached?.stamp === stamp) return await cached.result;
    const result = readRotation(file, stat.size);
    const entry: CacheEntry = { stamp, result };
    rotationCache.delete(file);
    rotationCache.set(file, entry);
    if (rotationCache.size > ROTATION_CACHE_SIZE) {
      const oldest = rotationCache.keys().next();
      if (!oldest.done) rotationCache.delete(oldest.value);
    }
    try {
      return await result;
    } catch (e) {
      if (rotationCache.get(file) === entry) rotationCache.delete(file);
      throw e;
    }
  } catch {
    return 0;
  }
}

async function readRotation(file: string, size: number): Promise<number> {
  const fd = await fsp.open(file, 'r');
  try {
    const moov = await readMoov(fd, size, MAX_TOP_BOXES, 64 * 1024 * 1024);
    if (!moov) return 0;
    const header = moov.readUInt32BE(0) === 1 ? 16 : 8;
    for (const trak of boxes(moov, header, moov.length)) {
      if (trak.type !== 'trak') continue;
      let tkhd: Box | null = null;
      let video = false;
      for (const b of boxes(moov, trak.start, trak.end)) {
        if (b.type === 'tkhd') tkhd = b;
        if (b.type === 'mdia') {
          for (const m of boxes(moov, b.start, b.end)) {
            if (m.type === 'hdlr' && moov.toString('latin1', m.start + 8, m.start + 12) === 'vide') video = true;
          }
        }
      }
      if (!video || !tkhd) continue;
      const v1 = moov[tkhd.start] === 1;
      const mat = tkhd.start + (v1 ? 52 : 40);
      if (mat + 16 > tkhd.end) return 0;
      const a = moov.readInt32BE(mat);
      const b = moov.readInt32BE(mat + 4);
      const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
      return (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
    }
  } finally {
    await fd.close();
  }
  return 0;
}
