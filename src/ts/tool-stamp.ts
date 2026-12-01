import { dirname } from 'node:path';
import { promises as fsp } from 'node:fs';

export interface StampFs {
  stat(file: string): Promise<{ readonly size: number; readonly mtimeMs: number }>;
  lstat(file: string): Promise<{ readonly size: number; readonly mtimeMs: number }>;
  readlink(file: string): Promise<string>;
}

export const nodeStampFs: StampFs = {
  stat: (file) => fsp.stat(file),
  lstat: (file) => fsp.lstat(file),
  readlink: (file) => fsp.readlink(file),
};

/** Changes whenever the binary may have: its size and time and its folder's time (a shared build's DLLs). */
export async function fileStamp(file: string, fs: StampFs = nodeStampFs): Promise<string | null> {
  try {
    // /snap/bin/<cmd> links to /usr/bin/snap, which a snap refresh leaves alone: the revision is what changes.
    const snap = /^\/snap\/bin\/([^/.]+)(?:\.[^/]+)?$/.exec(file);
    if (snap) {
      const [link, revision] = await Promise.all([fs.lstat(file), fs.readlink(`/snap/${snap[1]}/current`)]);
      return `snap:${snap[1]}:${revision}:${Math.round(link.mtimeMs)}`;
    }
    const [s, d] = await Promise.all([fs.stat(file), fs.stat(dirname(file))]);
    return `${s.size}:${Math.round(s.mtimeMs)}:${Math.round(d.mtimeMs)}`;
  } catch {
    return null;
  }
}
