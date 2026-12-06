'use strict';
// node test/run.js unit --grep ffmpeg_locator: src/ffmpeg-locator.js and its helpers, native ffmpeg outside PATH, per
// platform with an injected disk, environment, `-version` check and login shell: the order (setting, download, PATH,
// remembered pair, usual folders), no search past a broken explicit choice, folders someone else could swap never used
// by themselves, the login shell only for WSL and remote windows and never in the way of tools(), refresh, events,
// dispose, and VPE_FFMPEG_SEARCH=off.
const { finish } = require('../lib/finish');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FfmpegLocator, describeTools } = require('../../src/ffmpeg-locator');
const { UsualFolders, FileTrust, othersCanReplace, nodeLocatorFs } = require('../../src/ffmpeg-places');
const { LoginShellLookup } = require('../../src/login-shell');
const { HostContext } = require('../../src/host-context');
const { ProcessRunner } = require('../../src/process-runner');

const ME = 1000;
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const hostOf = (platform, remoteName) => new HostContext({ remoteName, platform, arch: 'x64', hostname: 'box' });
const WIN_ENV = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', USERPROFILE: 'C:\\Users\\u', ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData', SystemDrive: 'C:' };
const PKGS = 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Packages';
const GYAN = 'Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe';

/** A fake disk: files (path -> { mode, uid }); folders exist when a file is in them; `dirs` overrides a folder's owner;
 * `links` (path -> target file) are followed by stat and resolved by realpath. */
function disk(files = {}, { dirs = {}, listing = {}, links = {} } = {}) {
  const sep = (p) => (p.includes('\\') ? '\\' : '/');
  const real = (p) => links[p] || p;
  const paths = () => [...Object.keys(files), ...Object.keys(links)];
  return {
    async stat(link) {
      const p = real(link);
      if (files[p]) return { isFile: true, mode: 0o100755, uid: 0, ...files[p] };
      if (dirs[p]) return { isFile: false, mode: 0o40755, uid: 0, ...dirs[p] };
      if (paths().some((f) => f.startsWith(p.endsWith(sep(p)) ? p : p + sep(p)))) return { isFile: false, mode: 0o40755, uid: 0 };
      return null;
    },
    async realpath(p) { return (await this.stat(p)) ? real(p) : null; },
    async listDirs(dir) { return listing[dir] || []; },
  };
}
const posixPair = (dir, probe = 'ffprobe', st = {}) => ({ [`${dir}/ffmpeg`]: st, [`${dir}/${probe}`]: st });
const winPair = (dir) => ({ [`${dir}\\ffmpeg.exe`]: {}, [`${dir}\\ffprobe.exe`]: {} });

/** A locator over fakes; `runs` lists what `-version` accepts ('PATH' for the PATH check). */
function make({ platform = 'linux', remote, env = { HOME: '/home/u' }, files = {}, dirs, listing, links, runs = [], setting = '', managed = null,
  remembered, shell = async () => null, hold = async () => {} } = {}) {
  const checked = [];
  const logs = [];
  const events = [];
  const store = { value: remembered, writes: [] };
  const shells = [];
  const host = hostOf(platform, remote);
  const locator = new FfmpegLocator({
    host: () => host, env, fs: disk(files, { dirs, listing, links }), uid: platform === 'win32' ? undefined : ME,
    check: async (ffmpeg, ffprobe) => {
      checked.push(ffmpeg || 'PATH');
      await hold();
      return runs.includes(ffmpeg || 'PATH') ? { ffmpeg: ffmpeg || 'ffmpeg', ffprobe: ffprobe || 'ffprobe', version: 'ffmpeg version 8.1 Copyright x' } : null;
    },
    setting: () => setting,
    managed: () => managed,
    memory: { get: () => store.value, set: async (pair) => { store.value = pair; store.writes.push(pair); } },
    loginShell: { find: async (signal) => { shells.push(signal); const hit = await shell(signal); return hit ? { kind: 'found', pair: hit } : { kind: 'none', reason: 'nothing there' }; } },
    log: (l) => logs.push(l),
  });
  locator.onDidChange((c) => events.push(`${c.previous.kind}>${c.current.kind}`));
  return { locator, checked, logs, events, store, shells, env };
}

const cases = {
  async 'the setting first: nothing else runs'() {
    const t = make({ setting: '/my/ffmpeg', managed: { ffmpeg: '/dl/ffmpeg', ffprobe: '/dl/ffprobe' }, runs: ['/my/ffmpeg', 'PATH'], files: posixPair('/usr/bin') });
    const tools = await t.locator.tools();
    assert.deepStrictEqual([tools.source, tools.ffmpeg, t.checked], ['setting', '/my/ffmpeg', ['/my/ffmpeg']]);
    assert.deepStrictEqual(t.events, ['unknown>searching', 'searching>found']);
    assert.match(t.logs[0], /^native ffmpeg: ffmpeg version 8\.1 \[setting\] \/my\/ffmpeg$/);
  },

  async 'a broken setting or download: missing, reported, no search, no login shell'() {
    let t = make({ remote: 'ssh-remote', setting: '/my/ffmpeg', runs: ['PATH', '/usr/bin/ffmpeg'], files: posixPair('/usr/bin'), remembered: { ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' } });
    assert.strictEqual(await t.locator.tools(), null);
    assert.deepStrictEqual(t.locator.state, { kind: 'missing', broken: { source: 'setting', ffmpeg: '/my/ffmpeg' } });
    assert.deepStrictEqual(t.checked, ['/my/ffmpeg']);
    assert.match(t.logs[0], /ffmpegPath setting \(\/my\/ffmpeg\) does not run; not looking elsewhere/);
    await tick(5);
    assert.deepStrictEqual([t.shells.length, t.store.writes.length], [0, 0], 'the remembered pair is kept');

    t = make({ remote: 'ssh-remote', managed: { ffmpeg: '/dl/ffmpeg', ffprobe: '/dl/ffprobe' }, runs: ['PATH'] });
    assert.strictEqual(await t.locator.tools(), null);
    assert.deepStrictEqual(t.locator.state.broken, { source: 'downloaded', ffmpeg: '/dl/ffmpeg' });
    assert.deepStrictEqual([t.checked, t.shells.length], [['/dl/ffmpeg'], 0]);
  },

  async 'then the download, then PATH'() {
    let t = make({ managed: { ffmpeg: '/dl/ffmpeg', ffprobe: '/dl/ffprobe' }, runs: ['/dl/ffmpeg', 'PATH'] });
    assert.strictEqual((await t.locator.tools()).source, 'downloaded');
    assert.deepStrictEqual(t.checked, ['/dl/ffmpeg']);
    t = make({ runs: ['PATH', '/usr/bin/ffmpeg'], files: posixPair('/usr/bin'), remembered: { ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' } });
    assert.strictEqual((await t.locator.tools()).source, 'PATH');
    assert.deepStrictEqual([t.checked, t.store.writes], [['PATH'], []]);
  },

  async 'the remembered pair before the usual folders; kept, replaced or cleared'() {
    const media = { ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' };
    let t = make({ files: { ...posixPair('/usr/bin'), ...posixPair('/opt/media/bin') }, runs: ['/usr/bin/ffmpeg', media.ffmpeg], remembered: media });
    let tools = await t.locator.tools();
    assert.deepStrictEqual([tools.source, tools.foundIn, t.checked, t.store.writes], ['found', '/opt/media/bin', ['PATH', media.ffmpeg], []]);
    assert.match(t.logs[0], /\[found: \/opt\/media\/bin\] \/opt\/media\/bin\/ffmpeg$/);

    t = make({ files: posixPair('/usr/bin'), runs: ['/usr/bin/ffmpeg'], remembered: media });
    tools = await t.locator.tools();
    assert.strictEqual(tools.foundIn, '/usr/bin', 'gone since: the usual folders');
    assert.deepStrictEqual(t.store.writes, [{ ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' }], 'and the new one kept');

    t = make({ files: { ...posixPair('/usr/bin'), ...posixPair('/opt/media/bin') }, runs: ['/usr/bin/ffmpeg'], remembered: media });
    assert.strictEqual((await t.locator.tools()).foundIn, '/usr/bin', 'broken since: the usual folders');

    t = make({ runs: [], remembered: media });
    assert.strictEqual(await t.locator.tools(), null);
    assert.deepStrictEqual(t.store.writes, [undefined], 'nothing found: the stale pair is cleared');

    t = make({ runs: [], remembered: 'junk' });
    await t.locator.tools();
    assert.deepStrictEqual(t.store.writes, [undefined], 'a malformed record is cleared too');
    t = make({ runs: [] });
    await t.locator.tools();
    assert.deepStrictEqual(t.store.writes, [], 'nothing to clear');
  },

  async 'usual folders: Linux and macOS order, the snap last with its own ffprobe name'() {
    const linux = await new UsualFolders('linux', { HOME: '/home/u', CONDA_PREFIX: '/home/u/miniconda3' }, disk()).places();
    assert.deepStrictEqual(linux.map((p) => p.dir), [
      '/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin', '/home/u/.linuxbrew/bin',
      '/home/u/.nix-profile/bin', '/run/current-system/sw/bin', '/nix/var/nix/profiles/default/bin', '/home/u/.local/bin', '/home/u/bin',
      '/home/u/miniconda3/bin', '/usr/lib/jellyfin-ffmpeg', '/snap/bin',
    ]);
    assert.ok(linux.every((p) => p.auto));
    assert.strictEqual(linux.at(-1).ffprobe, '/snap/bin/ffmpeg.ffprobe');
    const bare = await new UsualFolders('linux', { CONDA_PREFIX: 'relative/env' }, disk()).places();
    assert.ok(!bare.some((p) => p.dir.includes('undefined') || !p.dir.startsWith('/')), 'no HOME, a relative CONDA_PREFIX: skipped');

    for (const [platform, env, files, from] of [
      ['darwin', { HOME: '/Users/u' }, posixPair('/opt/homebrew/bin'), '/opt/homebrew/bin'],
      ['darwin', { HOME: '/Users/u' }, posixPair('/opt/local/bin'), '/opt/local/bin'],
      ['linux', { HOME: '/home/u' }, posixPair('/snap/bin', 'ffmpeg.ffprobe'), '/snap/bin'],
      ['linux', { HOME: '/home/u' }, posixPair('/usr/lib/jellyfin-ffmpeg'), '/usr/lib/jellyfin-ffmpeg'],
      ['linux', { HOME: '/home/u' }, posixPair('/home/u/.nix-profile/bin', 'ffprobe', { uid: ME }), '/home/u/.nix-profile/bin'],
      ['linux', { HOME: '/home/u', CONDA_PREFIX: '/opt/conda' }, posixPair('/opt/conda/bin'), '/opt/conda/bin'],
    ]) {
      const t = make({ platform, env, files, runs: [Object.keys(files)[0]] });
      assert.strictEqual((await t.locator.tools())?.foundIn, from, `${platform} ${from}`);
    }

    const t = make({ files: { ...posixPair('/snap/bin', 'ffmpeg.ffprobe'), ...posixPair('/usr/bin') }, runs: ['/snap/bin/ffmpeg', '/usr/bin/ffmpeg'] });
    assert.strictEqual((await t.locator.tools()).foundIn, '/usr/bin', 'the snap only when nothing else runs');
  },

  async 'a broken candidate or ffmpeg without ffprobe is skipped'() {
    const t = make({ files: { ...posixPair('/usr/local/bin'), '/usr/bin/ffmpeg': {}, ...posixPair('/home/u/.local/bin', 'ffprobe', { uid: ME }) }, runs: ['/home/u/.local/bin/ffmpeg'] });
    assert.strictEqual((await t.locator.tools()).foundIn, '/home/u/.local/bin');
    assert.deepStrictEqual(t.checked, ['PATH', '/usr/local/bin/ffmpeg', '/home/u/.local/bin/ffmpeg']);
  },

  async 'POSIX: a file or folder others could replace is not used by itself'() {
    const me = ME;
    for (const [st, unsafe] of [[{ mode: 0o100755, uid: 0 }, false], [{ mode: 0o100777, uid: 0 }, false], [{ mode: 0o40775, uid: me }, false],
      [{ mode: 0o40755, uid: 1001 }, false], [{ mode: 0o40775, uid: 1001 }, true], [{ mode: 0o100757, uid: 1001 }, true]]) {
      assert.strictEqual(othersCanReplace(st, me), unsafe, JSON.stringify(st));
    }
    let t = make({ files: posixPair('/home/u/bin', 'ffprobe', { uid: ME }), dirs: { '/home/u/bin': { mode: 0o40777, uid: 1001 } }, runs: ['/home/u/bin/ffmpeg'] });
    assert.strictEqual(await t.locator.tools(), null, 'a folder anyone can write, owned by someone else');
    assert.deepStrictEqual(t.checked, ['PATH'], 'never run');
    t = make({ files: posixPair('/usr/local/bin', 'ffprobe', { mode: 0o100777, uid: 1001 }), runs: ['/usr/local/bin/ffmpeg'] });
    assert.strictEqual(await t.locator.tools(), null, 'a binary anyone can write, owned by someone else');
    t = make({ files: posixPair('/home/u/bin', 'ffprobe', { mode: 0o100775, uid: ME }), dirs: { '/home/u/bin': { mode: 0o40775, uid: ME } }, runs: ['/home/u/bin/ffmpeg'] });
    assert.strictEqual((await t.locator.tools()).foundIn, '/home/u/bin', 'yours, group-writable: used');
    const media = { ffmpeg: '/srv/x/ffmpeg', ffprobe: '/srv/x/ffprobe' };
    t = make({ files: posixPair('/srv/x', 'ffprobe', { uid: 1001, mode: 0o100777 }), runs: [media.ffmpeg], remembered: media });
    assert.strictEqual(await t.locator.tools(), null, 'a remembered pair that others can replace since');
    assert.deepStrictEqual(t.store.writes, [undefined]);

    const shared = { mode: 0o40777, uid: 1001 };
    const linked = { '/home/u/bin/ffmpeg': '/srv/shared/ffmpeg', '/home/u/bin/ffprobe': '/srv/shared/ffprobe' };
    t = make({ files: posixPair('/srv/shared'), links: linked, dirs: { '/srv/shared': shared }, runs: ['/home/u/bin/ffmpeg'] });
    assert.strictEqual(await t.locator.tools(), null, 'a link of yours into a folder anyone can write');
    assert.deepStrictEqual(t.checked, ['PATH'], 'never run');
    const deeper = { '/home/u/bin/ffmpeg': '/srv/shared/bin/ffmpeg', '/home/u/bin/ffprobe': '/srv/shared/bin/ffprobe' };
    t = make({ files: posixPair('/srv/shared/bin'), links: deeper, dirs: { '/srv/shared': shared }, runs: ['/home/u/bin/ffmpeg'] });
    assert.strictEqual(await t.locator.tools(), null, 'a folder above the real file that anyone can write: its bin/ can be swapped');
    t = make({ files: posixPair('/usr/lib/ffmpeg'), links: { '/home/u/bin/ffmpeg': '/usr/lib/ffmpeg/ffmpeg', '/home/u/bin/ffprobe': '/usr/lib/ffmpeg/ffprobe' },
      dirs: { '/home/u/bin': shared }, runs: ['/home/u/bin/ffmpeg'] });
    assert.strictEqual(await t.locator.tools(), null, 'the link\'s own folder still counts');
    t = make({ files: posixPair('/usr/lib/ffmpeg'), links: { '/home/u/bin/ffmpeg': '/usr/lib/ffmpeg/ffmpeg', '/home/u/bin/ffprobe': '/usr/lib/ffmpeg/ffprobe' },
      dirs: { '/home/u/bin': { mode: 0o40755, uid: ME } }, runs: ['/home/u/bin/ffmpeg'] });
    assert.strictEqual((await t.locator.tools()).foundIn, '/home/u/bin', 'a link of yours to a root-owned build: used');
  },

  async 'Windows: winget, Scoop and Program Files are used; Chocolatey and C:\\ffmpeg are only offered'() {
    const listing = { [PKGS]: [GYAN, 'Other.Tool_x'], [`${PKGS}\\${GYAN}`]: ['ffmpeg-8.0-full_build'] };
    const places = await new UsualFolders('win32', WIN_ENV, disk({}, { listing })).places();
    assert.deepStrictEqual(places.filter((p) => p.auto).map((p) => p.dir), [
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links',
      `${PKGS}\\${GYAN}\\ffmpeg-8.0-full_build\\bin`, `${PKGS}\\${GYAN}\\bin`,
      'C:\\Users\\u\\scoop\\shims', 'C:\\Users\\u\\scoop\\apps\\ffmpeg\\current\\bin', 'C:\\Program Files\\ffmpeg\\bin',
    ]);
    assert.deepStrictEqual(places.filter((p) => !p.auto).map((p) => p.dir), ['C:\\ProgramData\\chocolatey\\bin', 'C:\\ffmpeg\\bin']);
    assert.strictEqual(places[0].ffprobe, 'C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Links\\ffprobe.exe');

    const offerOnly = { ...winPair('C:\\ffmpeg\\bin'), ...winPair('C:\\ProgramData\\chocolatey\\bin') };
    let t = make({ platform: 'win32', env: WIN_ENV, listing, files: offerOnly, runs: ['C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe'] });
    assert.strictEqual(await t.locator.tools(), null, 'never used by themselves');
    assert.deepStrictEqual(t.checked, ['PATH']);
    const offered = await t.locator.offered();
    assert.deepStrictEqual([offered.dir, offered.ffmpeg, offered.ffprobe],
      ['C:\\ProgramData\\chocolatey\\bin', 'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe', 'C:\\ProgramData\\chocolatey\\bin\\ffprobe.exe']);
    assert.deepStrictEqual(t.checked, ['PATH'], 'offered by file only: nothing there runs');

    const build = `${PKGS}\\${GYAN}\\ffmpeg-8.0-full_build\\bin`;
    t = make({ platform: 'win32', env: WIN_ENV, listing, files: { ...winPair(build), ...offerOnly }, runs: [`${build}\\ffmpeg.exe`] });
    assert.strictEqual((await t.locator.tools()).foundIn, build);
    t = make({ platform: 'win32', env: WIN_ENV, files: winPair('C:\\Users\\u\\scoop\\shims'), runs: ['C:\\Users\\u\\scoop\\shims\\ffmpeg.exe'] });
    assert.match(describeTools(await t.locator.tools()), /\[found: C:\\Users\\u\\scoop\\shims\]$/);
    assert.strictEqual(await make({ platform: 'win32', env: WIN_ENV, files: winPair('C:\\ffmpeg\\bin') }).locator.offered() !== null, true);
    assert.strictEqual(await make({ files: posixPair('/usr/bin') }).locator.offered(), null, 'Linux: nothing is offer-only');
  },

  async 'the environment is read at each search'() {
    const env = { ...WIN_ENV, LOCALAPPDATA: 'C:\\nowhere' };
    const links = 'C:\\tmp\\Microsoft\\WinGet\\Links';
    const t = make({ platform: 'win32', env, files: winPair(links), runs: [`${links}\\ffmpeg.exe`] });
    assert.strictEqual(await t.locator.tools(), null);
    env.LOCALAPPDATA = 'C:\\tmp';
    assert.strictEqual(await t.locator.tools(), null, 'kept until refresh');
    t.locator.refresh();
    assert.strictEqual((await t.locator.tools()).foundIn, links);
  },

  async 'the login shell: WSL and remote windows only, in the background, never in the way'() {
    const local = make({ runs: [], shell: async () => ({ ffmpeg: '/x/ffmpeg', ffprobe: '/x/ffprobe' }) });
    assert.strictEqual(await local.locator.tools(), null);
    await tick(5);
    assert.strictEqual(local.shells.length, 0, 'a local window has the shell environment already');

    let release;
    const t = make({ remote: 'wsl', runs: ['/opt/media/bin/ffmpeg'], files: posixPair('/opt/media/bin', 'ffprobe', { uid: ME }), env: { HOME: '/home/u' },
      shell: () => new Promise((resolve) => { release = () => resolve({ ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' }); }) });
    const first = await Promise.race([t.locator.tools(), tick(500).then(() => 'blocked')]);
    assert.strictEqual(first, null, 'tools() answers before the shell does');
    assert.strictEqual(t.locator.state.kind, 'missing');
    assert.strictEqual(t.shells.length, 1);
    release();
    await tick(5);
    assert.deepStrictEqual(t.events, ['unknown>searching', 'searching>missing', 'missing>found']);
    const found = await t.locator.tools();
    assert.deepStrictEqual([found.source, found.foundIn], ['found', '/opt/media/bin']);
    assert.deepStrictEqual(t.store.writes, [{ ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' }], 'stored for this host');
    assert.match(t.logs.at(-1), /\[found: \/opt\/media\/bin\] .*login shell/);
    assert.strictEqual((await t.locator.tools()), found, 'kept');

    for (const shell of [async () => null, async () => { throw new Error('no shell'); }, async () => ({ ffmpeg: '/bad/ffmpeg', ffprobe: '/bad/ffprobe' })]) {
      const miss = make({ remote: 'ssh-remote', runs: [], files: posixPair('/bad'), shell });
      assert.strictEqual(await miss.locator.tools(), null);
      await tick(5);
      assert.deepStrictEqual([miss.locator.state.kind, miss.events.at(-1), miss.store.writes], ['missing', 'searching>missing', []]);
    }
    const quiet = make({ remote: 'wsl', runs: [] });
    await quiet.locator.settled();
    assert.strictEqual(quiet.logs.at(-1), 'native ffmpeg: login shell: nothing there', 'a miss says why');
    const unsafe = make({ remote: 'ssh-remote', runs: ['/srv/x/ffmpeg'], files: posixPair('/srv/x', 'ffprobe', { uid: 1001, mode: 0o100777 }),
      shell: async () => ({ ffmpeg: '/srv/x/ffmpeg', ffprobe: '/srv/x/ffprobe' }) });
    await unsafe.locator.tools();
    await tick(5);
    assert.deepStrictEqual([unsafe.locator.state.kind, unsafe.checked], ['missing', ['PATH']], 'a shell hit others could replace is not run');
  },

  async 'settled(): the answer once the login shell has looked too'() {
    let release;
    const pair = { ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' };
    const t = make({ remote: 'wsl', runs: [pair.ffmpeg], files: posixPair('/opt/media/bin', 'ffprobe', { uid: ME }),
      shell: () => new Promise((resolve) => { release = () => resolve(pair); }) });
    let settled = null;
    const waiting = t.locator.settled().then((v) => { settled = v; });
    assert.strictEqual(await t.locator.tools(), null);
    await tick(5);
    assert.strictEqual(settled, null, 'still waiting for the shell');
    release();
    await waiting;
    assert.deepStrictEqual([settled.foundIn, settled], ['/opt/media/bin', await t.locator.tools()]);

    const local = make({ runs: [] });
    assert.strictEqual(await local.locator.settled(), null, 'no background lookup: the plain answer');
    for (const end of [(l) => l.refresh(), (l) => l.dispose()]) {
      let lookups = 0;
      const hang = make({ remote: 'ssh-remote', runs: [], shell: () => (lookups++ ? Promise.resolve(null) : new Promise(() => {})) });
      const pending = hang.locator.settled();
      await tick(5);
      end(hang.locator);
      assert.strictEqual(await Promise.race([pending, tick(500).then(() => 'blocked')]), null, 'a stopped lookup does not hold it');
    }
  },

  async 'refresh: back to unknown, a new search, and a late shell hit is dropped'() {
    let signal;
    let release;
    const t = make({ remote: 'ssh-remote', runs: ['/x/ffmpeg'], files: posixPair('/x', 'ffprobe', { uid: ME }),
      shell: (s) => { signal = s; return new Promise((resolve) => { release = () => resolve({ ffmpeg: '/x/ffmpeg', ffprobe: '/x/ffprobe' }); }); } });
    await t.locator.tools();
    t.locator.refresh();
    assert.strictEqual(signal.aborted, true, 'the running lookup is stopped');
    assert.deepStrictEqual(t.locator.state, { kind: 'unknown' });
    assert.strictEqual(t.events.at(-1), 'missing>unknown');
    release();
    await tick(5);
    assert.deepStrictEqual([t.locator.state.kind, t.store.writes], ['unknown', []], 'the old lookup changes nothing');
    const before = t.checked.length;
    await t.locator.tools();
    assert.ok(t.checked.length > before, 'searched again');
    t.locator.refresh();
    t.locator.refresh();
    assert.strictEqual(t.events.filter((e) => e === 'missing>unknown').length, 2, 'refresh while unknown adds no event');
  },

  async 'a search started before refresh does not overwrite the new state'() {
    let gate;
    const t = make({ runs: ['PATH'], hold: () => new Promise((r) => { gate = r; }) });
    const old = t.locator.tools();
    await tick();
    t.locator.refresh();
    gate();
    assert.strictEqual((await old).source, 'PATH', 'its caller still gets its answer');
    assert.deepStrictEqual(t.locator.state, { kind: 'unknown' });

    const media = { ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' };
    for (const files of [{}, posixPair('/usr/bin')]) {
      const s = make({ files, runs: ['/usr/bin/ffmpeg'], remembered: media, hold: () => new Promise((r) => { gate = r; }) });
      const stale = s.locator.tools();
      await tick();
      s.locator.refresh();
      gate();
      for (let i = 0; i < 5; i++) { await tick(); gate(); }
      await stale;
      assert.deepStrictEqual(s.store.writes, [], `a stale search neither clears nor replaces the remembered pair (${Object.keys(files).length} files)`);
    }
  },

  async 'dispose: no more answers, events or lookups'() {
    let signal;
    const t = make({ remote: 'wsl', runs: [], shell: (s) => { signal = s; return new Promise(() => {}); } });
    await t.locator.tools();
    t.locator.dispose();
    assert.strictEqual(signal.aborted, true);
    const n = t.events.length;
    assert.strictEqual(await t.locator.tools(), null);
    t.locator.refresh();
    assert.strictEqual(t.events.length, n);
  },

  async 'a listener that throws is logged; others still run'() {
    const t = make({ runs: ['PATH'] });
    t.locator.onDidChange(() => { throw new Error('boom'); });
    const seen = [];
    const sub = t.locator.onDidChange((c) => seen.push(c.current.kind));
    await t.locator.tools();
    assert.deepStrictEqual(seen, ['searching', 'found']);
    assert.ok(t.logs.some((l) => /listener failed: boom/.test(l)));
    sub.dispose();
    t.locator.refresh();
    assert.deepStrictEqual(seen, ['searching', 'found'], 'disposed subscription');
  },

  async 'VPE_FFMPEG_SEARCH=off: PATH only, nothing remembered, offered or asked'() {
    const t = make({ remote: 'ssh-remote', env: { HOME: '/home/u', VPE_FFMPEG_SEARCH: 'off' }, files: posixPair('/usr/bin'), runs: ['/usr/bin/ffmpeg'],
      remembered: { ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' }, shell: async () => ({ ffmpeg: '/usr/bin/ffmpeg', ffprobe: '/usr/bin/ffprobe' }) });
    assert.strictEqual(await t.locator.tools(), null);
    await tick(5);
    assert.deepStrictEqual([t.checked, t.shells.length, t.store.writes], [['PATH'], 0, []]);
    assert.strictEqual(await make({ platform: 'win32', env: { ...WIN_ENV, VPE_FFMPEG_SEARCH: 'off' }, files: winPair('C:\\ffmpeg\\bin') }).locator.offered(), null);
  },

  async 'the login shell lookup: per shell, rc noise and aliases ignored, a reason for every miss'() {
    const calls = [];
    const runner = (stdout, kind = 'exited', code = 0) => ({ run: async (r) => { calls.push(r); return { kind, code, signal: null, error: new Error('ENOENT'), stdout, stderr: '' }; } });
    const find = (stdout, shell = '/bin/bash', kind, code) => new LoginShellLookup(runner(stdout, kind, code), { SHELL: shell }, 'linux').find();
    const pair = { ffmpeg: '/opt/media/bin/ffmpeg', ffprobe: '/opt/media/bin/ffprobe' };
    const banner = 'Welcome!\n/not/this/ffmpeg\n__vpe_ffmpeg__\n/opt/media/bin/ffmpeg\n/opt/media/bin/ffprobe\n';
    assert.deepStrictEqual(await find(banner), { kind: 'found', pair }, 'what an rc file prints first is ignored');
    assert.deepStrictEqual([calls[0].command, calls[0].args[0], calls[0].timeoutMs], ['/bin/bash', '-ilc', 10000]);
    assert.match(calls[0].args[1], /unalias ffmpeg ffprobe.*unset -f ffmpeg ffprobe.*__vpe_ffmpeg__.*command -v ffmpeg; command -v ffprobe$/,
      'an alias or function of that name does not hide the file');
    for (const [shell, args] of [['/usr/bin/zsh', ['-ilc']], ['/bin/dash', ['-lc']], ['/bin/ksh', ['-lc']], ['/usr/bin/fish', ['-l', '-c']], ['/bin/tcsh', ['-c']], ['/bin/csh', ['-c']]]) {
      assert.strictEqual((await find(banner, shell)).kind, 'found', shell);
      const call = calls.at(-1);
      assert.deepStrictEqual(call.args.slice(0, -1), args, shell);
      assert.match(call.args.at(-1), /csh$/.test(shell) ? /which ffmpeg; which ffprobe$/ : /command -v ffmpeg; command -v ffprobe$/, shell);
    }
    const n = calls.length;
    for (const [shell, reason] of [['/usr/bin/nu', /^unsupported shell nu/], ['/usr/bin/xonsh', /^unsupported shell xonsh/], ['', /^SHELL is not set/], ['bash', /^SHELL is not set/]]) {
      assert.match((await find(banner, shell)).reason, reason, shell);
    }
    assert.strictEqual(calls.length, n, 'nothing started for them');
    assert.strictEqual((await new LoginShellLookup(runner(banner), { SHELL: '/bin/bash' }, 'win32').find()).kind, 'none');
    for (const [stdout, kind, code, reason] of [
      [banner, 'timedOut', 0, /^\/bin\/bash: no answer within 10 s/],
      ['', 'exited', 1, /^\/bin\/bash: ended \(code 1\) before the lookup ran/],
      [banner, 'spawnFailed', 0, /^\/bin\/bash: did not start/],
      ['__vpe_ffmpeg__\n/opt/x/ffmpeg\n', 'exited', 1, /^\/bin\/bash: no ffprobe on its PATH$/],
      ['__vpe_ffmpeg__\nffmpeg: aliased to /x/ffmpeg\n', 'exited', 1, /^\/bin\/bash: no ffmpeg or ffprobe on its PATH \(it printed "ffmpeg: aliased to \/x\/ffmpeg"\)$/],
    ]) {
      assert.match((await find(stdout, '/bin/bash', kind, code)).reason, reason, JSON.stringify([stdout, kind]));
    }
    assert.deepStrictEqual(await find(banner, '/bin/bash', 'aborted'), { kind: 'none', reason: 'stopped' });
  },

  async 'the login shell through ProcessRunner: no input, and a shell ignoring SIGTERM still ends'() {
    if (process.platform === 'win32') return;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-shell-'));
    try {
      const sh = path.join(tmp, 'sh');
      fs.writeFileSync(sh, `#!/bin/sh\ntrap '' TERM\nread line\necho "[$line]" > ${tmp}/read\nsleep 30 &\necho $! > ${tmp}/pid\nwait\n`, { mode: 0o755 });
      const t0 = Date.now();
      const hit = await new LoginShellLookup(new ProcessRunner(), { SHELL: sh }, process.platform, 300).find();
      assert.deepStrictEqual(hit, { kind: 'none', reason: `${sh}: no answer within 0.3 s` });
      assert.ok(Date.now() - t0 < 5000, `ended after ${Date.now() - t0} ms`);
      assert.strictEqual(fs.readFileSync(path.join(tmp, 'read'), 'utf8'), '[]\n', 'stdin is empty, not an open pipe');
      const pid = Number(fs.readFileSync(path.join(tmp, 'pid'), 'utf8'));
      await tick(200);
      assert.throws(() => process.kill(pid, 0), 'what the shell started is killed too');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  },

  async 'the real disk: FileTrust on a folder of yours'() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vpe-trust-'));
    try {
      const f = path.join(tmp, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
      fs.writeFileSync(f, '', { mode: 0o775 });
      const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
      const trust = new FileTrust(nodeLocatorFs, process.platform, uid);
      assert.strictEqual(await trust.adoptable(f), true);
      assert.strictEqual(await trust.adoptable(path.join(tmp, 'missing')), false);
      assert.strictEqual(await trust.adoptable(tmp), false, 'a folder is no binary');
      assert.deepStrictEqual(await nodeLocatorFs.listDirs(path.join(tmp, 'none')), []);
      if (process.platform !== 'win32') {
        fs.symlinkSync(f, path.join(tmp, 'link'));
        fs.symlinkSync(path.join(tmp, 'gone'), path.join(tmp, 'dangling'));
        assert.strictEqual(await nodeLocatorFs.realpath(path.join(tmp, 'link')), fs.realpathSync(f));
        assert.strictEqual(await trust.adoptable(path.join(tmp, 'link')), true, 'a link to a file of yours');
        assert.strictEqual(await trust.adoptable(path.join(tmp, 'dangling')), false);
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  },
};

(async () => {
  const failed = [];
  for (const [name, fn] of Object.entries(cases)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed.push(name);
      console.log(`FAIL ${name}: ${e.stack}`);
    }
  }
  if (failed.length) {
    console.error(`ffmpeg locator: ${failed.length} of ${Object.keys(cases).length} failed`);
    process.exit(1);
  }
  finish(`ffmpeg locator: ${Object.keys(cases).length} checks passed`);
})();
