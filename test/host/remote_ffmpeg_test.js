'use strict';
// node test/run.js unit --grep remote_ffmpeg: ffmpeg downloaded on the remote for the remote stream (src/remoteff.js,
// src/setup.js, the prompt and setup list in src/extension.js). A fake BtbN release on 127.0.0.1 (checksums.sha256 and
// archives) and a fake Linux remote (mock vscode with remoteName, VPE_TEST_PLATFORM / VPE_TEST_ARCH): x64 and arm64
// builds, checksum failure, unsafe archive members (../, absolute, links), only ffmpeg and ffprobe kept, and the
// prompt's "Set up ffmpeg" list for the host ("Don't Show Again" per host, none in builtin or off windows).
const { finish } = require('../lib/finish');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const rf = require('../../src/remoteff');
const { HostContext, MANAGED_KEY } = require('../../src/host-context');
const { machineId, nodeMachineIdSources } = require('../../src/machine-id');
const { SET_UP, HOSTS_KEY } = require('../../src/notices/ffmpeg-prompt');
const setup = require('../../src/setup');
const hardware = require('../../src/hardware');

// ---- a tiny ustar writer (plain files, folders, symlinks) ----------------------------------
function header(name, { size = 0, type = '0', link = '', mode = 0o755 } = {}) {
  const h = Buffer.alloc(512);
  const put = (s, off, len) => h.write(s, off, Math.min(len, Buffer.byteLength(s)), 'latin1');
  const oct = (n, len) => `${n.toString(8).padStart(len - 1, '0')}\0`;
  put(name, 0, 100);
  put(oct(mode, 8), 100, 8); put(oct(0, 8), 108, 8); put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12); put(oct(1700000000, 12), 136, 12);
  h.fill(0x20, 148, 156);
  put(type, 156, 1); put(link, 157, 100);
  put('ustar\0', 257, 6); put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return h;
}
function tarOf(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    parts.push(header(e.name, { size: e.type && e.type !== '0' ? 0 : data.length, type: e.type || '0', link: e.link || '' }));
    if (!e.type || e.type === '0') { parts.push(data); parts.push(Buffer.alloc((512 - (data.length % 512)) % 512)); }
  }
  parts.push(Buffer.alloc(1024));
  // gzip, not xz: the tests run on Windows' bsdtar too, which has no xz. tar reads either by content.
  return zlib.gzipSync(Buffer.concat(parts));
}
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const goodTree = (arch) => [
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/`, type: '5' },
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/bin/`, type: '5' },
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/bin/ffmpeg`, data: `ffmpeg ${arch}` },
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/bin/ffprobe`, data: `ffprobe ${arch}` },
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/bin/ffplay`, data: 'ffplay' },
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/LICENSE.txt`, data: 'LGPL' },
  { name: `ffmpeg-n8.0-latest-${arch}-lgpl-8.0/doc/ffmpeg.html`, data: '<html>' },
];

// ---- the fake release ------------------------------------------------------------------------
const files = new Map(); // name -> Buffer
let badSum = new Set(); // names listed with a wrong checksum
const hits = [];
function checksums() {
  return [...files.entries()].map(([n, b]) => `${badSum.has(n) ? '0'.repeat(64) : sha(b)}  ${n}`).join('\n') + '\n';
}
function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      hits.push(req.url);
      const name = decodeURIComponent(req.url.replace(/^\/latest\//, ''));
      if (req.url === '/latest/checksums.sha256') { res.end(checksums()); return; }
      if (!files.has(name)) { res.statusCode = 404; res.end(); return; }
      const b = files.get(name);
      res.setHeader('content-length', b.length);
      res.end(b);
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe_remoteff_'));
const storage = path.join(work, 'storage');
const root = path.join(storage, 'ffmpeg-builds');
const builds = () => (fs.existsSync(root) ? fs.readdirSync(root) : []);

/** Every file below dir, relative, with forward slashes. */
function listAll(dir) {
  const out = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else out.push(path.relative(dir, p).split(path.sep).join('/')); } };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

(async () => {
  const srv = await serve();
  const base = `http://127.0.0.1:${srv.address().port}/`;
  try {
    // ---- pure rules --------------------------------------------------------------------------
    assert.ok(rf.supported('linux', 'x64') && rf.supported('linux', 'arm64'));
    for (const [p, a] of [['linux', 'ia32'], ['linux', 'arm'], ['darwin', 'arm64'], ['win32', 'x64']]) assert.ok(!rf.supported(p, a), `${p} ${a}`);
    for (const ok of ['a/bin/ffmpeg', 'ffmpeg', 'x-1.0/bin/ffprobe']) assert.ok(rf.safeMember(ok), ok);
    for (const bad of ['../ffmpeg', 'a/../../ffmpeg', '/usr/bin/ffmpeg', 'C:/x/ffmpeg', 'a\\..\\ffmpeg', 'a/*/ffmpeg', 'a/b\nc/ffmpeg', '']) assert.ok(!rf.safeMember(bad), JSON.stringify(bad));
    assert.strictEqual(rf.pickMember(['a/', 'a/bin/ffmpeg', 'a/x/y/ffmpeg', 'a/ffmpeg/'], 'ffmpeg'), 'a/bin/ffmpeg');

    // ---- build choice: x64 and arm64 from the same checksums.sha256 --------------------------
    for (const arch of ['linux64', 'linuxarm64']) {
      files.set(`ffmpeg-n7.1-latest-${arch}-lgpl-7.1.tar.xz`, tarOf(goodTree(arch).map((e) => ({ ...e, name: e.name.replace('n8.0', 'n7.1').replace('-8.0', '-7.1') }))));
      files.set(`ffmpeg-n8.0-latest-${arch}-lgpl-8.0.tar.xz`, tarOf(goodTree(arch)));
      files.set(`ffmpeg-n8.0-latest-${arch}-gpl-8.0.tar.xz`, tarOf(goodTree(arch)));
      files.set(`ffmpeg-n8.0-latest-${arch}-lgpl-shared-8.0.tar.xz`, tarOf(goodTree(arch)));
    }
    files.set('ffmpeg-n8.0-latest-win64-lgpl-8.0.zip', Buffer.from('zip'));
    // This machine's GPU would cap the release line (WSL with an NVIDIA driver below 610): the cases below inject theirs.
    const noGpu = async () => null;
    const x64 = await rf.chooseRemoteBuild('x64', { base, detect: noGpu });
    assert.strictEqual(x64.files[0].name, 'ffmpeg-n8.0-latest-linux64-lgpl-8.0.tar.xz', 'x64: newest static LGPL');
    assert.strictEqual(x64.licence, 'LGPL-2.1');
    const arm = await rf.chooseRemoteBuild('arm64', { base, detect: noGpu });
    assert.strictEqual(arm.files[0].name, 'ffmpeg-n8.0-latest-linuxarm64-lgpl-8.0.tar.xz', 'arm64: the arm64 build');
    assert.strictEqual(arm.files[0].url, `${base}latest/ffmpeg-n8.0-latest-linuxarm64-lgpl-8.0.tar.xz`);
    await assert.rejects(rf.chooseRemoteBuild('ia32', { base }), /no ffmpeg download for Linux ia32/);
    // The remote host's NVIDIA driver caps the release line, as in the local setup (n9.0 needs NVENC driver 610+).
    const lines = ['n9.0', 'n8.1', 'n7.1'].map((n) => `ffmpeg-${n}-latest-linux64-lgpl-${n.slice(1)}.tar.xz`);
    for (const n of lines) files.set(n, Buffer.from(n));
    const hwOf = (nvidiaDriver, extra = {}) => async () => ({
      os: 'linux', arch: 'x64', vaapi: false, nvidiaDriver, gpus: nvidiaDriver ? [{ vendor: 'nvidia', name: 'RTX', driver: nvidiaDriver }] : [], ...extra,
    });
    const pickFor = async (detect) => (await rf.chooseRemoteBuild('x64', { base, detect })).files[0].name;
    assert.strictEqual(await pickFor(hwOf('570.133.07')), lines[1], 'NVIDIA 570: n8.1, not n9.0');
    assert.strictEqual(await pickFor(hwOf('550.54.14')), lines[2], 'NVIDIA 550: n7.1');
    assert.strictEqual(await pickFor(hwOf('610.10')), lines[0], 'NVIDIA 610: newest');
    assert.strictEqual(await pickFor(hwOf(null, { vaapi: true, gpus: [{ vendor: 'intel', name: 'UHD', driver: '' }] })), lines[0], 'VA-API only: newest');
    assert.strictEqual(await pickFor(hwOf(null)), lines[0], 'no GPU: newest LGPL static');
    assert.strictEqual(await pickFor(async () => { throw new Error('lspci missing'); }), lines[0], 'failed detection: newest');
    assert.strictEqual(await pickFor(hwOf('581.15', { gpus: [] })), lines[1], 'a driver with no GPU listed still caps the line');
    // WSL2 as measured (RTX 4070, driver 581.15): no lspci, no /proc/driver/nvidia, only nvidia-smi knows the card.
    const realPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const enoent = () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
      const sysfs = { '/sys/bus/pci/devices/41c5:00:00.0/class': '0x030200\n', '/sys/bus/pci/devices/41c5:00:00.0/vendor': '0x1414\n' };
      const wslIo = {
        run: async (cmd) => (cmd === 'nvidia-smi' ? { code: 0, stdout: 'NVIDIA GeForce RTX 4070, 581.15\n', stderr: '' }
          : { code: -1, stdout: '', stderr: 'ENOENT' }),
        fs: {
          readFileSync: (p) => (p in sysfs ? sysfs[p] : enoent()),
          readdirSync: (p) => (p === '/sys/bus/pci/devices' ? ['41c5:00:00.0'] : enoent()),
          existsSync: () => false,
        },
      };
      assert.strictEqual(await pickFor(() => hardware.detect(wslIo)), lines[1], 'WSL with driver 581.15: n8.1 (n9.0 NVENC needs 610+)');
    } finally { Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true }); }
    const withGpu = await rf.chooseRemoteBuild('x64', { base, detect: hwOf(null, { vaapi: true, gpus: [{ vendor: 'intel', name: 'UHD', driver: '' }] }) });
    assert.match(withGpu.note, /Intel Quick Sync, VA-API/, 'the build note names the remote GPU decoders');
    for (const n of lines) files.delete(n);

    // https only, except the loopback test server.
    await assert.rejects(setup.chooseBuild({ os: 'linux', arch: 'x64', gpus: [] }, { base: 'http://example.com/' }), /https only/);

    // ---- install: only ffmpeg and ffprobe, from the arm64 archive ------------------------------
    const a = await rf.installRemoteBuild(arm, storage);
    assert.strictEqual(fs.readFileSync(a.ffmpeg, 'utf8'), 'ffmpeg linuxarm64');
    assert.strictEqual(fs.readFileSync(a.ffprobe, 'utf8'), 'ffprobe linuxarm64');
    assert.deepStrictEqual(listAll(a.dir), ['ffmpeg-n8.0-latest-linuxarm64-lgpl-8.0/bin/ffmpeg', 'ffmpeg-n8.0-latest-linuxarm64-lgpl-8.0/bin/ffprobe'], 'only ffmpeg and ffprobe (no ffplay, docs, archive)');
    assert.ok(a.dir.startsWith(root + path.sep));

    // ---- checksum failure: rejected, nothing left, the build in use kept ------------------------
    badSum = new Set([arm.files[0].name]);
    const armBad = await rf.chooseRemoteBuild('arm64', { base, detect: noGpu });
    await assert.rejects(rf.installRemoteBuild(armBad, storage), /failed its checksum/);
    assert.deepStrictEqual(builds(), [path.basename(a.dir)], 'checksum failure: no leftovers');
    assert.ok(fs.existsSync(a.ffmpeg), 'build in use kept');
    badSum = new Set();

    // ---- unsafe archives -----------------------------------------------------------------------
    const outside = path.join(work, 'evil');
    const cases = [
      ['../ in the name', [{ name: '../evil/ffmpeg', data: 'x' }, { name: 'b/bin/ffprobe', data: 'p' }], /unsafe path/],
      ['../ deeper', [{ name: 'b/../../evil/ffmpeg', data: 'x' }, { name: 'b/bin/ffprobe', data: 'p' }], /unsafe path/],
      ['absolute name', [{ name: `${outside.split(path.sep).join('/').replace(/^[A-Za-z]:/, '')}/ffmpeg`, data: 'x' }, { name: 'b/bin/ffprobe', data: 'p' }], /unsafe path/],
      ['ffmpeg is a symlink', [{ name: 'b/bin/ffmpeg', type: '2', link: '/bin/sh' }, { name: 'b/bin/ffprobe', data: 'p' }], /not a plain file|could not unpack/],
      ['ffprobe missing', [{ name: 'b/bin/ffmpeg', data: 'x' }], /did not contain ffprobe/],
      ['not an archive', null, /could not read/],
    ];
    for (const [what, entries, re] of cases) {
      const name = 'ffmpeg-n9.0-latest-linux64-lgpl-9.0.tar.xz';
      files.set(name, entries ? tarOf(entries) : Buffer.from('not a tar'));
      const b = await rf.chooseRemoteBuild('x64', { base, detect: noGpu });
      assert.strictEqual(b.files[0].name, name);
      await assert.rejects(rf.installRemoteBuild(b, storage), re, what);
      assert.deepStrictEqual(builds(), [path.basename(a.dir)], `${what}: no leftovers`);
      assert.ok(!fs.existsSync(outside), `${what}: nothing written outside`);
      files.delete(name);
    }

    // ---- the prompt and the setup list, in a fake SSH remote --------------------------------------
    process.env.VPE_LOG = path.join(work, 'vpe.log');
    process.env.VPE_TEST_PLATFORM = 'linux';
    process.env.VPE_TEST_ARCH = 'arm64';
    process.env.VPE_BTBN_URL = base;
    const { load } = require('./mock_vscode');
    const clip = path.join(__dirname, '..', '..', 'media', 'probe', 'hevc_10_2160.mkv');
    const noFfmpeg = { 'videoPreviewEnhanced.ffmpegPath': path.join(work, 'no-such-ffmpeg') };
    async function session({ remote = 'ssh-remote', answer, pick = null, settings = {}, asked = true, holdCheckAgain = false } = {}) {
      const h = load({ settings: { ...noFfmpeg, ...settings } });
      const prompts = [];
      const infos = [];
      const lists = [];
      const dialogs = [];
      h.vscode.env.remoteName = remote;
      h.vscode.window.showInformationMessage = async (text, ...items) => {
        infos.push({ text, items });
        if (items.includes(SET_UP)) { prompts.push({ text, items }); return answer; }
        if (items[0] && items[0].modal) return 'Download';
        if (holdCheckAgain && items.includes('Check Again')) return new Promise(() => {});
        return undefined;
      };
      const terminals = [];
      h.vscode.window.createTerminal = (name) => {
        const term = { name, sent: [], show() {}, sendText(text) { term.sent.push(text); } };
        terminals.push(term);
        return term;
      };
      h.vscode.window.showQuickPick = async (items, o) => { lists.push({ items, o }); return items.find((i) => i.id === pick); };
      h.vscode.window.showOpenDialog = async (o) => { dialogs.push(o); return undefined; };
      h.vscode.window.withProgress = async (o, fn) => { infos.push({ text: o.title, items: [] }); return fn({ report() {} }, { onCancellationRequested() {} }); };
      const s = h.open(clip);
      await s.send({ type: 'ready' });
      await s.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
      // The prompt looks for ffmpeg first (a PATH search, slow on a loaded CI machine).
      if (asked) await s.until(() => prompts.length > 0, 5000);
      else await new Promise((r) => setTimeout(r, 100));
      return { h, s, prompts, infos, lists, dialogs, terminals };
    }
    const sshHost = new HostContext({
      remoteName: 'ssh-remote', platform: process.platform, arch: process.arch, hostname: os.hostname(),
      machineId: machineId(nodeMachineIdSources()),
    });
    const { hostKey, managedKey: { key: managed }, label: name } = sshHost;
    const storage2 = path.join(os.tmpdir(), 'vpe_host_test_storage', 'ffmpeg-builds');
    const esc = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    // "Set up ffmpeg" opens the setup list for the host; its download lands in the remote's extension folder, under its key.
    let x = await session({ answer: SET_UP, pick: 'build' });
    assert.strictEqual(x.prompts.length, 1, 'asked as soon as the video opens');
    assert.strictEqual(x.prompts[0].text, `No ffmpeg found on ${name}. With it, Live transcode `
      + 'streams 4K, HDR, HEVC, AV1 and ProRes to this window as light H.264. Set up ffmpeg: optional download (about 135 MB) '
      + 'or one already there.');
    assert.deepStrictEqual(x.prompts[0].items, [SET_UP, "Don't Show Again"]);
    await x.s.until(() => x.h.context.globalState.get(managed), 10000);
    assert.ok(x.infos.some((i) => i.text === `Video Preview: checking ${name}…`), 'checking the host behind a progress');
    const list = x.lists[0];
    assert.deepStrictEqual(list.items.map((i) => i.id), ['build', 'pickFile', 'pickFolder', 'pm', 'keep'], 'no GPU re-test remotely');
    assert.strictEqual(list.items[0].label, `$(cloud-download) Download portable ffmpeg for ${name}  (recommended)`);
    assert.match(list.items[0].description, /^ffmpeg 8\.0 \(linuxarm64, LGPL\)/);
    assert.strictEqual(list.items[1].label, `$(file-binary) Use an ffmpeg already on ${name}…`);
    assert.strictEqual(list.items[3].label, `$(copy) Copy the install command for ${name}`);
    assert.strictEqual(list.items[3].description, 'sudo apt install ffmpeg   # or: sudo dnf install ffmpeg / sudo pacman -S ffmpeg', 'an emulated host: the common ones');
    assert.match(list.o.title, new RegExp(`^Video Preview: optional ffmpeg · ${esc(name)} · linux arm64 · `));
    const rec = x.h.context.globalState.get(managed);
    assert.ok(rec.ffmpeg.startsWith(storage2) && /linuxarm64/.test(rec.ffmpeg), rec.ffmpeg);
    assert.strictEqual(fs.readFileSync(rec.ffmpeg, 'utf8'), 'ffmpeg linuxarm64');
    assert.strictEqual(x.h.context.globalState.get(MANAGED_KEY), undefined, 'the local build record is untouched');
    assert.ok(hits.includes('/latest/ffmpeg-n8.0-latest-linuxarm64-lgpl-8.0.tar.xz'));
    await x.s.until(() => x.infos.some((i) => /^Video Preview: ffmpeg (ready|not found) on /.test(i.text)), 5000);
    x.s.panel.dispose(); x.h.dispose();
    fs.rmSync(storage2, { recursive: true, force: true });

    // The install command for the host is copied, not run, and says where to run it. While its "Check Again" is up,
    // the next video does not add the prompt beside it.
    x = await session({ answer: SET_UP, pick: 'pm', holdCheckAgain: true });
    await x.s.until(() => x.h.vscode.env.clipboard.text, 5000);
    assert.strictEqual(x.h.vscode.env.clipboard.text, 'sudo apt install ffmpeg   # or: sudo dnf install ffmpeg / sudo pacman -S ffmpeg');
    await x.s.until(() => x.infos.some((i) => /install command copied/.test(i.text)), 5000);
    const copied = x.infos.find((i) => /install command copied/.test(i.text));
    assert.deepStrictEqual([copied.text, copied.items], [`Video Preview: install command copied. Run it in a terminal on ${name}, then choose Check Again.`, ['Check Again']]);
    const next = x.h.open(clip);
    await next.send({ type: 'ready' });
    await next.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(x.prompts.length, 1, 'never two on screen at once');
    next.panel.dispose(); x.s.panel.dispose(); x.h.dispose();

    // Locally the command is typed into a terminal, not run; the same "Check Again" looks for ffmpeg afterwards.
    x = await session({ remote: null, answer: SET_UP, pick: 'pm' });
    await x.s.until(() => x.infos.some((i) => /press Enter in the terminal/.test(i.text)), 5000);
    assert.deepStrictEqual(x.terminals.map((t) => [t.name, t.sent]), [['Install ffmpeg', ['sudo apt install ffmpeg   # or: sudo dnf install ffmpeg / sudo pacman -S ffmpeg']]]);
    const typed = x.infos.find((i) => /press Enter in the terminal/.test(i.text));
    assert.deepStrictEqual([typed.text, typed.items], ['Video Preview: press Enter in the terminal to install ffmpeg, then choose Check Again.', ['Check Again']]);
    x.s.panel.dispose(); x.h.dispose();

    // An ffmpeg already on the host: the dialog starts in the host's home folder.
    x = await session({ answer: SET_UP, pick: 'pickFile' });
    await x.s.until(() => x.dialogs.length > 0, 5000);
    assert.strictEqual(x.dialogs[0].defaultUri.fsPath, os.homedir());
    x.s.panel.dispose(); x.h.dispose();

    // "Don't Show Again" is stored for this remote; the next video asks nothing.
    x = await session({ answer: "Don't Show Again" });
    await x.s.until(() => x.h.context.globalState.get(HOSTS_KEY), 5000);
    assert.strictEqual(x.h.context.globalState.get(HOSTS_KEY)[hostKey].never, true);
    assert.strictEqual(x.h.context.globalState.get(managed), undefined, 'nothing downloaded');
    x.s.panel.dispose();
    const s2 = x.h.open(clip);
    await s2.send({ type: 'ready' });
    await s2.until((p) => p.some((m) => m.type === 'sessionState'), 15000);
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(x.prompts.length, 1, 'not asked again');
    s2.panel.dispose(); x.h.dispose();

    // Not asked: decoder builtin, Live transcode off in a remote window.
    for (const o of [{ settings: { 'videoPreviewEnhanced.decoder': 'builtin' } }, { settings: { 'videoPreviewEnhanced.remoteStream': 'off' } }]) {
      x = await session({ ...o, answer: SET_UP, asked: false });
      assert.strictEqual(x.prompts.length, 0, JSON.stringify(o));
      x.s.panel.dispose(); x.h.dispose();
    }
    // WSL and local windows: the same prompt, about this computer (WSL: "in WSL", not the PC's name).
    for (const remote of ['wsl', null]) {
      x = await session({ remote });
      assert.match(x.prompts[0].text, remote ? /^No ffmpeg found in WSL\. With it, 4K/ : /^No ffmpeg found on this computer\. With it, 4K/, String(remote));
      x.s.panel.dispose(); x.h.dispose();
    }

    // Unsupported CPU: asked without a download; the list says why, the other entries still work.
    process.env.VPE_TEST_ARCH = 'ia32';
    x = await session({ answer: SET_UP });
    assert.match(x.prompts[0].text, /Set up ffmpeg: install it or use one already there\./);
    await x.s.until(() => x.lists.length > 0, 5000);
    assert.deepStrictEqual(x.lists[0].items.map((i) => i.id), ['none', 'pickFile', 'pickFolder', 'pm', 'keep']);
    assert.strictEqual(x.lists[0].items[0].detail, `The portable download is for Linux x64 and arm64 hosts; ${name} runs Linux ia32. Install ffmpeg there or use one already there.`);
    x.s.panel.dispose(); x.h.dispose();
    finish('remote ffmpeg: ok');
  } finally {
    srv.close();
    fs.rmSync(work, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e); process.exit(1); });
