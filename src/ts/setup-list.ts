import type { HostContext } from './host-context';
import { describeTools, type BrokenChoice, type CheckedTools, type Located } from './ffmpeg-locator';
import type { Place } from './ffmpeg-places';

export type SetupItemId =
  | 'keep'
  | 'retest'
  | 'build'
  | 'none'
  | 'offered'
  | 'pickFile'
  | 'pickFolder'
  | 'pm'
  | 'remove';

export interface SetupItem {
  readonly id: SetupItemId;
  readonly label: string;
  readonly description?: string;
  readonly detail?: string;
}

export interface DownloadMismatch {
  readonly have: string;
  readonly need: string;
  readonly buildLine: string;
}

export interface DownloadEntry extends SetupItem {
  readonly id: 'build';
  readonly recommended: boolean;
  readonly mismatch: DownloadMismatch | null;
}

export interface Gpu {
  readonly name: string;
  readonly driver?: string | null;
}

export interface SetupListInput {
  readonly host: HostContext;
  readonly platform: string;
  readonly arch: string;
  readonly tools: Located<CheckedTools> | null;
  readonly broken?: BrokenChoice | undefined;
  /** Never run before it is picked. */
  readonly offered: Place | null;
  readonly download: DownloadEntry | null;
  readonly buildError: string;
  readonly blocked: boolean;
  readonly gpus: readonly Gpu[];
  readonly installCommand: string;
}

export interface SetupList {
  readonly items: readonly SetupItem[];
  readonly placeHolder: string;
  readonly title: string;
}

const LINUX_INSTALL: readonly (readonly [string, string])[] = [
  ['apt-get', 'sudo apt install ffmpeg'],
  ['dnf', 'sudo dnf install ffmpeg'],
  ['pacman', 'sudo pacman -S ffmpeg'],
  ['zypper', 'sudo zypper install ffmpeg'],
  ['apk', 'sudo apk add ffmpeg'],
];
const BIN_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const LINUX_ANY = 'sudo apt install ffmpeg   # or: sudo dnf install ffmpeg / sudo pacman -S ffmpeg';
const OS_NAMES: Readonly<Record<string, string>> = {
  linux: 'Linux',
  darwin: 'macOS',
  win32: 'Windows',
  freebsd: 'FreeBSD',
};

/** `has(file)`: the file exists on the host; null where it cannot be asked (an emulated host). */
export function installCommand(platform: string, has: ((file: string) => boolean) | null): string {
  if (platform === 'win32') return 'winget install --id Gyan.FFmpeg -e';
  if (platform === 'darwin') return 'brew install ffmpeg';
  const hit = has && LINUX_INSTALL.find(([tool]) => BIN_DIRS.some((dir) => has(`${dir}/${tool}`)));
  return hit ? hit[1] : LINUX_ANY;
}

export function noRemoteDownload(host: HostContext, platform: string, arch: string): string {
  return (
    `The portable download is for Linux x64 and arm64 hosts; ${host.label} runs ${OS_NAMES[platform] ?? platform} ${arch}. ` +
    `Install ffmpeg there or use one already there.`
  );
}

export function where(host: HostContext): string {
  if (host.kind === 'local') return 'on this computer';
  return host.kind === 'wsl' ? 'in WSL' : `on ${host.label}`;
}

function brokenText(broken: BrokenChoice, host: HostContext): string {
  return broken.source === 'setting'
    ? `Your videoPreviewEnhanced.ffmpegPath setting (${broken.ffmpeg}) does not run ${where(host)}: pick another ffmpeg or download one`
    : `The downloaded ffmpeg (${broken.ffmpeg}) does not run ${where(host)}: download it again or pick another`;
}

export function setupList(o: SetupListInput): SetupList {
  const { host, tools: t, download } = o;
  const remote = host.kind === 'remote';
  const name = host.label;
  const now = t
    ? describeTools(t)
    : `not installed ${where(host)} — the built-in decoder plays everything up to about 1080p`;
  const mismatch = download?.mismatch ?? null;
  const keep: SetupItem = {
    id: 'keep',
    label: '$(check) Keep current setup',
    detail:
      mismatch && t
        ? `Keep ffmpeg${mismatch.have ? ` ${mismatch.have}` : ''} [${t.source}] — GPU decoding works; GPU encoding (NVENC) needs ${mismatch.need}`
        : `Native ffmpeg: ${now}`,
  };
  const retest: SetupItem | null =
    t && !remote
      ? {
          id: 'retest',
          label: `$(beaker) Re-test ffmpeg ${where(host)}`,
          detail: 'Measures each GPU decoding method with short test clips (a minute or two, in the background).',
        }
      : null;
  const keepFirst = !!t && (!download || !download.recommended);
  const items: SetupItem[] = [];
  if (keepFirst) items.push(keep);
  if (keepFirst && retest) items.push(retest);
  if (download) items.push(download);
  else {
    const blocked = o.blocked ? ' (blocked? set http.proxy, or download ffmpeg in a browser and use it below)' : '';
    items.push({ id: 'none', label: '$(warning) No ffmpeg download available', detail: `${o.buildError}${blocked}` });
  }
  if (!t && o.offered) {
    items.push({
      id: 'offered',
      label: `$(file-binary) Use the ffmpeg in ${o.offered.dir}`,
      detail: 'Found in a folder another user of this computer could have put it in: you are asked before it is used.',
    });
  }
  if (mismatch && !keepFirst) items.push(keep);
  items.push({
    id: 'pickFile',
    label: remote ? `$(file-binary) Use an ffmpeg already on ${name}…` : '$(file-binary) Use an ffmpeg I already have…',
    description: o.platform === 'win32' ? 'ffmpeg.exe, or a downloaded .zip / .7z' : 'ffmpeg, or a downloaded archive',
    detail: "ffprobe is looked up next to it; an archive is unpacked into the extension's folder.",
  });
  items.push({
    id: 'pickFolder',
    label: remote
      ? `$(folder) Use an ffmpeg folder already on ${name}…`
      : '$(folder) Use an ffmpeg folder I already have…',
    detail: 'A folder with ffmpeg and ffprobe in it or in its bin/ folder (an unpacked build).',
  });
  items.push(
    remote
      ? {
          id: 'pm',
          label: `$(copy) Copy the install command for ${name}`,
          description: o.installCommand,
          detail: `Run it in a terminal on ${name}. It may need admin rights.`,
        }
      : {
          id: 'pm',
          label: '$(terminal) Install ffmpeg with the package manager',
          description: o.installCommand,
          detail: 'Opens a terminal with the command typed in; you press Enter. May need admin rights.',
        },
  );
  if (retest && !keepFirst) items.push(retest);
  if (t?.source === 'downloaded') items.push({ id: 'remove', label: '$(trash) Remove the downloaded ffmpeg' });
  if (!keepFirst && !mismatch) items.push(keep);
  const placeHolder = o.broken
    ? brokenText(o.broken, host)
    : mismatch && t
      ? `Found ffmpeg${mismatch.have ? ` ${mismatch.have}` : ''} [${t.source}] — GPU decoding works, but NVENC needs ${mismatch.need} or ffmpeg ${mismatch.buildLine}`
      : `Native ffmpeg now: ${now}`;
  const gpus = o.gpus.map((g) => `${g.name}${g.driver ? ` (driver ${g.driver})` : ''}`).join(', ') || 'no GPU found';
  const title = `Video Preview: optional ffmpeg · ${remote ? `${name} · ` : ''}${o.platform} ${o.arch} · ${gpus}`;
  return { items, placeHolder, title };
}
