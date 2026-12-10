import { setTimeout as delay } from 'node:timers/promises';
import type * as vs from 'vscode';
import type { RangeInput, TimedFrameRange } from '../rangecmd';
import type { UnifiedViewer, ViewerClip } from '../viewer/ports';
import { statOf } from '../vscode/api';
import type { Core } from './core';
import { codeOf, messageOf } from './errors';
import { fireAndLog } from '../best-effort';

export type ExportRange = TimedFrameRange & RangeInput & { readonly fa: number; readonly fb: number };

export interface ClipNaming {
  baseNameOf(c: ViewerClip): string;
  folderOf(c: ViewerClip): vs.Uri;
}

const PAUSE_POLL_MS = 500;

/** "Export A–B frames as PNG": one file per shown frame, never overwriting a file the user did not approve. */
export class FrameExport {
  private readonly running = new WeakMap<UnifiedViewer, AbortController>();

  constructor(
    private readonly core: Core,
    private readonly naming: ClipNaming,
  ) {}

  private async askStride(viewer: UnifiedViewer, range: ExportRange): Promise<number | null> {
    const {
      vscode,
      switches,
      modules: { rangecmd },
    } = this.core;
    if (range.stride !== undefined) return rangecmd.parseStride(range.stride) ?? 1;
    if (switches.exportDir() && switches.exportStride() === undefined) return 1;
    const raw = switches.exportDir()
      ? switches.exportStride()
      : await vscode.window.showInputBox(rangecmd.strideInputOptions(range));
    if (viewer.disposed || raw === undefined) return null;
    const strideErr = rangecmd.strideProblem(raw);
    if (strideErr) {
      fireAndLog(vscode.window.showWarningMessage(`Video Preview: ${strideErr}`), 'toast', this.core.log);
      return null;
    }
    return rangecmd.parseStride(raw) ?? 1;
  }

  /** False when the user chose not to export this reduced picture. */
  private async acceptLossy(viewer: UnifiedViewer, c: ViewerClip): Promise<boolean> {
    const { vscode } = this.core;
    const n = viewer.decoderOf(c.id) as (ReturnType<UnifiedViewer['decoderOf']> & { readonly deep?: boolean }) | null;
    if (!n || typeof n.lossy !== 'function' || !n.lossy()) return true;
    const fullResolution = 'Switch to Full Resolution (This Tab)';
    const ok = await vscode.window.showWarningMessage(
      `This video plays at ${String(n.w)}×${String(n.h)} (${n.deep ? 10 : 8}-bit) for smooth playback. Exported PNGs will use this reduced picture.`,
      { modal: true },
      fullResolution,
      'Export Anyway',
    );
    if (viewer.disposed) return false;
    if (ok === fullResolution) {
      viewer.useFullRes();
      fireAndLog(
        vscode.window.showInformationMessage(
          'Video Preview: now on the built-in decoder at full resolution. Run the export again once the video shows.',
        ),
        'toast',
        this.core.log,
      );
      return false;
    }
    return ok === 'Export Anyway';
  }

  async exportRange(viewer: UnifiedViewer, c: ViewerClip, range: ExportRange): Promise<void> {
    const {
      vscode,
      switches,
      log,
      modules: { rangecmd },
    } = this.core;
    const debug = switches.debug;
    if (this.running.has(viewer)) {
      fireAndLog(
        vscode.window.showInformationMessage('Video Preview: an export is already running.'),
        'toast',
        this.core.log,
      );
      return;
    }
    const problem = rangecmd.rangeProblem(range);
    if (problem) {
      fireAndLog(vscode.window.showInformationMessage(`Video Preview: ${problem}`), 'toast', this.core.log);
      return;
    }
    const stride = await this.askStride(viewer, range);
    if (stride === null) return;
    const count = rangecmd.rangeFrameCount(range, stride);
    if (count > rangecmd.MAX_FRAMES) {
      fireAndLog(
        vscode.window.showWarningMessage(
          `Video Preview: A-B holds ${count} frames${stride > 1 ? ` at stride ${stride}` : ''}; export takes at most ${rangecmd.MAX_FRAMES}. Shorten the loop, or use "Copy ffmpeg Command for A–B".`,
        ),
        'toast',
        this.core.log,
      );
      return;
    }
    if (count > rangecmd.CONFIRM_FRAMES) {
      const ok = await vscode.window.showWarningMessage(
        `Export ${count} frames as PNG? This can take a while and use a lot of disk space.`,
        { modal: true },
        'Export',
      );
      if (viewer.disposed || ok !== 'Export') return;
    }
    if (!(await this.acceptLossy(viewer, c))) return;
    const base = this.naming.baseNameOf(c);
    const exportDir = switches.exportDir();
    const pick = exportDir
      ? [vscode.Uri.file(exportDir)]
      : await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: false,
          openLabel: `Export ${count} frames here`,
          defaultUri: this.naming.folderOf(c),
        });
    const folder = pick && pick[0];
    if (viewer.disposed || !folder) return;
    const where = folder.scheme === 'file' ? folder.fsPath : folder.toString();
    const caseInsensitive = folder.scheme === 'file' && (process.platform === 'win32' || process.platform === 'darwin');
    const nameKey = (x: string): string => (caseInsensitive ? x.toLowerCase() : x);
    const stat = statOf(vscode);
    const fileExists = async (uri: vs.Uri): Promise<boolean> => {
      if (!stat) return false;
      try {
        await stat(uri);
        return true;
      } catch (e) {
        const code = codeOf(e);
        if (code === 'FileNotFound' || code === 'ENOENT') return false;
        throw e;
      }
    };
    let existingNames: Set<string> | null = null;
    const plannedCollisions: string[] = [];
    try {
      existingNames = new Set((await vscode.workspace.fs.readDirectory(folder)).map(([x]) => nameKey(x)));
      for (const k of rangecmd.rangeFrames(range, stride)) {
        const name = rangecmd.frameFileName(base, k + 1);
        if (existingNames.has(nameKey(name))) plannedCollisions.push(name);
      }
    } catch (e) {
      if (viewer.disposed) return;
      if (!stat) {
        fireAndLog(
          vscode.window.showErrorMessage(`Video Preview: could not read ${where}: ${messageOf(e)}`),
          'toast',
          this.core.log,
        );
        return;
      }
      // Directory listing failed; each destination is checked with stat before writing.
    }
    if (viewer.disposed) return;
    const approvedOverwrites = new Set<string>();
    if (plannedCollisions.length) {
      const existing = plannedCollisions.length;
      const ok = await vscode.window.showWarningMessage(
        `Overwrite ${existing} existing file${existing === 1 ? '' : 's'}?`,
        { modal: true, detail: `${where} already holds ${existing === 1 ? 'a frame' : 'frames'} of this range.` },
        'Overwrite',
      );
      if (ok !== 'Overwrite') return;
      for (const x of plannedCollisions) approvedOverwrites.add(nameKey(x));
    }
    if (viewer.disposed || this.running.has(viewer)) return;
    const job = new AbortController();
    this.running.set(viewer, job);
    if (debug) {
      viewer.debugExported = { done: 0, total: count };
      viewer.debugExportWaits = 0;
    }
    // The page decodes and draws only while shown: bring it to the front.
    viewer.panel.reveal?.(undefined, true);
    let done = 0;
    let failed: string | null = null;
    const overwrite = async (name: string): Promise<boolean> => {
      const ok = await vscode.window.showWarningMessage(
        `Overwrite existing file ${name}?`,
        { modal: true, detail: `${where} already holds ${name}.` },
        'Overwrite',
      );
      return ok === 'Overwrite';
    };
    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Exporting frames ${range.fa + 1}–${range.fb + 1}`,
          cancellable: true,
        },
        async (progress, token) => {
          const stop = (): void => job.abort();
          const work = job.signal;
          const sub = token.onCancellationRequested(stop);
          const watching = new AbortController();
          viewer.closed.addEventListener('abort', stop, { once: true, signal: watching.signal });
          if (viewer.closed.aborted) stop();
          try {
            const end = range.fa + count * stride;
            let last = -1;
            for (let k = range.fa; k <= range.fb && !work.aborted; ) {
              if (!viewer.panel.visible) {
                // The page draws nothing while hidden: wait until it is shown again.
                if (debug) {
                  viewer.debugExportPaused = true;
                  viewer.debugExportWaits++;
                }
                progress.report({ message: `${done} / ${count}, paused while the player is hidden` });
                await delay(PAUSE_POLL_MS, undefined, { signal: work }).catch(() => undefined);
                continue;
              }
              if (debug) viewer.debugExportPaused = false;
              const r = await viewer.grabFrame(k, work, c.id);
              if (work.aborted) break;
              if (r?.hidden) continue;
              if (!r || r.error || !r.data) {
                failed = r.error ? r.error : 'no picture';
                break;
              }
              // VFR or gapped video: the seek can settle on a neighbour. Name the file from the frame shown; skip repeats.
              const shown = Number.isInteger(r.frame) ? (r.frame as number) : k;
              if (shown > last && shown >= range.fa && shown <= range.fb) {
                const name = rangecmd.frameFileName(base, shown + 1);
                const dest = vscode.Uri.joinPath(folder, name);
                const key = nameKey(name);
                if (!approvedOverwrites.has(key)) {
                  const collides = (existingNames && existingNames.has(key)) || (await fileExists(dest));
                  if (work.aborted) break;
                  if (collides) {
                    if (!(await overwrite(name)) || work.aborted) {
                      job.abort();
                      break;
                    }
                    approvedOverwrites.add(key);
                  }
                }
                const ask = async (): Promise<boolean> => (await overwrite(name)) && !work.aborted;
                const wrote = await this.write(
                  dest,
                  new Uint8Array(r.data as Uint8Array),
                  approvedOverwrites.has(key),
                  ask,
                );
                if (wrote === 'declined') {
                  job.abort();
                  break;
                }
                if (wrote === 'replaced') approvedOverwrites.add(key);
                done++;
                if (debug) viewer.debugExported = { done, total: count };
                last = shown;
              }
              const next = rangecmd.nextRangeFrame(k, shown, stride);
              progress.report({
                increment: (100 * ((Math.min(next, end) - k) / stride)) / count,
                message: `${done} / ${count}`,
              });
              k = next;
            }
          } finally {
            watching.abort();
            sub.dispose();
          }
        },
      );
    } catch (e) {
      failed = messageOf(e);
    } finally {
      if (debug) viewer.debugExportPaused = false;
      if (this.running.get(viewer) === job) this.running.delete(viewer);
      if (!viewer.disposed) viewer.post({ type: 'exportEnd' });
    }
    if (viewer.disposed) return;
    if (debug) viewer.debugExported = { done, total: count };
    log(
      `[${c.label}] exported ${done}/${count} frames to ${folder.toString()}${failed ? ` (stopped: ${failed})` : ''}`,
    );
    if (failed)
      fireAndLog(
        vscode.window.showErrorMessage(`Video Preview: exported ${done} of ${count} frames, then stopped: ${failed}`),
        'toast',
        this.core.log,
      );
    else
      fireAndLog(
        vscode.window.showInformationMessage(`Video Preview: exported ${done} of ${count} frames to ${where}`),
        'toast',
        this.core.log,
      );
  }

  /** A file that appeared after the checks (another export or program) is never replaced unasked. */
  private async write(
    dest: vs.Uri,
    bytes: Uint8Array,
    approved: boolean,
    ask: () => Promise<boolean>,
  ): Promise<'written' | 'replaced' | 'declined'> {
    const {
      vscode,
      modules: { exclusiveWrite },
    } = this.core;
    const res = await exclusiveWrite.writeNew(vscode.workspace.fs, dest, bytes, { overwrite: approved });
    if (res !== 'exists') return 'written';
    if (!(await ask())) return 'declined';
    await exclusiveWrite.writeNew(vscode.workspace.fs, dest, bytes, { overwrite: true });
    return 'replaced';
  }
}
