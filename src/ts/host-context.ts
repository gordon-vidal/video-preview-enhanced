export type HostKind = 'local' | 'wsl' | 'remote';

export interface HostFacts {
  readonly remoteName: string | undefined;
  /** Policy only (the link simulator's window); state keys and downloads use the real remoteName. */
  readonly policyRemoteName?: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostname: string;
}

export const MANAGED_KEY = 'videoPreviewEnhanced.managedFfmpeg';
export const FOUND_KEY = 'videoPreviewEnhanced.foundFfmpeg';
const GPU_KEY = 'videoPreviewEnhanced.gpus';

export class HostContext {
  readonly kind: HostKind;
  readonly remoteName: string | undefined;
  readonly policyRemoteName: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly hostname: string;

  constructor(facts: HostFacts) {
    this.remoteName = facts.remoteName || undefined;
    this.policyRemoteName = 'policyRemoteName' in facts ? facts.policyRemoteName || undefined : this.remoteName;
    this.kind = !this.remoteName ? 'local' : this.remoteName === 'wsl' ? 'wsl' : 'remote';
    this.platform = facts.platform;
    this.arch = facts.arch;
    this.hostname = facts.hostname;
    Object.freeze(this);
  }

  /** The same host: the instance can be kept (one per extension host in VS Code; tests switch remoteName). */
  describes(facts: HostFacts): boolean {
    const policy = 'policyRemoteName' in facts ? facts.policyRemoteName || undefined : facts.remoteName || undefined;
    return (facts.remoteName || undefined) === this.remoteName && policy === this.policyRemoteName
      && facts.platform === this.platform && facts.arch === this.arch && facts.hostname === this.hostname;
  }

  get label(): string {
    if (this.kind === 'local') return 'this computer';
    return this.kind === 'wsl' ? 'WSL' : this.hostname;
  }

  /** globalState is shared by the client and every remote extension host. */
  get hostKey(): string {
    return `${this.remoteName || 'local'}:${this.hostname}`;
  }

  /** Exact legacy strings: records stored by earlier versions stay valid. */
  stateKey(base: string): string {
    return this.remoteName ? `${base}@${this.hostKey}` : base;
  }

  get managedKey(): string {
    return this.stateKey(MANAGED_KEY);
  }

  get foundKey(): string {
    return this.stateKey(FOUND_KEY);
  }

  get gpuKey(): string {
    return `${GPU_KEY}@${JSON.stringify([this.remoteName || 'local', this.platform, this.hostname])}`;
  }
}
