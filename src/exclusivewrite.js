'use strict';
// vscode.workspace.fs has no O_EXCL: local files use 'wx'; other schemes serialize per URI and stat inside the lock.
const fs = require('fs');

/** @type {Map<string, Promise<unknown>>} */
const inFlight = new Map();

function serialize(key, task) {
  const prev = inFlight.get(key) || Promise.resolve();
  const run = prev.then(task, task);
  const tail = run.catch(() => {});
  inFlight.set(key, tail);
  tail.then(() => { if (inFlight.get(key) === tail) inFlight.delete(key); });
  return run;
}

const isNotFound = (e) => !!e && (e.code === 'FileNotFound' || e.code === 'ENOENT');

/** @returns {Promise<'written' | 'exists'>} */
async function writeNew(wsFs, uri, data, { overwrite = false, nodeFs = fs.promises } = {}) {
  if (overwrite) {
    await wsFs.writeFile(uri, data);
    return 'written';
  }
  if (typeof wsFs.writeFileExclusive === 'function') return wsFs.writeFileExclusive(uri, data);
  if (uri.scheme === 'file' && uri.fsPath) {
    try {
      await nodeFs.writeFile(uri.fsPath, data, { flag: 'wx' });
      return 'written';
    } catch (e) {
      if (e && e.code === 'EEXIST') return 'exists';
      throw e;
    }
  }
  return serialize(uri.toString(), async () => {
    if (typeof wsFs.stat === 'function') {
      try {
        await wsFs.stat(uri);
        return 'exists';
      } catch (e) {
        if (!isNotFound(e)) throw e;
      }
    }
    await wsFs.writeFile(uri, data);
    return 'written';
  });
}

module.exports = { writeNew, serialize };
