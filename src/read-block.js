'use strict';

/** @import { HostToPage } from '../media/wire/hostToPage' */
/** @import { PageToHost } from '../media/wire/pageToHost' */
/** @typedef {Required<Pick<PageToHost<'readBlock'>, 'type' | 'page' | 'pos' | 'len'>>} ReadBlockRequest */
/** @typedef {HostToPage<'block'>} BlockReply */

// checkJs: start
// A negative start reaches fs as "read at the current position" (-1); a fraction or NaN throws a RangeError.
/**
 * @param {unknown} pos
 * @param {unknown} len
 * @returns {boolean}
 */
function isValidRange(pos, len) {
  return Number.isSafeInteger(pos) && /** @type {number} */ (pos) >= 0
    && Number.isSafeInteger(len) && /** @type {number} */ (len) >= 0;
}

/**
 * @param {{ read(buf: Uint8Array, offset: number, length: number, position: number): Promise<{ bytesRead: number }> }} fh
 * @param {number} size
 * @param {number} pos
 * @param {number} len
 * @param {number} max
 * @returns {Promise<Uint8Array>}
 */
async function readFileBlock(fh, size, pos, len, max) {
  if (!isValidRange(pos, len)) return new Uint8Array(0);
  const n = Math.max(0, Math.min(len, max, size - pos));
  if (!n) return new Uint8Array(0);
  const buf = new Uint8Array(n);
  const { bytesRead } = await fh.read(buf, 0, n, pos);
  return buf.subarray(0, bytesRead);
}

// A replaced page can still have a request in transit; a malformed range still gets a reply so the page never waits.
/**
 * @param {ReadBlockRequest} request
 * @param {(page: number) => boolean} isCurrent
 * @param {(pos: number, len: number) => Promise<Uint8Array | undefined>} read
 * @param {(reply: BlockReply) => void} post
 */
async function serveBlock(request, isCurrent, read, post) {
  const { page, pos, len } = request;
  if (!isCurrent(page)) return;
  if (!isValidRange(pos, len)) {
    post({ type: 'block', page, pos, data: new Uint8Array(0), error: 'invalid range' });
    return;
  }
  const data = await read(pos, len);
  if (data !== undefined && isCurrent(page)) post({ type: 'block', page, pos, data });
}
// checkJs: end

module.exports = { serveBlock, isValidRange, readFileBlock };
