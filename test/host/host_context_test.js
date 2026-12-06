'use strict';
// node test/run.js unit --grep host_context: src/host-context.js, where the extension host runs: its kind, the label
// users read, and the per-host globalState keys, byte for byte as earlier versions stored them.
const { finish } = require('../lib/finish');
const assert = require('assert');
const { HostContext, MANAGED_KEY, FOUND_KEY } = require('../../src/host-context');

const make = (remoteName, more = {}) => new HostContext({ remoteName, platform: 'linux', arch: 'x64', hostname: 'box', ...more });

const cases = {
  'kind and label from remoteName'() {
    const rows = [[undefined, 'local', 'this computer'], ['', 'local', 'this computer'], ['wsl', 'wsl', 'WSL'],
      ['ssh-remote', 'remote', 'box'], ['dev-container', 'remote', 'box'], ['tunnel', 'remote', 'box']];
    for (const [remote, kind, label] of rows) {
      const h = make(remote);
      assert.deepStrictEqual([h.kind, h.label], [kind, label], String(remote));
    }
  },

  'legacy keys: the GPU record'() {
    const local = new HostContext({ remoteName: undefined, platform: 'win32', arch: 'x64', hostname: 'workstation' });
    assert.strictEqual(local.gpuKey.key, 'videoPreviewEnhanced.gpus@["local","win32","workstation"]');
    assert.strictEqual(make('wsl').gpuKey.key, 'videoPreviewEnhanced.gpus@["wsl","linux","box"]');
    assert.notStrictEqual(make('ssh-remote', { hostname: 'alpha' }).gpuKey.key, make('ssh-remote', { hostname: 'beta' }).gpuKey.key);
    assert.deepStrictEqual(make('wsl', { machineId: 'abc' }).gpuKey,
      { key: 'videoPreviewEnhanced.gpus@["wsl","linux","box","abc"]', legacy: 'videoPreviewEnhanced.gpus@["wsl","linux","box"]' });
  },

  'legacy keys: the host, the downloaded build and the found pair'() {
    assert.strictEqual(make('ssh-remote').hostKey, 'ssh-remote:box');
    assert.strictEqual(make(undefined).hostKey, 'local:box');
    assert.strictEqual(MANAGED_KEY, 'videoPreviewEnhanced.managedFfmpeg');
    assert.strictEqual(make(undefined).managedKey.key, MANAGED_KEY, 'local: the bare key');
    assert.strictEqual(make('ssh-remote').managedKey.key, 'videoPreviewEnhanced.managedFfmpeg@ssh-remote:box');
    assert.strictEqual(make('wsl').managedKey.key, 'videoPreviewEnhanced.managedFfmpeg@wsl:box');
    assert.strictEqual(make(undefined).foundKey.key, FOUND_KEY);
    assert.strictEqual(make('ssh-remote').foundKey.key, `${FOUND_KEY}@ssh-remote:box`);
    assert.deepStrictEqual(make('ssh-remote').stateKey('x.y'), { key: 'x.y@ssh-remote:box', legacy: 'x.y@ssh-remote:box' });
  },

  'with a machine id: remote keys add it after the hostname, the legacy key is the hostname one; this computer ignores it'() {
    const wsl = make('wsl', { machineId: 'abc' });
    assert.deepStrictEqual([wsl.hostKey, wsl.legacyHostKey, wsl.machineTag], ['wsl:box#abc', 'wsl:box', 'box#abc']);
    assert.deepStrictEqual(wsl.foundKey, { key: `${FOUND_KEY}@wsl:box#abc`, legacy: `${FOUND_KEY}@wsl:box` });
    const here = make(undefined, { machineId: 'abc' });
    assert.deepStrictEqual([here.machineId, here.hostKey, here.machineTag, here.managedKey.key], [undefined, 'local:box', 'box', MANAGED_KEY]);
    assert.ok(!wsl.describes({ remoteName: 'wsl', platform: 'linux', arch: 'x64', hostname: 'box', machineId: 'def' }));
    assert.ok(here.describes({ remoteName: undefined, platform: 'linux', arch: 'x64', hostname: 'box', machineId: 'def' }));
  },

  'the link simulator changes the policy name only, never the kind or the keys'() {
    const plain = make('wsl');
    assert.strictEqual(plain.policyRemoteName, 'wsl', 'defaults to the real name');
    const sim = make(undefined, { policyRemoteName: 'ssh-remote' });
    assert.deepStrictEqual([sim.kind, sim.remoteName, sim.policyRemoteName], ['local', undefined, 'ssh-remote']);
    assert.strictEqual(sim.managedKey.key, MANAGED_KEY);
    assert.strictEqual(make('ssh-remote', { policyRemoteName: undefined }).policyRemoteName, undefined, 'VPE_SIMULATE_REMOTE=off');
  },

  'describes: the same facts keep the instance; frozen'() {
    const h = make('ssh-remote');
    assert.ok(h.describes({ remoteName: 'ssh-remote', platform: 'linux', arch: 'x64', hostname: 'box' }));
    assert.ok(h.describes({ remoteName: 'ssh-remote', policyRemoteName: 'ssh-remote', platform: 'linux', arch: 'x64', hostname: 'box' }));
    assert.ok(!h.describes({ remoteName: 'wsl', platform: 'linux', arch: 'x64', hostname: 'box' }));
    assert.ok(!h.describes({ remoteName: 'ssh-remote', policyRemoteName: 'wsl', platform: 'linux', arch: 'x64', hostname: 'box' }));
    assert.ok(!h.describes({ remoteName: 'ssh-remote', platform: 'linux', arch: 'x64', hostname: 'other' }));
    assert.throws(() => { 'use strict'; h.hostname = 'x'; }, TypeError);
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
    console.error(`host context: ${failed.length} of ${Object.keys(cases).length} failed`);
    process.exit(1);
  }
  finish(`host context: ${Object.keys(cases).length} checks passed`);
})();
