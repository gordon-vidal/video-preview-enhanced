'use strict';

const fs = require('fs');
const { run } = require('./ffmpeg');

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

const PCI_VENDORS = { '10de': 'nvidia', '8086': 'intel', '1002': 'amd', '1022': 'amd', '5143': 'qualcomm' };
const REG_CLASS_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
const REG_VALUES = ['DriverDesc', 'DriverVersion', 'ProviderName', 'MatchingDeviceId'];

function makeGpu(name, vendorText, driverVersion, pciVendor) {
  if (!name || /basic display|remote display|virtual/i.test(name)) return null;
  let vendor = vendorOf(`${vendorText} ${name}`);
  if (vendor === 'other' && pciVendor && PCI_VENDORS[pciVendor]) vendor = PCI_VENDORS[pciVendor];
  const gpu = { vendor, name, driver: driverVersion || '' };
  if (vendor === 'nvidia') gpu.driver = nvidiaFromWindowsVersion(driverVersion) || gpu.driver;
  return gpu;
}

function registryAdapters(outputs) {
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
  return [...byKey.keys()].sort().map((key) => byKey.get(key));
}

function parseRegistryGpus(outputs) {
  const gpus = [];
  for (const e of registryAdapters(outputs)) {
    const pci = /ven_([0-9a-f]{4})/i.exec(e.MatchingDeviceId || '');
    const gpu = makeGpu(e.DriverDesc, e.ProviderName, e.DriverVersion, pci && pci[1].toLowerCase());
    if (gpu) gpus.push(gpu);
  }
  return gpus;
}

// Registry, not PowerShell: four ~15 ms reg.exe queries in parallel vs ~1.1 s cold for PowerShell + CIM.
async function windowsGpusFromRegistry() {
  const rs = await Promise.all(REG_VALUES.map((v) => run('reg.exe', ['query', REG_CLASS_KEY, '/s', '/v', v], 5000)));
  const outputs = {};
  REG_VALUES.forEach((v, i) => { outputs[v] = rs[i] && rs[i].code === 0 ? rs[i].stdout : ''; });
  return { gpus: parseRegistryGpus(outputs), answered: registryAdapters(outputs).some((e) => e.DriverDesc) };
}

async function windowsGpusFromPowerShell() {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,DriverVersion | ConvertTo-Json -Compress'], 15000);
  let list;
  try { list = r.code === 0 ? JSON.parse(r.stdout || '[]') : null; } catch { list = null; }
  if (list === null) return { gpus: [], answered: false };
  if (!Array.isArray(list)) list = [list];
  const gpus = [];
  for (const g of list) {
    const gpu = g && makeGpu(g.Name, g.AdapterCompatibility, g.DriverVersion);
    if (gpu) gpus.push(gpu);
  }
  return { gpus, answered: true };
}

const SYS_PCI = '/sys/bus/pci/devices';
// WSL's nvidia-smi: on PATH in wsl.exe shells, not in sshd sessions (measured), and slow on its first run after boot.
const WSL_SMI = '/usr/lib/wsl/lib/nvidia-smi';
const VENDOR_NAMES = { nvidia: 'NVIDIA', intel: 'Intel', amd: 'AMD', qualcomm: 'Qualcomm' };

// Many hosts lack lspci (pciutils missing on servers/containers); other vendors are virtual or server video chips.
function sysfsGpus(fsi) {
  const gpus = [];
  let devices = [];
  try { devices = fsi.readdirSync(SYS_PCI).sort(); } catch { return null; }
  for (const d of devices) {
    try {
      if (!/^0x03/i.test(String(fsi.readFileSync(`${SYS_PCI}/${d}/class`, 'utf8')).trim())) continue;
      const vendor = PCI_VENDORS[String(fsi.readFileSync(`${SYS_PCI}/${d}/vendor`, 'utf8')).trim().replace(/^0x/i, '').toLowerCase()];
      if (vendor) gpus.push({ vendor, name: `${VENDOR_NAMES[vendor]} GPU (PCI ${d})`, driver: '' });
    } catch {}
  }
  return gpus;
}

function parseNvidiaSmi(text) {
  const m = /^(.+?),\s*(\d+\.\d+(?:\.\d+)?)\s*$/m.exec(String(text || ''));
  return m ? { name: m[1].trim(), driver: m[2] } : null;
}

async function linuxHardware(hw, io) {
  const tryRun = async (cmd, args, ms) => { try { return await io.run(cmd, args, ms); } catch { return null; } };
  const r = await tryRun('lspci', ['-mm'], 5000);
  let answered = !!r && r.code === 0;
  for (const line of ((r && r.stdout) || '').split('\n')) {
    if (!/VGA|3D controller|Display controller/i.test(line)) continue;
    const name = line.split('"').filter((x, i) => i % 2 === 1).slice(1, 3).join(' ');
    hw.gpus.push({ vendor: vendorOf(name), name, driver: '' });
  }
  const fromSysfs = !hw.gpus.length;
  if (fromSysfs) {
    const bus = sysfsGpus(io.fs);
    if (bus) { answered = true; hw.gpus.push(...bus); }
  }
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
    if (wsl && (!s || s.code === -1)) s = await tryRun(WSL_SMI, args, 10000);
    const smi = s && s.code === 0 ? parseNvidiaSmi(s.stdout) : null;
    if (smi) {
      answered = true;
      hw.nvidiaDriver = smi.driver;
      const nv = hw.gpus.find((g) => g.vendor === 'nvidia');
      if (!nv) hw.gpus.push({ vendor: 'nvidia', name: smi.name, driver: smi.driver });
      else if (fromSysfs) nv.name = smi.name;
    }
  }
  try { hw.vaapi = io.fs.existsSync('/dev/dri/renderD128'); } catch { hw.vaapi = false; }
  return answered;
}

/** `status`: 'unknown' when no source answered, so an empty `gpus` is no "no GPU" (do not store it as one). */
async function detect(io = {}) {
  const hw = { os: process.platform, arch: process.arch, gpus: [], nvidiaDriver: null, vaapi: false, status: 'unknown' };
  let answered = false;
  try {
    if (process.platform === 'win32') {
      let reg = { gpus: [], answered: false };
      try { reg = await windowsGpusFromRegistry(); } catch {}
      answered = reg.answered;
      let gpus = reg.gpus;
      if (!gpus.length) {
        const ps = await windowsGpusFromPowerShell();
        gpus = ps.gpus;
        answered = answered || ps.answered;
      }
      hw.gpus.push(...gpus);
    } else if (process.platform === 'linux') {
      answered = await linuxHardware(hw, { run: io.run || run, fs: io.fs || fs });
    } else if (process.platform === 'darwin') {
      const r = await run('system_profiler', ['SPDisplaysDataType', '-json'], 15000);
      try {
        const list = JSON.parse(r.stdout).SPDisplaysDataType || [];
        answered = r.code === 0;
        for (const g of list) {
          hw.gpus.push({ vendor: vendorOf(`${g.spdisplays_vendor || ''} ${g.sppci_model || g._name}`), name: g.sppci_model || g._name, driver: '' });
        }
      } catch {}
    }
  } catch {}
  hw.status = answered ? 'detected' : 'unknown';
  const nv = hw.gpus.find((g) => g.vendor === 'nvidia');
  if (nv && !hw.nvidiaDriver && /^\d+\.\d+$/.test(nv.driver)) hw.nvidiaDriver = nv.driver;
  if (nv && hw.nvidiaDriver) nv.driver = hw.nvidiaDriver;
  return hw;
}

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

// Compiled-in is not enough: drivers and devices decide which encoders really work.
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

module.exports = { detect, candidateEncoders, testEncoders, nvidiaFromWindowsVersion, parseRegistryGpus };
