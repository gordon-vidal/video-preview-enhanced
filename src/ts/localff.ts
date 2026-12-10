import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ToolPair } from './ffmpeg-places';
import type { RunTool } from './setup';
import { run } from './ffmpeg';
import { extractArchive } from './ffmpeg/archive';

/** A picked ffmpeg that runs; `unpackedTo` is the folder an archive was unpacked into. */
export interface LocalTools extends ToolPair {
  readonly version: string;
  readonly unpackedTo: string | null;
}

export interface ResolveLocalOptions {
  readonly run?: RunTool;
  /** Where an archive is unpacked; without it only folders and binaries can be picked. */
  readonly storageDir?: string;
}

const EXE = process.platform === 'win32' ? '.exe' : '';
export const ARCHIVE_RE = /\.(zip|7z|tar\.xz|txz|tar\.gz|tgz|tar)$/i;
const MAX_DEPTH = 4;
const UNPACK_DIR = 'ffmpeg-local';
const UNPACKED_RE = /^[0-9a-f]{8}-[0-9a-z]+$/;

const firstLine = (text: string | undefined): string => (text || '').split(/\r?\n/)[0] || '';

export function findIn(dir: string): ToolPair | null {
  const names = [`ffmpeg${EXE}`, `ffprobe${EXE}`] as const;
  const has = (d: string): boolean => names.every((n) => fs.existsSync(path.join(d, n)));
  const pair = (d: string): ToolPair => ({ ffmpeg: path.join(d, names[0]), ffprobe: path.join(d, names[1]) });
  for (const d of [dir, path.join(dir, 'bin')]) if (has(d)) return pair(d);
  const queue: Array<[string, number]> = [[dir, 0]];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const [d, depth] = next;
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(d, e.name);
      if (has(p)) return pair(p);
      if (depth + 1 < MAX_DEPTH) queue.push([p, depth + 1]);
    }
  }
  return null;
}

export async function unpack(archive: string, storageDir: string, runFn: RunTool = run): Promise<string> {
  const id = `${crypto.createHash('sha1').update(path.resolve(archive)).digest('hex').slice(0, 8)}-${Date.now().toString(36)}`;
  const dir = path.join(storageDir, UNPACK_DIR, id);
  await fs.promises.mkdir(dir, { recursive: true });
  try {
    await extractArchive(archive, dir, { run: runFn });
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}${/\.7z$/i.test(archive) ? ' (unpack it yourself and choose the folder)' : ''}`,
    );
  }
  return dir;
}

const unpackedAt = (name: string): number =>
  UNPACKED_RE.test(name) ? parseInt(name.slice(name.indexOf('-') + 1), 36) : NaN;

/** Removes archives unpacked before `keep`, never a newer one; a folder an ffmpeg still runs from on Windows stays until the next pick. Call it once `keep` is saved: until then the setting still names an older one. */
export async function pruneUnpacked(storageDir: string, keep: string): Promise<string[]> {
  const root = path.join(storageDir, UNPACK_DIR);
  const keepAt = unpackedAt(path.basename(keep));
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (!e.isDirectory() || !(unpackedAt(e.name) < keepAt)) continue;
    if (
      await fs.promises.rm(p, { recursive: true, force: true }).then(
        () => true,
        () => false,
      )
    )
      removed.push(p);
  }
  return removed;
}

export async function resolveLocal(picked: string, opts: ResolveLocalOptions = {}): Promise<LocalTools> {
  const runFn = opts.run || run;
  let st: fs.Stats;
  try {
    st = fs.statSync(picked);
  } catch {
    throw new Error(`${picked} does not exist`);
  }
  let found: ToolPair | null = null;
  let unpackedTo: string | null = null;
  const drop = async (): Promise<void> => {
    if (unpackedTo) await fs.promises.rm(unpackedTo, { recursive: true, force: true }).catch(() => {});
  };
  if (st.isDirectory()) {
    found = findIn(picked);
    if (!found)
      throw new Error(`no ffmpeg${EXE} with ffprobe${EXE} next to it in ${picked} (looked in bin/ and below)`);
  } else if (ARCHIVE_RE.test(picked)) {
    if (!opts.storageDir) throw new Error('no folder to unpack into');
    unpackedTo = await unpack(picked, opts.storageDir, runFn);
    found = findIn(unpackedTo);
    if (!found) {
      await drop();
      throw new Error(`${path.basename(picked)} holds no ffmpeg${EXE} with ffprobe${EXE}`);
    }
  } else {
    const base = path.basename(picked).toLowerCase();
    if (base === `ffprobe${EXE}`) found = { ffmpeg: path.join(path.dirname(picked), `ffmpeg${EXE}`), ffprobe: picked };
    else found = { ffmpeg: picked, ffprobe: path.join(path.dirname(picked), `ffprobe${EXE}`) };
    if (!fs.existsSync(found.ffprobe))
      throw new Error(
        `ffprobe${EXE} is missing next to ${path.basename(found.ffmpeg)} (both come in every ffmpeg build)`,
      );
  }
  const v = await runFn(found.ffmpeg, ['-hide_banner', '-version'], 15000);
  const line = firstLine(v.stdout);
  if (v.code !== 0 || !/^ffmpeg version/i.test(line)) {
    await drop();
    throw new Error(
      `${found.ffmpeg} does not run as ffmpeg: ${firstLine((v.stderr || '').trim()) || line || `exit ${v.code}`}`,
    );
  }
  const p = await runFn(found.ffprobe, ['-hide_banner', '-version'], 15000);
  if (p.code !== 0 || !/^ffprobe version/i.test(firstLine(p.stdout))) {
    await drop();
    throw new Error(`${found.ffprobe} does not run as ffprobe`);
  }
  return { ...found, version: line, unpackedTo };
}
