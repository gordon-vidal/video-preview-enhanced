'use strict';
// Windows keeps a just-exited ffmpeg's files locked for a moment (scanner, indexer, handle teardown): rmSync then
// fails with EPERM/EBUSY. Retry, and never fail a test over a temp folder the OS cleans up later.
const fs = require('fs');

/** @param {string} dir */
function removeTempDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* left in the temp folder */ }
}

module.exports = { removeTempDir };
