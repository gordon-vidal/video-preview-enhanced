'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * A fresh directory under the OS temp dir for one process, removed when it exits (also after a failed assert or
 * process.exit). A fixed shared path would let two runs (host and VS Code tests, or two worktrees) write the same
 * ffmpeg outputs at once.
 */
function scratchDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  process.on('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* still open: the OS temp cleanup gets it */ }
  });
  return dir;
}

module.exports = { scratchDir };
