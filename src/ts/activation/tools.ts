import * as fs from 'node:fs';
import * as ff from '../ffmpeg';
import type { FfmpegTools, ToolsRecord } from '../ffmpeg';
import { FfmpegLocator, type Located, type LocatorState } from '../ffmpeg-locator';
import { nodeLocatorFs, type ToolPair } from '../ffmpeg-places';
import { MANAGED_KEY } from '../host-context';
import { LoginShellLookup, type CommandRunner } from '../login-shell';
import type { Core } from './core';

export type Tools = Located<FfmpegTools>;

export const TOOLS_KEY = 'videoPreviewEnhanced.toolsCheck';

const hasFfmpeg = (m: unknown): m is ToolPair => {
  const pair = m as Partial<ToolPair> | null | undefined;
  return !!pair && typeof pair.ffmpeg === 'string' && !!pair.ffmpeg && fs.existsSync(pair.ffmpeg);
};

/** The native ffmpeg this host uses: found once, searched again on refresh(). */
export class ToolsLookup {
  readonly locator: FfmpegLocator<FfmpegTools>;

  constructor(core: Core, runner: CommandRunner, onFound: () => void) {
    const { state, log } = core;
    const cache = {
      get: () => state.get<Partial<ToolsRecord>>(TOOLS_KEY),
      set: (rec: ToolsRecord) => state.update(TOOLS_KEY, rec),
    };
    this.locator = new FfmpegLocator<FfmpegTools>({
      host: core.host,
      env: process.env,
      fs: nodeLocatorFs,
      uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
      check: (ffmpeg, ffprobe) => ff.locateTools(ffmpeg, ffprobe, cache, { log }),
      setting: () => core.config().ffmpegPath,
      // Remote windows: this host's build; an older install there may still be under the shared key.
      managed: () => [core.records().get('managed'), state.get(MANAGED_KEY)].find(hasFfmpeg) || null,
      memory: { get: () => core.records().get('found'), set: (pair) => core.records().set('found', pair) },
      loginShell: new LoginShellLookup(runner, process.env, process.platform),
      log,
    });
    this.locator.onDidChange(({ previous, current }) => {
      if (previous.kind === 'missing' && current.kind === 'found') onFound();
    });
  }

  get state(): LocatorState<FfmpegTools> {
    return this.locator.state;
  }
  tools(): Promise<Tools | null> {
    return this.locator.tools();
  }
  settled(): Promise<Tools | null> {
    return this.locator.settled();
  }
  refresh(): void {
    this.locator.refresh();
  }
  dispose(): void {
    this.locator.dispose();
  }
}

export const toolsName = (t: { readonly version: string }): string => t.version.replace(/ Copyright.*/, '');
