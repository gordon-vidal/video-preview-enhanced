import { posix } from 'node:path';
import type { RunRequest, RunResult } from './process-runner';
import type { Env, ToolPair } from './ffmpeg-places';

export interface CommandRunner {
  run(request: RunRequest): Promise<RunResult>;
}

const MARK = '__vpe_ffmpeg__';
const DEFAULT_TIMEOUT_MS = 4000;

export class LoginShellLookup {
  constructor(
    private readonly runner: CommandRunner,
    private readonly env: Env,
    private readonly platform: NodeJS.Platform,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** ffmpeg and ffprobe on the login shell's PATH, as VS Code reads the shell environment for a local window. */
  async find(signal?: AbortSignal): Promise<ToolPair | null> {
    const shell = this.env['SHELL'];
    if (this.platform === 'win32' || !shell || !posix.isAbsolute(shell)) return null;
    // An interactive login bash or zsh also reads ~/.bashrc / ~/.zshrc, where PATH is often extended.
    const flags = /^(bash|zsh)$/.test(posix.basename(shell)) ? '-ilc' : '-lc';
    const r = await this.runner.run({
      command: shell,
      args: [flags, `echo ${MARK}; command -v ffmpeg; command -v ffprobe`],
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (r.kind !== 'exited') return null;
    // An rc file may print anything before the marker.
    const lines = r.stdout.split(/\r?\n/).map((l) => l.trim());
    const at = lines.lastIndexOf(MARK);
    if (at < 0) return null;
    const after = lines.slice(at + 1).filter((l) => posix.isAbsolute(l));
    const ffmpeg = after.find((l) => posix.basename(l) === 'ffmpeg');
    const ffprobe = after.find((l) => posix.basename(l) === 'ffprobe');
    return ffmpeg && ffprobe ? { ffmpeg, ffprobe } : null;
  }
}
