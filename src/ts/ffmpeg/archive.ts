import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from './run';

export interface TarResult {
  readonly code: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
}

export type RunTar = (cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<TarResult>;

export interface ExtractArchiveOptions {
  readonly run?: RunTar;
  readonly tar?: string;
  readonly signal?: AbortSignal | undefined;
}

const TAR_TIMEOUT_MS = 10 * 60 * 1000;

/** bsdtar on Windows (reads zip and 7z too); Git's GNU tar, often first on PATH, reads "C:" as a remote host. */
export function systemTar(
  platform: string = process.platform,
  systemRoot: string | undefined = process.env['SystemRoot'],
): string {
  return platform === 'win32' ? path.win32.join(systemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
}

/** A member path that stays inside the target folder: relative, no `..` part, no drive, backslash or control character. */
export function safePath(name: string | null | undefined): boolean {
  if (!name || name.length > 4096 || /[\0-\x1f\\]/.test(name)) return false;
  if (name.startsWith('/') || /^[a-z]:/i.test(name)) return false;
  return !name.split('/').some((p) => p === '..');
}

/** A safe path that can also be named on tar's command line, where `*?[]` match as patterns. */
export function safeMember(name: string | null | undefined): boolean {
  return !!name && name.length <= 1024 && !/[*?[\]]/.test(name) && safePath(name);
}

export function pickMember(names: readonly string[], base: string): string | null {
  return (
    names
      .filter((n) => !n.endsWith('/') && path.posix.basename(n) === base)
      .sort((a, b) => a.split('/').length - b.split('/').length || a.length - b.length)[0] || null
  );
}

const unsafe = (name: string): Error => new Error(`unsafe path in the archive: ${JSON.stringify(name.slice(0, 200))}`);

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

async function listMembers(
  archive: string,
  runFn: RunTar,
  tar: string,
  signal: AbortSignal | undefined,
  verbose = false,
): Promise<string[]> {
  const list = await runFn(tar, [verbose ? '-tvf' : '-tf', archive], TAR_TIMEOUT_MS, signal);
  if (list.code !== 0)
    throw new Error(
      `could not read ${path.basename(archive)}: ${(list.stderr || '').trim() || `exit ${list.code}`}${/xz/i.test(list.stderr || '') ? ' (is xz installed on this host?)' : ''}`,
    );
  return (list.stdout || '')
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter(Boolean);
}

// Case-folded, trailing dots and spaces dropped: Windows and macOS file systems map those spellings onto one file.
const fsKey = (name: string): string =>
  name
    .split('/')
    .filter((p) => p && p !== '.')
    .map((p) => p.replace(/[. ]+$/, '').toLowerCase())
    .join('/');

/** Refuses hard links and any member beneath a symlink member: bsdtar on Windows writes through such a link. */
function refuseLinkedMembers(names: readonly string[], modes: readonly string[]): void {
  if (modes.length !== names.length) throw new Error('could not list the archive consistently');
  const links = new Map<string, string>();
  for (const [i, name] of names.entries()) {
    const type = modes[i]?.[0];
    if (type === 'h') throw new Error(`hard link in the archive: ${JSON.stringify(name.slice(0, 200))}`);
    if (type === 'l') links.set(fsKey(name), name);
  }
  if (!links.size) return;
  for (const name of names) {
    const parts = fsKey(name).split('/');
    for (let n = 1; n < parts.length; n++) {
      const link = links.get(parts.slice(0, n).join('/'));
      if (link !== undefined)
        throw new Error(
          `${JSON.stringify(name.slice(0, 200))} in the archive goes through the link ${JSON.stringify(link.slice(0, 200))}`,
        );
    }
  }
}

async function untar(
  archive: string,
  dir: string,
  members: readonly string[],
  runFn: RunTar,
  tar: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const args = ['-xf', archive, '-C', dir, '--no-same-owner', ...(members.length ? ['--', ...members] : [])];
  const x = await runFn(tar, args, TAR_TIMEOUT_MS, signal);
  if (x.code !== 0)
    throw new Error(`could not unpack ${path.basename(archive)}: ${(x.stderr || '').trim() || `exit ${x.code}`}`);
}

/** Throws when a link under `dir` resolves outside it; links are never followed while walking. */
export async function assertContained(dir: string): Promise<void> {
  const top = path.resolve(dir);
  const root = await fs.promises.realpath(dir);
  const stack = [top];
  for (let d = stack.pop(); d !== undefined; d = stack.pop()) {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        stack.push(p);
        continue;
      }
      if (!e.isSymbolicLink()) continue;
      let real: string | null = null;
      try {
        real = await fs.promises.realpath(p);
      } catch {
        real = null;
      }
      const ok = real === null ? inside(top, path.resolve(d, await fs.promises.readlink(p))) : inside(root, real);
      if (!ok)
        throw new Error(`${path.relative(top, p).split(path.sep).join('/')} in the archive links outside the folder`);
    }
  }
}

/** Unpacks a whole archive into `dir`: refuses unsafe member paths and links before tar runs, and links that escape after. */
export async function extractArchive(archive: string, dir: string, opts: ExtractArchiveOptions = {}): Promise<void> {
  const runFn = opts.run || run;
  const tar = opts.tar || systemTar();
  const names = await listMembers(archive, runFn, tar, opts.signal);
  const bad = names.find((n) => !safePath(n));
  if (bad !== undefined) throw unsafe(bad);
  refuseLinkedMembers(names, await listMembers(archive, runFn, tar, opts.signal, true));
  await untar(archive, dir, [], runFn, tar, opts.signal);
  await assertContained(dir);
}

/** Unpacks only the members whose base names are `want`, each of which must land as a plain file inside `dir`. */
export async function extractMembers(
  archive: string,
  dir: string,
  want: readonly string[],
  opts: ExtractArchiveOptions = {},
): Promise<Record<string, string>> {
  const runFn = opts.run || run;
  const tar = opts.tar || systemTar();
  const names = await listMembers(archive, runFn, tar, opts.signal);
  const members: string[] = want.map((b) => {
    const m = pickMember(names, b);
    if (!m) throw new Error(`the archive did not contain ${b}`);
    return m;
  });
  for (const m of members) if (!safeMember(m)) throw unsafe(m);
  await untar(archive, dir, members, runFn, tar, opts.signal);
  const realDir = await fs.promises.realpath(dir);
  const out: Record<string, string> = {};
  for (const [i, m] of members.entries()) {
    const name = want[i] ?? m;
    const p = path.join(dir, ...m.split('/'));
    let st: fs.Stats;
    try {
      st = await fs.promises.lstat(p);
    } catch {
      throw new Error(`${name} was not unpacked`);
    }
    if (!st.isFile()) throw new Error(`${m} in the archive is not a plain file`);
    const real = await fs.promises.realpath(p);
    if (!real.startsWith(realDir + path.sep)) throw new Error(`${m} would land outside the build folder`);
    out[name] = p;
  }
  return out;
}
