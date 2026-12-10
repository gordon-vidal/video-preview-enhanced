import { posix } from 'node:path';
import type { RunRequest, RunResult } from './process-runner';
import type { Env, ToolPair } from './ffmpeg-places';

export interface CommandRunner {
  run(request: RunRequest): Promise<RunResult>;
}

export type ShellAnswer =
  | { readonly kind: 'found'; readonly pair: ToolPair }
  | { readonly kind: 'none'; readonly reason: string };

interface ShellCommand {
  readonly flags: readonly string[];
  readonly lookup: string;
}

const MARK = '__vpe_ffmpeg__';
// VS Code allows its own shell-environment read 10 s; nobody waits for this one.
const DEFAULT_TIMEOUT_MS = 10_000;

const POSIX_LOOKUP = `unalias ffmpeg ffprobe 2>/dev/null; unset -f ffmpeg ffprobe 2>/dev/null; echo ${MARK}; command -v ffmpeg; command -v ffprobe`;

function commandFor(shell: string): ShellCommand | null {
  // An interactive login bash or zsh also reads ~/.bashrc / ~/.zshrc, where PATH is often extended.
  if (shell === 'bash' || shell === 'zsh') return { flags: ['-ilc'], lookup: POSIX_LOOKUP };
  if (['sh', 'dash', 'ash', 'ksh', 'ksh93', 'mksh', 'yash'].includes(shell))
    return { flags: ['-lc'], lookup: POSIX_LOOKUP };
  // fish reads config.fish in every shell; its `command -v` only reports files.
  if (shell === 'fish') return { flags: ['-l', '-c'], lookup: `echo ${MARK}; command -v ffmpeg; command -v ffprobe` };
  // csh and tcsh take -l only as their sole flag; a plain -c still reads ~/.cshrc / ~/.tcshrc.
  if (shell === 'csh' || shell === 'tcsh')
    return { flags: ['-c'], lookup: `unalias ffmpeg; unalias ffprobe; echo ${MARK}; which ffmpeg; which ffprobe` };
  return null;
}

export class LoginShellLookup {
  constructor(
    private readonly runner: CommandRunner,
    private readonly env: Env,
    private readonly platform: NodeJS.Platform,
    private readonly timeoutMs = DEFAULT_TIMEOUT_MS,
  ) {}

  /** ffmpeg and ffprobe on the login shell's PATH, as VS Code reads the shell environment for a local window. */
  async find(signal?: AbortSignal): Promise<ShellAnswer> {
    const shell = this.env['SHELL'];
    if (this.platform === 'win32') return { kind: 'none', reason: 'not on Windows' };
    if (!shell || !posix.isAbsolute(shell)) return { kind: 'none', reason: 'SHELL is not set to a full path' };
    const name = posix.basename(shell);
    const command = commandFor(name);
    if (!command) return { kind: 'none', reason: `unsupported shell ${name} (${shell})` };
    const r = await this.runner.run({
      command: shell,
      args: [...command.flags, command.lookup],
      timeoutMs: this.timeoutMs,
      signal,
    });
    if (r.kind === 'aborted') return { kind: 'none', reason: 'stopped' };
    if (r.kind === 'timedOut') return { kind: 'none', reason: `${shell}: no answer within ${this.timeoutMs / 1000} s` };
    if (r.kind === 'spawnFailed') return { kind: 'none', reason: `${shell}: did not start (${r.error.message})` };
    if (r.kind === 'outputLimit') return { kind: 'none', reason: `${shell}: printed too much` };
    // An rc file may print anything before the marker, or exit or start another program before it.
    const lines = r.stdout.split(/\r?\n/).map((l) => l.trim());
    const at = lines.lastIndexOf(MARK);
    if (at < 0) return { kind: 'none', reason: `${shell}: ended (code ${r.code ?? r.signal}) before the lookup ran` };
    const after = lines.slice(at + 1).filter((l) => l);
    const paths = after.filter((l) => posix.isAbsolute(l));
    const ffmpeg = paths.find((l) => posix.basename(l) === 'ffmpeg');
    const ffprobe = paths.find((l) => posix.basename(l) === 'ffprobe');
    if (ffmpeg && ffprobe) return { kind: 'found', pair: { ffmpeg, ffprobe } };
    const missing = [ffmpeg ? '' : 'ffmpeg', ffprobe ? '' : 'ffprobe'].filter((x) => x).join(' or ');
    const other = after.find((l) => !posix.isAbsolute(l));
    return {
      kind: 'none',
      reason: `${shell}: no ${missing} on its PATH${other ? ` (it printed "${other.slice(0, 80)}")` : ''}`,
    };
  }
}
