import * as nodeFs from 'node:fs';
import { run as ffmpegRun } from './ffmpeg';
import type { RunOutput } from './ffmpeg';

export type GpuVendor = 'nvidia' | 'amd' | 'intel' | 'apple' | 'qualcomm' | 'other';
type PciVendor = Exclude<GpuVendor, 'apple' | 'other'>;

export interface Gpu {
  vendor: GpuVendor;
  name: string;
  driver: string;
}

/** `status`: 'unknown' when no source answered, so an empty `gpus` is no "no GPU" (do not store it as one). */
export interface HardwareInfo {
  os: NodeJS.Platform;
  arch: string;
  gpus: Gpu[];
  nvidiaDriver: string | null;
  vaapi: boolean;
  status: 'detected' | 'unknown';
}

export type Run = (cmd: string, args: readonly string[], timeoutMs: number) => Promise<RunOutput>;

/** The few file system calls detection makes (fakeable in tests). */
export interface HardwareFs {
  readFileSync(path: string, encoding: 'utf8'): string;
  existsSync(path: string): boolean;
  readdirSync(path: string): string[];
}

export interface DetectIo {
  readonly run?: Run;
  readonly fs?: HardwareFs;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
}

/** The fields encoder choice reads: a detect() result, or a stored record of one. */
export interface EncoderHost {
  readonly os?: string;
  readonly gpus: readonly { readonly vendor?: string }[];
  readonly nvidiaDriver?: string | null;
  readonly vaapi?: boolean;
}

export type EncoderResult = { readonly ok: true; readonly ms: number } | { readonly ok: false; readonly error: string };

interface Found {
  readonly gpus: Gpu[];
  readonly answered: boolean;
}

function vendorOf(text: string): GpuVendor {
  const t = text.toLowerCase();
  if (t.includes('nvidia')) return 'nvidia';
  if (t.includes('amd') || t.includes('advanced micro') || t.includes('radeon')) return 'amd';
  if (t.includes('intel')) return 'intel';
  if (t.includes('apple')) return 'apple';
  if (t.includes('qualcomm') || t.includes('adreno')) return 'qualcomm';
  return 'other';
}

/** Windows reports NVIDIA drivers as e.g. 32.0.15.8115 -> 581.15. */
export function nvidiaFromWindowsVersion(v: string | null | undefined): string | null {
  const digits = String(v).replace(/\./g, '');
  if (!/^\d{5,}$/.test(digits)) return null; // also non-numeric text (a missing DriverVersion is "undefined")
  const last5 = digits.slice(-5);
  return `${Number(last5.slice(0, 3))}.${last5.slice(3)}`;
}

const PCI_VENDORS: Readonly<Partial<Record<string, PciVendor>>> = {
  '10de': 'nvidia',
  '8086': 'intel',
  '1002': 'amd',
  '1022': 'amd',
  '5143': 'qualcomm',
};
const REG_CLASS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
const REG_VALUES = ['DriverDesc', 'DriverVersion', 'ProviderName', 'MatchingDeviceId'] as const;
type RegValue = (typeof REG_VALUES)[number];

/** `reg query ... /s /v <value>` output per value name. */
export type RegistryOutputs = Readonly<Partial<Record<RegValue, string>>>;
type RegistryAdapter = Partial<Record<RegValue, string>>;

function makeGpu(
  name: string | undefined,
  vendorText: string | undefined,
  driverVersion: string | undefined,
  pciVendor?: string,
): Gpu | null {
  if (!name || /basic display|remote display|virtual/i.test(name)) return null;
  let vendor = vendorOf(`${vendorText ?? ''} ${name}`);
  const fromPci = pciVendor === undefined ? undefined : PCI_VENDORS[pciVendor];
  if (vendor === 'other' && fromPci) vendor = fromPci;
  const gpu: Gpu = { vendor, name, driver: driverVersion || '' };
  if (vendor === 'nvidia') gpu.driver = nvidiaFromWindowsVersion(driverVersion) || gpu.driver;
  return gpu;
}

function registryAdapters(outputs: RegistryOutputs): RegistryAdapter[] {
  const byKey = new Map<string, RegistryAdapter>();
  for (const value of REG_VALUES) {
    let key: string | null = null;
    for (const line of (outputs[value] || '').split(/\r?\n/)) {
      const k = /^HKEY_LOCAL_MACHINE\\.*\\(\d{4})\s*$/i.exec(line);
      if (k?.[1] !== undefined) {
        key = k[1];
        continue;
      }
      const m = /^\s+(\w+)\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/.exec(line);
      if (key !== null && m?.[1] !== undefined && m[2] !== undefined && m[1].toLowerCase() === value.toLowerCase()) {
        const adapter = byKey.get(key) ?? {};
        adapter[value] = m[2];
        byKey.set(key, adapter);
      }
    }
  }
  return [...byKey.keys()].sort().map((key) => byKey.get(key) ?? {});
}

export function parseRegistryGpus(outputs: RegistryOutputs): Gpu[] {
  const gpus: Gpu[] = [];
  for (const e of registryAdapters(outputs)) {
    const pci = /ven_([0-9a-f]{4})/i.exec(e.MatchingDeviceId || '');
    const gpu = makeGpu(e.DriverDesc, e.ProviderName, e.DriverVersion, pci?.[1]?.toLowerCase());
    if (gpu) gpus.push(gpu);
  }
  return gpus;
}

// Registry, not PowerShell: four ~15 ms reg.exe queries in parallel vs ~1.1 s cold for PowerShell + CIM.
async function windowsGpusFromRegistry(run: Run): Promise<Found> {
  const rs = await Promise.all(REG_VALUES.map((v) => run('reg.exe', ['query', REG_CLASS_KEY, '/s', '/v', v], 5000)));
  const outputs: RegistryAdapter = {};
  REG_VALUES.forEach((v, i) => {
    outputs[v] = rs[i]?.code === 0 ? rs[i].stdout : '';
  });
  return { gpus: parseRegistryGpus(outputs), answered: registryAdapters(outputs).some((e) => e.DriverDesc) };
}

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Readonly<Record<string, unknown>>)[key] : undefined;
const textOf = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

async function windowsGpusFromPowerShell(run: Run): Promise<Found> {
  const r = await run(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,DriverVersion | ConvertTo-Json -Compress',
    ],
    15000,
  );
  let list: unknown;
  try {
    list = r.code === 0 ? JSON.parse(r.stdout || '[]') : null;
  } catch {
    list = null;
  }
  if (list === null) return { gpus: [], answered: false };
  const gpus: Gpu[] = [];
  for (const g of Array.isArray(list) ? (list as unknown[]) : [list]) {
    const gpu = makeGpu(
      textOf(fieldOf(g, 'Name')),
      textOf(fieldOf(g, 'AdapterCompatibility')),
      textOf(fieldOf(g, 'DriverVersion')),
    );
    if (gpu) gpus.push(gpu);
  }
  return { gpus, answered: true };
}

async function windowsGpus(run: Run): Promise<Found> {
  const reg = await windowsGpusFromRegistry(run).catch((): Found => ({ gpus: [], answered: false }));
  if (reg.gpus.length) return reg;
  try {
    const ps = await windowsGpusFromPowerShell(run);
    return { gpus: ps.gpus, answered: reg.answered || ps.answered };
  } catch {
    return { gpus: [], answered: reg.answered };
  }
}

const SYS_PCI = '/sys/bus/pci/devices';
// WSL's nvidia-smi: on PATH in wsl.exe shells, not in sshd sessions (measured), and slow on its first run after boot.
const WSL_SMI = '/usr/lib/wsl/lib/nvidia-smi';
const VENDOR_NAMES: Readonly<Record<PciVendor, string>> = {
  nvidia: 'NVIDIA',
  intel: 'Intel',
  amd: 'AMD',
  qualcomm: 'Qualcomm',
};

// Many hosts lack lspci (pciutils missing on servers/containers); other vendors are virtual or server video chips.
function sysfsGpus(fsi: HardwareFs): Gpu[] | null {
  const gpus: Gpu[] = [];
  let devices: string[];
  try {
    devices = fsi.readdirSync(SYS_PCI).sort();
  } catch {
    return null;
  }
  for (const d of devices) {
    try {
      if (!/^0x03/i.test(fsi.readFileSync(`${SYS_PCI}/${d}/class`, 'utf8').trim())) continue;
      const vendor =
        PCI_VENDORS[fsi.readFileSync(`${SYS_PCI}/${d}/vendor`, 'utf8').trim().replace(/^0x/i, '').toLowerCase()];
      if (vendor) gpus.push({ vendor, name: `${VENDOR_NAMES[vendor]} GPU (PCI ${d})`, driver: '' });
    } catch {
      continue;
    }
  }
  return gpus;
}

function parseNvidiaSmi(text: string | undefined): { name: string; driver: string } | null {
  const m = /^(.+?),\s*(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(text || '');
  return m?.[1] !== undefined && m[2] !== undefined ? { name: m[1].trim(), driver: m[2] } : null;
}

async function linuxHardware(hw: HardwareInfo, run: Run, fsi: HardwareFs): Promise<boolean> {
  const tryRun = async (cmd: string, args: readonly string[], ms: number): Promise<RunOutput | null> => {
    try {
      return await run(cmd, args, ms);
    } catch {
      return null;
    }
  };
  const r = await tryRun('lspci', ['-mm'], 5000);
  let answered = r?.code === 0;
  for (const line of (r?.stdout || '').split('\n')) {
    if (!/VGA|3D controller|Display controller/i.test(line)) continue;
    const name = line
      .split('"')
      .filter((_x, i) => i % 2 === 1)
      .slice(1, 3)
      .join(' ');
    hw.gpus.push({ vendor: vendorOf(name), name, driver: '' });
  }
  const fromSysfs = !hw.gpus.length;
  if (fromSysfs) {
    const bus = sysfsGpus(fsi);
    if (bus) {
      answered = true;
      hw.gpus.push(...bus);
    }
  }
  try {
    const v = fsi.readFileSync('/proc/driver/nvidia/version', 'utf8');
    const m = /Kernel Module\s+(?:for \S+\s+)?([\d.]+)/.exec(v);
    if (m?.[1] !== undefined) hw.nvidiaDriver = m[1];
  } catch {
    /* no NVIDIA kernel module (or WSL / a container, where only nvidia-smi knows the driver) */
  }
  if (!hw.nvidiaDriver) {
    const args = ['--query-gpu=name,driver_version', '--format=csv,noheader'];
    let wsl = false;
    try {
      wsl = fsi.existsSync(WSL_SMI);
    } catch {
      wsl = false;
    }
    let s = await tryRun('nvidia-smi', args, wsl ? 10000 : 4000);
    if (wsl && (!s || s.code === -1)) s = await tryRun(WSL_SMI, args, 10000);
    const smi = s?.code === 0 ? parseNvidiaSmi(s.stdout) : null;
    if (smi) {
      answered = true;
      hw.nvidiaDriver = smi.driver;
      const nv = hw.gpus.find((g) => g.vendor === 'nvidia');
      if (!nv) hw.gpus.push({ vendor: 'nvidia', name: smi.name, driver: smi.driver });
      else if (fromSysfs) nv.name = smi.name;
    }
  }
  try {
    hw.vaapi = fsi.existsSync('/dev/dri/renderD128');
  } catch {
    hw.vaapi = false;
  }
  return answered;
}

async function macGpus(run: Run): Promise<Found> {
  const r = await run('system_profiler', ['SPDisplaysDataType', '-json'], 15000);
  const gpus: Gpu[] = [];
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (parsed === null) return { gpus, answered: false };
    const list = fieldOf(parsed, 'SPDisplaysDataType');
    for (const g of Array.isArray(list) ? (list as unknown[]) : []) {
      if (typeof g !== 'object' || g === null) continue;
      const name = textOf(fieldOf(g, 'sppci_model')) || textOf(fieldOf(g, '_name')) || '';
      gpus.push({ vendor: vendorOf(`${textOf(fieldOf(g, 'spdisplays_vendor')) || ''} ${name}`), name, driver: '' });
    }
    return { gpus, answered: r.code === 0 };
  } catch {
    return { gpus, answered: false };
  }
}

export async function detect(io: DetectIo = {}): Promise<HardwareInfo> {
  const platform = io.platform ?? process.platform;
  const run = io.run ?? ffmpegRun;
  const hw: HardwareInfo = {
    os: platform,
    arch: io.arch ?? process.arch,
    gpus: [],
    nvidiaDriver: null,
    vaapi: false,
    status: 'unknown',
  };
  let answered = false;
  try {
    if (platform === 'win32') {
      const found = await windowsGpus(run);
      answered = found.answered;
      hw.gpus.push(...found.gpus);
    } else if (platform === 'linux') {
      answered = await linuxHardware(hw, run, io.fs ?? nodeFs);
    } else if (platform === 'darwin') {
      const found = await macGpus(run);
      answered = found.answered;
      hw.gpus.push(...found.gpus);
    }
  } catch {
    answered = false;
  }
  hw.status = answered ? 'detected' : 'unknown';
  const nv = hw.gpus.find((g) => g.vendor === 'nvidia');
  if (nv && !hw.nvidiaDriver && /^\d+\.\d+$/.test(nv.driver)) hw.nvidiaDriver = nv.driver;
  if (nv && hw.nvidiaDriver) nv.driver = hw.nvidiaDriver;
  return hw;
}

export function candidateEncoders(hw: EncoderHost): string[] {
  const v = new Set(hw.gpus.map((g) => g.vendor));
  if (hw.nvidiaDriver) v.add('nvidia');
  const list: string[] = [];
  if (hw.os === 'darwin') list.push('h264_videotoolbox');
  if (v.has('nvidia')) list.push('h264_nvenc');
  if (v.has('intel')) list.push('h264_qsv');
  if (v.has('amd') && hw.os === 'win32') list.push('h264_amf');
  if (hw.os === 'linux' && hw.vaapi) list.push('h264_vaapi');
  if (hw.os === 'win32' && v.has('qualcomm')) list.push('h264_mf');
  return list;
}

// Compiled-in is not enough: drivers and devices decide which encoders really work.
export async function testEncoders(
  ffmpeg: string,
  encoders: readonly string[],
  run: Run = ffmpegRun,
): Promise<Record<string, EncoderResult>> {
  const results: Record<string, EncoderResult> = {};
  for (const enc of encoders) {
    const pre = enc === 'h264_vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : [];
    const vf =
      enc === 'h264_vaapi' ? ['-vf', 'format=nv12,hwupload'] : ['-pix_fmt', enc === 'h264_qsv' ? 'nv12' : 'yuv420p'];
    const t0 = Date.now();
    const r = await run(
      ffmpeg,
      [
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        ...pre,
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=640x360:rate=30',
        '-frames:v',
        '10',
        ...vf,
        '-c:v',
        enc,
        '-f',
        'null',
        '-',
      ],
      20000,
    );
    const err = (r.stderr || '').trim().split(/\r?\n/).filter(Boolean);
    results[enc] =
      r.code === 0
        ? { ok: true, ms: Date.now() - t0 }
        : {
            ok: false,
            error: (
              err.find((l) => /driver|required|not|fail|cannot|unsupported/i.test(l)) ||
              err[0] ||
              `exit ${r.code}`
            ).replace(/^\[[^\]]+\]\s*/, ''),
          };
  }
  return results;
}
