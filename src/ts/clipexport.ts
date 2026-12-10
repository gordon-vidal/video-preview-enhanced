import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { clipFileName } from './rangecmd';
import { containerFor, fallbackFor } from './cliprange';
import { inspectSource, makeClip, type ClipOptions, type ClipTools, type ExportRange } from './clipexport-pipeline';
import type { Disposable } from './disposable';
import { messageOf } from './activation/errors';

export { inspectSource, makeClip } from './clipexport-pipeline';
export type {
  ClipOptions,
  ClipResult,
  ClipSource,
  ClipTools,
  ExportRange,
  ProbedFrame,
  ProbeStream,
} from './clipexport-pipeline';

interface Deviation {
  readonly startDelta: number;
  readonly endDelta: number;
  readonly missing?: number;
}

/** The parts of a VS Code Uri clip export reads. */
export interface ExportUri {
  readonly scheme: string;
  readonly authority: string;
  readonly fsPath: string;
}

export interface ClipExportJob {
  readonly uri: { readonly fsPath: string };
  readonly range: ExportRange | null | undefined;
  readonly letter?: string | undefined;
}

interface ExportProgress {
  report(value: { readonly message?: string }): void;
}

interface ExportCancellation {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): Disposable;
}

interface ExportChoice {
  readonly label: string;
  readonly exact: boolean;
  readonly dropAudio?: boolean;
  readonly dropSubtitles?: boolean;
}

/** The slice of the vscode API clip export uses. */
export interface ClipExportVscode {
  readonly window: {
    showOpenDialog(options: {
      readonly defaultUri: ExportUri;
      readonly canSelectFolders: boolean;
      readonly canSelectFiles: boolean;
      readonly openLabel: string;
    }): PromiseLike<readonly ExportUri[] | undefined>;
    showInformationMessage(message: string): unknown;
    showWarningMessage(
      message: string,
      options: { readonly modal: boolean; readonly detail: string },
      ...items: string[]
    ): PromiseLike<string | undefined>;
    showQuickPick<T extends ExportChoice>(
      items: readonly T[],
      options: { readonly title: string; readonly placeHolder: string },
    ): PromiseLike<T | undefined>;
    withProgress<R>(
      options: { readonly location: number; readonly title: string; readonly cancellable: boolean },
      task: (progress: ExportProgress, token: ExportCancellation) => Promise<R>,
    ): PromiseLike<R>;
  };
  readonly ProgressLocation: { readonly Notification: number };
}

export interface ExportClipsRequest {
  readonly vscode: ClipExportVscode;
  readonly tools: ClipTools;
  readonly jobs: readonly ClipExportJob[];
  readonly compare?: boolean | undefined;
  readonly defaultUri: ExportUri;
  readonly log: (message: string) => void;
  readonly announce: (message: string) => void;
  readonly testFolder?: ExportUri | undefined;
  readonly testConfirm?: boolean | undefined;
}

interface ReadyClip {
  readonly tmp: string;
  readonly name: string;
  detail: string;
  readonly syncStart: number;
}

const codeOf = (e: unknown): unknown => (typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined);

function deviations(result: Deviation, keyframe = false): string {
  const fmt = (delta: number, bound: string): string =>
    Math.abs(delta) < 0.0005
      ? `${bound} exact`
      : `${bound} ${Math.abs(delta).toFixed(3)} s ${delta < 0 ? 'early' : 'late'}`;
  return (
    `${fmt(result.startDelta, 'start')}${keyframe && result.startDelta < 0 ? ' (keyframe)' : ''}, ${fmt(result.endDelta, 'end')}` +
    (result.missing ? `, ${result.missing} intervening frame(s) omitted` : '')
  );
}

export async function publish(from: string, to: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  try {
    await fs.link(from, to);
  } catch (e) {
    signal.throwIfAborted();
    if (codeOf(e) === 'EEXIST') throw e;
    // No hard links (FAT/exFAT, some SMB/FUSE): reserve the name with an exclusive create, then rename over it.
    await reserveAndRename(from, to, signal);
    return;
  }
  if (signal.aborted) {
    await fs.unlink(to);
    signal.throwIfAborted();
  }
}

async function reserveAndRename(from: string, to: string, signal: AbortSignal): Promise<void> {
  await (await fs.open(to, 'wx')).close();
  const dropPlaceholder = async (): Promise<void> => {
    const st = await fs.stat(to).catch(() => null);
    if (st?.size === 0) await fs.unlink(to).catch(() => undefined);
  };
  if (signal.aborted) {
    await dropPlaceholder();
    signal.throwIfAborted();
  }
  try {
    await fs.rename(from, to);
  } catch (e) {
    await dropPlaceholder();
    throw e;
  }
}

const STAGE_RE = /^\.vpe-clip-[A-Za-z0-9]{6}$/;
export const STALE_STAGE_MS = 24 * 60 * 60 * 1000;

async function lastTouched(dir: string): Promise<number> {
  let newest = (await fs.lstat(dir)).mtimeMs;
  for (const name of await fs.readdir(dir)) {
    const st = await fs.lstat(path.join(dir, name)).catch(() => null);
    if (st) newest = Math.max(newest, st.mtimeMs);
  }
  return newest;
}

export async function sweepStaleStages(folder: string, now: number = Date.now()): Promise<string[]> {
  const removed: string[] = [];
  for (const e of await fs.readdir(folder, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !STAGE_RE.test(e.name)) continue;
    const dir = path.join(folder, e.name);
    const touched = await lastTouched(dir).catch(() => now);
    if (now - touched < STALE_STAGE_MS) continue;
    if (
      await fs.rm(dir, { recursive: true, force: true }).then(
        () => true,
        () => false,
      )
    )
      removed.push(dir);
  }
  return removed;
}

export async function exportClips(request: ExportClipsRequest): Promise<number | undefined> {
  const { vscode, tools, jobs, compare, defaultUri, log, announce, testFolder, testConfirm } = request;
  const folder =
    testFolder ||
    (
      await vscode.window.showOpenDialog({
        defaultUri,
        canSelectFolders: true,
        canSelectFiles: false,
        openLabel: 'Export here',
      })
    )?.[0];
  if (!folder) return undefined;
  if (
    !['file', 'vscode-remote'].includes(folder.scheme) ||
    (folder.scheme === 'vscode-remote' && folder.authority !== defaultUri.authority)
  ) {
    throw new Error('Choose an export folder on the video’s extension host');
  }
  const info = (message: string): void => {
    log(message);
    announce(message);
    vscode.window.showInformationMessage(message);
  };
  return vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'Export A–B video',
      cancellable: true,
    },
    async (progress, token): Promise<number | undefined> => {
      const ctl = new AbortController();
      const sub = token.onCancellationRequested(() => ctl.abort());
      const signal = ctl.signal;
      let stage: string | undefined;
      const ready: ReadyClip[] = [],
        skipped: string[] = [],
        written: string[] = [];
      const syncStarts = new Set<number>();
      const confirm = async (title: string, detail: string, action: string): Promise<boolean> => {
        signal.throwIfAborted();
        log(`${title} ${detail}`);
        const answer = testConfirm
          ? action
          : await vscode.window.showWarningMessage(title, { modal: true, detail }, action);
        signal.throwIfAborted();
        return answer === action;
      };
      try {
        if (token.isCancellationRequested) ctl.abort();
        signal.throwIfAborted();
        const staged = await fs.mkdtemp(path.join(folder.fsPath, '.vpe-clip-'));
        stage = staged;
        for (const dir of await sweepStaleStages(folder.fsPath)) log(`removed stale clip staging folder ${dir}`);
        for (const job of jobs) {
          const { uri, range, letter } = job;
          const file = uri.fsPath;
          const basename = path.parse(file).name;
          const label = letter ? `${letter} · ${basename}` : basename;
          progress.report({ message: label });
          try {
            const src = await inspectSource(tools, file, range, signal);
            const ext = containerFor(file, src.format);
            const exact: ClipOptions = { exact: true };
            const attempt = async (extension: string, options: ClipOptions): Promise<ReadyClip> => {
              const name = clipFileName(basename, extension, letter);
              const tmp = path.join(staged, name);
              try {
                const result = await makeClip(tools, file, tmp, src, options, signal);
                const alignment = deviations(src);
                const detail =
                  deviations(result, !options.exact) +
                  (compare && alignment !== 'start exact, end exact' ? `; sync rounding: ${alignment}` : '');
                return { tmp, name, detail, syncStart: Math.round(src.startDelta * 1000) };
              } catch (e) {
                await fs.rm(tmp, { force: true });
                throw e;
              }
            };
            try {
              ready.push(await attempt(ext, exact));
            } catch (e) {
              signal.throwIfAborted();
              if (compare) throw e;
              const tracks = [...src.audio, ...src.subtitles]
                .map((s) => `#${s.index} ${s.codec_type} (${s.codec_name})`)
                .join(', ');
              const fallback = fallbackFor(file, src.format);
              const picks: ExportChoice[] = [];
              if (src.audio.length) picks.push({ label: 'Drop audio', dropAudio: true, exact: true });
              if (src.subtitles.length) picks.push({ label: 'Drop subtitles', dropSubtitles: true, exact: true });
              if (src.audio.length && src.subtitles.length) {
                picks.push({ label: 'Drop audio and subtitles', dropAudio: true, dropSubtitles: true, exact: true });
              }
              if (fallback) picks.push({ label: `Try a keyframe cut (${fallback})`, exact: false });
              if (!picks.length) throw e;
              const choice = await vscode.window.showQuickPick(picks, {
                title: 'The exact stream copy could not be made',
                placeHolder: `${messageOf(e)} ${tracks}`,
              });
              signal.throwIfAborted();
              if (!choice) return undefined;
              // Only the keyframe cut is inexact, and it is offered only with a fallback container.
              const clip = await attempt(choice.exact ? ext : (fallback ?? ext), choice);
              if (!choice.exact && !(await confirm('Export this keyframe cut?', clip.detail, 'Export clip')))
                return undefined;
              if (choice.dropAudio || choice.dropSubtitles) clip.detail += `; ${choice.label.toLowerCase()}`;
              ready.push(clip);
            }
          } catch (e) {
            signal.throwIfAborted();
            skipped.push(`${label}: ${messageOf(e)}`);
          }
        }
        if (
          compare &&
          ready.length &&
          skipped.length &&
          !(await confirm('Export only the eligible Compare tiles?', skipped.join('\n'), 'Export eligible clips'))
        )
          return undefined;
        for (const clip of ready) {
          signal.throwIfAborted();
          try {
            await publish(clip.tmp, path.join(folder.fsPath, clip.name), signal);
            written.push(`${clip.name}: ${clip.detail}`);
            syncStarts.add(clip.syncStart);
          } catch (e) {
            signal.throwIfAborted();
            skipped.push(
              `${clip.name}: ${codeOf(e) === 'EEXIST' ? 'a file with this name already exists' : messageOf(e)}`,
            );
          }
        }
        signal.throwIfAborted();
        const sync =
          compare && syncStarts.size > 1 ? ['Time zero differs across clips because of source frame rounding.'] : [];
        info([`A–B export to ${folder.fsPath}`, ...written, ...sync, ...skipped.map((s) => `Skipped ${s}`)].join('\n'));
        return written.length;
      } catch (e) {
        if (!signal.aborted) throw e;
        info(['A–B export cancelled', ...written].join('\n'));
        return undefined;
      } finally {
        sub.dispose();
        if (stage) await fs.rm(stage, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  );
}
