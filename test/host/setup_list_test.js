'use strict';
// node test/run.js unit --grep setup_list: src/setup-list.js, the entries of "Video Preview: Set up ffmpeg" for local,
// WSL and remote windows: the download for the host with the build's label and why, a host without a download, the
// install command per package manager, an ffmpeg found where it is only offered, a setting or download that does not
// run, and no GPU re-test in remote windows. src/setup.js downloadItem builds the download entry.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { setupList, installCommand, noRemoteDownload } = require('../../src/setup-list');
const { HostContext } = require('../../src/host-context');
const setup = require('../../src/setup');

const hostOf = (remoteName) => new HostContext({ remoteName, platform: 'linux', arch: 'x64', hostname: 'devbox' });
const linuxBuild = { label: 'ffmpeg 8.1 (linux64, LGPL)', sizeMB: 135, source: 'BtbN/FFmpeg-Builds', line: { major: 8, minor: 1 }, files: [{}] };
const winBuild = { ...linuxBuild, label: 'ffmpeg 8.1 (win64, LGPL)', sizeMB: 77 };
const found = { ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe', version: 'ffmpeg version 7.1 Copyright (c) 2000', source: 'PATH' };
const base = { platform: 'linux', arch: 'x64', tools: null, offered: null, buildError: '', blocked: false, gpus: [], installCommand: 'sudo apt install ffmpeg' };
const ids = (list) => list.items.map((i) => i.id);
const item = (list, id) => list.items.find((i) => i.id === id);

const cases = {
  'local, no ffmpeg: the download first, own ffmpeg, package manager, keep'() {
    const download = setup.downloadItem({ build: winBuild });
    const list = setupList({ ...base, host: hostOf(undefined), platform: 'win32', download, installCommand: installCommand('win32', null) });
    assert.deepStrictEqual(ids(list), ['build', 'pickFile', 'pickFolder', 'pm', 'keep']);
    assert.strictEqual(list.items[0].label, '$(cloud-download) Download portable ffmpeg  (recommended)');
    assert.strictEqual(item(list, 'pickFile').label, '$(file-binary) Use an ffmpeg I already have…');
    assert.strictEqual(item(list, 'pickFile').description, 'ffmpeg.exe, or a downloaded .zip / .7z');
    assert.deepStrictEqual([item(list, 'pm').label, item(list, 'pm').description], ['$(terminal) Install ffmpeg with the package manager', 'winget install --id Gyan.FFmpeg -e']);
    assert.strictEqual(list.placeHolder, 'Native ffmpeg now: not installed on this computer — the built-in decoder plays everything up to about 1080p');
    assert.strictEqual(list.title, 'Video Preview: optional ffmpeg · win32 x64 · no GPU found');
  },

  'local, ffmpeg found: keep and re-test first'() {
    const download = setup.downloadItem({ build: linuxBuild, found });
    const list = setupList({ ...base, host: hostOf(undefined), tools: found, download, gpus: [{ name: 'RTX 4070', driver: '581.15' }] });
    assert.deepStrictEqual(ids(list), ['keep', 'retest', 'build', 'pickFile', 'pickFolder', 'pm']);
    assert.strictEqual(item(list, 'retest').label, '$(beaker) Re-test ffmpeg on this computer');
    assert.strictEqual(list.placeHolder, 'Native ffmpeg now: ffmpeg version 7.1 [PATH]');
    assert.match(list.title, /· RTX 4070 \(driver 581\.15\)$/);
  },

  'an ffmpeg only offered: its own entry below the recommended download, never with one found'() {
    const offered = { dir: 'C:\\ffmpeg\\bin', ffmpeg: 'C:\\ffmpeg\\bin\\ffmpeg.exe', ffprobe: 'C:\\ffmpeg\\bin\\ffprobe.exe', auto: false };
    const list = setupList({ ...base, host: hostOf(undefined), platform: 'win32', offered, download: setup.downloadItem({ build: winBuild }) });
    assert.deepStrictEqual(ids(list).slice(0, 2), ['build', 'offered']);
    assert.strictEqual(list.items[1].label, '$(file-binary) Use the ffmpeg in C:\\ffmpeg\\bin');
    assert.match(list.items[1].detail, /another user of this computer could have put it in: you are asked before it is used/);
    assert.ok(!ids(setupList({ ...base, host: hostOf(undefined), tools: found, offered, download: null })).includes('offered'));
  },

  'a setting or download that does not run: said in the first line'() {
    const setting = setupList({ ...base, host: hostOf(undefined), broken: { source: 'setting', ffmpeg: 'D:\\tools\\ffmpeg.exe' }, download: null, buildError: 'x' });
    assert.strictEqual(setting.placeHolder, 'Your videoPreviewEnhanced.ffmpegPath setting (D:\\tools\\ffmpeg.exe) does not run on this computer: pick another ffmpeg or download one');
    const remote = setupList({ ...base, host: hostOf('ssh-remote'), broken: { source: 'downloaded', ffmpeg: '/home/u/.vscode-server/b/ffmpeg' }, download: null });
    assert.strictEqual(remote.placeHolder, 'The downloaded ffmpeg (/home/u/.vscode-server/b/ffmpeg) does not run on devbox: download it again or pick another');
  },

  'WSL: as a local window, said "in WSL"'() {
    const list = setupList({ ...base, host: hostOf('wsl'), tools: found, download: setup.downloadItem({ build: linuxBuild, found }) });
    assert.deepStrictEqual(ids(list), ['keep', 'retest', 'build', 'pickFile', 'pickFolder', 'pm']);
    assert.strictEqual(item(list, 'retest').label, '$(beaker) Re-test ffmpeg in WSL');
    assert.strictEqual(item(list, 'pm').label, '$(terminal) Install ffmpeg with the package manager');
    assert.match(setupList({ ...base, host: hostOf('wsl'), download: null }).placeHolder, /not installed in WSL/);
  },

  'remote: the download for the host with the build and why, its files, the install command to copy, no re-test'() {
    const download = setup.downloadItem({ build: linuxBuild, nvidiaDriver: '581.15', host: 'devbox' });
    const list = setupList({ ...base, host: hostOf('ssh-remote'), download, gpus: [{ name: 'NVIDIA A10', driver: '581.15' }] });
    assert.deepStrictEqual(ids(list), ['build', 'pickFile', 'pickFolder', 'pm', 'keep']);
    assert.strictEqual(list.items[0].label, '$(cloud-download) Download portable ffmpeg for devbox  (recommended)');
    assert.strictEqual(list.items[0].description, 'ffmpeg 8.1 (linux64, LGPL), matches NVIDIA driver 581.15, ~135 MB from BtbN/FFmpeg-Builds, no admin rights');
    assert.strictEqual(item(list, 'pickFile').label, '$(file-binary) Use an ffmpeg already on devbox…');
    assert.strictEqual(item(list, 'pickFolder').label, '$(folder) Use an ffmpeg folder already on devbox…');
    assert.deepStrictEqual([item(list, 'pm').label, item(list, 'pm').description, item(list, 'pm').detail],
      ['$(copy) Copy the install command for devbox', 'sudo apt install ffmpeg', 'Run it in a terminal on devbox. It may need admin rights.']);
    assert.strictEqual(list.placeHolder, 'Native ffmpeg now: not installed on devbox — the built-in decoder plays everything up to about 1080p');
    assert.strictEqual(list.title, 'Video Preview: optional ffmpeg · devbox · linux x64 · NVIDIA A10 (driver 581.15)');
    const withTools = setupList({ ...base, host: hostOf('ssh-remote'), tools: { ...found, source: 'downloaded' }, download: null, buildError: 'offline' });
    assert.ok(!ids(withTools).includes('retest'), 'no GPU re-test: remote windows stream through Live transcode');
    assert.ok(ids(withTools).includes('remove'));
    assert.ok(!/matches NVIDIA/.test(setup.downloadItem({ build: linuxBuild, nvidiaDriver: '620.1', host: 'devbox' }).description), 'no cap, no claim');
  },

  'remote host without a download: why, and the rest still works'() {
    const host = new HostContext({ remoteName: 'ssh-remote', platform: 'darwin', arch: 'arm64', hostname: 'mac-mini' });
    const why = noRemoteDownload(host, 'darwin', 'arm64');
    assert.strictEqual(why, 'The portable download is for Linux x64 and arm64 hosts; mac-mini runs macOS arm64. Install ffmpeg there or use one already there.');
    const list = setupList({ ...base, host, platform: 'darwin', arch: 'arm64', download: null, buildError: why, installCommand: installCommand('darwin', null) });
    assert.deepStrictEqual(ids(list), ['none', 'pickFile', 'pickFolder', 'pm', 'keep']);
    assert.deepStrictEqual([list.items[0].label, list.items[0].detail], ['$(warning) No ffmpeg download available', why]);
    assert.strictEqual(item(list, 'pm').description, 'brew install ffmpeg');
    assert.match(noRemoteDownload(hostOf('ssh-remote'), 'linux', 'ia32'), /devbox runs Linux ia32\./);
    const blocked = setupList({ ...base, host: hostOf(undefined), download: null, buildError: 'ETIMEDOUT', blocked: true });
    assert.match(blocked.items[0].detail, /^ETIMEDOUT \(blocked\? set http\.proxy/);
  },

  'install command: the package manager the host has, else the common ones'() {
    const has = (...files) => (f) => files.includes(f);
    assert.strictEqual(installCommand('linux', has('/usr/bin/apt-get')), 'sudo apt install ffmpeg');
    assert.strictEqual(installCommand('linux', has('/usr/bin/dnf')), 'sudo dnf install ffmpeg');
    assert.strictEqual(installCommand('linux', has('/usr/bin/pacman')), 'sudo pacman -S ffmpeg');
    assert.strictEqual(installCommand('linux', has('/usr/bin/zypper')), 'sudo zypper install ffmpeg');
    assert.strictEqual(installCommand('linux', has('/sbin/apk')), 'sudo apk add ffmpeg');
    const any = 'sudo apt install ffmpeg   # or: sudo dnf install ffmpeg / sudo pacman -S ffmpeg';
    assert.strictEqual(installCommand('linux', has()), any);
    assert.strictEqual(installCommand('linux', null), any, 'an emulated host');
    assert.strictEqual(installCommand('win32', null), 'winget install --id Gyan.FFmpeg -e');
    assert.strictEqual(installCommand('darwin', has('/usr/bin/apt-get')), 'brew install ffmpeg');
  },

  'an NVENC driver mismatch: keep right below the recommended download'() {
    const have = { ...found, version: 'ffmpeg version 9.0' };
    const download = setup.downloadItem({ build: linuxBuild, found: have, nvidiaDriver: '581.15', driverNotice: { minDriver: '610.0' } });
    const list = setupList({ ...base, host: hostOf(undefined), tools: have, download });
    assert.deepStrictEqual(ids(list), ['build', 'keep', 'pickFile', 'pickFolder', 'pm', 'retest']);
    assert.match(list.placeHolder, /^Found ffmpeg 9\.0 \[PATH\] — GPU decoding works, but NVENC needs driver 610\+ or ffmpeg 8\.1$/);
  },
};

for (const [name, fn] of Object.entries(cases)) {
  try { fn(); } catch (e) { e.message = `${name}: ${e.message}`; throw e; }
}
finish(`setup list: ${Object.keys(cases).length} cases ok`);
