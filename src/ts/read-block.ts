import type { HostToPage } from '../../media/wire/hostToPage';
import type { PageToHost } from '../../media/wire/pageToHost';

export type ReadBlockRequest = Required<Pick<PageToHost<'readBlock'>, 'type' | 'page' | 'pos' | 'len'>>;
export type BlockReply = HostToPage<'block'>;

export interface BlockReader {
  read(buf: Uint8Array, offset: number, length: number, position: number): Promise<{ readonly bytesRead: number }>;
}

// A negative start reaches fs as "read at the current position" (-1); a fraction or NaN throws a RangeError.
export function isValidRange(pos: unknown, len: unknown): boolean {
  return (
    typeof pos === 'number' &&
    Number.isSafeInteger(pos) &&
    pos >= 0 &&
    typeof len === 'number' &&
    Number.isSafeInteger(len) &&
    len >= 0
  );
}

export async function readFileBlock(
  fh: BlockReader,
  size: number,
  pos: number,
  len: number,
  max: number,
): Promise<Uint8Array> {
  if (!isValidRange(pos, len)) return new Uint8Array(0);
  const n = Math.max(0, Math.min(len, max, size - pos));
  if (!n) return new Uint8Array(0);
  const buf = new Uint8Array(n);
  const { bytesRead } = await fh.read(buf, 0, n, pos);
  return buf.subarray(0, bytesRead);
}

// A replaced page can still have a request in transit; a malformed range still gets a reply so the page never waits.
export async function serveBlock(
  request: ReadBlockRequest,
  isCurrent: (page: number) => boolean,
  read: (pos: number, len: number) => Promise<Uint8Array | undefined>,
  post: (reply: BlockReply) => void,
): Promise<void> {
  const { page, pos, len } = request;
  if (!isCurrent(page)) return;
  if (!isValidRange(pos, len)) {
    post({ type: 'block', page, pos, data: new Uint8Array(0), error: 'invalid range' });
    return;
  }
  const data = await read(pos, len);
  if (data !== undefined && isCurrent(page)) post({ type: 'block', page, pos, data });
}
