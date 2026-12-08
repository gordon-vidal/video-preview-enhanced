// Unpack only ffmpeg/ffprobe by exact member name; extracted files must be plain files inside the build folder.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { chooseBuild, installBuild } from './setup';
import * as hardware from './hardware';
import type { HardwareInfo } from './hardware';
import type { Build, InstalledBuild, InstallableBuild, ProgressFn, RunTool } from './setup';

interface FfmpegTools {
  readonly run: RunTool;
}

const { run } = require('../ffmpeg') as FfmpegTools;

export interface ExtractOptions {
  readonly run?: RunTool;
  /** Member base names to unpack, by default ffmpeg and ffprobe. */
  readonly names?: readonly string[];
  readonly tar?: string;
}

export interface ChooseRemoteOptions {
  readonly detect?: (() => Promise<HardwareInfo | null>) | null;
  readonly base?: string;
}

const ARCHES: Readonly<Partial<Record<string, string>>> = { x64: 'x64', arm64: 'arm64' };

export function supported(platform: string = process.platform, arch: string = process.arch): boolean {
  return platform === 'linux' && !!ARCHES[arch];
}

function tarCmd(): string {
  // Windows (tests only): the system bsdtar; Git's GNU tar reads "C:" as a remote host.
  return process.platform === 'win32' ? path.join(process.env['SystemRoot'] || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

export function safeMember(name: string | null | undefined): boolean {
  if (!name || name.length > 1024 || /[\0-\x1f\\*?[\]]/.test(name)) return false;
  if (name.startsWith('/') || /^[a-z]:/i.test(name)) return false;
  return !name.split('/').some((p) => p === '..');
}

export function pickMember(names: readonly string[], base: string): string | null {
  return names.filter((n) => !n.endsWith('/') && path.posix.basename(n) === base)
    .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0] || null;
}

export async function extractTools(archive: string, dir: string, signal?: AbortSignal, opts: ExtractOptions = {}): Promise<Record<string, string>> {
  const runFn = opts.run || run;
  const want = opts.names || ['ffmpeg', 'ffprobe'];
  const tar = opts.tar || tarCmd();
  const list = await runFn(tar, ['-tf', archive], 10 * 60 * 1000, signal);
  if (list.code !== 0) throw new Error(`could not read ${path.basename(archive)}: ${(list.stderr || '').trim() || `exit ${list.code}`}${/xz/i.test(list.stderr || '') ? ' (is xz installed on this host?)' : ''}`);
  const names = (list.stdout || '').split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
  const members: string[] = want.map((b) => {
    const m = pickMember(names, b);
    if (!m) throw new Error(`the archive did not contain ${b}`);
    return m;
  });
  for (const m of members) if (!safeMember(m)) throw new Error(`unsafe path in the archive: ${JSON.stringify(m.slice(0, 200))}`);
  const x = await runFn(tar, ['-xf', archive, '-C', dir, '--no-same-owner', '--', ...members], 10 * 60 * 1000, signal);
  if (x.code !== 0) throw new Error(`could not unpack ${path.basename(archive)}: ${(x.stderr || '').trim() || `exit ${x.code}`}`);
  const realDir = await fs.promises.realpath(dir);
  const out: Record<string, string> = {};
  for (const [i, m] of members.entries()) {
    const name = want[i] ?? m;
    const p = path.join(dir, ...m.split('/'));
    let st: fs.Stats;
    try { st = await fs.promises.lstat(p); } catch { throw new Error(`${name} was not unpacked`); }
    if (!st.isFile()) throw new Error(`${m} in the archive is not a plain file`);
    const real = await fs.promises.realpath(p);
    if (!real.startsWith(realDir + path.sep)) throw new Error(`${m} would land outside the build folder`);
    out[name] = p;
  }
  return out;
}

export async function chooseRemoteBuild(arch: string = process.arch, opts: ChooseRemoteOptions = {}): Promise<Build> {
  if (!ARCHES[arch]) throw new Error(`no ffmpeg download for Linux ${arch}`);
  // The NVIDIA driver picks the release line: an n9.0 build needs driver 610+ for NVENC.
  const detect = opts.detect || (process.platform === 'linux' ? hardware.detect : null);
  let hw: HardwareInfo | null = null;
  try { hw = detect ? await detect() : null; } catch { hw = null; }
  return chooseBuild({
    os: 'linux', arch, gpus: (hw && hw.gpus) || [], vaapi: !!(hw && hw.vaapi), nvidiaDriver: (hw && hw.nvidiaDriver) || null,
  }, opts.base ? { base: opts.base } : {});
}

export function installRemoteBuild(build: InstallableBuild, storageDir: string, onProgress?: ProgressFn | null,
  signal?: AbortSignal, opts: ExtractOptions = {}): Promise<InstalledBuild> {
  return installBuild(build, storageDir, onProgress, signal, {
    extract: (archive, dir, sig) => extractTools(archive, dir, sig, opts),
  });
}
