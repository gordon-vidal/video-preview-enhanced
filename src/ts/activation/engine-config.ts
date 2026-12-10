import * as fs from 'node:fs';
import * as os from 'node:os';
import type * as vs from 'vscode';
import * as frameserver from '../frameserver';
import type { WebviewPort } from '../viewer/ports';
import type { Core } from './core';
import { messageOf } from './errors';
import { memoryBasisGB, memoryBudgets, type MemoryBudgets } from './media-js';

export interface LibavBuild {
  readonly dir: vs.Uri;
  readonly loader: string;
  readonly variant: 'vpe';
}

export interface EngineConfigDeps {
  readonly nativeAllowedHere: () => boolean;
  readonly nativeTransport: () => string;
}

/** What each page's engine starts with: the decoder build, memory budgets and the switches it honours. */
export class EngineConfig {
  /** Codecs WebCodecs refused on some page: later pages skip straight to the libav decoder. */
  readonly wcFailed = new Set<string>();

  constructor(
    private readonly core: Core,
    private readonly deps: EngineConfigDeps,
  ) {}

  libavBuild(): LibavBuild {
    const dir = this.core.vscode.Uri.joinPath(this.core.context.extensionUri, 'media', 'libav-vpe');
    const loader = fs.readdirSync(dir.fsPath).find((n) => /^libav-[\d.]+-vpe\.js$/.test(n)) ?? '';
    return { dir, loader, variant: 'vpe' };
  }

  memBudgets(forNative = false): MemoryBudgets | null {
    const emulated = this.core.switches.totalMem();
    // WSL's native queue lives on the host, even though its webview is on the client.
    if (!emulated && this.core.remoteName() && !(forNative && this.deps.nativeAllowedHere())) return null;
    // macOS counts its file cache as used, so a healthy Mac looks nearly full: size from the total alone.
    const free = process.platform === 'darwin' ? undefined : os.freemem();
    return memoryBudgets(emulated ? memoryBasisGB(emulated) : memoryBasisGB(os.totalmem(), free));
  }

  nativeQueue(): number {
    return (this.memBudgets(true) || memoryBudgets(null)).nativeQueue;
  }

  async framePortForPage(): Promise<number | undefined> {
    if (this.core.remoteName() || this.deps.nativeTransport() === 'message') return undefined;
    try {
      await frameserver.start();
      return frameserver.port;
    } catch (e) {
      this.core.log(`frame server could not start: ${messageOf(e)}`);
      return undefined;
    }
  }

  engineCfg(w: WebviewPort): Record<string, unknown> {
    const { vscode, context, switches } = this.core;
    const c = this.core.config();
    const build = this.libavBuild();
    const base = w.asWebviewUri(build.dir).toString();
    const media = (f: string): string =>
      w.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', f)).toString();
    const debug = switches.debug;
    return {
      workerUrl: media('decoder-worker.js'),
      xrayWorkerUrl: media('xray-worker.js'),
      libavBase: base,
      loader: `${base}/${build.loader}`,
      variant: build.variant,
      remote: !!this.core.remoteName(),
      whenSlow: c.whenSlow,
      fastWhenBehind: c.fastWhenBehind,
      debug,
      wcFailed: [...this.wcFailed],
      pool: switches.load.debugPool,
      mem: this.memBudgets(),
      hdrOutput: c.hdrOutput,
      packetCacheMB: c.liveTranscodeCacheMB,
      frameCacheMB: c.frameCacheMB,
      hdrForce: switches.hdrForce(),
      ...(switches.thumbPassOff() ? { thumbPass: false } : {}),
      noWebgl: switches.noWebgl(),
    };
  }
}
