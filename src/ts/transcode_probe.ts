// Never trust `ffmpeg -encoders` alone: open each candidate on a tiny synthetic frame (~0.2 s).
import * as fs from 'node:fs';
import * as os from 'node:os';
import { CPU_ENCODERS, GPU_ENCODERS, encoderArgs, encoderFrame } from './transcode_args';
import type { RunTool } from './setup';

/** What ffmpeg says when its NVENC needs a newer NVIDIA driver. */
export interface NvencDriverError {
  readonly requiredApi: string | null;
  readonly foundApi: string | null;
  readonly minDriver: string | null;
}

export interface EncoderAttempt {
  readonly encoder: string;
  readonly device: string | undefined;
  readonly ok: boolean;
  readonly error: string | undefined;
}

/** The first GPU encoder that opened, or the CPU fallback (`hw: false`) with every attempt. */
export interface EncoderProbe {
  readonly encoder: string | null;
  readonly hw: boolean;
  readonly device?: string | undefined;
  readonly tried: EncoderAttempt[];
  readonly cpu: string | null;
  readonly driverNotice: NvencDriverError | null;
}

export interface ProbeOptions {
  readonly platform?: string;
  /** VA-API render nodes; by default the ones in /dev/dri. */
  readonly nodes?: readonly string[];
}

/** The encoder a stream uses; `v`/`at`/`noGpu` are set on records that are remembered. */
export interface EncoderChoice {
  readonly v?: number;
  readonly encoder: string | null;
  readonly hw: boolean;
  readonly device?: string | undefined;
  readonly cpu: string | null;
  readonly driverNotice: NvencDriverError | null;
  readonly at?: number;
  noGpu?: boolean;
}

export interface EncoderTools {
  readonly ffmpeg: string;
  readonly version?: string;
}

export interface EncoderForOptions extends ProbeOptions {
  readonly nvidiaDriver?: string | null;
  /** HostContext.machineTag, so WSL distros and remotes sharing a hostname keep their own encoder. */
  readonly machine?: string;
}

type EncoderRecords = Record<string, EncoderChoice>;

/** globalState, as far as the encoder cache uses it. */
export interface EncoderStore {
  get(key: string): EncoderRecords | undefined;
  update(key: string, value: EncoderRecords): PromiseLike<void> | void;
}

export function renderNodes(platform: string = process.platform): string[] {
  if (platform !== 'linux') return [];
  try {
    return fs
      .readdirSync('/dev/dri')
      .filter((f) => /^renderD\d+$/.test(f))
      .sort()
      .map((f) => `/dev/dri/${f}`);
  } catch {
    return [];
  }
}

export function platformEncoders(platform: string = process.platform): string[] {
  if (platform === 'win32') return ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf'];
  if (platform === 'darwin') return ['h264_videotoolbox'];
  if (platform === 'linux') return ['h264_nvenc', 'h264_vaapi'];
  return ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi'];
}

export function cpuEncoder(listing: string | null | undefined): string | null {
  if (/\slibx264\s/.test(listing || '')) return 'libx264';
  if (/\slibopenh264\s/.test(listing || '')) return 'libopenh264';
  return null;
}

export function parseNvencDriverError(stderr: string | null | undefined): NvencDriverError | null {
  const s = String(stderr || '');
  const api = /Required:\s*([\d.]+)\s+Found:\s*([\d.]+)/i.exec(s);
  const drv = /minimum required Nvidia driver[^0-9]*([\d.]+)/i.exec(s);
  if (!api && !drv && !/does not support the required nvenc API/i.test(s)) return null;
  return {
    requiredApi: api ? (api[1] ?? null) : null,
    foundApi: api ? (api[2] ?? null) : null,
    minDriver: drv ? (drv[1] ?? null) : null,
  };
}

export async function probeEncoder(ffmpeg: string, run: RunTool, opts: ProbeOptions = {}): Promise<EncoderProbe> {
  const platform = opts.platform || process.platform;
  const nodes = opts.nodes !== undefined ? opts.nodes : renderNodes(platform);
  const tried: EncoderAttempt[] = [];
  const list = await run(ffmpeg, ['-hide_banner', '-encoders'], 10000);
  if (list.code !== 0) throw new Error(`ffmpeg -encoders failed (${list.code}): ${String(list.stderr || '').trim()}`);
  const chain = [...platformEncoders(platform)];
  if (nodes.length && !chain.includes('h264_vaapi')) chain.push('h264_vaapi');
  const have = new Set(chain.filter((e) => new RegExp(`\\s${e}\\s`).test(list.stdout || '')));
  const cpu = cpuEncoder(list.stdout);
  let driverNotice: NvencDriverError | null = null;
  for (const enc of chain) {
    if (!have.has(enc)) continue;
    for (const device of enc === 'h264_vaapi' ? nodes : [undefined]) {
      const fr = encoderFrame(enc, device);
      const args = [
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        ...fr.pre,
        '-f',
        'lavfi',
        '-i',
        'color=s=256x256:r=30:d=0.2',
        '-vf',
        fr.vf,
        ...encoderArgs(enc, 30),
        '-frames:v',
        '3',
        '-f',
        'null',
        '-',
      ];
      const r = await run(ffmpeg, args, 8000);
      const ok = r.code === 0;
      const stderr = String(r.stderr || r.code);
      const lines = stderr.trim().split(/\r?\n/);
      const why = lines.find((l) => l.includes(`[${enc} @`)) || lines[lines.length - 1] || '';
      if (!ok && enc === 'h264_nvenc') {
        const parsed = parseNvencDriverError(stderr);
        if (parsed) driverNotice = parsed;
      }
      tried.push({ encoder: enc, device, ok, error: ok ? undefined : why.replace(/^\[[^\]]*\]\s*/, '') });
      // Preserve driverNotice if NVENC failed with a driver mismatch before a fallback GPU encoder succeeded.
      if (ok) return { encoder: enc, hw: true, device, tried, cpu, driverNotice };
    }
  }
  return { encoder: cpu, hw: false, tried, cpu, driverNotice };
}

/** One encoder choice per machine and ffmpeg: `until` is when it is probed again. */
class ProbeEntry {
  until = Infinity;
  choice: EncoderChoice | undefined;
  readonly result: Promise<EncoderChoice>;

  constructor(start: (entry: ProbeEntry) => Promise<EncoderChoice>) {
    this.result = start(this);
  }

  static settled(choice: EncoderChoice): ProbeEntry {
    const entry = new ProbeEntry(() => Promise.resolve(choice));
    entry.choice = choice;
    return entry;
  }
}

const encoderMem = new Map<string, ProbeEntry>();
export const ENCODER_KEY = 'remoteStreamEncoders';
export const ENCODER_CACHE_VER = 2; // bump to ignore legacy unversioned noGpu records (which defaulted to libx264)
const ENCODER_RETRY_MS = 60000;

/** `machine`: HostContext.machineTag, so WSL distros and remotes sharing a hostname keep their own encoder. */
export function encoderCacheKey(
  tools: EncoderTools,
  nvidiaDriver?: string | null,
  machine: string = os.hostname(),
): string {
  return `${machine}|${tools.ffmpeg}|${tools.version || ''}${nvidiaDriver ? `|nv:${nvidiaDriver}` : ''}`;
}

const isCpu = (encoder: string | null | undefined): boolean => !!encoder && CPU_ENCODERS.includes(encoder);

export async function encoderFor(
  tools: EncoderTools,
  run: RunTool,
  store: EncoderStore | null | undefined,
  log: (msg: string) => void = () => {},
  opts: EncoderForOptions = {},
): Promise<EncoderChoice> {
  const forced = process.env['VPE_RS_ENCODER'];
  if (forced) return { encoder: forced, hw: !CPU_ENCODERS.includes(forced), cpu: 'libx264', driverNotice: null };
  const key = encoderCacheKey(tools, opts.nvidiaDriver, opts.machine);
  const cached = encoderMem.get(key);
  if (cached && cached.until > Date.now()) return cached.result;
  const saved = !cached && store ? (store.get(ENCODER_KEY) || {})[key] : undefined;
  if (
    saved &&
    saved.v === ENCODER_CACHE_VER &&
    (saved.noGpu || (!!saved.encoder && GPU_ENCODERS.includes(saved.encoder)))
  ) {
    const rec: EncoderChoice = { ...saved, hw: !!saved.encoder && !isCpu(saved.encoder) };
    encoderMem.set(key, ProbeEntry.settled(rec));
    return rec;
  }
  const entry = new ProbeEntry(async (self) => {
    const t0 = Date.now();
    let r: EncoderProbe;
    try {
      r = await probeEncoder(tools.ffmpeg, run, opts);
    } catch (e) {
      log(
        `live transcode encoder probe on ${os.hostname()} failed: ${(e as Error).message}; no encoder available for this stream`,
      );
      self.until = 0;
      return { encoder: null, hw: false, cpu: null, driverNotice: null };
    }
    log(
      `remote stream encoder on ${os.hostname()}: ${r.encoder || 'none'}${r.device ? ` (${r.device})` : ''}, tested in ${Date.now() - t0} ms${r.tried.length ? `: ${r.tried.map((x) => `${x.encoder}${x.device ? ` ${x.device}` : ''} ${x.ok ? 'ok' : `failed (${x.error})`}`).join('; ')}` : ''}`,
    );
    const rec: EncoderChoice = {
      v: ENCODER_CACHE_VER,
      encoder: r.encoder,
      hw: r.hw,
      device: r.device,
      cpu: r.cpu,
      driverNotice: r.driverNotice || null,
      at: Date.now(),
    };
    self.choice = rec;
    if (!r.encoder || isCpu(r.encoder)) {
      if (r.tried.length) {
        self.until = Date.now() + ENCODER_RETRY_MS;
        return rec;
      }
      rec.noGpu = true;
    }
    if (store) {
      const all: EncoderRecords = { ...(store.get(ENCODER_KEY) || {}) };
      all[key] = rec;
      const keys = Object.keys(all).sort((a, b) => (all[b]?.at || 0) - (all[a]?.at || 0));
      for (const k of keys.slice(20)) delete all[k];
      try {
        await store.update(ENCODER_KEY, all);
      } catch {
        /* best effort: the next window probes again */
      }
    }
    return rec;
  });
  encoderMem.set(key, entry);
  return entry.result;
}

// A CPU fallback is kept only in memory, so both places are read.
export function knownDriverNotice(
  tools: EncoderTools | null | undefined,
  store: EncoderStore | null | undefined,
  nvidiaDriver?: string | null,
  machine?: string,
): NvencDriverError | null {
  if (!tools) return null;
  const key = encoderCacheKey(tools, nvidiaDriver, machine);
  const mem = encoderMem.get(key);
  const rec = (mem && mem.choice) || (store && (store.get(ENCODER_KEY) || {})[key]) || null;
  return (rec && rec.driverNotice) || null;
}

/** A runtime failure can be input-specific. Reprobe on next open. */
export function encoderFailed(
  tools: EncoderTools,
  choice: EncoderChoice | null | undefined,
  nvidiaDriver?: string | null,
  machine?: string,
): void {
  const entry = encoderMem.get(encoderCacheKey(tools, nvidiaDriver, machine));
  if (entry && entry.choice === choice) entry.until = 0;
}
