'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

/** Removes a scratch directory (retrying while Windows still holds a file); a failure that persists is reported, never silent. */
function removeScratchDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.warn(`scratch dir not removed (${e.code || e.message}): ${dir}`);
  }
}

/**
 * A fresh directory under the OS temp dir for one run. A fixed shared path would let two runs (host and VS Code tests, or
 * two worktrees) write the same ffmpeg outputs at once. The caller removes it with removeScratchDir when done; it is also
 * removed when the process exits (after a failed assert or process.exit), a backstop only.
 */
function scratchDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  process.on('exit', () => removeScratchDir(dir));
  return dir;
}

module.exports = { scratchDir, removeScratchDir };
