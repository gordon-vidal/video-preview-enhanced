// Unpack only ffmpeg/ffprobe by exact member name; extracted files must be plain files inside the build folder.
import { chooseBuild, installBuild } from './setup';
import * as hardware from './hardware';
import type { HardwareInfo } from './hardware';
import type { Build, InstalledBuild, InstallableBuild, ProgressFn, RunTool } from './setup';
import { extractMembers } from './ffmpeg/archive';

export { pickMember, safeMember } from './ffmpeg/archive';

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

export function extractTools(
  archive: string,
  dir: string,
  signal?: AbortSignal,
  opts: ExtractOptions = {},
): Promise<Record<string, string>> {
  return extractMembers(archive, dir, opts.names || ['ffmpeg', 'ffprobe'], { run: opts.run, tar: opts.tar, signal });
}

export async function chooseRemoteBuild(arch: string = process.arch, opts: ChooseRemoteOptions = {}): Promise<Build> {
  if (!ARCHES[arch]) throw new Error(`no ffmpeg download for Linux ${arch}`);
  // The NVIDIA driver picks the release line: an n9.0 build needs driver 610+ for NVENC.
  const detect = opts.detect || (process.platform === 'linux' ? hardware.detect : null);
  let hw: HardwareInfo | null = null;
  try {
    hw = detect ? await detect() : null;
  } catch {
    hw = null;
  }
  return chooseBuild(
    {
      os: 'linux',
      arch,
      gpus: (hw && hw.gpus) || [],
      vaapi: !!(hw && hw.vaapi),
      nvidiaDriver: (hw && hw.nvidiaDriver) || null,
    },
    opts.base ? { base: opts.base } : {},
  );
}

export function installRemoteBuild(
  build: InstallableBuild,
  storageDir: string,
  onProgress?: ProgressFn | null,
  signal?: AbortSignal,
  opts: ExtractOptions = {},
): Promise<InstalledBuild> {
  return installBuild(build, storageDir, onProgress, signal, {
    extract: (archive, dir, sig) => extractTools(archive, dir, sig, opts),
  });
}
