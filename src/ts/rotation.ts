import { promises as fsp } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { mayCarryRotation, mp4Rotation } from '../../media/platform/mp4-rotation';

export { MAX_TOP_BOXES } from '../../media/platform/mp4-rotation';

interface CacheEntry {
  readonly stamp: string;
  readonly result: Promise<number>;
}

const rotationCache = new Map<string, CacheEntry>();
const ROTATION_CACHE_SIZE = 128;

/** Degrees clockwise (0, 90, 180 or 270) to turn the decoded picture for display. */
export async function rotationOf(file: string): Promise<number> {
  if (!mayCarryRotation(file)) return 0;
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

async function readFully(fd: FileHandle, pos: number, len: number): Promise<Buffer> {
  const b = Buffer.alloc(len);
  let n = 0;
  while (n < len) {
    const { bytesRead } = await fd.read(b, n, len - n, pos + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return b.subarray(0, n);
}

async function readRotation(file: string, size: number): Promise<number> {
  const fd = await fsp.open(file, 'r');
  try {
    return await mp4Rotation({ size, read: (pos, len) => readFully(fd, pos, len) });
  } finally {
    await fd.close();
  }
}
