import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileStamp } from '../tool-stamp';
import { inputArgs, isPlaylistFile, isUrlInput, wantedVariant, type FfmpegInput } from './input';
import { parseProbe, type ProbeResult, type RawProbe } from './probe-parse';
import { run } from './run';
import { resolveTool } from './which';

/** The ffprobe to run; `stamp` (from locateTools) saves resolving and stamping the binary again. */
export interface ProbeTools {
  readonly ffprobe: string;
  readonly version?: string | undefined;
  readonly stamp?: string | undefined;
}

/** A bounded least-recently-used cache that hands out copies: callers keep and change what they get. */
export class ProbeCache<V> {
  private readonly entries = new Map<string, V>(); // oldest first

  constructor(private readonly max: number) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (hit === undefined) return undefined;
    this.entries.delete(key); // most recently used last
    this.entries.set(key, hit);
    return structuredClone(hit);
  }

  set(key: string, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, structuredClone(value));
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.max) break;
      this.entries.delete(oldest);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

const PROBE_CACHE_MAX = 32;
export const probeCache = new ProbeCache<ProbeResult>(PROBE_CACHE_MAX);
const toolStamps = new WeakMap<ProbeTools, string>();

/** Binary, version, its file stamp and the file's path, size and time; null for URLs and anything uncacheable. */
async function probeKey(tools: ProbeTools | null | undefined, input: FfmpegInput): Promise<string | null> {
  if (isUrlInput(input) || typeof input !== 'string' || !tools) return null;
  let stamp = tools.stamp || toolStamps.get(tools);
  if (stamp === undefined) {
    const f = await resolveTool(tools.ffprobe);
    stamp = (f && (await fileStamp(f))) || '';
    toolStamps.set(tools, stamp);
  }
  if (!stamp) return null;
  try {
    const st = await fs.promises.stat(input);
    if (!st.isFile()) return null;
    return [tools.ffprobe, tools.version, stamp, path.resolve(input), st.size, Math.round(st.mtimeMs)].join('|');
  } catch {
    return null;
  }
}

export async function probe(tools: ProbeTools, input: FfmpegInput, signal?: AbortSignal): Promise<ProbeResult> {
  const key = await probeKey(tools, input);
  signal?.throwIfAborted();
  const hit = key ? probeCache.get(key) : undefined;
  if (hit) return hit;
  const r = await probeRun(tools, input, signal);
  signal?.throwIfAborted();
  if (key) probeCache.set(key, r);
  return r;
}

async function probeRun(tools: ProbeTools, input: FfmpegInput, signal?: AbortSignal): Promise<ProbeResult> {
  const url = isUrlInput(input);
  // Local files only, never manifests: a playlist-like file must not make ffprobe fetch URLs or open other files.
  if (!url && (await isPlaylistFile(input))) {
    throw new Error(
      'the file is a text playlist or manifest (DASH, HLS, ffconcat), not a video: native ffmpeg is not used for it',
    );
  }
  signal?.throwIfAborted();
  const io = inputArgs(input);
  const args = [
    '-v',
    'error',
    ...io.slice(0, -2),
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    ...io.slice(-2),
  ];
  const r = await run(tools.ffprobe, args, url ? 60000 : 30000, signal);
  signal?.throwIfAborted();
  if (r.code !== 0) throw new Error(`ffprobe failed: ${r.stderr.trim() || r.code}`);
  return parseProbe(JSON.parse(r.stdout) as RawProbe, url, wantedVariant(input));
}
