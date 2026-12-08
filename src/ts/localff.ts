import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RunTool } from './setup';

interface FfmpegTools {
  readonly run: RunTool;
}

const { run } = require('../ffmpeg') as FfmpegTools;

/** An ffmpeg with the ffprobe next to it. */
export interface ToolPair {
  readonly ffmpeg: string;
  readonly ffprobe: string;
}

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
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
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
  const dir = path.join(storageDir, 'ffmpeg-local', id);
  await fs.promises.mkdir(dir, { recursive: true });
  // bsdtar (Windows 10+, macOS) reads zip and 7z; GNU tar (Linux) reads the tar family.
  const tar = process.platform === 'win32' ? path.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = await runFn(tar, ['-xf', archive, '-C', dir], 10 * 60 * 1000);
  if (r.code !== 0) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw new Error(`could not unpack ${path.basename(archive)}: ${(r.stderr || '').trim() || `exit ${r.code}`}${/\.7z$/i.test(archive) ? ' (unpack it yourself and choose the folder)' : ''}`);
  }
  return dir;
}

export async function resolveLocal(picked: string, opts: ResolveLocalOptions = {}): Promise<LocalTools> {
  const runFn = opts.run || run;
  let st: fs.Stats;
  try { st = fs.statSync(picked); } catch { throw new Error(`${picked} does not exist`); }
  let found: ToolPair | null = null;
  let unpackedTo: string | null = null;
  const drop = async (): Promise<void> => {
    if (unpackedTo) await fs.promises.rm(unpackedTo, { recursive: true, force: true }).catch(() => {});
  };
  if (st.isDirectory()) {
    found = findIn(picked);
    if (!found) throw new Error(`no ffmpeg${EXE} with ffprobe${EXE} next to it in ${picked} (looked in bin/ and below)`);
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
    if (!fs.existsSync(found.ffprobe)) throw new Error(`ffprobe${EXE} is missing next to ${path.basename(found.ffmpeg)} (both come in every ffmpeg build)`);
  }
  const v = await runFn(found.ffmpeg, ['-hide_banner', '-version'], 15000);
  const line = firstLine(v.stdout);
  if (v.code !== 0 || !/^ffmpeg version/i.test(line)) {
    await drop();
    throw new Error(`${found.ffmpeg} does not run as ffmpeg: ${firstLine((v.stderr || '').trim()) || line || `exit ${v.code}`}`);
  }
  const p = await runFn(found.ffprobe, ['-hide_banner', '-version'], 15000);
  if (p.code !== 0 || !/^ffprobe version/i.test(firstLine(p.stdout))) {
    await drop();
    throw new Error(`${found.ffprobe} does not run as ffprobe`);
  }
  return { ...found, version: line, unpackedTo };
}
