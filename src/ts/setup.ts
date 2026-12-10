import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { Agent, IncomingMessage } from 'node:http';
import * as https from 'node:https';
import * as path from 'node:path';
import { extractArchive } from './ffmpeg/archive';

/** What `ffmpeg.run` returns: `code` is null when the child was killed by its timeout. */
export interface ToolResult {
  readonly code: number | null;
  readonly stdout?: string;
  readonly stderr?: string;
}

export type RunTool = (cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal) => Promise<ToolResult>;

/** One downloadable archive of a build; `sha256` or `sha256Url` says what it must hash to. */
export interface BuildFile {
  readonly name: string;
  readonly url: string;
  readonly sha256?: string;
  readonly sha256Url?: string;
}

/** An ffmpeg release line, e.g. 8.1. */
export interface FfmpegLine {
  readonly major: number;
  readonly minor: number;
}

/** A portable ffmpeg build from a known source; `line` is set for BtbN builds. */
export interface Build {
  readonly source: string;
  readonly label: string;
  readonly licence: string;
  readonly page: string;
  readonly sizeMB: number;
  readonly note: string;
  readonly files: readonly BuildFile[];
  readonly line?: FfmpegLine;
}

/** What `downloadItem` reads of a build. */
export type OfferedBuild = Pick<Build, 'label' | 'sizeMB' | 'source'> & Partial<Pick<Build, 'note' | 'line'>>;

/** What `installBuild` reads of a build. */
export type InstallableBuild = Pick<Build, 'files'> & Partial<Pick<Build, 'sizeMB'>>;

export interface GpuInfo {
  readonly vendor: string;
  readonly name?: string;
  readonly driver?: string | null;
}

/** The machine a build is chosen for (hardware.detect, or the remote host's answer). */
export interface HardwareInfo {
  readonly os: string;
  readonly arch: string;
  readonly gpus?: readonly GpuInfo[] | null;
  readonly vaapi?: boolean;
  readonly nvidiaDriver?: string | null;
}

/** The ffmpeg that is in use now; `source: 'setting'` means the user's ffmpegPath. */
export interface FoundTools {
  readonly version?: string;
  readonly source?: string;
}

/** An NVENC driver mismatch from the encoder probe. */
export interface DriverNoticeFacts {
  readonly minDriver?: string | null;
}

export interface DownloadItemInput {
  readonly build: OfferedBuild;
  readonly found?: FoundTools | null;
  readonly nvidiaDriver?: string | null;
  readonly driverNotice?: DriverNoticeFacts | null;
  /** A remote window's host. */
  readonly host?: string | null;
}

export interface DriverMismatch {
  readonly have: string;
  readonly need: string;
  readonly buildLine: string;
}

export interface DownloadItem {
  readonly id: 'build';
  readonly label: string;
  readonly description: string;
  readonly detail: string;
  readonly recommended: boolean;
  readonly mismatch: DriverMismatch | null;
}

export interface InstalledBuild {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly dir: string;
}

/** Unpacks one downloaded archive into `dir` and says where ffmpeg and ffprobe landed. */
export type ExtractTools = (
  archive: string,
  dir: string,
  signal?: AbortSignal,
) => Promise<Partial<Record<'ffmpeg' | 'ffprobe', string>>>;

export interface InstallOptions {
  readonly extract?: ExtractTools;
}

export type ProgressFn = (fraction: number) => void;
export type AgentFor = (url: string) => Agent | undefined;

const UA = { 'User-Agent': 'video-preview-enhanced-vscode', Accept: 'application/vnd.github+json' } as const;
export const BTBN_DL = 'https://github.com/BtbN/FFmpeg-Builds/releases/download/';
const RIEDL = 'https://ffmpeg.martin-riedl.de/redirect/latest';
const IDLE_TIMEOUT_MS = 30000;

const noAgent: AgentFor = () => undefined;
let agentFor: AgentFor = noAgent;

export function setAgentFor(fn: AgentFor | null | undefined): void {
  agentFor = fn || noAgent;
}

interface HttpClient {
  get(url: string, options: http.RequestOptions, callback: (res: IncomingMessage) => void): http.ClientRequest;
}

// Redirects to http: anywhere but this machine fail, so a download never leaves TLS.
function client(url: string): HttpClient {
  const u = new URL(url);
  if (u.protocol === 'https:') return https;
  if (u.protocol === 'http:' && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.host.replace(/:\d+$/, ''))) return http;
  throw new Error(`refusing to download from ${u.protocol}//${u.host} (https only)`);
}

const redirectTo = (res: IncomingMessage, redirects: number): string | null => {
  const status = res.statusCode ?? 0;
  return status >= 300 && status < 400 && res.headers.location && redirects > 0 ? res.headers.location : null;
};

interface GetOptions {
  readonly json?: boolean;
  readonly redirects?: number;
  readonly signal?: AbortSignal;
}

function get(url: string, { json = false, redirects = 6, signal }: GetOptions = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!/^https:/i.test(url)) {
      try {
        client(url);
      } catch (e) {
        reject(e as Error);
        return;
      }
    }
    const req = client(url).get(url, { headers: UA, signal, agent: agentFor(url) }, (res) => {
      const location = redirectTo(res, redirects);
      if (location) {
        res.resume();
        resolve(get(new URL(location, url).toString(), { json, redirects: redirects - 1, signal }));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d: string) => (body += d));
      res.on('end', () => {
        try {
          resolve(json ? (JSON.parse(body) as unknown) : body);
        } catch (e) {
          reject(e as Error);
        }
      });
      res.on('error', reject);
    });
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the request's own idle timer: it ends with the request.
    req.setTimeout(IDLE_TIMEOUT_MS, () =>
      req.destroy(new Error(`no response from ${new URL(url).host} for ${IDLE_TIMEOUT_MS / 1000} s`)),
    );
    req.on('error', reject);
  });
}

const getText = async (url: string, signal?: AbortSignal): Promise<string> => String(await get(url, { signal }));

function download(
  url: string,
  dest: string,
  onBytes: ((bytes: number, total: number) => void) | null | undefined,
  signal: AbortSignal | undefined,
  redirects = 6,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!/^https:/i.test(url)) {
      try {
        client(url);
      } catch (e) {
        reject(e as Error);
        return;
      }
    }
    const req = client(url).get(
      url,
      { headers: { 'User-Agent': UA['User-Agent'] }, signal, agent: agentFor(url) },
      (res) => {
        const location = redirectTo(res, redirects);
        if (location) {
          res.resume();
          resolve(download(new URL(location, url).toString(), dest, onBytes, signal, redirects - 1));
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode} for ${url}`));
          return;
        }
        const total = Number(res.headers['content-length']) || 0;
        const hash = crypto.createHash('sha256');
        const out = fs.createWriteStream(dest);
        let bytes = 0;
        res.on('data', (d: Buffer) => {
          hash.update(d);
          bytes += d.length;
          if (onBytes) onBytes(bytes, total);
        });
        res.pipe(out);
        out.on('finish', () => {
          if (total && bytes !== total) reject(new Error(`download ended early (${bytes} of ${total} bytes)`));
          else resolve(hash.digest('hex'));
        });
        out.on('error', reject);
        res.on('error', (e) => {
          out.destroy();
          reject(e);
        });
      },
    );
    // eslint-disable-next-line vpe/no-unscoped-lifecycle -- the request's own idle timer: it ends with the request.
    req.setTimeout(IDLE_TIMEOUT_MS, () =>
      req.destroy(new Error(`no data from ${new URL(url).host} for ${IDLE_TIMEOUT_MS / 1000} s`)),
    );
    req.on('error', reject);
  });
}

export function downloadSizeMB(os: string = process.platform, arch: string = process.arch): number {
  if (os === 'darwin') return 60;
  if (os === 'win32') return arch === 'arm64' ? 54 : 77;
  return 135;
}

// n9.0+ needs NVENC API 13.1 (driver 610+), n8.0/n8.1 SDK 13.0 (driver 570+), earlier lines SDK 11.1 (driver 471.41+).
export function nvidiaLineMax(driver: string | null | undefined): FfmpegLine | null {
  const m = /^(\d+)(?:\.(\d+))?/.exec(String(driver || '').trim());
  if (!m) return null;
  const ver = Number(`${m[1]}.${m[2] || '0'}`);
  if (!(ver > 0) || ver >= 610) return null;
  if (ver >= 570) return { major: 8, minor: 1 };
  return { major: 7, minor: 1 };
}

interface Candidate {
  readonly asset: BuildFile & { readonly sha256: string };
  readonly major: number;
  readonly minor: number;
}

// LGPL builds only (licence: never GPL).
export async function chooseBuild(hw: HardwareInfo, { base = BTBN_DL }: { base?: string } = {}): Promise<Build> {
  if (hw.os === 'darwin') {
    const arch = hw.arch === 'arm64' ? 'arm64' : 'amd64';
    return {
      source: 'martin-riedl.de',
      label: `ffmpeg (latest release, macOS ${arch}, signed)`,
      licence: 'GPL',
      page: 'https://ffmpeg.martin-riedl.de/',
      sizeMB: downloadSizeMB('darwin'),
      note: 'VideoToolbox GPU decoding',
      files: ['ffmpeg', 'ffprobe'].map((n) => ({
        name: `${n}.zip`,
        url: `${RIEDL}/macos/${arch}/release/${n}.zip`,
        sha256Url: `${RIEDL}/macos/${arch}/release/${n}.zip.sha256`,
      })),
    };
  }

  const plat =
    hw.os === 'win32' ? (hw.arch === 'arm64' ? 'winarm64' : 'win64') : hw.arch === 'arm64' ? 'linuxarm64' : 'linux64';
  const ext = hw.os === 'win32' ? 'zip' : 'tar.xz';
  // Shared builds are about half the size on Windows; Linux uses the static ones (no library path to set up).
  const variant = hw.os === 'win32' ? 'lgpl-shared' : 'lgpl';
  const extRe = ext.replace('.', '\\.');
  // checksums.sha256 needs no GitHub API call, so no API rate limit.
  const text = await getText(`${base}latest/checksums.sha256`);
  const latest = text
    .split(/\r?\n/)
    .map((l) => /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(l.trim()))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ sha256: String(m[1]).toLowerCase(), name: String(m[2]), url: `${base}latest/${m[2]}` }));
  const re = new RegExp(`^ffmpeg-n(\\d+)\\.(\\d+)-latest-${plat}-${variant}-[\\d.]+\\.${extRe}$`);
  const candidates: Candidate[] = latest
    .flatMap((asset) => {
      const m = re.exec(asset.name);
      return m ? [{ asset, major: Number(m[1]), minor: Number(m[2]) }] : [];
    })
    .sort((p, q) => q.major - p.major || q.minor - p.minor);
  const vendors = new Set((hw.gpus || []).map((g) => g.vendor));
  // A known NVIDIA driver means an NVIDIA GPU even when none was listed (WSL, hosts without lspci).
  if (hw.nvidiaDriver) vendors.add('nvidia');
  const cap = vendors.has('nvidia') ? nvidiaLineMax(hw.nvidiaDriver) : null;
  const pick = cap
    ? candidates.find((c) => c.major < cap.major || (c.major === cap.major && c.minor <= cap.minor)) ||
      candidates[candidates.length - 1]
    : candidates[0];
  if (!pick) throw new Error(`no ${plat} build found in BtbN's latest release`);
  const gpu: string[] = [];
  if (hw.os === 'win32') gpu.push('Direct3D 11');
  if (vendors.has('intel')) gpu.push('Intel Quick Sync');
  if (vendors.has('nvidia')) gpu.push('NVIDIA NVDEC');
  if (hw.os === 'linux' && hw.vaapi) gpu.push('VA-API');
  return {
    source: 'BtbN/FFmpeg-Builds',
    label: `ffmpeg ${pick.major}.${pick.minor} (${plat}, LGPL)`,
    licence: 'LGPL-2.1',
    page: 'https://github.com/BtbN/FFmpeg-Builds/releases/tag/latest',
    sizeMB: downloadSizeMB(hw.os, hw.arch),
    note: gpu.length ? `GPU decoding via ${gpu.join(', ')}` : 'CPU decoding',
    files: [pick.asset],
    line: { major: pick.major, minor: pick.minor },
  };
}

export function ffmpegLine(version: string | null | undefined): FfmpegLine | null {
  const m = /ffmpeg version n?(\d+)\.(\d+)/i.exec(String(version || ''));
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}

const above = (a: FfmpegLine, b: FfmpegLine): boolean =>
  a.major > b.major || (a.major === b.major && a.minor > b.minor);
// Inverse of nvidiaLineMax: keep both in sync.
const lineDriver = (l: FfmpegLine): string | null => (l.major >= 9 ? '610' : l.major >= 8 ? '570' : null);

export function downloadItem({
  build,
  found = null,
  nvidiaDriver = null,
  driverNotice = null,
  host = null,
}: DownloadItemInput): DownloadItem {
  let why = '';
  let mismatch: DriverMismatch | null = null;
  const cap = nvidiaLineMax(nvidiaDriver);
  // An ffmpegPath setting wins over a downloaded build (extension.js tools()), so the download would change nothing.
  if (found && found.source !== 'setting' && cap && build.line && !above(build.line, cap)) {
    const have = ffmpegLine(found.version);
    const tooNew = have && above(have, cap);
    if (driverNotice || tooNew) {
      const need =
        driverNotice && driverNotice.minDriver
          ? String(driverNotice.minDriver).replace(/\.0+$/, '')
          : have && tooNew
            ? lineDriver(have)
            : null;
      why =
        `Matches NVIDIA driver ${nvidiaDriver}, so GPU encoding (NVENC) works. The ffmpeg you have${have ? ` (${have.major}.${have.minor})` : ''} ` +
        `needs ${need ? `driver ${need} or newer` : 'a newer driver'} for it. `;
      mismatch = {
        have: have ? `${have.major}.${have.minor}` : '',
        need: need ? `driver ${need}+` : 'a newer driver',
        buildLine: `${build.line.major}.${build.line.minor}`,
      };
    }
  }
  const recommended = !found || !!why;
  const matches = cap && build.line && !above(build.line, cap) ? `, matches NVIDIA driver ${nvidiaDriver}` : '';
  return {
    id: 'build',
    label: `$(cloud-download) Download portable ffmpeg${host ? ` for ${host}` : ''}${recommended ? '  (recommended)' : ''}`,
    description: `${build.label}${matches}, ~${build.sizeMB} MB from ${build.source}, no admin rights`,
    detail: `${why}Real-time 4K, HEVC 10-bit, AV1 and ProRes. ${build.note ? `${build.note}. ` : ''}Checked against the SHA-256 listed in the same release; stored in the extension's folder.`,
    recommended,
    mismatch,
  };
}

async function expectedSha(file: BuildFile, signal: AbortSignal | undefined): Promise<string | null> {
  if (file.sha256) return file.sha256;
  if (!file.sha256Url) return null;
  const text = await getText(file.sha256Url, signal);
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m && (m[2] === file.name || text.trim().split(/\r?\n/).length === 1)) return String(m[1]).toLowerCase();
  }
  const bare = /^([0-9a-f]{64})\b/i.exec(text.trim());
  return bare ? String(bare[1]).toLowerCase() : null;
}

export async function findBinary(dir: string, name: string): Promise<string | null> {
  const want = process.platform === 'win32' ? `${name}.exe` : name;
  const stack = [dir];
  for (let d = stack.pop(); d !== undefined; d = stack.pop()) {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.name === want) return p;
    }
  }
  return null;
}

// Always unpack into a new folder: the build in use stays intact until the caller switches over.
export async function installBuild(
  build: InstallableBuild,
  storageDir: string,
  onProgress?: ProgressFn | null,
  signal?: AbortSignal,
  opts: InstallOptions = {},
): Promise<InstalledBuild> {
  const root = path.join(storageDir, 'ffmpeg-builds');
  const hash = crypto
    .createHash('sha1')
    .update(build.files.map((f) => f.url).join('|'))
    .digest('hex')
    .slice(0, 10);
  const id = `${hash}-${Date.now().toString(36)}`;
  const dir = path.join(root, id);
  await fs.promises.mkdir(dir, { recursive: true });
  try {
    return await unpackInto(build, dir, root, id, onProgress, signal, opts.extract);
  } catch (e) {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}

async function unpackInto(
  build: InstallableBuild,
  dir: string,
  root: string,
  id: string,
  onProgress: ProgressFn | null | undefined,
  signal: AbortSignal | undefined,
  extract: ExtractTools | undefined,
): Promise<InstalledBuild> {
  let done = 0;
  const found: Partial<Record<'ffmpeg' | 'ffprobe', string>> = {};
  const totalMB = build.sizeMB || 100;
  for (const f of build.files) {
    const archive = path.join(dir, f.name);
    const want = await expectedSha(f, signal);
    const got = await download(
      f.url,
      archive,
      (b) => onProgress && onProgress(Math.min(0.97, (done + b / 1e6) / totalMB)),
      signal,
    );
    if (!want) throw new Error(`no checksum published for ${f.name}`);
    if (got !== want)
      throw new Error(`${f.name} failed its checksum (expected ${want.slice(0, 12)}…, got ${got.slice(0, 12)}…)`);
    done += (await fs.promises.stat(archive)).size / 1e6;
    if (extract) {
      Object.assign(found, await extract(archive, dir, signal));
      await fs.promises.unlink(archive).catch(() => {});
      continue;
    }
    await extractArchive(archive, dir, { signal });
    await fs.promises.unlink(archive).catch(() => {});
  }
  const ffmpeg = extract ? found.ffmpeg : await findBinary(dir, 'ffmpeg');
  const ffprobe = extract ? found.ffprobe : await findBinary(dir, 'ffprobe');
  if (!ffmpeg || !ffprobe) throw new Error('the archive did not contain ffmpeg and ffprobe');
  if (!extract) await prune(dir);
  if (process.platform !== 'win32') {
    await fs.promises.chmod(ffmpeg, 0o755);
    await fs.promises.chmod(ffprobe, 0o755);
  }
  if (onProgress) onProgress(1);
  // Best effort: a build still running may be locked on Windows; the next install retries.
  for (const other of await fs.promises.readdir(root)) {
    if (other !== id) await fs.promises.rm(path.join(root, other), { recursive: true, force: true }).catch(() => {});
  }
  return { ffmpeg, ffprobe, dir };
}

// Licence files must stay.
export async function prune(dir: string): Promise<void> {
  const stack = [dir];
  for (let d = stack.pop(); d !== undefined; d = stack.pop()) {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const drop = e.isDirectory()
        ? /^(include|doc|presets)$/.test(e.name) || (process.platform === 'win32' && e.name === 'lib')
        : /^ffplay(\.exe)?$/i.test(e.name);
      if (drop) await fs.promises.rm(p, { recursive: true, force: true }).catch(() => {});
      else if (e.isDirectory()) stack.push(p);
    }
  }
}
