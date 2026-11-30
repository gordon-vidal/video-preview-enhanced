'use strict';
// Drivers allow few GPU encoder sessions (consumer NVIDIA: 8 on a current driver); one opened past the limit fails.

const { CPU_ENCODERS } = require('./transcode_args');

const DEFAULT_GPU_SESSIONS = 8;

/** @param {string | null | undefined} enc */
function isGpuEncoder(enc) {
  return !!enc && enc !== 'copy' && !CPU_ENCODERS.includes(enc);
}

/** @param {any} n */
function limitOf(n) {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v >= 1 ? v : DEFAULT_GPU_SESSIONS;
}

/**
 * @param {number} [limit]
 */
function createGpuSessions(limit = DEFAULT_GPU_SESSIONS) {
  let max = limitOf(limit);
  /** @type {Set<{ kind: string, released: boolean }>} */
  const held = new Set();
  let noticed = false;
  return {
    get limit() { return max; },
    get used() { return held.size; },
    counts() {
      /** @type {Record<string, number>} */
      const out = {};
      for (const h of held) out[h.kind] = (out[h.kind] || 0) + 1;
      return out;
    },
    /** @param {any} n */
    setLimit(n) { max = limitOf(n); },
    /** @param {string} kind */
    acquire(kind) {
      if (held.size >= max) return null;
      const token = { kind, released: false };
      held.add(token);
      return token;
    },
    // Short jobs never take the last free session: it stays for a live stream.
    /** @param {string} kind */
    acquireShort(kind) {
      return held.size + 1 >= max ? null : this.acquire(kind);
    },
    // Idempotent: a second release (or null) does nothing.
    /** @param {{ released: boolean } | null | undefined} token */
    release(token) {
      if (!token || token.released) return;
      token.released = true;
      held.delete(/** @type {any} */ (token));
    },
    firstNotice() {
      if (noticed) return false;
      noticed = true;
      return true;
    },
  };
}

const sessions = createGpuSessions();

module.exports = { createGpuSessions, isGpuEncoder, limitOf, sessions, DEFAULT_GPU_SESSIONS };
