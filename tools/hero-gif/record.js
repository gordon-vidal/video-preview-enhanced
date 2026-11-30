#!/usr/bin/env node
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const MEDIA = path.join(ROOT, 'test', 'media');
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const flag = (n) => argv.includes(n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DISTRO = opt('--distro', 'Ubuntu');
const OUT = path.resolve(ROOT, opt('--out', path.join('media', 'marketing')));
const WIDTH = Number(opt('--width', 1280));
const FPS = Number(opt('--fps', 12));
const HOST = 'demo-server';
const PORT = 2244;
const WORKSPACE = '/home/demo'; // personal-data-ok (demo placeholder)
const WIN = { w: 1280, h: 800 };
// Effective 100 % on any display scale: window.zoomLevel is log1.2(1 / scale).
const DPI = (() => { try { return Number(execFileSync('python', ['-c', 'import ctypes;ctypes.windll.user32.SetProcessDPIAware();print(ctypes.windll.user32.GetDpiForSystem())'], { encoding: 'utf8' }).trim()) || 96; } catch { return 96; } })();
const ZOOM = Math.log(96 / DPI) / Math.log(1.2);

const FILES = [
  ['big_buck_bunny_1080p.mp4', 'h264_aac_anim_1080p.mp4'],
  ['meridian_2160p.mp4', 'h264_8_2160p.mp4'],
  ['meridian_4k_hevc.mp4', 'hevc_10_2160p.mp4'],
  ['tears_of_steel_1080p.mp4', 'h264_8_1080p.mp4'],
  ['tmp/big_buck_bunny_1080p_300k.mp4', 'h264_aac_anim_1080p.mp4', ['-c:v', 'libx264', '-b:v', '300k', '-maxrate', '360k', '-bufsize', '360k', '-preset', 'veryfast', '-g', '90', '-c:a', 'copy']],
];

const wsl = (cmd, { root = false } = {}) => execFileSync('wsl.exe', ['-d', DISTRO, ...(root ? ['-u', 'root'] : []), '-e', 'sh', '-c', cmd], { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1' } }).trim();
const unc = (p) => `\\\\wsl.localhost\\${DISTRO}${p.replace(/\//g, '\\')}`;

function log(...a) { console.log(`[hero ${new Date().toISOString().slice(11, 19)}]`, ...a); }

function setupWsl(tmp) {
  const [user, home] = wsl('echo "$(id -un) $HOME"').split(' ');
  wsl(`mkdir -p ${WORKSPACE} && chown ${user}:${user} ${WORKSPACE}`, { root: true });
  for (const [name, src, enc] of FILES) {
    const to = unc(`${WORKSPACE}/${name}`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (fs.existsSync(to)) continue;
    const from = path.join(MEDIA, src);
    if (fs.statSync(from).size < 10000) throw new Error(`${from} is a Git LFS pointer: run git lfs pull`);
    if (!enc) { fs.copyFileSync(from, to); continue; }
    const local = path.join(tmp, path.basename(name));
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', from, ...enc, local]);
    fs.copyFileSync(local, to);
  }
  const d = `${home}/vpe-demo`;
  wsl(`mkdir -p ${d}/sshd ${d}/server/.vscode-server/data/Machine && cd ${d}/sshd && ([ -f host_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -f host_ed25519)`);
  fs.writeFileSync(unc(`${d}/server/.vscode-server/data/Machine/settings.json`), JSON.stringify({
    'videoPreviewEnhanced.transcode': 'always',
  }, null, 2));
  fs.writeFileSync(unc(`${d}/sshd/sshd_config`), [
    `Port ${PORT}`, 'ListenAddress 127.0.0.1', `HostKey ${d}/sshd/host_ed25519`, `PidFile ${d}/sshd/sshd.pid`,
    `AuthorizedKeysFile ${d}/sshd/authorized_keys`, 'PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'UsePAM no',
    'AllowTcpForwarding yes', 'AllowStreamLocalForwarding yes', 'PermitUserEnvironment no', `SetEnv VPE_LOG=${d}/vpe.log`,
    'Subsystem sftp /usr/lib/openssh/sftp-server', 'LogLevel INFO', ''].join('\n'));
  return { user, home, d };
}

// Owner-only ACL on the key, or OpenSSH ignores it.
function setupSsh(tmp, w) {
  const key = path.join(tmp, 'id');
  if (!fs.existsSync(key)) {
    execFileSync('C:/Windows/System32/OpenSSH/ssh-keygen.exe', ['-q', '-t', 'ed25519', '-N', '', '-f', key, '-C', 'demo']);
    execFileSync('icacls', [key, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { stdio: 'ignore' });
  }
  fs.writeFileSync(unc(`${w.d}/sshd/authorized_keys`), fs.readFileSync(`${key}.pub`));
  wsl(`chmod 600 ${w.d}/sshd/authorized_keys`);
  const cfg = path.join(tmp, 'ssh_config');
  const f = (p) => p.replace(/\\/g, '/');
  fs.writeFileSync(cfg, [`Host ${HOST}`, '  HostName 127.0.0.1', `  Port ${PORT}`, `  User ${w.user}`, `  IdentityFile ${f(key)}`,
    '  IdentitiesOnly yes', '  StrictHostKeyChecking no', `  UserKnownHostsFile ${f(path.join(tmp, 'known_hosts'))}`, '  LogLevel ERROR', ''].join('\n'));
  return cfg;
}

const ssh = (cfg, cmd) => execFileSync('C:/Windows/System32/OpenSSH/ssh.exe', ['-F', cfg, HOST, cmd], { encoding: 'utf8' });

async function startSshd(cfg, w) {
  try { if (ssh(cfg, 'echo up').trim() === 'up') return null; } catch {}
  const p = spawn('wsl.exe', ['-d', DISTRO, '-e', '/usr/sbin/sshd', '-D', '-e', '-f', `${w.d}/sshd/sshd_config`], { windowsHide: true, stdio: 'ignore' });
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    try { if (ssh(cfg, 'echo up').trim() === 'up') return p; } catch {}
  }
  throw new Error('sshd in WSL did not start');
}

function buildVsix(tmp) {
  const given = opt('--vsix');
  if (given) return path.resolve(given);
  const out = path.join(tmp, 'vpe.vsix');
  log('packaging the extension (vsce)');
  execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', '@vscode/vsce@4.1.1', 'package', '-o', out], { cwd: ROOT, stdio: 'ignore', shell: true });
  return out;
}

function installOnRemote(cfg, w, vsix) {
  const remote = `${w.d}/vpe.vsix`;
  fs.copyFileSync(vsix, unc(remote));
  const data = `${w.d}/server/.vscode-server`;
  const out = ssh(cfg, `CS=$(ls -d ${data}/cli/servers/*/server/bin/code-server 2>/dev/null | head -1); [ -n "$CS" ] || { echo no-server; exit 0; }; `
    + `"$CS" --server-data-dir ${data} --extensions-dir ${data}/extensions --install-extension ${remote} --force 2>&1 | tail -2`);
  return !/no-server/.test(out);
}

const HIDDEN = path.join(ROOT, 'test', 'vscode', 'hidden_launch.py');

async function startSession({ cfg, w, vsix, tmp }) {
  const { HiddenCode, findCode, run } = require('../../test/vscode/hidden');
  const code = findCode();
  const data = `${w.d}/server/.vscode-server`;
  const vs = new HiddenCode({
    code, devPath: false, tag: 'vpehero', keep: flag('--keep'),
    settings: {
      'remote.SSH.configFile': cfg.replace(/\\/g, '/'),
      'remote.SSH.path': 'C:/Windows/System32/OpenSSH/ssh.exe',
      'remote.SSH.remotePlatform': { [HOST]: 'linux' },
      'remote.SSH.serverInstallPath': { [HOST]: `${w.d}/server` },
      'remote.SSH.showLoginTerminal': false,
      'remote.SSH.connectTimeout': 120,
      'remote.SSH.localServerDownload': 'off',
      'workbench.colorTheme': 'Default Dark Modern',
      'window.zoomLevel': Number(ZOOM.toFixed(4)),
      'workbench.editorAssociations': { '*.mp4': 'videoPreviewEnhanced.playerOptional' },
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'workbench.tips.enabled': false,
      'workbench.welcomePage.walkthroughs.openOnInstall': false,
      'extensions.ignoreRecommendations': true,
      'update.showReleaseNotes': false,
      'git.enabled': false,
      'explorer.compactFolders': false,
      'workbench.tree.indent': 12,
      'breadcrumbs.enabled': false,
      'window.commandCenter': false,
      'videoPreviewEnhanced.transcode': 'always',
    },
  });
  vs.log = unc(`${w.d}/vpe.log`); // the extension runs on the remote: its log and command file are there
  const resetLog = () => { for (const f of [vs.log, `${vs.log}.cmd`]) fs.writeFileSync(f, ''); vs.pos = 0; vs.lines = []; };
  resetLog();
  log(`profile ${vs.dir}; installing Remote - SSH`);
  await vs.cli(['--install-extension', 'ms-vscode-remote.remote-ssh']);
  vs.work = `--folder-uri=vscode-remote://ssh-remote+${HOST}${WORKSPACE}`;
  const logs = unc(`${data}/data/logs`);
  const hostUp = () => { try { return fs.readdirSync(logs, { recursive: true }).some((f) => /remoteexthost\.log$/.test(String(f))); } catch { return false; } };
  const connect = async () => {
    fs.rmSync(logs, { recursive: true, force: true });
    const t = Date.now();
    await vs.start([]);
    while (!hostUp()) {
      if (Date.now() - t > 300000) throw new Error('no remote extension host after 300 s');
      await sleep(500);
    }
    log(`connected in ${Date.now() - t} ms`);
  };
  let installed = installOnRemote(cfg, w, vsix);
  await connect();
  if (!installed) {
    if (!installOnRemote(cfg, w, vsix)) throw new Error('VS Code server not found on the remote');
    await vs.kill();
    resetLog();
    await connect();
  }
  const cmd = path.join(tmp, 'driver.cmd');
  const frames = path.join(tmp, 'frames');
  fs.rmSync(frames, { recursive: true, force: true });
  for (const f of [cmd, `${cmd}.out`]) fs.writeFileSync(f, '');
  // pythonw: a GUI-subsystem child doesn't get hidden_launch's stdout pipe, so run() returns at once.
  await run('python', ['-I', HIDDEN, vs.desktop, vs.envMain, 'pythonw.exe', '-I', path.join(__dirname, 'driver.py'), cmd, frames]);
  const drv = new Driver(cmd);
  return { vs, drv, frames, data, tmp };
}

class Driver {
  constructor(cmd) { this.cmd = cmd; this.id = 0; this.events = []; }
  async send(c, timeout = 15000) {
    const id = ++this.id;
    fs.appendFileSync(this.cmd, `${JSON.stringify({ ...c, id })}\n`);
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const hit = fs.readFileSync(`${this.cmd}.out`, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.id === id);
      if (hit) { this.events.push({ ...c, t: hit.t }); if (hit.error) throw new Error(`driver: ${hit.error}`); return hit; }
      await sleep(5);
    }
    throw new Error(`driver: no reply to ${JSON.stringify(c)}`);
  }
}

// Client pixels of the 1280x800 window at effective 100 % zoom; Explorer rows are 22 px apart.
const AT = {
  start: { x: 760, y: 420 },
  row4kHevc: { x: 165, y: 160 }, // meridian_4k_hevc.mp4 (VS Code natural sort: 4 < 2160)
  play: { x: 426, y: 735 },
  stepBack: { x: 387, y: 735 },
  stepFwd: { x: 465, y: 735 },
  time: { x: 700, y: 735 },
  seekA: { x: 960, y: 707 },
  seekB: { x: 560, y: 707 },
  seekC: { x: 1090, y: 707 },
  stage: { x: 820, y: 380 },
};

async function record(s) {
  const { vs, drv } = s;
  const cur = { ...AT.start };
  const ease = (k) => (k < 0.5 ? 2 * k * k : 1 - ((-2 * k + 2) ** 2) / 2);
  const glide = async (to, ms = 500, held) => {
    const from = { ...cur }, t0 = Date.now();
    for (;;) {
      const k = Math.min(1, (Date.now() - t0) / ms), e = ease(k);
      cur.x = Math.round(from.x + (to.x - from.x) * e); cur.y = Math.round(from.y + (to.y - from.y) * e);
      await drv.send({ op: 'move', ...cur, ...(held ? { held } : {}) });
      if (k >= 1) break;
      await sleep(12);
    }
  };
  const click = async (p, extra = {}) => {
    if (p) await glide(p, extra.ms || 380);
    await drv.send({ op: 'down', ...cur, ...extra });
    await sleep(45);
    await drv.send({ op: 'up', ...cur, ...extra });
  };
  const cut = async (fn) => { await drv.send({ op: 'mark', cut: 'start' }); await fn(); await drv.send({ op: 'mark', cut: 'end' }); };
  const waitLog = (re, from, what) => vs.waitLog(re, { from, timeout: 60000, what });
  const mark = (still) => drv.send({ op: 'mark', still });
  const cap = (caption) => drv.send({ op: 'mark', caption });

  await drv.send({ op: 'move', ...cur });
  await sleep(1500);
  await drv.send({ op: 'rec', on: true });
  await sleep(200);

  await cap('Play 4K over Remote-SSH');
  await glide(AT.row4kHevc, 520);
  await sleep(120);
  const from = vs.mark();
  await drv.send({ op: 'dbl', ...cur });
  await cut(async () => {
    await waitLog(/\[meridian_4k_hevc\.mp4\] webview: first frame shown/, from, '4K remote player');
    await sleep(600);
  });
  await sleep(350);

  await cap('4K 10-bit HEVC at 30 fps');
  await glide(AT.stage, 350);
  vs.send({ name: 'meridian_4k_hevc.mp4', action: 'key', key: 'I', shift: true });
  await sleep(2200);
  await mark('1-4k-playing');

  vs.send({ name: 'meridian_4k_hevc.mp4', action: 'key', key: 'I', shift: true });
  await cap('Instant seeking over SSH');
  await click(AT.seekA, { ms: 340 });
  await sleep(750);
  await mark('2-seek-a');
  await click(AT.seekB, { ms: 320 });
  await sleep(750);
  await click(AT.seekC, { ms: 340 });
  await sleep(750);
  await mark('3-seek-c');

  await cap('Step frame by frame');
  await click(AT.play, { ms: 320 });
  await sleep(250);
  await click(AT.time, { ms: 260 });
  await sleep(120);
  await click(null);
  await sleep(250);
  await glide(AT.stepFwd, 260);
  for (let i = 0; i < 4; i++) {
    await click(null);
    await sleep(340);
  }
  await mark('4-step-fwd');
  await glide(AT.stepBack, 240);
  for (let i = 0; i < 2; i++) {
    await click(null);
    await sleep(380);
  }
  await sleep(450);
  await mark('5-step-back');

  await drv.send({ op: 'rec', on: false });
  await sleep(400);
  fs.writeFileSync(path.join(s.tmp, 'events.json'), JSON.stringify(drv.events));
  return drv.events;
}

module.exports = { setupWsl, setupSsh, startSshd, buildVsix, installOnRemote, startSession, Driver, record, AT, unc, wsl, log, HOST, WORKSPACE, WIN, ZOOM, FPS, WIDTH, OUT, ROOT, DISTRO, opt, flag, sleep };

async function main() {
  const tmp = path.join(os.tmpdir(), 'vpe-hero');
  fs.mkdirSync(tmp, { recursive: true });
  const w = setupWsl(tmp);
  const cfg = setupSsh(tmp, w);
  const sshd = await startSshd(cfg, w);
  const vsix = buildVsix(tmp);
  let s;
  try {
    s = await startSession({ cfg, w, vsix, tmp });
    await s.drv.send({ op: 'size', w: WIN.w, h: WIN.h });
    if (flag('--interactive')) {
      const stop = path.join(tmp, 'stop');
      fs.rmSync(stop, { force: true });
      console.log(JSON.stringify({ desktop: s.vs.desktop, driver: s.drv.cmd, vpeLog: s.vs.log, stop }));
      while (!fs.existsSync(stop)) await sleep(500);
      return;
    }
    await record(s);
    await s.drv.send({ op: 'quit' }, 3000).catch(() => {});
    await s.vs.stop();
    s = null;
    await require('./compose').compose({ tmp, frames: path.join(tmp, 'frames'), out: OUT, width: WIDTH, fps: FPS });
  } finally {
    if (s) { try { await s.drv.send({ op: 'quit' }, 3000); } catch {} await s.vs.stop(); }
    if (sshd) { try { wsl(`kill $(cat ${w.d}/sshd/sshd.pid)`); } catch {} sshd.kill(); } // only the sshd this run started
  }
}

if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
