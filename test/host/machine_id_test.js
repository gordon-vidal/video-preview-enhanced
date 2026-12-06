'use strict';
// node test/run.js unit --grep machine_id: which machine a window runs on (src/machine-id.js, src/host-context.js) and
// what each machine remembers in the globalState all windows share: the "no ffmpeg" prompt's answer, the found
// ffmpeg and the GPU record. Each WSL distro and each remote machine is its own; this computer's records keep their
// keys; records earlier versions stored under the hostname are taken over once, copied, never changed.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { machineId } = require('../../src/machine-id');
const { HostContext, MachineStore, FOUND_KEY } = require('../../src/host-context');
const { NoticeCoordinator } = require('../../src/notices/coordinator');
const { FfmpegPrompt, LOCAL_KEY, HINT_KEY, HOSTS_KEY, NEVER, SET_UP } = require('../../src/notices/ffmpeg-prompt');
const { FfmpegLocator } = require('../../src/ffmpeg-locator');

const tick = () => new Promise((resolve) => setImmediate(resolve));
const ID_A = '0123456789abcdef0123456789abcdef';
const ID_B = 'fedcba9876543210fedcba9876543210';
const GPUS = { os: 'linux', gpus: [{ vendor: 'nvidia', name: 'RTX' }], at: 1 };
const pairIn = (dir) => ({ ffmpeg: `${dir}/ffmpeg`, ffprobe: `${dir}/ffprobe` });
const OLD_PAIR = pairIn('/opt/old/bin');

/** A machine: what its machine-id files hold, its WSL distro, the ffmpeg its login shell finds, the files it has. */
const machine = ({ remote, hostname = 'devbox', platform = 'linux', id, dbusId, distro, shell, files = [] }) =>
  ({ remote, hostname, platform, id, dbusId, distro, shell, files: [...files, ...(shell ? [shell.ffmpeg, shell.ffprobe] : [])] });
const withFiles = (m, pair) => ({ ...m, files: [...m.files, pair.ffmpeg, pair.ffprobe] });

/** The key formats before this change, written out so they never follow the code. */
const legacy = {
  host: (m) => `${m.remote || 'local'}:${m.hostname}`,
  found: (m) => (m.remote ? `${FOUND_KEY}@${legacy.host(m)}` : FOUND_KEY),
  gpu: (m) => `videoPreviewEnhanced.gpus@${JSON.stringify([m.remote || 'local', m.platform, m.hostname])}`,
};
const declined = { at: 1, answer: 'never', never: true };

/** One window on machine `m` over the shared globalState `store`, wired as the extension wires it. */
function windowOn(m, store) {
  const read = { '/etc/machine-id': m.id, '/var/lib/dbus/machine-id': m.dbusId };
  const id = machineId({ platform: m.platform, env: m.distro ? { WSL_DISTRO_NAME: m.distro } : {}, readFile: (p) => read[p] });
  const host = new HostContext({ remoteName: m.remote, platform: m.platform, arch: 'x64', hostname: m.hostname, machineId: id });
  const state = { get: (k) => store.get(k), update: async (k, v) => { if (v === undefined) store.delete(k); else store.set(k, v); } };
  const records = new MachineStore(state, () => host);
  const files = new Set(m.files);
  const logs = [];
  const lookup = new FfmpegLocator({
    host: () => host, env: { HOME: '/home/u' }, uid: 1000,
    fs: {
      stat: async (p) => (files.has(p) ? { isFile: true, mode: 0o755, uid: 0 }
        : [...files].some((f) => f.startsWith(`${p.replace(/\/$/, '')}/`)) ? { isFile: false, mode: 0o755, uid: 0 } : null),
      realpath: async (p) => p, listDirs: async () => [],
    },
    check: async (ffmpeg, ffprobe) => (files.has(ffmpeg) && files.has(ffprobe)
      ? { ffmpeg, ffprobe, version: 'ffmpeg version 8.1' } : null),
    setting: () => '', managed: () => null,
    memory: { get: () => records.get('found'), set: (pair) => records.set('found', pair) },
    loginShell: { find: async () => (m.shell ? { kind: 'found', pair: m.shell } : { kind: 'none', reason: 'test' }) },
    log: (line) => logs.push(line),
  });
  const shown = [];
  const prompt = new FfmpegPrompt({
    store: state, lookup, host: () => host,
    settings: () => ({ trusted: true, decoder: 'auto', transcode: 'auto' }),
    downloadMB: () => 77, setUp: async () => {}, log: (line) => logs.push(line), now: () => 5000,
  });
  const notices = new NoticeCoordinator({
    focused: true, onDidChangeFocus: () => ({ dispose() {} }),
    show: ({ actions }) => new Promise((resolve) => shown.push((label) => resolve(actions.find((a) => a.label === label)?.id))),
  }, (line) => logs.push(line));
  /** Opens a video and gives `answer` if asked: 'skipped' (declined here), 'found', or the answer. */
  const open = async (answer) => {
    lookup.refresh();
    const asking = notices.request(prompt.request('a.mp4')).then((o) => (o.state === 'answered' ? o.result
      : o.state === 'expired' && o.why === 'ffmpeg found' ? 'found' : 'skipped'));
    for (let i = 0; i < 50 && !shown.length; i++) await tick();
    if (shown.length) shown.shift()(answer);
    return asking;
  };
  const dispose = () => { notices.dispose(); lookup.dispose(); };
  return { host, records, lookup, open, logs, dispose };
}

async function inWindow(m, store, fn) {
  const w = windowOn(m, store);
  try { return await fn(w); } finally { w.dispose(); }
}
const snapshot = (store) => JSON.parse(JSON.stringify([...store]));

const local = machine({ hostname: 'workstation', platform: 'win32' });
const ubuntu = machine({ remote: 'wsl', id: ID_A, distro: 'Ubuntu' });
const debian = machine({ remote: 'wsl', id: ID_B, distro: 'Debian' });
const sshA = machine({ remote: 'ssh-remote', hostname: 'build', id: ID_A, shell: pairIn('/opt/a/bin') });
const sshB = machine({ remote: 'ssh-remote', hostname: 'build', id: ID_B, shell: pairIn('/opt/b/bin') });

const scenarios = {
  async '1. fresh install: this computer, a WSL distro and an SSH host are asked separately; each Don\'t Show Again silences only its own'() {
    const store = new Map();
    const all = [local, ubuntu, machine({ ...sshA, shell: undefined })];
    for (const m of all) await inWindow(m, store, async (w) => assert.strictEqual(await w.open(undefined), 'closed', 'asked'));
    for (const [i, m] of all.entries()) {
      await inWindow(m, store, async (w) => assert.strictEqual(await w.open(NEVER), 'never'));
      for (const [j, other] of all.entries()) {
        await inWindow(other, store, async (w) => {
          assert.strictEqual(await w.open(undefined), j <= i ? 'skipped' : 'closed', `window ${j} after a decline in ${i}`);
        });
      }
    }
  },

  async '2. upgrade, this computer: its decline, found ffmpeg and GPU record keep their exact keys; nothing asked again'() {
    for (const decline of [[LOCAL_KEY, { at: 1, choice: 'builtin' }], [HINT_KEY, { never: true }]]) {
      const store = new Map([decline, [FOUND_KEY, OLD_PAIR], [legacy.gpu(local), GPUS]]);
      await inWindow(withFiles(local, OLD_PAIR), store, async (w) => {
        assert.strictEqual(await w.open(undefined), 'skipped', `${decline[0]}: not asked`);
        assert.deepStrictEqual(w.records.get('gpus'), GPUS, 'no new GPU detection');
        assert.deepStrictEqual((await w.lookup.settled()).ffmpeg, OLD_PAIR.ffmpeg);
      });
      assert.deepStrictEqual([...store.keys()].sort(), [decline[0], FOUND_KEY, legacy.gpu(local)].sort(), 'no key added');
    }
    for (const platform of ['win32', 'linux', 'darwin']) {
      const id = machineId({ platform, env: {}, readFile: () => ID_A });
      const h = new HostContext({ remoteName: undefined, platform, arch: 'x64', hostname: 'pc', machineId: id });
      assert.deepStrictEqual([h.hostKey, h.managedKey.key, h.foundKey.key, h.gpuKey.key],
        ['local:pc', 'videoPreviewEnhanced.managedFfmpeg', FOUND_KEY, `videoPreviewEnhanced.gpus@["local","${platform}","pc"]`],
        `${platform}: byte-identical even when the computer has a machine-id`);
    }
  },

  async '3. upgrade, WSL: the old hostname records (decline, found ffmpeg, GPUs) are read once and copied; old keys untouched'() {
    const m = withFiles(ubuntu, OLD_PAIR);
    const store = new Map([[HOSTS_KEY, { [legacy.host(m)]: declined }], [legacy.found(m), OLD_PAIR], [legacy.gpu(m), GPUS]]);
    const before = snapshot(store);
    await inWindow(m, store, async (w) => {
      assert.strictEqual(await w.open(undefined), 'skipped', 'the old decline holds: not asked');
      assert.deepStrictEqual(w.records.get('gpus'), GPUS, 'the old GPU record: no new detection');
      const found = await w.lookup.settled();
      assert.deepStrictEqual([found.ffmpeg, found.source], [OLD_PAIR.ffmpeg, 'found'], 'the old found ffmpeg, no new search');
      assert.notStrictEqual(w.host.gpuKey.key, legacy.gpu(m));
      assert.deepStrictEqual([store.get(w.host.gpuKey.key), store.get(w.host.foundKey.key)], [GPUS, OLD_PAIR], 'copied');
    });
    for (const [k, v] of before) assert.deepStrictEqual(store.get(k), v, `old key ${k} untouched`);
  },

  async '4. upgrade, two WSL distros (one image, one machine-id) that shared one old record: each inherits it once, then is its own'() {
    const one = machine({ ...ubuntu, id: ID_A });
    const two = machine({ ...debian, id: ID_A });
    const store = new Map([[HOSTS_KEY, { [legacy.host(one)]: declined }], [legacy.gpu(one), GPUS]]);
    for (const m of [one, two]) {
      await inWindow(m, store, async (w) => {
        assert.strictEqual(await w.open(undefined), 'skipped', `${m.distro}: the shared old decline holds`);
        assert.deepStrictEqual(w.records.get('gpus'), GPUS, `${m.distro}: the shared GPU record`);
      });
    }
    await inWindow(one, store, (w) => w.records.set('gpus', { ...GPUS, at: 2 }));
    await inWindow(two, store, (w) => assert.deepStrictEqual(w.records.get('gpus'), GPUS, 'Debian keeps its own copy'));

    const asked = new Map([[HOSTS_KEY, { [legacy.host(one)]: { at: 1, answer: 'setup', never: false } }]]);
    await inWindow(one, asked, async (w) => assert.strictEqual(await w.open(NEVER), 'never'));
    await inWindow(two, asked, async (w) => assert.strictEqual(await w.open(undefined), 'closed', 'Ubuntu\'s decline is not Debian\'s'));
    await inWindow(one, asked, async (w) => assert.strictEqual(await w.open(undefined), 'skipped'));
  },

  async '5. two SSH hosts with the same hostname and different machine-ids: separate answers, separate saved ffmpeg'() {
    const store = new Map();
    const found = {};
    for (const m of [sshA, sshB]) {
      await inWindow(m, store, async (w) => {
        found[m.id] = (await w.lookup.settled()).ffmpeg;
        assert.deepStrictEqual(w.records.get('found'), m.shell, 'its own pair remembered');
      });
    }
    assert.deepStrictEqual(found, { [ID_A]: sshA.shell.ffmpeg, [ID_B]: sshB.shell.ffmpeg });
    const a = machine({ ...sshA, shell: undefined });
    const b = machine({ ...sshB, shell: undefined });
    const answers = new Map();
    await inWindow(a, answers, async (w) => assert.strictEqual(await w.open(NEVER), 'never'));
    await inWindow(b, answers, async (w) => assert.strictEqual(await w.open(undefined), 'closed', 'the other host is asked'));
  },

  async '6. an older version after a newer one: old keys hold what the old version last wrote; newer writes never touch them'() {
    const m = machine({ ...ubuntu, shell: pairIn('/opt/new/bin') });
    const oldPrompt = { [legacy.host(m)]: { at: 1, answer: 'setup', never: false } };
    const store = new Map([[HOSTS_KEY, oldPrompt], [legacy.found(m), OLD_PAIR], [legacy.gpu(m), GPUS]]);
    const before = snapshot(store);
    await inWindow(m, store, async (w) => {
      await w.lookup.settled();
      await w.records.set('gpus', { ...GPUS, at: 9 });
      assert.strictEqual(await w.open(NEVER), 'found', 'ffmpeg found');
    });
    await inWindow(ubuntu, store, async (w) => {
      assert.strictEqual(await w.open(NEVER), 'never');
      assert.notDeepStrictEqual(w.records.get('found'), OLD_PAIR, 'the newer version moved on');
    });
    const oldVersion = { found: store.get(legacy.found(m)), gpu: store.get(legacy.gpu(m)), prompt: store.get(HOSTS_KEY)[legacy.host(m)] };
    assert.deepStrictEqual(oldVersion, { found: before[1][1], gpu: before[2][1], prompt: oldPrompt[legacy.host(m)] },
      'what the old version reads is what it last wrote');
  },

  async '7. downgrade, then upgrade again: the newer version keeps its own record, never copied over from the old key'() {
    const m = withFiles(ubuntu, OLD_PAIR);
    const store = new Map([[legacy.gpu(m), GPUS], [legacy.found(m), OLD_PAIR]]);
    await inWindow(m, store, async (w) => {
      w.records.get('gpus');
      await w.records.set('gpus', { ...GPUS, at: 2 });
      await w.records.set('found', undefined);
    });
    store.set(legacy.gpu(m), { ...GPUS, at: 3 });
    store.set(legacy.found(m), pairIn('/opt/older/bin'));
    await inWindow(m, store, async (w) => {
      assert.deepStrictEqual(w.records.get('gpus'), { ...GPUS, at: 2 }, 'its own GPU record');
      assert.ok(!w.records.get('found'), 'a forgotten pair stays forgotten');
    });
    const hosts = new Map([[HOSTS_KEY, { [legacy.host(m)]: { at: 1, answer: 'setup', never: false } }]]);
    await inWindow(m, hosts, async (w) => assert.strictEqual(await w.open(NEVER), 'never'));
    hosts.set(HOSTS_KEY, { ...hosts.get(HOSTS_KEY), [legacy.host(m)]: { at: 7, answer: 'setup', never: false } });
    await inWindow(m, hosts, async (w) => assert.strictEqual(await w.open(undefined), 'skipped', 'its own decline stands'));
  },

  async '8. containers: no machine-id (or an empty / uninitialized one) uses the hostname; a machine-id baked into an image never merges two'() {
    for (const [what, files] of [['none', {}], ['empty', { id: '' }], ['uninitialized', { id: 'uninitialized\n' }]]) {
      const box = machine({ remote: 'dev-container', hostname: 'c0ffee', ...files });
      const store = new Map([[HOSTS_KEY, { [legacy.host(box)]: declined }], [legacy.gpu(box), GPUS]]);
      await inWindow(box, store, async (w) => {
        assert.strictEqual(w.host.hostKey, 'dev-container:c0ffee', `${what}: the hostname key`);
        assert.strictEqual(await w.open(undefined), 'skipped', `${what}: its decline`);
        assert.deepStrictEqual(w.records.get('gpus'), GPUS);
      });
      assert.strictEqual(store.size, 2, `${what}: nothing copied`);
    }
    const dbus = machine({ remote: 'dev-container', hostname: 'c0ffee', dbusId: `${ID_B}\n` });
    assert.notStrictEqual(windowOn(dbus, new Map()).host.hostKey, 'dev-container:c0ffee', '/var/lib/dbus/machine-id read');
    const store = new Map();
    const one = machine({ remote: 'dev-container', hostname: 'c0ffee', id: ID_A });
    const two = machine({ remote: 'dev-container', hostname: 'decade', id: ID_A });
    await inWindow(one, store, async (w) => assert.strictEqual(await w.open(NEVER), 'never'));
    await inWindow(two, store, async (w) => assert.strictEqual(await w.open(undefined), 'closed', 'the same image, another container'));
  },

  async '9. a saved ffmpeg that is gone from that machine: the lookup goes on, ends missing, and the prompt asks again'() {
    for (const saved of ['new', 'old']) {
      const m = ubuntu;
      const store = new Map();
      const probe = windowOn(m, store);
      probe.dispose();
      store.set(saved === 'new' ? probe.host.foundKey.key : legacy.found(m), OLD_PAIR);
      await inWindow(m, store, async (w) => {
        assert.strictEqual(await w.open(undefined), 'closed', `${saved} key: asked`);
        assert.strictEqual(w.lookup.state.kind, 'missing');
        assert.ok(!w.records.get('found'), `${saved} key: forgotten here`);
      });
      if (saved === 'old') assert.deepStrictEqual(store.get(legacy.found(m)), OLD_PAIR, 'the old key untouched');
    }
  },

  async '10. the bounded prompt map: taking over old records adds no entries and evicts no decline'() {
    const full = Object.fromEntries(Array.from({ length: 19 }, (_, i) => [`ssh-remote:h${i}`, { at: 10 + i, answer: 'never', never: true }]));
    const store = new Map([[HOSTS_KEY, { ...full, 'wsl:devbox': { ...declined, at: 100 } }]]);
    const before = snapshot(store);
    for (const m of [ubuntu, debian]) await inWindow(m, store, async (w) => assert.strictEqual(await w.open(undefined), 'skipped'));
    assert.deepStrictEqual(snapshot(store), before, 'nothing written: no duplicates');
    await inWindow(machine({ remote: 'ssh-remote', hostname: 'new' }), store, async (w) => assert.strictEqual(await w.open(NEVER), 'never'));
    const kept = store.get(HOSTS_KEY);
    assert.strictEqual(Object.keys(kept).length, 20);
    assert.ok(kept['ssh-remote:new'], 'the newest decline kept');
    assert.ok(!kept['ssh-remote:h0'], 'the oldest decline made room, as before the machine id');
    for (const m of [ubuntu, debian]) await inWindow(m, store, async (w) => assert.strictEqual(await w.open(undefined), 'skipped'));
  },

  async '11. the raw machine-id is in no stored key, value or log line'() {
    const store = new Map();
    const logs = [];
    for (const m of [ubuntu, debian, sshA, sshB]) {
      await inWindow(m, store, async (w) => {
        await w.lookup.settled();
        await w.records.set('gpus', GPUS);
        await w.open(NEVER);
        logs.push(...w.logs, w.host.hostKey, w.host.label);
      });
    }
    const text = JSON.stringify([...store]) + logs.join('\n');
    for (const id of [ID_A, ID_B]) {
      for (const part of [id, id.slice(0, 8), id.slice(-8)]) assert.ok(!text.includes(part), `no ${part}`);
    }
  },

  async '12. the live transcode encoder cache: one per machine; this computer keeps its entry key'() {
    const { encoderCacheKey } = require('../../src/transcode_probe');
    const os = require('os');
    const tools = { ffmpeg: '/usr/bin/ffmpeg', version: '8.1' };
    const tag = (m) => windowOn(m, new Map()).host.machineTag;
    assert.notStrictEqual(encoderCacheKey(tools, null, tag(ubuntu)), encoderCacheKey(tools, null, tag(debian)));
    assert.notStrictEqual(encoderCacheKey(tools, null, tag(sshA)), encoderCacheKey(tools, null, tag(sshB)));
    const here = new HostContext({ remoteName: undefined, platform: 'linux', arch: 'x64', hostname: os.hostname(), machineId: 'abc' });
    assert.strictEqual(encoderCacheKey(tools, '581.15', here.machineTag), encoderCacheKey(tools, '581.15'), 'as before');
  },
};

(async () => {
  const failed = [];
  for (const [name, fn] of Object.entries(scenarios)) {
    try {
      await fn();
      console.log(`ok   ${name}`);
    } catch (e) {
      failed.push(name);
      console.log(`FAIL ${name}: ${e.stack}`);
    }
  }
  if (failed.length) {
    console.error(`machine id: ${failed.length} of ${Object.keys(scenarios).length} failed`);
    process.exit(1);
  }
  finish(`machine id: ${Object.keys(scenarios).length} scenarios passed`);
})();
