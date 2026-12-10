import * as fs from 'node:fs';
import * as path from 'node:path';
import { stackOf } from '../activation/errors';
import { fileStamp } from '../tool-stamp';
import { run, type RunTool } from './run';
import { resolveTool, unwrapShim, whichFile } from './which';

/** The ffmpeg/ffprobe pair that runs, its version line and the GPU filters it was built with. */
export interface FfmpegTools {
  readonly ffmpeg: string;
  readonly ffprobe: string;
  readonly version: string;
  /** Older than ffmpeg 5.1: -vsync instead of -fps_mode. */
  readonly legacy: boolean;
  readonly gpuFilters: Set<string>;
  /** Binary path and file stamps ('' when unknown): part of the probe cache key. */
  readonly stamp: string;
  readonly cached?: boolean;
}

/** What the tools cache persists (globalState) between sessions. */
export interface ToolsRecord {
  readonly key: string;
  readonly v: number;
  readonly version: string;
  readonly legacy: boolean;
  readonly gpuFilters: readonly string[];
}

export interface ToolsCache {
  get(): Partial<ToolsRecord> | null | undefined;
  set(record: ToolsRecord): unknown;
}

export interface LocateDeps {
  readonly run?: RunTool | undefined;
  readonly log?: ((line: string) => void) | undefined;
}

/** Both binaries' paths and file stamps; null when either is missing (nothing to cache against). */
export async function toolsKey(ffmpeg: string, ffprobe: string): Promise<string | null> {
  const parts = await Promise.all(
    [ffmpeg, ffprobe].map(async (cmd) => {
      const f = await resolveTool(cmd);
      const st = f && (await fileStamp(f));
      return st ? `${f}|${st}` : null;
    }),
  );
  return parts.includes(null) ? null : parts.join('|');
}

// Bump when the set of discovered GPU filters changes so stale cached inventories re-probe.
export const TOOLS_CACHE_VER = 3;

// libplacebo lists as `N->V` (dynamic inputs), the others as `V->V`.
const KNOWN_FILTERS = [
  'scale_cuda',
  'vpp_qsv',
  'scale_vaapi',
  'tonemap_vaapi',
  'tonemap_opencl',
  'libplacebo',
  'zscale',
  'tonemap',
  'hwupload',
  'hwdownload',
];
const KNOWN_FILTER_RE = new RegExp(`^\\s*[.A-Z]+\\s+(${KNOWN_FILTERS.join('|')})\\s+[VN]->V\\b`, 'gm');

export function parseGpuFilters(stdout: unknown): Set<string> {
  return new Set(Array.from(String(stdout || '').matchAll(KNOWN_FILTER_RE), (m) => m[1] ?? ''));
}

/** On Windows a bare name or path whose PATH hit is a Scoop/Chocolatey shim becomes the real binary. */
async function unwrapped(cmd: string): Promise<string> {
  if (process.platform !== 'win32') return cmd;
  const f = await whichFile(cmd);
  const real = f && unwrapShim(f);
  return real && real !== f ? real : cmd;
}

async function pairOf(
  ffmpegSetting: string | undefined,
  ffprobeSetting: string | undefined,
): Promise<[string, string]> {
  const ffmpeg = await unwrapped(ffmpegSetting || 'ffmpeg');
  if (ffprobeSetting) {
    const probe = await unwrapped(ffprobeSetting);
    if (probe) return [ffmpeg, probe];
  }
  let ffprobe = 'ffprobe';
  if (path.isAbsolute(ffmpeg)) {
    const sib = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    if (fs.existsSync(sib)) ffprobe = sib;
  }
  if (ffprobe === 'ffprobe') ffprobe = await unwrapped(ffprobe);
  return [ffmpeg, ffprobe];
}

function fromCache(cache: ToolsCache, key: string, ffmpeg: string, ffprobe: string): FfmpegTools | null {
  const c = cache.get();
  if (!c || c.key !== key || c.v !== TOOLS_CACHE_VER || typeof c.version !== 'string') return null;
  return {
    ffmpeg,
    ffprobe,
    version: c.version,
    legacy: !!c.legacy,
    gpuFilters: new Set(c.gpuFilters || []),
    stamp: key,
    cached: true,
  };
}

/** -fps_mode arrived in ffmpeg 5.1; older builds use -vsync. Git builds (N-...) are new. */
export function isLegacyVersion(version: string): boolean {
  const m = /version n?(\d+)\.(\d+)/.exec(version);
  if (!m) return false;
  const major = Number(m[1]);
  return major < 5 || (major === 5 && Number(m[2]) < 1);
}

/** Finds a working ffmpeg/ffprobe pair and its inventory; null when either does not run. */
export async function locateTools(
  ffmpegSetting?: string,
  ffprobeSetting?: string,
  cache?: ToolsCache | null,
  deps: LocateDeps = {},
): Promise<FfmpegTools | null> {
  const exec = deps.run || run;
  const [ffmpeg, ffprobe] = await pairOf(ffmpegSetting, ffprobeSetting);
  const key = cache ? await toolsKey(ffmpeg, ffprobe) : null;
  if (cache && key) {
    const hit = fromCache(cache, key, ffmpeg, ffprobe);
    if (hit) return hit;
  }
  // Started together: on a cold disk each start costs 100-400 ms.
  const [v, p, filters] = await Promise.all([
    exec(ffmpeg, ['-hide_banner', '-version'], 10000),
    exec(ffprobe, ['-hide_banner', '-version'], 10000),
    exec(ffmpeg, ['-hide_banner', '-filters'], 10000),
  ]);
  if (v.code !== 0 || p.code !== 0) return null;
  const version = v.stdout.split(/\r?\n/)[0] ?? '';
  const legacy = isLegacyVersion(version);
  const gpuFilters = filters.code === 0 ? parseGpuFilters(filters.stdout) : new Set<string>();
  // A failed -filters run is not cached: it would hide the GPU filters until the binary changes.
  if (cache && key && filters.code === 0) {
    try {
      await cache.set({ key, v: TOOLS_CACHE_VER, version, legacy, gpuFilters: [...gpuFilters] });
    } catch (e) {
      deps.log?.(`ffmpeg tools cache write failed: ${stackOf(e)}`);
    }
  }
  return { ffmpeg, ffprobe, version, legacy, gpuFilters, stamp: key || '' };
}
