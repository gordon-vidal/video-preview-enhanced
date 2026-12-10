import * as fs from 'node:fs';
import * as path from 'node:path';

export interface DirWatcher {
  close(): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface WatchIo {
  watch(dir: string, listener: (event: string, name: string | null) => void): DirWatcher;
  statSync(dir: string, options: { throwIfNoEntry: false }): { isDirectory(): boolean } | undefined;
}

export interface FileWatch {
  close(): void;
}

const nodeIo: WatchIo = {
  watch: (dir, listener) => fs.watch(dir, listener),
  statSync: (dir, options) => fs.statSync(dir, options),
};

// Watch the parent, not the file: replacing the file (atomic save) ends a watch on the file itself.
export function watchFile(
  file: string,
  onChange: () => void,
  onError: (error: unknown) => void,
  io: WatchIo = nodeIo,
): FileWatch {
  const dir = path.dirname(file);
  const base = path.basename(file).toLowerCase();
  let closed = false;
  let checkedAt = -Infinity;
  const close = (): void => {
    if (closed) return;
    closed = true;
    watcher.close();
  };
  const watcher = io.watch(dir, (event, name) => {
    if (closed) return;
    // On Windows, removing the directory can produce a stream of events naming the directory itself.
    if (name && path.isAbsolute(name)) {
      close();
      return;
    }
    if (event === 'rename' || !name) {
      const now = Date.now();
      if (now - checkedAt >= 1000) {
        checkedAt = now;
        try {
          if (!io.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
            close();
            return;
          }
        } catch (e) {
          close();
          onError(e);
          return;
        }
      }
    }
    if (!name || name.toLowerCase() === base) onChange();
  });
  watcher.on('error', (e) => {
    if (closed) return;
    close();
    onError(e);
  });
  return { close };
}
