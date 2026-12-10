import { posix, win32 } from 'node:path';
import { promises as fsp } from 'node:fs';

export type Env = Readonly<Record<string, string | undefined>>;

export interface ToolPair {
  readonly ffmpeg: string;
  readonly ffprobe: string;
}

export interface Place extends ToolPair {
  readonly dir: string;
  /** Used without asking; otherwise only offered, since another local user could have put it there. */
  readonly auto: boolean;
}

export interface FileStat {
  readonly isFile: boolean;
  readonly mode: number;
  readonly uid: number;
}

export interface LocatorFs {
  /** Follows symbolic links. */
  stat(file: string): Promise<FileStat | null>;
  realpath(file: string): Promise<string | null>;
  listDirs(dir: string): Promise<string[]>;
}

export const nodeLocatorFs: LocatorFs = {
  async stat(file) {
    try {
      const st = await fsp.stat(file);
      return { isFile: st.isFile(), mode: st.mode, uid: st.uid };
    } catch {
      return null;
    }
  },
  async realpath(file) {
    try {
      return await fsp.realpath(file);
    } catch {
      return null;
    }
  },
  async listDirs(dir) {
    try {
      return (await fsp.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
  },
};

export function dirOf(file: string): string {
  return posix.isAbsolute(file) ? posix.dirname(file) : win32.dirname(file);
}

export class UsualFolders {
  constructor(
    private readonly platform: NodeJS.Platform,
    private readonly env: Env,
    private readonly fs: LocatorFs,
  ) {}

  async places(): Promise<Place[]> {
    const all = this.platform === 'win32' ? await this.windows() : this.posix();
    const seen = new Set<string>();
    return all.filter((p) => !seen.has(p.ffmpeg) && !!seen.add(p.ffmpeg));
  }

  private async windows(): Promise<Place[]> {
    const out: Place[] = [];
    const add = (auto: boolean, ...parts: (string | undefined)[]): void => {
      if (!parts.every((p): p is string => !!p)) return;
      const dir = win32.join(...parts);
      out.push({ dir, ffmpeg: win32.join(dir, 'ffmpeg.exe'), ffprobe: win32.join(dir, 'ffprobe.exe'), auto });
    };
    const {
      LOCALAPPDATA: local,
      USERPROFILE: profile,
      ProgramFiles: programFiles,
      ProgramData: programData,
    } = this.env;
    add(true, local, 'Microsoft', 'WinGet', 'Links');
    if (local) {
      const packages = win32.join(local, 'Microsoft', 'WinGet', 'Packages');
      for (const id of (await this.fs.listDirs(packages)).filter((n) => /ffmpeg/i.test(n))) {
        for (const build of await this.fs.listDirs(win32.join(packages, id))) add(true, packages, id, build, 'bin');
        add(true, packages, id, 'bin');
      }
    }
    add(true, profile, 'scoop', 'shims');
    add(true, profile, 'scoop', 'apps', 'ffmpeg', 'current', 'bin');
    add(true, programFiles, 'ffmpeg', 'bin');
    add(false, programData, 'chocolatey', 'bin');
    add(false, `${this.env['SystemDrive'] || 'C:'}\\`, 'ffmpeg', 'bin');
    return out;
  }

  private posix(): Place[] {
    const out: Place[] = [];
    const home = this.env['HOME'] || '';
    const add = (dir: string, ffprobe = 'ffprobe'): void => {
      out.push({ dir, ffmpeg: posix.join(dir, 'ffmpeg'), ffprobe: posix.join(dir, ffprobe), auto: true });
    };
    const inHome = (...parts: string[]): void => {
      if (home) add(posix.join(home, ...parts));
    };
    add('/opt/homebrew/bin');
    add('/usr/local/bin');
    add('/opt/local/bin');
    add('/usr/bin');
    add('/home/linuxbrew/.linuxbrew/bin');
    inHome('.linuxbrew', 'bin');
    inHome('.nix-profile', 'bin');
    add('/run/current-system/sw/bin');
    add('/nix/var/nix/profiles/default/bin');
    inHome('.local', 'bin');
    inHome('bin');
    const conda = this.env['CONDA_PREFIX'];
    if (conda && posix.isAbsolute(conda)) add(posix.join(conda, 'bin'));
    add('/usr/lib/jellyfin-ffmpeg');
    // Last: a strictly confined snap cannot read /tmp, /mnt, /srv or hidden folders in $HOME.
    add('/snap/bin', 'ffmpeg.ffprobe');
    return out;
  }
}

export function othersCanReplace(st: Pick<FileStat, 'mode' | 'uid'>, uid: number): boolean {
  return (st.mode & 0o022) !== 0 && st.uid !== 0 && st.uid !== uid;
}

function foldersAbove(file: string): string[] {
  const out: string[] = [];
  for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
    out.push(dir);
    if (dir === posix.dirname(dir)) return out;
  }
}

export class FileTrust {
  /** `uid` is undefined where the platform has none (Windows). */
  constructor(
    private readonly fs: LocatorFs,
    private readonly platform: NodeJS.Platform,
    private readonly uid: number | undefined,
  ) {}

  async exists(file: string): Promise<boolean> {
    return !!(await this.fs.stat(file))?.isFile;
  }

  /** POSIX: no user other than root and the current one can replace the file, the real file behind a link, or a folder
   * above either. */
  async adoptable(file: string): Promise<boolean> {
    const uid = this.uid;
    if (this.platform === 'win32' || uid === undefined) return this.exists(file);
    const real = await this.fs.realpath(file);
    if (!real) return false;
    const folders = [...new Set([...foldersAbove(real), ...foldersAbove(file)])];
    const [st, ...dirs] = await Promise.all([this.fs.stat(real), ...folders.map((d) => this.fs.stat(d))]);
    return !!st?.isFile && !othersCanReplace(st, uid) && dirs.every((d) => !!d && !othersCanReplace(d, uid));
  }

  async adoptablePair(pair: ToolPair): Promise<boolean> {
    const [a, b] = await Promise.all([this.adoptable(pair.ffmpeg), this.adoptable(pair.ffprobe)]);
    return a && b;
  }
}
