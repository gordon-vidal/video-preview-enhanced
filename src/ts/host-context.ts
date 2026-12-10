export type HostKind = 'local' | 'wsl' | 'remote';

export interface HostFacts {
  readonly remoteName: string | undefined;
  /** Policy only (the link simulator's window); state keys and downloads use the real remoteName. */
  readonly policyRemoteName?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostname: string;
  /** src/machine-id.js: a hash; splits machines that share a hostname (WSL distros), never merges two. */
  readonly machineId?: string | undefined;
}

export const MANAGED_KEY = 'videoPreviewEnhanced.managedFfmpeg';
export const FOUND_KEY = 'videoPreviewEnhanced.foundFfmpeg';
const GPU_KEY = 'videoPreviewEnhanced.gpus';

/** `legacy` is where versions before the machine id stored the same record; equal to `key` where nothing changed. */
export interface MachineKey {
  readonly key: string;
  readonly legacy: string;
}

export class HostContext {
  readonly kind: HostKind;
  readonly remoteName: string | undefined;
  readonly policyRemoteName: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostname: string;
  /** Undefined for this computer: its keys stay as earlier versions stored them. */
  readonly machineId: string | undefined;

  constructor(facts: HostFacts) {
    this.remoteName = facts.remoteName || undefined;
    this.policyRemoteName = 'policyRemoteName' in facts ? facts.policyRemoteName || undefined : this.remoteName;
    this.kind = !this.remoteName ? 'local' : this.remoteName === 'wsl' ? 'wsl' : 'remote';
    this.platform = facts.platform;
    this.arch = facts.arch;
    this.hostname = facts.hostname;
    this.machineId = this.remoteName ? facts.machineId || undefined : undefined;
    Object.freeze(this);
  }

  /** The same host: the instance can be kept (one per extension host in VS Code; tests switch remoteName). */
  describes(facts: HostFacts): boolean {
    const policy = 'policyRemoteName' in facts ? facts.policyRemoteName || undefined : facts.remoteName || undefined;
    return (
      (facts.remoteName || undefined) === this.remoteName &&
      policy === this.policyRemoteName &&
      facts.platform === this.platform &&
      facts.arch === this.arch &&
      facts.hostname === this.hostname &&
      (this.remoteName ? facts.machineId || undefined : undefined) === this.machineId
    );
  }

  get label(): string {
    if (this.kind === 'local') return 'this computer';
    return this.kind === 'wsl' ? 'WSL' : this.hostname;
  }

  /** The hostname, plus the machine id where there is one: names this machine in per-machine caches. */
  get machineTag(): string {
    return this.machineId ? `${this.hostname}#${this.machineId}` : this.hostname;
  }

  /** globalState is shared by the client and every remote extension host. */
  get hostKey(): string {
    return `${this.remoteName || 'local'}:${this.machineTag}`;
  }

  get legacyHostKey(): string {
    return `${this.remoteName || 'local'}:${this.hostname}`;
  }

  stateKey(base: string): MachineKey {
    if (!this.remoteName) return { key: base, legacy: base };
    return { key: `${base}@${this.hostKey}`, legacy: `${base}@${this.legacyHostKey}` };
  }

  get managedKey(): MachineKey {
    return this.stateKey(MANAGED_KEY);
  }

  get foundKey(): MachineKey {
    return this.stateKey(FOUND_KEY);
  }

  get gpuKey(): MachineKey {
    const legacy = [this.remoteName || 'local', this.platform, this.hostname];
    const key = (parts: string[]): string => `${GPU_KEY}@${JSON.stringify(parts)}`;
    return { key: key(this.machineId ? [...legacy, this.machineId] : legacy), legacy: key(legacy) };
  }
}

export interface StateStore {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

export type MachineRecord = 'managed' | 'found' | 'gpus';

/**
 * This machine's records in globalState. A record missing under its key is taken from the legacy key once and copied
 * there; legacy keys are never written, so an older version (another window, or after a downgrade) reads what it wrote.
 */
export class MachineStore {
  constructor(
    private readonly store: StateStore,
    private readonly host: () => HostContext,
  ) {}

  get(record: MachineRecord): unknown {
    const { key, legacy } = this.keyOf(record);
    const own = this.store.get(key);
    if (own !== undefined || legacy === key) return own;
    const old = this.store.get(legacy);
    if (old !== undefined) void Promise.resolve(this.store.update(key, old)).then(undefined, () => {});
    return old;
  }

  /** Clearing leaves null behind (not a deletion) where a legacy key exists: it must not be copied back. */
  set(record: MachineRecord, value: unknown): PromiseLike<void> {
    const { key, legacy } = this.keyOf(record);
    return this.store.update(key, value === undefined && legacy !== key ? null : value);
  }

  private keyOf(record: MachineRecord): MachineKey {
    const host = this.host();
    return record === 'managed' ? host.managedKey : record === 'found' ? host.foundKey : host.gpuKey;
  }
}
