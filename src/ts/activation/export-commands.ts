import * as os from 'node:os';
import * as path from 'node:path';
import type * as vs from 'vscode';
import type { ClipExportJob } from '../clipexport';
import { compareClipJobs, syntheticRefusal, type JobRange, type RangedJob } from '../clipsource';
import { ExactFrameGrabber } from '../exact_frame';
import type { ExactGrab, ExactGrabResult, UnifiedViewer, ViewerClip, ViewerDecoder } from '../viewer/ports';
import { clipExportApi, toUri } from '../vscode/api';
import type { Core } from './core';
import { messageOf } from './errors';
import { FrameExport, type ExportRange } from './frame-export';
import { TILE_KEYS } from './media-js';
import type { ToolsLookup } from './tools';
import type { ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

const FS_SCHEMES = new Set(['file', 'vscode-remote']);

interface AbMessage {
  readonly range?: ExportRange;
  readonly ranges?: unknown;
  readonly data?: unknown;
  readonly frame?: unknown;
}

interface GrabbedDecoder extends ViewerDecoder {
  readonly pr?: { readonly video?: ExactGrabVideo | null } | null;
  readonly file?: string;
  readonly tools?: { readonly ffmpeg: string; readonly legacy?: boolean } | null;
}

type ExactGrabVideo = NonNullable<Parameters<ExactFrameGrabber['grab']>[0]['video']>;

export interface ExportCommandsDeps {
  readonly viewers: ViewerRegistry;
  readonly tools: ToolsLookup;
  readonly workspaceFolder: () => vs.Uri | undefined;
}

/** A–B: frames as PNG, the ffmpeg command, exact clips; and single frames (Save Frame, exact native frames). */
export class ExportCommands {
  private readonly clipExports = new WeakSet<UnifiedViewer>();
  private readonly exactGrabbers = new WeakMap<object, ExactFrameGrabber>();
  private readonly frames: FrameExport;

  constructor(
    private readonly core: Core,
    private readonly deps: ExportCommandsDeps,
  ) {
    this.frames = new FrameExport(core, { baseNameOf: (c) => this.baseNameOf(c), folderOf: (c) => this.folderOf(c) });
  }

  askRange(then: string): undefined {
    const v = this.deps.viewers.active();
    const first = v && v.session.clips[0];
    if (!v || (first && first.kind === 'sequence')) {
      fireAndLog(
        this.core.vscode.window.showInformationMessage(
          v
            ? 'Video Preview: frame export works for video files.'
            : 'Video Preview: open a video and set an A-B loop (A and B keys) first.',
        ),
        'toast',
        this.core.log,
      );
      return undefined;
    }
    v.queryAb(then);
    return undefined;
  }

  askClipRange(compare: boolean): void {
    const target = this.deps.viewers.list().find((v) => v.panel.active && (!compare || v.session.clips.length >= 2));
    if (target) target.queryAb('clip');
    else
      fireAndLog(
        this.core.vscode.window.showInformationMessage(
          'Video Preview: open a video or Compare and mark an A-B range first.',
        ),
        'toast',
        this.core.log,
      );
  }

  exportAb(kind: string, c: ViewerClip | null, raw: unknown, viewer: UnifiedViewer): unknown {
    if (!c) return undefined;
    const m = (raw && typeof raw === 'object' ? raw : {}) as AbMessage;
    if (kind === 'exportRange') return this.frames.exportRange(viewer, c, m.range as ExportRange);
    if (kind === 'ffmpegRange') return this.copyFfmpegRange(viewer, c, m.range as ExportRange);
    if (kind === 'clipRange') {
      const clips = viewer.session.clips;
      if (Array.isArray(m.ranges) && clips.length >= 2) {
        return this.exportClips(
          viewer,
          c,
          compareClipJobs(
            clips.map((x) => ({ id: x.id, uri: x.uri })),
            m.ranges,
            [...TILE_KEYS],
          ),
          true,
        );
      }
      const tile = clips.findIndex((x) => x.id === c.id);
      return this.exportClips(
        viewer,
        c,
        m.range ? [{ uri: c.uri, range: m.range as Partial<JobRange>, tile: Math.max(0, tile) }] : [],
      );
    }
    return undefined;
  }

  private async exportClips(
    viewer: UnifiedViewer,
    clip: ViewerClip,
    jobs: readonly (RangedJob & { readonly uri: unknown })[],
    compare = false,
  ): Promise<void> {
    const { vscode, switches, log } = this.core;
    if (this.clipExports.has(viewer)) return;
    const source = clip && clip.uri;
    if (!source || clip.kind === 'url' || clip.kind === 'sequence' || !FS_SCHEMES.has(source.scheme)) {
      fireAndLog(
        vscode.window.showInformationMessage('Video Preview: clip export requires a video file on this host.'),
        'toast',
        log,
      );
      return;
    }
    if (!jobs.length) {
      fireAndLog(
        vscode.window.showInformationMessage('Video Preview: set an A-B loop first with A and B.'),
        'toast',
        log,
      );
      return;
    }
    const live = viewer.session.clips.flatMap((c, i) => (viewer.decoderKind(c.id) === 'stream' ? [i] : []));
    const refusal = syntheticRefusal(jobs, live, compare);
    if (refusal) {
      const answer = await vscode.window.showWarningMessage(refusal.message, ...(refusal.label ? [refusal.label] : []));
      if (answer && answer === refusal.label && !viewer.disposed) {
        if (refusal.tiles.length) viewer.useOriginalVideo();
        else viewer.useFullRes();
      }
      return;
    }
    if (!vscode.workspace.isTrusted) {
      fireAndLog(
        vscode.window.showWarningMessage('Video Preview: clip export requires native ffmpeg in a trusted workspace.'),
        'toast',
        log,
      );
      return;
    }
    this.clipExports.add(viewer);
    const debug = switches.debug;
    if (debug) viewer.debugClipExported = null;
    try {
      const native = await this.deps.tools.settled();
      if (!native) {
        const setup = 'Set Up Optional ffmpeg';
        const answer = await vscode.window.showInformationMessage(
          'Video Preview: A-B clip export requires native ffmpeg and ffprobe on this host.',
          setup,
        );
        if (answer === setup) await vscode.commands.executeCommand('videoPreviewEnhanced.setupFfmpeg');
        return;
      }
      const testDir = switches.clipExportDir();
      const written = await this.core.modules.clipExport.exportClips({
        vscode: clipExportApi(vscode),
        tools: native,
        jobs: jobs as readonly ClipExportJob[],
        compare,
        defaultUri: vscode.Uri.joinPath(toUri(source), '..'),
        log,
        announce: (message) => viewer.post({ type: 'toast', text: message, ms: 5000 }),
        testFolder: testDir ? vscode.Uri.file(testDir) : undefined,
        testConfirm: !!testDir && switches.clipExportConfirm(),
      });
      if (debug) viewer.debugClipExported = written || 0;
    } catch (e) {
      if (debug) viewer.debugClipExported = 0;
      log(`A–B export failed: ${messageOf(e)}`);
      fireAndLog(vscode.window.showErrorMessage(`Video Preview: A–B export failed. ${messageOf(e)}`), 'toast', log);
    } finally {
      this.clipExports.delete(viewer);
    }
  }

  private async copyFfmpegRange(viewer: UnifiedViewer, c: ViewerClip, range: ExportRange): Promise<void> {
    const {
      vscode,
      modules: { rangecmd },
    } = this.core;
    if (c.kind === 'url' || c.kind === 'sequence') {
      fireAndLog(
        vscode.window.showInformationMessage('Video Preview: the ffmpeg command for A–B is for video files.'),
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
    let cmd;
    try {
      cmd = rangecmd.ffmpegRange(c.fsPath, range, process.platform, vscode.env.shell);
    } catch (e) {
      fireAndLog(vscode.window.showWarningMessage(`Video Preview: ${messageOf(e)}`), 'toast', this.core.log);
      return;
    }
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Exact cut (re-encode)', detail: cmd.exact, cmd: cmd.exact },
        {
          label: 'Fast cut (-c copy)',
          description: 'keyframe-aligned: starts at the keyframe at or before A',
          detail: cmd.copy,
          cmd: cmd.copy,
        },
      ],
      { placeHolder: `ffmpeg command for frames ${range.fa + 1}–${range.fb + 1} (${cmd.ss} s to ${cmd.to} s)` },
    );
    if (!pick || viewer.disposed) return;
    await vscode.env.clipboard.writeText(pick.cmd);
    if (!viewer.disposed) viewer.post({ type: 'toast', text: 'ffmpeg command copied' });
  }

  baseNameOf(c: ViewerClip): string {
    const source = c.source as { readonly name?: string; readonly url?: string } | undefined;
    if (c.kind === 'sequence')
      return String(source?.name)
        .replace(/#+/, '')
        .replace(/\.[^.]+$/, '');
    if (c.kind === 'url') return this.core.links.urlBase(String(source?.url));
    return path.parse(c.fsPath).name;
  }

  folderOf(c: ViewerClip): vs.Uri {
    const { vscode } = this.core;
    if (c.kind === 'sequence') return vscode.Uri.file(String((c.source as { readonly dir?: string } | undefined)?.dir));
    if (c.kind === 'url' || !c.uri) return this.deps.workspaceFolder() || vscode.Uri.file(os.homedir());
    return vscode.Uri.joinPath(toUri(c.uri), '..');
  }

  async saveFrame(c: ViewerClip, raw: unknown, viewer: UnifiedViewer): Promise<void> {
    const { vscode, switches } = this.core;
    // From the page: untrusted PNG bytes and a frame index that names the default file.
    const m = (raw && typeof raw === 'object' ? raw : {}) as AbMessage;
    const data = m.data;
    const frame = m.frame;
    if (!(data instanceof Uint8Array) || typeof frame !== 'number' || !Number.isInteger(frame) || frame < 0) return;
    const defaultUri = vscode.Uri.joinPath(
      this.folderOf(c),
      `${this.baseNameOf(c)}_frame${String(frame + 1).padStart(5, '0')}.png`,
    );
    const saveDir = switches.saveDir();
    const target = saveDir
      ? vscode.Uri.file(path.join(saveDir, path.basename(defaultUri.fsPath)))
      : await vscode.window.showSaveDialog({ defaultUri, filters: { 'PNG image': ['png'] } });
    if (!target || viewer.disposed) return;
    await vscode.workspace.fs.writeFile(target, data);
    if (viewer.disposed) return;
    const pick = await vscode.window.showInformationMessage(`Saved ${path.basename(target.fsPath)}`, 'Open');
    if (pick === 'Open' && !viewer.disposed)
      fireAndLog(vscode.commands.executeCommand('vscode.open', target), 'command', this.core.log);
  }

  async grabExactFrame({ clip, decoder, t, isCurrent }: ExactGrab): Promise<ExactGrabResult> {
    const d = decoder as GrabbedDecoder;
    const video = d && d.pr && d.pr.video;
    if (!video || !d.file || !d.tools)
      return { error: 'exact frames are for Live transcode or downscaled native ffmpeg of a video file' };
    let grabber = this.exactGrabbers.get(d);
    if (!grabber) {
      grabber = new ExactFrameGrabber({ log: (m) => this.core.log(`[${clip.label}] ${m}`) });
      this.exactGrabbers.set(d, grabber);
    }
    return grabber.grab({
      tools: d.tools,
      file: d.file,
      t,
      video,
      rotation: clip.rotation || 0,
      page: 0,
      isCurrent: () => isCurrent(),
    });
  }
}
