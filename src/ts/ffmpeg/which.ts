import * as fs from 'node:fs';
import * as path from 'node:path';

const isFileAsync = (f: string): Promise<boolean> =>
  fs.promises.stat(f).then(
    (st) => st.isFile(),
    () => false,
  );
const isFileSync = (f: string): boolean => {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
};

/** The file spawn() would run for `cmd`: an absolute path as is, a bare name from PATH; null when there is none. */
export async function whichFile(cmd: string): Promise<string | null> {
  if (path.isAbsolute(cmd)) return (await isFileAsync(cmd)) ? cmd : null;
  if (/[\\/]/.test(cmd)) return null;
  // spawn() without a shell runs only .com and .exe files on Windows (libuv's search), in this order.
  const exts = process.platform === 'win32' && !path.extname(cmd) ? ['.com', '.exe'] : [''];
  const dirs = (process.env['PATH'] || process.env['Path'] || '').split(path.delimiter).filter(Boolean);
  const all = dirs.flatMap((dir) => exts.map((ext) => path.join(dir, cmd + ext)));
  const found = await Promise.all(all.map(isFileAsync)); // in parallel: PATH often has 50 folders
  const i = found.indexOf(true);
  return i < 0 ? null : (all[i] ?? null);
}

const subdirs = (d: string): string[] =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(d, e.name));

function scoopTarget(dir: string, name: string): string | null {
  // Scoop: ffmpeg.shim beside ffmpeg.exe holds `path = C:\...\ffmpeg.exe`.
  try {
    const shim = path.join(dir, name.replace(/\.exe$/i, '.shim'));
    if (!isFileSync(shim)) return null;
    const m = /^\s*path\s*=\s*(.+?)\s*$/im.exec(fs.readFileSync(shim, 'utf8'));
    const target = m?.[1]?.replace(/^(["'])(.*)\1$/, '$2').trim();
    return target && isFileSync(target) ? target : null;
  } catch {
    return null;
  }
}

function chocolateyTarget(dir: string, name: string): string | null {
  // Chocolatey: <root>\bin\ffmpeg.exe -> <root>\lib\ffmpeg\tools\[...]\bin\ffmpeg.exe
  if (!/(^|[\\/])chocolatey[\\/]bin$/i.test(dir)) return null;
  const tools = path.join(dir, '..', 'lib', 'ffmpeg', 'tools');
  const direct = path.join(tools, 'ffmpeg', 'bin', name);
  if (isFileSync(direct)) return path.normalize(direct);
  try {
    const level1 = subdirs(tools);
    const level2 = level1.flatMap((d) => {
      try {
        return subdirs(d);
      } catch {
        return [];
      }
    });
    for (const d of [...level1, ...level2]) {
      const f = path.join(d, 'bin', name);
      if (isFileSync(f)) return path.normalize(f);
    }
    return null;
  } catch {
    return null;
  }
}

// Scoop/Chocolatey shims drop extra stdio descriptors (pipe:3 audio, pipe:4 timestamps): "Bad file descriptor".
export function unwrapShim<T>(exe: T, platform: NodeJS.Platform = process.platform): T | string {
  if (platform !== 'win32' || typeof exe !== 'string' || !/\.exe$/i.test(exe)) return exe;
  const dir = path.dirname(exe);
  const name = path.basename(exe);
  return scoopTarget(dir, name) ?? chocolateyTarget(dir, name) ?? exe;
}

/** The real binary behind `cmd` (PATH lookup, then shim unwrapping); null when it is not found. */
export async function resolveTool(cmd: string): Promise<string | null> {
  const f = await whichFile(cmd);
  return f ? unwrapShim(f) : null;
}
