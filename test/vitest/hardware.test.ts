import { describe, expect, it } from 'vitest';
import {
  candidateEncoders,
  detect,
  nvidiaFromWindowsVersion,
  parseRegistryGpus,
  testEncoders,
} from '../../src/ts/hardware';
import type { DetectIo, HardwareFs, Run } from '../../src/ts/hardware';
import type { RunOutput } from '../../src/ts/ffmpeg';

interface Call {
  readonly cmd: string;
  readonly args: readonly string[];
  readonly ms: number;
}

type Answer = (cmd: string, args: readonly string[], ms: number) => RunOutput | Promise<RunOutput>;

const out = (stdout: string, code: number | null = 0, stderr = ''): RunOutput => ({ code, stdout, stderr });
const failed: RunOutput = out('', -1, 'spawn ENOENT');

/** A Run that records its calls and answers from `answer`. */
const runner = (answer: Answer): { run: Run; calls: Call[] } => {
  const calls: Call[] = [];
  const run: Run = async (cmd, args, ms) => {
    calls.push({ cmd, args, ms });
    return answer(cmd, args, ms);
  };
  return { run, calls };
};

/** A read-only fs over { '/abs/path': text }: readdirSync lists the names directly below a folder. */
const fakeFs = (files: Readonly<Record<string, string>>): HardwareFs => {
  const enoent = (p: string): Error => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  return {
    readFileSync: (p) => {
      const text = files[p];
      if (text === undefined) throw enoent(p);
      return text;
    },
    existsSync: (p) => p in files || Object.keys(files).some((k) => k.startsWith(`${p}/`)),
    readdirSync: (p) => {
      const names = [
        ...new Set(
          Object.keys(files)
            .filter((k) => k.startsWith(`${p}/`))
            .map((k) => k.slice(p.length + 1).split('/')[0] ?? ''),
        ),
      ];
      if (!names.length) throw enoent(p);
      return names.sort();
    },
  };
};

const on = (platform: NodeJS.Platform, run: Run, fs: HardwareFs = fakeFs({})): DetectIo => ({
  platform,
  arch: 'x64',
  run,
  fs,
});

const CLASS = 'HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}';
type Adapter = Readonly<Partial<Record<'DriverDesc' | 'DriverVersion' | 'ProviderName' | 'MatchingDeviceId', string>>>;

/** `reg query <class> /s /v <value>` as reg.exe prints it. */
const regOut = (adapters: Readonly<Record<string, Adapter>>, value: keyof Adapter): string => {
  const keys = Object.keys(adapters).filter((k) => adapters[k]?.[value] !== undefined);
  if (!keys.length) return 'End of search: 0 match(es) found.\r\n';
  const blocks = keys.map((k) => `${CLASS}\\${k}\r\n    ${value}    REG_SZ    ${adapters[k]?.[value] ?? ''}\r\n`);
  return `\r\n${blocks.join('\r\n')}\r\nEnd of search: ${keys.length} match(es) found.\r\n`;
};

const registry =
  (
    adapters: Readonly<Record<string, Adapter>>,
    powershell: Answer = () => {
      throw new Error('PowerShell must not run');
    },
  ): Answer =>
  (cmd, args, ms) =>
    cmd === 'reg.exe' ? out(regOut(adapters, args[args.length - 1] as keyof Adapter)) : powershell(cmd, args, ms);

const NV: Adapter = {
  DriverDesc: 'NVIDIA GeForce RTX 4070',
  DriverVersion: '32.0.15.7242',
  ProviderName: 'NVIDIA',
  MatchingDeviceId: 'pci\\ven_10de&dev_2786',
};
const INTEL: Adapter = {
  DriverDesc: 'Intel(R) UHD Graphics 770',
  DriverVersion: '31.0.101.4502',
  ProviderName: 'Intel Corporation',
  MatchingDeviceId: 'pci\\ven_8086&dev_4688',
};

describe('nvidiaFromWindowsVersion', () => {
  it.each([
    ['32.0.15.8115', '581.15'],
    ['31.0.15.3623', '536.23'],
    ['27.21.14.5671', '456.71'],
    ['32.0.15.0007', '500.07'],
    ['0.0.0.0.7', '0.07'],
  ])('%s -> %s', (windows, driver) => {
    expect(nvidiaFromWindowsVersion(windows)).toBe(driver);
  });

  it.each([['1.2'], [''], [undefined], [null], ['unknown-version']])('%s is no NVIDIA version', (windows) => {
    expect(nvidiaFromWindowsVersion(windows)).toBeNull();
  });
});

describe('parseRegistryGpus', () => {
  it('reads adapters by numbered subkey and skips subkeys that are not adapters', () => {
    expect(
      parseRegistryGpus({
        DriverDesc: `${CLASS}\\Configuration\\Control\\Video\r\n    DriverDesc    REG_SZ    Bogus\r\n${CLASS}\\0000\r\n    DriverDesc    REG_SZ    Matrox G200\r\n`,
      }),
    ).toEqual([{ vendor: 'other', name: 'Matrox G200', driver: '' }]);
  });

  it('reads REG_EXPAND_SZ values and joins the four queries per adapter', () => {
    const outputs = {
      DriverDesc: `${CLASS}\\0001\r\n    DriverDesc    REG_EXPAND_SZ    GeForce Thing\r\n`,
      DriverVersion: `${CLASS}\\0001\r\n    DriverVersion    REG_SZ    31.0.15.3623\r\n`,
      ProviderName: `${CLASS}\\0001\r\n    ProviderName    REG_SZ    Contoso\r\n`,
      MatchingDeviceId: `${CLASS}\\0001\r\n    MatchingDeviceId    REG_SZ    PCI\\VEN_10DE&DEV_1\r\n`,
    };
    expect(parseRegistryGpus(outputs)).toEqual([{ vendor: 'nvidia', name: 'GeForce Thing', driver: '536.23' }]);
  });

  it('answers nothing for no output or an error message', () => {
    expect(parseRegistryGpus({})).toEqual([]);
    expect(
      parseRegistryGpus({ DriverDesc: 'ERROR: The system was unable to find the specified registry key or value.' }),
    ).toEqual([]);
  });
});

describe('detect on Windows', () => {
  it('takes the registry first: four reg.exe queries, no PowerShell', async () => {
    const { run, calls } = runner(registry({ '0001': NV }));
    const hw = await detect(on('win32', run));
    expect(hw).toEqual({
      os: 'win32',
      arch: 'x64',
      gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4070', driver: '572.42' }],
      nvidiaDriver: '572.42',
      vaapi: false,
      status: 'detected',
    });
    expect(calls.map((c) => [c.cmd, c.args.at(-1), c.ms])).toEqual([
      ['reg.exe', 'DriverDesc', 5000],
      ['reg.exe', 'DriverVersion', 5000],
      ['reg.exe', 'ProviderName', 5000],
      ['reg.exe', 'MatchingDeviceId', 5000],
    ]);
    expect(calls[0]?.args.slice(0, 3)).toEqual(['query', CLASS.replace('HKEY_LOCAL_MACHINE', 'HKLM'), '/s']);
  });

  it('orders adapters by subkey, drops basic and virtual ones and keeps non-NVIDIA drivers as printed', async () => {
    const { run } = runner(
      registry({
        '0002': {
          DriverDesc: 'Microsoft Basic Display Adapter',
          DriverVersion: '10.0.19041.1',
          ProviderName: 'Microsoft',
        },
        '0001': NV,
        '0000': INTEL,
        '0003': { DriverDesc: 'Parsec Virtual Display Adapter', DriverVersion: '1.0', ProviderName: 'Parsec' },
      }),
    );
    const hw = await detect(on('win32', run));
    expect(hw.gpus).toEqual([
      { vendor: 'intel', name: 'Intel(R) UHD Graphics 770', driver: '31.0.101.4502' },
      { vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4070', driver: '572.42' },
    ]);
    expect(hw.nvidiaDriver).toBe('572.42');
  });

  it('falls back to the PCI vendor id when provider and name say nothing', async () => {
    const { run } = runner(
      registry({
        '0000': {
          DriverDesc: 'Display 1',
          DriverVersion: '1.2.3.4',
          ProviderName: 'Contoso',
          MatchingDeviceId: 'PCI\\VEN_5143&DEV_1',
        },
      }),
    );
    expect((await detect(on('win32', run))).gpus).toEqual([
      { vendor: 'qualcomm', name: 'Display 1', driver: '1.2.3.4' },
    ]);
  });

  const ps = JSON.stringify({
    Name: 'NVIDIA GeForce RTX 4070',
    AdapterCompatibility: 'NVIDIA',
    DriverVersion: '32.0.15.7242',
  });
  it.each<[string, Answer]>([
    ['access denied', () => out('', 1, 'ERROR: Access is denied.')],
    ['reg.exe missing', () => failed],
    [
      'a throwing runner',
      () => {
        throw new Error('spawn failed');
      },
    ],
    ['no match', () => out('End of search: 0 match(es) found.')],
    [
      'only a basic adapter',
      registry({ '0000': { DriverDesc: 'Microsoft Basic Display Adapter', ProviderName: 'Microsoft' } }),
    ],
  ])('falls back to PowerShell on %s', async (_why, reg) => {
    const { run, calls } = runner((cmd, args, ms) => (cmd === 'reg.exe' ? reg(cmd, args, ms) : out(ps)));
    const hw = await detect(on('win32', run));
    expect(hw.gpus).toEqual([{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4070', driver: '572.42' }]);
    expect(hw.status).toBe('detected');
    expect(calls.at(-1)).toMatchObject({ cmd: 'powershell.exe', ms: 15000 });
  });

  const viaPowerShell =
    (stdout: string, code = 0): Answer =>
    (cmd) =>
      cmd === 'reg.exe' ? out('') : out(stdout, code);

  it('reads a CIM list and a single CIM object, dropping virtual, basic and nameless entries', async () => {
    const list = JSON.stringify([
      { Name: 'NVIDIA GeForce RTX 4090', AdapterCompatibility: 'NVIDIA', DriverVersion: '32.0.15.8115' },
      { Name: 'Intel(R) UHD Graphics 770', AdapterCompatibility: 'Intel Corporation', DriverVersion: '31.0.101.4502' },
      { Name: 'Microsoft Basic Display Adapter', AdapterCompatibility: 'Microsoft', DriverVersion: '10.0' },
      { Name: 'Remote Display Adapter' },
      null,
      { AdapterCompatibility: 'nameless' },
    ]);
    const many = await detect(on('win32', runner(viaPowerShell(list)).run));
    expect(many.gpus.map((g) => [g.vendor, g.driver])).toEqual([
      ['nvidia', '581.15'],
      ['intel', '31.0.101.4502'],
    ]);
    expect(many.nvidiaDriver).toBe('581.15');
    const one = JSON.stringify({
      Name: 'AMD Radeon RX 7900',
      AdapterCompatibility: 'Advanced Micro Devices, Inc.',
      DriverVersion: '31.0.21001.1',
    });
    const single = await detect(on('win32', runner(viaPowerShell(one)).run));
    expect(single.gpus.map((g) => g.vendor)).toEqual(['amd']);
    expect(single.nvidiaDriver).toBeNull();
  });

  it('keeps an unconvertible NVIDIA driver string and sets no nvidiaDriver', async () => {
    const hw = await detect(
      on(
        'win32',
        runner(
          viaPowerShell(JSON.stringify({ Name: 'NVIDIA T4', AdapterCompatibility: 'NVIDIA', DriverVersion: 'n/a' })),
        ).run,
      ),
    );
    expect([hw.gpus[0]?.driver, hw.nvidiaDriver]).toEqual(['n/a', null]);
  });

  it.each<[string, Answer, 'detected' | 'unknown']>([
    ['garbage', viaPowerShell('not json {'), 'unknown'],
    ['empty output', viaPowerShell(''), 'detected'],
    ['a failing command', viaPowerShell('', 1), 'unknown'],
    [
      'a throwing runner',
      () => {
        throw new Error('spawn failed');
      },
      'unknown',
    ],
  ])('never throws on %s, and only an answer says "no GPU"', async (_why, answer, status) => {
    const hw = await detect(on('win32', runner(answer).run));
    expect([hw.gpus, hw.vaapi, hw.status]).toEqual([[], false, status]);
  });
});

describe('detect on Linux', () => {
  const lspci = [
    '00:02.0 "VGA compatible controller" "Intel Corporation" "Alder Lake-S GT1 [UHD Graphics 770]" -r0c -p00 "Dell" "0a50"',
    '01:00.0 "3D controller" "NVIDIA Corporation" "GA104 [GeForce RTX 3070]" -ra1 "Dell" "1234"',
    '00:1f.3 "Audio device" "Intel Corporation" "Alder Lake PCH-P High Definition Audio"',
    '02:00.0 "Display controller" "Advanced Micro Devices, Inc. [AMD/ATI]" "Navi 21"',
    '',
  ].join('\n');

  it('reads VGA, 3D and display controllers from lspci and checks the VA-API render node', async () => {
    const { run, calls } = runner((cmd) => (cmd === 'lspci' ? out(lspci) : failed));
    const hw = await detect(on('linux', run, fakeFs({ '/dev/dri/renderD128': '' })));
    expect(hw.gpus).toEqual([
      { vendor: 'intel', name: 'Intel Corporation Alder Lake-S GT1 [UHD Graphics 770]', driver: '' },
      { vendor: 'nvidia', name: 'NVIDIA Corporation GA104 [GeForce RTX 3070]', driver: '' },
      { vendor: 'amd', name: 'Advanced Micro Devices, Inc. [AMD/ATI] Navi 21', driver: '' },
    ]);
    expect([hw.vaapi, hw.status, hw.os]).toEqual([true, 'detected', 'linux']);
    expect(calls[0]).toEqual({ cmd: 'lspci', args: ['-mm'], ms: 5000 });
  });

  it('answers "unknown" with no lspci, no PCI bus and no nvidia-smi', async () => {
    const hw = await detect(on('linux', runner(() => failed).run));
    expect([hw.gpus, hw.status, hw.vaapi]).toEqual([[], 'unknown', false]);
  });

  const wslFs = {
    '/sys/bus/pci/devices/41c5:00:00.0/class': '0x030200\n',
    '/sys/bus/pci/devices/41c5:00:00.0/vendor': '0x1414\n',
    '/sys/bus/pci/devices/4634:00:00.0/class': '0x088000\n',
    '/sys/bus/pci/devices/4634:00:00.0/vendor': '0x1af4\n',
  };
  const SMI_ARGS = ['--query-gpu=name,driver_version', '--format=csv,noheader'];

  it('WSL: takes the card and driver from nvidia-smi with a short timeout', async () => {
    const { run, calls } = runner((cmd) => (cmd === 'nvidia-smi' ? out('NVIDIA GeForce RTX 4070, 581.15\n') : failed));
    const hw = await detect(on('linux', run, fakeFs(wslFs)));
    expect(hw.gpus).toEqual([{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 4070', driver: '581.15' }]);
    expect([hw.nvidiaDriver, hw.status]).toEqual(['581.15', 'detected']);
    expect(calls.find((c) => c.cmd === 'nvidia-smi')).toEqual({ cmd: 'nvidia-smi', args: SMI_ARGS, ms: 4000 });
  });

  it('Remote-SSH into WSL: retries nvidia-smi from /usr/lib/wsl/lib when the bare name does not start', async () => {
    const WSL_SMI = '/usr/lib/wsl/lib/nvidia-smi';
    const { run, calls } = runner((cmd) => (cmd === WSL_SMI ? out('NVIDIA GeForce RTX 4070, 581.15\n') : failed));
    const hw = await detect(on('linux', run, fakeFs({ ...wslFs, [WSL_SMI]: '' })));
    expect(hw.nvidiaDriver).toBe('581.15');
    expect(calls.filter((c) => c.cmd.endsWith('nvidia-smi')).map((c) => [c.cmd, c.ms])).toEqual([
      ['nvidia-smi', 10000],
      [WSL_SMI, 10000],
    ]);
  });

  const serverFs = {
    '/sys/bus/pci/devices/0000:00:02.0/class': '0x030000\n',
    '/sys/bus/pci/devices/0000:00:02.0/vendor': '0x8086\n',
    '/sys/bus/pci/devices/0000:01:00.0/class': '0x030200\n',
    '/sys/bus/pci/devices/0000:01:00.0/vendor': '0x10de\n',
    '/sys/bus/pci/devices/0000:02:00.0/class': '0x038000\n',
    '/sys/bus/pci/devices/0000:02:00.0/vendor': '0x1002\n',
    '/sys/bus/pci/devices/0000:00:1f.3/class': '0x040300\n',
    '/sys/bus/pci/devices/0000:00:1f.3/vendor': '0x8086\n',
  };

  it('without lspci: display classes from sysfs in bus order, the NVIDIA driver from /proc', async () => {
    const { run, calls } = runner(() => failed);
    const proc = {
      '/proc/driver/nvidia/version': 'NVRM version: NVIDIA UNIX x86_64 Kernel Module  570.133.07  Fri Feb 28 2025\n',
    };
    const hw = await detect(on('linux', run, fakeFs({ ...serverFs, ...proc })));
    expect(hw.gpus).toEqual([
      { vendor: 'intel', name: 'Intel GPU (PCI 0000:00:02.0)', driver: '' },
      { vendor: 'nvidia', name: 'NVIDIA GPU (PCI 0000:01:00.0)', driver: '570.133.07' },
      { vendor: 'amd', name: 'AMD GPU (PCI 0000:02:00.0)', driver: '' },
    ]);
    expect([hw.nvidiaDriver, hw.status]).toEqual(['570.133.07', 'detected']);
    expect(calls.some((c) => c.cmd === 'nvidia-smi')).toBe(false);
  });

  it('reads "Kernel Module for <arch>" driver lines too', async () => {
    const proc = {
      '/proc/driver/nvidia/version':
        'NVRM version: NVIDIA UNIX Open Kernel Module for x86_64  580.65.06  Release Build\n',
    };
    expect((await detect(on('linux', runner(() => failed).run, fakeFs({ ...serverFs, ...proc })))).nvidiaDriver).toBe(
      '580.65.06',
    );
  });

  it('names the sysfs NVIDIA card from nvidia-smi without doubling it', async () => {
    const { run } = runner((cmd) => (cmd === 'nvidia-smi' ? out('NVIDIA L4, 575.51.03\n') : failed));
    const hw = await detect(on('linux', run, fakeFs(serverFs)));
    expect(hw.gpus.filter((g) => g.vendor === 'nvidia')).toEqual([
      { vendor: 'nvidia', name: 'NVIDIA L4', driver: '575.51.03' },
    ]);
  });

  it('keeps lspci names over nvidia-smi names', async () => {
    const { run } = runner((cmd) => (cmd === 'lspci' ? out(lspci) : out('NVIDIA L4, 575.51.03\n')));
    const hw = await detect(on('linux', run));
    expect(hw.gpus[1]).toEqual({
      vendor: 'nvidia',
      name: 'NVIDIA Corporation GA104 [GeForce RTX 3070]',
      driver: '575.51.03',
    });
  });

  it.each([
    '',
    'NVIDIA-SMI has failed because it could not communicate with the NVIDIA driver.\n',
    'No devices were found\n',
  ])('ignores nvidia-smi printing %j', async (smi) => {
    const { run } = runner((cmd) =>
      cmd === 'lspci'
        ? out('00:02.0 "VGA compatible controller" "Intel Corporation" "UHD Graphics 630"\n')
        : out(smi, smi ? 9 : -1),
    );
    const hw = await detect(on('linux', run, fakeFs(wslFs)));
    expect(hw.gpus).toEqual([{ vendor: 'intel', name: 'Intel Corporation UHD Graphics 630', driver: '' }]);
    expect(hw.nvidiaDriver).toBeNull();
  });

  it('never throws on a throwing runner or file system', async () => {
    const throwing: HardwareFs = {
      readFileSync: () => {
        throw new Error('EIO');
      },
      existsSync: () => {
        throw new Error('EIO');
      },
      readdirSync: () => {
        throw new Error('EIO');
      },
    };
    const hw = await detect(
      on(
        'linux',
        runner(() => {
          throw new Error('spawn failed');
        }).run,
        throwing,
      ),
    );
    expect([hw.gpus, hw.vaapi, hw.status]).toEqual([[], false, 'unknown']);
  });
});

describe('detect on macOS and elsewhere', () => {
  it('reads system_profiler JSON', async () => {
    const { run, calls } = runner(() =>
      out(
        JSON.stringify({
          SPDisplaysDataType: [
            { _name: 'Apple M2 Pro', sppci_model: 'Apple M2 Pro', spdisplays_vendor: 'sppci_vendor_Apple' },
            { _name: 'AMD Radeon Pro 5500M' },
          ],
        }),
      ),
    );
    const hw = await detect(on('darwin', run));
    expect(hw.gpus).toEqual([
      { vendor: 'apple', name: 'Apple M2 Pro', driver: '' },
      { vendor: 'amd', name: 'AMD Radeon Pro 5500M', driver: '' },
    ]);
    expect(hw.status).toBe('detected');
    expect(calls).toEqual([{ cmd: 'system_profiler', args: ['SPDisplaysDataType', '-json'], ms: 15000 }]);
  });

  it.each<[string, string, number, 'detected' | 'unknown']>([
    ['a missing list', JSON.stringify({ SPDisplaysDataType: null }), 0, 'detected'],
    ['broken JSON', '{broken', 0, 'unknown'],
    ['null', 'null', 0, 'unknown'],
    ['a failing command', '{}', 1, 'unknown'],
  ])('answers no GPUs for %s', async (_why, stdout, code, status) => {
    const hw = await detect(on('darwin', runner(() => out(stdout, code)).run));
    expect([hw.gpus, hw.status]).toEqual([[], status]);
  });

  it('starts nothing on other platforms', async () => {
    const { run, calls } = runner(() => failed);
    const hw = await detect({ platform: 'freebsd', arch: 'arm64', run });
    expect(hw).toEqual({ os: 'freebsd', arch: 'arm64', gpus: [], nvidiaDriver: null, vaapi: false, status: 'unknown' });
    expect(calls).toEqual([]);
  });

  it('reports the running platform and arch by default', async () => {
    const hw = await detect({ platform: 'freebsd' });
    expect(hw.arch).toBe(process.arch);
    expect((await detect({ run: runner(() => failed).run, fs: fakeFs({}) })).os).toBe(process.platform);
  });
});

describe('candidateEncoders', () => {
  const g = (...vendors: string[]): { gpus: { vendor: string }[] } => ({ gpus: vendors.map((vendor) => ({ vendor })) });
  it.each<[string, Parameters<typeof candidateEncoders>[0], string[]]>([
    ['Windows, no GPU', { os: 'win32', ...g() }, []],
    ['Windows, three vendors', { os: 'win32', ...g('nvidia', 'intel', 'amd') }, ['h264_nvenc', 'h264_qsv', 'h264_amf']],
    ['Linux AMD without VA-API', { os: 'linux', ...g('amd'), vaapi: false }, []],
    ['Linux AMD with VA-API', { os: 'linux', ...g('amd'), vaapi: true }, ['h264_vaapi']],
    ['Linux, a known NVIDIA driver', { os: 'linux', ...g(), nvidiaDriver: '581.15', vaapi: false }, ['h264_nvenc']],
    ['macOS Apple', { os: 'darwin', ...g('apple') }, ['h264_videotoolbox']],
    ['macOS AMD', { os: 'darwin', ...g('amd') }, ['h264_videotoolbox']],
    ['Windows Qualcomm', { os: 'win32', ...g('qualcomm') }, ['h264_mf']],
    ['Linux Qualcomm', { os: 'linux', ...g('qualcomm') }, []],
    ['Windows, other vendor', { os: 'win32', ...g('other') }, []],
  ])('%s', (_why, hw, encoders) => {
    expect(candidateEncoders(hw)).toEqual(encoders);
  });
});

describe('testEncoders', () => {
  it('runs a 10-frame test per encoder and explains failures in one line', async () => {
    const msg = '[h264_nvenc @ 0x1] Driver does not support the required nvenc API version';
    const { run, calls } = runner((_cmd, args) => {
      const enc = args[args.indexOf('-c:v') + 1];
      if (enc === 'h264_nvenc') return out('', 1, `${msg}\r\nError initializing output stream\r\n`);
      if (enc === 'h264_qsv') return out('', 3);
      if (enc === 'h264_amf') return out('', 1, 'some harmless banner line\nthe second line\n');
      return out('');
    });
    const res = await testEncoders('ffmpeg-x', ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_vaapi'], run);
    expect(res['h264_nvenc']).toEqual({ ok: false, error: 'Driver does not support the required nvenc API version' });
    expect(res['h264_qsv']).toEqual({ ok: false, error: 'exit 3' });
    expect(res['h264_amf']).toEqual({ ok: false, error: 'some harmless banner line' });
    expect(res['h264_vaapi']).toMatchObject({ ok: true });
    const argsOf = (enc: string): readonly string[] => calls.find((c) => c.args.includes(enc))?.args ?? [];
    expect(argsOf('h264_vaapi')).toEqual(
      expect.arrayContaining(['-vaapi_device', '/dev/dri/renderD128', 'format=nv12,hwupload']),
    );
    expect(argsOf('h264_qsv')).toContain('nv12');
    expect(argsOf('h264_nvenc')).toContain('yuv420p');
    expect(calls.every((c) => c.cmd === 'ffmpeg-x' && c.ms === 20000 && c.args.includes('-frames:v'))).toBe(true);
  });

  it('runs nothing for no encoders', async () => {
    const { run, calls } = runner(() => out(''));
    expect(await testEncoders('ffmpeg-x', [], run)).toEqual({});
    expect(calls).toEqual([]);
  });
});
