'use strict';
// What machine are we on: OS, CPU architecture, GPUs and the NVIDIA driver
// version (which decides which ffmpeg builds can use NVENC). No admin rights needed.

const fs = require('fs');
const os = require('os');
const { run } = require('./ffmpeg');

function gpuCacheKey(remoteName, hostname = os.hostname(), platform = process.platform) {
  return 'videoPreviewEnhanced.gpus@' + JSON.stringify([remoteName || 'local', platform, hostname]);
}

function vendorOf(text) {
  const t = String(text).toLowerCase();
  if (t.includes('nvidia')) return 'nvidia';
  if (t.includes('amd') || t.includes('advanced micro') || t.includes('radeon')) return 'amd';
  if (t.includes('intel')) return 'intel';
  if (t.includes('apple')) return 'apple';
  if (t.includes('qualcomm') || t.includes('adreno')) return 'qualcomm';
  return 'other';
}

/** Windows reports NVIDIA drivers as e.g. 32.0.15.8115 -> 581.15. */
function nvidiaFromWindowsVersion(v) {
  const digits = String(v).replace(/\./g, '');
  if (!/^\d{5,}$/.test(digits)) return null; // also non-numeric text (a missing DriverVersion is "undefined")
  const last5 = digits.slice(-5);
  return `${Number(last5.slice(0, 3))}.${last5.slice(3)}`;
}

// PCI vendor ids (from the registry's MatchingDeviceId) for when the provider / name text names no vendor.
const PCI_VENDORS = { '10de': 'nvidia', '8086': 'intel', '1002': 'amd', '1022': 'amd', '5143': 'qualcomm' };
const REG_CLASS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
const REG_VALUES = ['DriverDesc', 'DriverVersion', 'ProviderName', 'MatchingDeviceId'];

/** Shapes one adapter the same way for the registry and the PowerShell path (null = not a real GPU). */
function makeGpu(name, vendorText, driverVersion, pciVendor) {
  if (!name || /basic display|remote display|virtual/i.test(name)) return null;
  let vendor = vendorOf(`${vendorText} ${name}`);
  if (vendor === 'other' && pciVendor && PCI_VENDORS[pciVendor]) vendor = PCI_VENDORS[pciVendor];
  const gpu = { vendor, name, driver: driverVersion || '' };
  if (vendor === 'nvidia') gpu.driver = nvidiaFromWindowsVersion(driverVersion) || gpu.driver;
  return gpu;
}

/**
 * Parses `reg query <display class key> /s /v <Value>` output, one text per value in `outputs`
 * ({ DriverDesc, DriverVersion, ProviderName, MatchingDeviceId }). Adapters are the numbered subkeys
 * (0000, 0001 ...); Configuration\... and other subkeys carry none of these values and are ignored.
 */
function parseRegistryGpus(outputs) {
  const byKey = new Map();
  for (const value of REG_VALUES) {
    let key = null;
    for (const line of String(outputs[value] || '').split(/\r?\n/)) {
      const k = /^HKEY_LOCAL_MACHINE\\.*\\(\d{4})\s*$/i.exec(line);
      if (k) { key = k[1]; continue; }
      const m = /^\s+(\w+)\s+REG_(?:EXPAND_)?SZ\s+(.*?)\s*$/.exec(line);
      if (key && m && m[1].toLowerCase() === value.toLowerCase()) {
        if (!byKey.has(key)) byKey.set(key, {});
        byKey.get(key)[value] = m[2];
      }
    }
  }
  const gpus = [];
  for (const key of [...byKey.keys()].sort()) {
    const e = byKey.get(key);
    const pci = /ven_([0-9a-f]{4})/i.exec(e.MatchingDeviceId || '');
    const gpu = makeGpu(e.DriverDesc, e.ProviderName, e.DriverVersion, pci && pci[1].toLowerCase());
    if (gpu) gpus.push(gpu);
  }
  return gpus;
}

/** Windows GPUs from the registry: four ~15 ms reg.exe queries in parallel (PowerShell + CIM costs ~1.1 s cold). */
async function windowsGpusFromRegistry() {
  const rs = await Promise.all(REG_VALUES.map((v) => run('reg.exe', ['query', REG_CLASS_KEY, '/s', '/v', v], 5000)));
  const outputs = {};
  REG_VALUES.forEach((v, i) => { outputs[v] = rs[i] && rs[i].code === 0 ? rs[i].stdout : ''; });
  return parseRegistryGpus(outputs);
}

async function windowsGpusFromPowerShell() {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,DriverVersion | ConvertTo-Json -Compress'], 15000);
  let list = [];
  try { list = JSON.parse(r.stdout || '[]'); } catch { list = []; }
  if (!Array.isArray(list)) list = [list];
  const gpus = [];
  for (const g of list) {
    const gpu = g && makeGpu(g.Name, g.AdapterCompatibility, g.DriverVersion);
    if (gpu) gpus.push(gpu);
  }
  return gpus;
}

const SYS_PCI = '/sys/bus/pci/devices';
// WSL's nvidia-smi: on PATH in wsl.exe shells, not in sshd sessions (measured), and slow on its first run after boot.
const WSL_SMI = '/usr/lib/wsl/lib/nvidia-smi';
const VENDOR_NAMES = { nvidia: 'NVIDIA', intel: 'Intel', amd: 'AMD', qualcomm: 'Qualcomm' };

/**
 * Display adapters (PCI class 0x03xxxx) of known vendors on the PCI bus, for hosts without lspci (pciutils is often
 * missing on servers and in containers). Other vendors are skipped: virtual or server video chips (WSL's 1414, ASPEED).
 */
function sysfsGpus(fsi) {
  const gpus = [];
  let devices = [];
  try { devices = fsi.readdirSync(SYS_PCI).sort(); } catch { return gpus; }
  for (const d of devices) {
    try {
      if (!/^0x03/i.test(String(fsi.readFileSync(`${SYS_PCI}/${d}/class`, 'utf8')).trim())) continue;
      const vendor = PCI_VENDORS[String(fsi.readFileSync(`${SYS_PCI}/${d}/vendor`, 'utf8')).trim().replace(/^0x/i, '').toLowerCase()];
      if (vendor) gpus.push({ vendor, name: `${VENDOR_NAMES[vendor]} GPU (PCI ${d})`, driver: '' });
    } catch { /* a device that vanished or is unreadable */ }
  }
  return gpus;
}

/** The first GPU of `nvidia-smi --query-gpu=name,driver_version --format=csv,noheader`, or null. */
function parseNvidiaSmi(text) {
  const m = /^(.+?),\s*(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(String(text || ''));
  return m ? { name: m[1].trim(), driver: m[2] } : null;
}

async function linuxHardware(hw, io) {
  const tryRun = async (cmd, args, ms) => { try { return await io.run(cmd, args, ms); } catch { return null; } };
  const r = await tryRun('lspci', ['-mm'], 5000);
  for (const line of ((r && r.stdout) || '').split('\n')) {
    if (!/VGA|3D controller|Display controller/i.test(line)) continue;
    const name = line.split('"').filter((x, i) => i % 2 === 1).slice(1, 3).join(' ');
    hw.gpus.push({ vendor: vendorOf(name), name, driver: '' });
  }
  const fromSysfs = !hw.gpus.length;
  if (fromSysfs) hw.gpus.push(...sysfsGpus(io.fs));
  try {
    const v = io.fs.readFileSync('/proc/driver/nvidia/version', 'utf8');
    const m = /Kernel Module\s+(?:for \S+\s+)?([\d.]+)/.exec(v);
    if (m) hw.nvidiaDriver = m[1];
  } catch { /* no NVIDIA kernel module (or WSL / a container, where only nvidia-smi knows the driver) */ }
  if (!hw.nvidiaDriver) {
    const args = ['--query-gpu=name,driver_version', '--format=csv,noheader'];
    let wsl = false;
    try { wsl = io.fs.existsSync(WSL_SMI); } catch { wsl = false; }
    let s = await tryRun('nvidia-smi', args, wsl ? 10000 : 4000);
    if (wsl && (!s || s.code === -1)) s = await tryRun(WSL_SMI, args, 10000); // not on PATH (a hang is not retried)
    const smi = s && s.code === 0 ? parseNvidiaSmi(s.stdout) : null;
    if (smi) {
      hw.nvidiaDriver = smi.driver;
      const nv = hw.gpus.find((g) => g.vendor === 'nvidia');
      if (!nv) hw.gpus.push({ vendor: 'nvidia', name: smi.name, driver: smi.driver });
      else if (fromSysfs) nv.name = smi.name; // the sysfs entry has no model name
    }
  }
  try { hw.vaapi = io.fs.existsSync('/dev/dri/renderD128'); } catch { hw.vaapi = false; }
}

/** io: { run, fs } stand-ins for tests; the Linux probes go through them. */
async function detect(io = {}) {
  const hw = { os: process.platform, arch: process.arch, gpus: [], nvidiaDriver: null, vaapi: false };
  try {
    if (process.platform === 'win32') {
      let gpus = [];
      try { gpus = await windowsGpusFromRegistry(); } catch { gpus = []; }
      if (!gpus.length) gpus = await windowsGpusFromPowerShell(); // reg.exe failed or listed no real adapter
      hw.gpus.push(...gpus);
    } else if (process.platform === 'linux') {
      await linuxHardware(hw, { run: io.run || run, fs: io.fs || fs });
    } else if (process.platform === 'darwin') {
      const r = await run('system_profiler', ['SPDisplaysDataType', '-json'], 15000);
      try {
        for (const g of JSON.parse(r.stdout).SPDisplaysDataType || []) {
          hw.gpus.push({ vendor: vendorOf(`${g.spdisplays_vendor || ''} ${g.sppci_model || g._name}`), name: g.sppci_model || g._name, driver: '' });
        }
      } catch { /* ignore */ }
    }
  } catch { /* detection is best effort */ }
  const nv = hw.gpus.find((g) => g.vendor === 'nvidia');
  if (nv && !hw.nvidiaDriver && /^\d+\.\d+$/.test(nv.driver)) hw.nvidiaDriver = nv.driver;
  if (nv && hw.nvidiaDriver) nv.driver = hw.nvidiaDriver;
  return hw;
}

/** Hardware encoders worth trying on this machine, best first. */
function candidateEncoders(hw) {
  const v = new Set(hw.gpus.map((g) => g.vendor));
  if (hw.nvidiaDriver) v.add('nvidia');
  const list = [];
  if (hw.os === 'darwin') list.push('h264_videotoolbox');
  if (v.has('nvidia')) list.push('h264_nvenc');
  if (v.has('intel')) list.push('h264_qsv');
  if (v.has('amd') && hw.os === 'win32') list.push('h264_amf');
  if (hw.os === 'linux' && hw.vaapi) list.push('h264_vaapi');
  if (hw.os === 'win32' && v.has('qualcomm')) list.push('h264_mf');
  return list;
}

/**
 * Encodes a few frames with each encoder to see which really work
 * (compiled-in is not enough: drivers and devices decide).
 */
async function testEncoders(ffmpeg, encoders) {
  const results = {};
  for (const enc of encoders) {
    const pre = enc === 'h264_vaapi' ? ['-vaapi_device', '/dev/dri/renderD128'] : [];
    const vf = enc === 'h264_vaapi' ? ['-vf', 'format=nv12,hwupload'] : ['-pix_fmt', enc === 'h264_qsv' ? 'nv12' : 'yuv420p'];
    const t0 = Date.now();
    const r = await run(ffmpeg, ['-hide_banner', '-nostdin', '-v', 'error', ...pre, '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
      '-frames:v', '10', ...vf, '-c:v', enc, '-f', 'null', '-'], 20000);
    const err = (r.stderr || '').trim().split(/\r?\n/).filter(Boolean);
    results[enc] = r.code === 0
      ? { ok: true, ms: Date.now() - t0 }
      : { ok: false, error: (err.find((l) => /driver|required|not|fail|cannot|unsupported/i.test(l)) || err[0] || `exit ${r.code}`).replace(/^\[[^\]]+\]\s*/, '') };
  }
  return results;
}

module.exports = { gpuCacheKey, detect, candidateEncoders, testEncoders, nvidiaFromWindowsVersion, parseRegistryGpus };
