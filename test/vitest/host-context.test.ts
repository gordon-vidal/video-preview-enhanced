import { describe, expect, it, vi } from 'vitest';
import { FOUND_KEY, HostContext, MANAGED_KEY, MachineStore } from '../../src/ts/host-context';
import type { HostFacts, StateStore } from '../../src/ts/host-context';

const facts = (over: Partial<HostFacts> = {}): HostFacts => ({
  remoteName: undefined,
  platform: 'linux',
  arch: 'x64',
  hostname: 'box',
  ...over,
});

/** globalState as a Map: what update() wrote is what get() reads. */
class MemoryState implements StateStore {
  readonly values = new Map<string, unknown>();
  readonly update = vi.fn((key: string, value: unknown): PromiseLike<void> => {
    this.values.set(key, value);
    return Promise.resolve();
  });

  get(key: string): unknown {
    return this.values.get(key);
  }
}

describe('HostContext', () => {
  it('keeps keys as earlier versions stored them on this computer, ignoring a machine id', () => {
    const host = new HostContext(facts({ machineId: 'abc' }));
    expect(host.kind).toBe('local');
    expect(host.label).toBe('this computer');
    expect(host.machineId).toBeUndefined();
    expect(host.managedKey).toEqual({ key: MANAGED_KEY, legacy: MANAGED_KEY });
    expect(host.hostKey).toBe('local:box');
  });

  it('splits WSL distros that share a hostname by machine id, keeping the legacy key', () => {
    const host = new HostContext(facts({ remoteName: 'wsl', machineId: 'm1' }));
    expect(host.kind).toBe('wsl');
    expect(host.label).toBe('WSL');
    expect(host.foundKey).toEqual({ key: `${FOUND_KEY}@wsl:box#m1`, legacy: `${FOUND_KEY}@wsl:box` });
  });

  it('names a remote host by its hostname and keys GPUs by platform too', () => {
    const host = new HostContext(facts({ remoteName: 'ssh-remote', hostname: 'build-01', machineId: 'z' }));
    expect(host.kind).toBe('remote');
    expect(host.label).toBe('build-01');
    expect(JSON.parse(host.gpuKey.key.split('@')[1] ?? '')).toEqual(['ssh-remote', 'linux', 'build-01', 'z']);
    expect(JSON.parse(host.gpuKey.legacy.split('@')[1] ?? '')).toEqual(['ssh-remote', 'linux', 'build-01']);
  });

  it('describes the same host only, the simulator policy name included', () => {
    const f = facts({ remoteName: 'wsl', machineId: 'm1' });
    const host = new HostContext(f);
    expect(host.describes({ ...f })).toBe(true);
    expect(host.describes({ ...f, machineId: 'm2' })).toBe(false);
    expect(host.describes({ ...f, policyRemoteName: 'ssh-remote' })).toBe(false);
    expect(new HostContext({ ...f, policyRemoteName: undefined }).policyRemoteName).toBeUndefined();
  });

  it('is frozen', () => {
    expect(Object.isFrozen(new HostContext(facts()))).toBe(true);
  });
});

describe('HostContext stored keys (byte for byte as earlier versions wrote them)', () => {
  it.each([
    [undefined, 'local', 'this computer'],
    ['', 'local', 'this computer'],
    ['wsl', 'wsl', 'WSL'],
    ['ssh-remote', 'remote', 'box'],
    ['dev-container', 'remote', 'box'],
    ['tunnel', 'remote', 'box'],
  ])('derives kind and label from remoteName %j', (remoteName, kind, label) => {
    const host = new HostContext(facts({ remoteName }));
    expect([host.kind, host.label]).toEqual([kind, label]);
  });

  it('writes the GPU record key as a JSON tuple, with the machine id only when there is one', () => {
    expect(
      new HostContext({ remoteName: undefined, platform: 'win32', arch: 'x64', hostname: 'workstation' }).gpuKey.key,
    ).toBe('videoPreviewEnhanced.gpus@["local","win32","workstation"]');
    expect(new HostContext(facts({ remoteName: 'wsl' })).gpuKey.key).toBe(
      'videoPreviewEnhanced.gpus@["wsl","linux","box"]',
    );
    expect(new HostContext(facts({ remoteName: 'ssh-remote', hostname: 'alpha' })).gpuKey.key).not.toBe(
      new HostContext(facts({ remoteName: 'ssh-remote', hostname: 'beta' })).gpuKey.key,
    );
    expect(new HostContext(facts({ remoteName: 'wsl', machineId: 'abc' })).gpuKey).toEqual({
      key: 'videoPreviewEnhanced.gpus@["wsl","linux","box","abc"]',
      legacy: 'videoPreviewEnhanced.gpus@["wsl","linux","box"]',
    });
  });

  it('writes the host, downloaded-build and found-pair keys', () => {
    expect(new HostContext(facts({ remoteName: 'ssh-remote' })).hostKey).toBe('ssh-remote:box');
    expect(new HostContext(facts()).hostKey).toBe('local:box');
    expect(MANAGED_KEY).toBe('videoPreviewEnhanced.managedFfmpeg');
    expect(new HostContext(facts()).managedKey.key).toBe(MANAGED_KEY);
    expect(new HostContext(facts({ remoteName: 'ssh-remote' })).managedKey.key).toBe(
      'videoPreviewEnhanced.managedFfmpeg@ssh-remote:box',
    );
    expect(new HostContext(facts({ remoteName: 'wsl' })).managedKey.key).toBe(
      'videoPreviewEnhanced.managedFfmpeg@wsl:box',
    );
    expect(new HostContext(facts()).foundKey.key).toBe(FOUND_KEY);
    expect(new HostContext(facts({ remoteName: 'ssh-remote' })).foundKey.key).toBe(`${FOUND_KEY}@ssh-remote:box`);
    expect(new HostContext(facts({ remoteName: 'ssh-remote' })).stateKey('x.y')).toEqual({
      key: 'x.y@ssh-remote:box',
      legacy: 'x.y@ssh-remote:box',
    });
  });

  it('adds the machine id after the hostname on remotes, keeps the hostname key as legacy and ignores it on this computer', () => {
    const wsl = new HostContext(facts({ remoteName: 'wsl', machineId: 'abc' }));
    expect([wsl.hostKey, wsl.legacyHostKey, wsl.machineTag]).toEqual(['wsl:box#abc', 'wsl:box', 'box#abc']);
    expect(wsl.foundKey).toEqual({ key: `${FOUND_KEY}@wsl:box#abc`, legacy: `${FOUND_KEY}@wsl:box` });
    const here = new HostContext(facts({ machineId: 'abc' }));
    expect([here.machineId, here.hostKey, here.machineTag, here.managedKey.key]).toEqual([
      undefined,
      'local:box',
      'box',
      MANAGED_KEY,
    ]);
    expect(here.describes(facts({ machineId: 'def' }))).toBe(true);
  });

  it('lets the link simulator change the policy name only, never the kind or the keys', () => {
    expect(new HostContext(facts({ remoteName: 'wsl' })).policyRemoteName).toBe('wsl');
    const sim = new HostContext(facts({ policyRemoteName: 'ssh-remote' }));
    expect([sim.kind, sim.remoteName, sim.policyRemoteName]).toEqual(['local', undefined, 'ssh-remote']);
    expect(sim.managedKey.key).toBe(MANAGED_KEY);
  });

  it('describes a host only by the same remote name, policy name and hostname', () => {
    const host = new HostContext(facts({ remoteName: 'ssh-remote' }));
    expect(host.describes(facts({ remoteName: 'ssh-remote', policyRemoteName: 'ssh-remote' }))).toBe(true);
    expect(host.describes(facts({ remoteName: 'wsl' }))).toBe(false);
    expect(host.describes(facts({ remoteName: 'ssh-remote', hostname: 'other' }))).toBe(false);
    expect(() => {
      (host as { hostname: string }).hostname = 'x';
    }).toThrow(TypeError);
  });
});

describe('MachineStore', () => {
  const wsl = new HostContext(facts({ remoteName: 'wsl', machineId: 'm1' }));

  it('copies a record found only under the legacy key once, never writing the legacy key', () => {
    const state = new MemoryState();
    state.values.set(`${MANAGED_KEY}@wsl:box`, { path: '/old' });
    const store = new MachineStore(state, () => wsl);

    expect(store.get('managed')).toEqual({ path: '/old' });
    expect(state.update).toHaveBeenCalledExactlyOnceWith(`${MANAGED_KEY}@wsl:box#m1`, { path: '/old' });
    expect(store.get('managed')).toEqual({ path: '/old' });
    expect(state.update).toHaveBeenCalledOnce();
  });

  it('clears to null where a legacy key exists, so the old record is not copied back', async () => {
    const state = new MemoryState();
    state.values.set(`${FOUND_KEY}@wsl:box`, 'stale');
    const store = new MachineStore(state, () => wsl);
    await store.set('found', undefined);
    expect(state.values.get(`${FOUND_KEY}@wsl:box#m1`)).toBeNull();
    expect(store.get('found')).toBeNull();
  });

  it('deletes outright on this computer, where key and legacy are the same', async () => {
    const state = new MemoryState();
    await new MachineStore(state, () => new HostContext(facts())).set('managed', undefined);
    expect(state.update).toHaveBeenCalledWith(MANAGED_KEY, undefined);
  });

  it('swallows a failed migration write', () => {
    const state = new MemoryState();
    state.values.set(`${MANAGED_KEY}@wsl:box`, 1);
    state.update.mockReturnValueOnce(Promise.reject(new Error('disk full')));
    expect(new MachineStore(state, () => wsl).get('managed')).toBe(1);
  });
});
