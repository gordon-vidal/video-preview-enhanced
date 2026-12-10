/** Environment read once when the entry module loads (tests set it only around the require). */
export interface LoadTimeEnv {
  readonly loadedAt: number;
  readonly logFile: string;
  readonly debugPool: unknown;
  readonly adoptMs: number;
  readonly noticeSpeed: number;
}

export type ProcessEnv = Readonly<Record<string, string | undefined>>;

const positive = (v: string | undefined): number => (Number(v) > 0 ? Number(v) : 0);

// Only the VPE_LOG env var turns these on, never a setting: a workspace could point it at any file and run commands.
export function readLoadTimeEnv(env: ProcessEnv, now: number): LoadTimeEnv {
  const logFile = env.VPE_LOG || '';
  let debugPool: unknown;
  try {
    debugPool = logFile && env.VPE_POOL ? JSON.parse(env.VPE_POOL) : undefined;
  } catch {
    debugPool = undefined;
  }
  return {
    loadedAt: now,
    logFile,
    debugPool,
    adoptMs: positive(env.VPE_ADOPT_MS) && logFile ? positive(env.VPE_ADOPT_MS) : 20000,
    noticeSpeed: positive(env.VPE_NOTICE_SPEED) && logFile ? positive(env.VPE_NOTICE_SPEED) : 1,
  };
}

export type NativeTransport = 'message' | 'http' | 'ws' | 'fail';

/** Test switches: VPE_* variables read when used, honoured only with VPE_LOG set (except where noted). */
export class DebugSwitches {
  readonly logFile: string;
  readonly debug: boolean;

  constructor(
    readonly load: LoadTimeEnv,
    private readonly env: ProcessEnv,
    private readonly platform: string,
    private readonly arch: string,
  ) {
    this.logFile = load.logFile;
    this.debug = !!load.logFile;
  }

  private on(name: string): string | undefined {
    return this.debug ? this.env[name] : undefined;
  }

  hostPlatform(): string {
    return this.on('VPE_TEST_PLATFORM') || this.platform;
  }
  hostArch(): string {
    return this.on('VPE_TEST_ARCH') || this.arch;
  }
  buildBase(): string | undefined {
    return this.on('VPE_BTBN_URL') || undefined;
  }
  /** An emulated host (VPE_TEST_PLATFORM) has none of its files here. */
  emulatedPlatform(): boolean {
    return !!this.on('VPE_TEST_PLATFORM');
  }

  nativeTransport(): NativeTransport | undefined {
    const t = this.on('VPE_NATIVE_TRANSPORT') || '';
    return t === 'message' || t === 'http' || t === 'ws' || t === 'fail' ? t : undefined;
  }

  forcedNativeMethod(): string {
    return this.on('VPE_NATIVE_METHOD') || '';
  }
  totalMem(): number {
    return positive(this.on('VPE_TOTALMEM'));
  }
  /** Not gated by VPE_LOG (as before the port). */
  burstMs(): number {
    return positive(this.env.VPE_BURST_MS);
  }
  clipExportDir(): string {
    return this.on('VPE_CLIP_EXPORT_DIR') || '';
  }
  clipExportConfirm(): boolean {
    return this.env.VPE_CLIP_EXPORT_CONFIRM === '1';
  }
  saveDir(): string {
    return this.on('VPE_SAVE_DIR') || '';
  }
  exportDir(): string {
    return this.on('VPE_EXPORT_DIR') || '';
  }
  exportStride(): string | undefined {
    return this.on('VPE_EXPORT_STRIDE');
  }
  hdrForce(): boolean {
    return this.on('VPE_HDR_FORCE') === '1';
  }
  thumbPassOff(): boolean {
    return this.on('VPE_THUMB_PASS') === '0';
  }
  noWebgl(): boolean {
    return this.on('VPE_NO_WEBGL') === '1';
  }
}
