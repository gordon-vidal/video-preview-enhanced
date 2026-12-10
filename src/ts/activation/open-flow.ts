import * as path from 'node:path';
import type * as vs from 'vscode';
import * as folderRail from '../folder-rail';
import {
  MOVE_TO_NEW_WINDOW,
  isLocalFile,
  localVideoTarget,
  playerViewType,
  videoColumn,
  videoPickerOptions,
  type OpenTarget,
} from '../open-video';
import { systemClock } from '../platform/clock';
import { findSequence } from '../sequence';
import { sequenceFacts, type HlsPlan } from '../unified-sources';
import { isViewable, sourceClip } from '../unified-viewer';
import type { FileClip, UnifiedViewer, ViewerOpenTarget, ViewerUri } from '../viewer/ports';
import { setPanelIcon, tabGroupsOf, type Vscode } from '../vscode/api';
import type { BurstCapture } from './burst-capture';
import type { Core } from './core';
import { codeOf, messageOf, stackOf } from './errors';
import type { Links } from './links';
import type { PageMessages } from './page-messages';
import { fileKey, type ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';
import { fpsOr } from '../frame-rate';

export const VIEW_TYPES = ['videoPreviewEnhanced.player', 'videoPreviewEnhanced.playerOptional'] as const;
export const URL_VIEW_TYPE = 'videoPreviewEnhanced.url';
export const SEQUENCE_VIEW_TYPE = 'videoPreviewEnhanced.sequence';

interface PlaylistPart {
  readonly url: string;
  readonly range?: { readonly start: number; readonly len: number } | null;
}
interface FirstPlaylist {
  readonly encrypted?: boolean;
  readonly map?: PlaylistPart | null;
  readonly segments: readonly PlaylistPart[];
}

export interface OpenFlowDeps {
  readonly viewers: ViewerRegistry;
  readonly burst: () => BurstCapture;
  readonly links: () => Links;
  readonly pages: () => PageMessages;
  readonly prepare: (uri: ViewerUri, compare: boolean) => Promise<FileClip>;
}

export function workspaceFolderOf(vscode: Vscode): vs.Uri | undefined {
  const f = vscode.workspace.workspaceFolders;
  return f && f[0] ? f[0].uri : undefined;
}

/** Opening a video: the custom editor, a URL, an image sequence, the Explorer and folder-rail navigation. */
export class OpenFlow {
  private readonly railHandoffs = folderRail.createHandoffs();

  constructor(
    private readonly core: Core,
    private readonly deps: OpenFlowDeps,
  ) {}

  netOpts(): Readonly<Record<string, unknown>> {
    const {
      vscode,
      modules: { proxy },
    } = this.core;
    const h = vscode.workspace.getConfiguration('http');
    const cfg = {
      proxy: h.get<string>('proxy') || '',
      strictSSL: h.get<boolean>('proxyStrictSSL', true),
      env: process.env,
    };
    return { agentFor: proxy.agentFactory(cfg), proxyFor: (u: string) => proxy.proxyFor(u, cfg), maxHeight: 1080 };
  }

  async firstBytes(plan: HlsPlan, opts: Readonly<Record<string, unknown>>): Promise<Uint8Array | null> {
    const { urlsource } = this.core.modules;
    const pl = (plan as unknown as { readonly playlist: FirstPlaylist }).playlist;
    const s = pl.segments[0];
    if (!s || pl.encrypted) return Buffer.alloc(0);
    const get = async (url: string, range: PlaylistPart['range'], max: number): Promise<Buffer> => {
      const a = range ? range.start : 0;
      const n = range ? Math.min(range.len, max) : max;
      const r = await urlsource.fetchRange(url, a, a + n - 1, { ...opts, maxBody: 64 * 1024 * 1024 });
      return r.status === 200 ? r.body.subarray(a, a + n) : r.body;
    };
    const init = pl.map ? await get(pl.map.url, pl.map.range, 64 * 1024) : Buffer.alloc(0);
    return Buffer.concat([init, await get(s.url, s.range, 256 * 1024)]);
  }

  // The URL only ever comes from this input box (typed, pasted or picked), never from a command link or a page.
  async promptUrl(): Promise<string | undefined> {
    const {
      vscode,
      state,
      modules: { urlsource },
    } = this.core;
    const recent = urlsource.recentUrls(state);
    if (recent.length) {
      const NEW: vs.QuickPickItem & { readonly url?: string } = { label: '$(link) Enter a URL…', alwaysShow: true };
      const pick = await vscode.window.showQuickPick(
        [NEW, ...recent.map((u) => ({ label: urlsource.displayName(u), description: urlsource.redact(u), url: u }))],
        {
          placeHolder: 'Open a video URL: enter a new one or pick a recent one',
          matchOnDescription: true,
        },
      );
      if (!pick) return undefined;
      if (pick.url) return pick.url;
    }
    let clip = '';
    try {
      clip = (await vscode.env.clipboard.readText()).trim();
    } catch {
      clip = '';
    }
    const text = await vscode.window.showInputBox({
      title: 'Open Video URL',
      prompt:
        'A direct link to a video file (MP4, WebM, MKV…) or an HLS (.m3u8) / DASH (.mpd) stream. http:// and https:// only.',
      placeHolder: 'https://example.com/video.mp4',
      value: !urlsource.checkUrl(clip).error ? clip : '',
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? urlsource.checkUrl(v).error || null : null),
    });
    if (text === undefined || !text.trim()) return undefined;
    const c = urlsource.checkUrl(text);
    if (c.error) {
      fireAndLog(vscode.window.showWarningMessage(`Video Preview: ${c.error}`), 'toast', this.core.log);
      return undefined;
    }
    return c.url;
  }

  async openUrl(url: string, where: OpenTarget = 'active'): Promise<UnifiedViewer | null | undefined> {
    const {
      vscode,
      state,
      log,
      modules: { urlsource },
    } = this.core;
    const c = urlsource.checkUrl(url);
    if (c.error || !c.url) {
      fireAndLog(vscode.window.showWarningMessage(`Video Preview: ${String(c.error)}`), 'toast', this.core.log);
      return undefined;
    }
    await urlsource.rememberUrl(state, c.url);
    const column = videoColumn(where, vscode.ViewColumn);
    const name = urlsource.displayName(c.url);
    const panel = vscode.window.createWebviewPanel(
      URL_VIEW_TYPE,
      name,
      { viewColumn: column, preserveFocus: false },
      { retainContextWhenHidden: true, enableFindWidget: false },
    );
    setPanelIcon(panel, new vscode.ThemeIcon('globe'));
    if (where === 'window') {
      // The new panel is the active editor: move it (the webview moves with its context kept).
      try {
        await vscode.commands.executeCommand(MOVE_TO_NEW_WINDOW);
      } catch (e) {
        log(`open URL in a new window: ${messageOf(e)}`);
      }
    }
    const clip = sourceClip('url', c.url, { label: name, source: { url: c.url } });
    const viewer = await this.deps.viewers.show(panel, clip);
    log(`[${name}] URL tab opened (${where})`);
    return viewer;
  }

  async openLocalVideo(where: OpenTarget, clicked?: unknown): Promise<void> {
    const { vscode } = this.core;
    const activeInput = (): { readonly uri?: vs.Uri; readonly viewType?: string } | undefined =>
      tabGroupsOf(vscode)?.activeTabGroup.activeTab?.input as
        | { readonly uri?: vs.Uri; readonly viewType?: string }
        | undefined;
    let moving = false;
    try {
      const target =
        localVideoTarget(where, clicked, activeInput()?.uri ?? vscode.window.activeTextEditor?.document.uri) ??
        (await vscode.window.showOpenDialog(videoPickerOptions()))?.[0];
      if (target === undefined) return;
      if (!isLocalFile(target)) {
        fireAndLog(
          vscode.window.showWarningMessage('Video Preview: choose a local video file.'),
          'toast',
          this.core.log,
        );
        return;
      }
      if (where === 'window') {
        moving = true;
        const commands = await vscode.commands.getCommands(true);
        if (!commands.includes(MOVE_TO_NEW_WINDOW)) throw new Error('requires VS Code 1.85 or newer');
        moving = false;
      }
      const viewType = playerViewType(target);
      await vscode.commands.executeCommand('vscode.openWith', target, viewType, {
        viewColumn: videoColumn(where, vscode.ViewColumn),
        preview: false,
        preserveFocus: false,
      });
      if (where === 'window') {
        moving = true;
        // The move command acts on the active tab. Focus can change while openWith is running.
        const input = activeInput();
        if (input?.viewType !== viewType || input.uri?.toString() !== target.toString())
          throw new Error('the video tab is no longer active');
        await vscode.commands.executeCommand(MOVE_TO_NEW_WINDOW);
      }
    } catch (e) {
      const action = moving ? 'open the video in a new window' : 'open the video file';
      fireAndLog(
        vscode.window.showErrorMessage(`Video Preview: could not ${action}: ${messageOf(e)}`),
        'toast',
        this.core.log,
      );
    }
  }

  async openSequence(target: vs.Uri): Promise<UnifiedViewer | null> {
    const { vscode, log } = this.core;
    const seq = await findSequence(target.fsPath);
    if (!seq) {
      fireAndLog(
        vscode.window.showWarningMessage(
          'Video Preview: no numbered image sequence found there (needs at least two files like frame_0001.png).',
        ),
        'toast',
        log,
      );
      return null;
    }
    const facts = await sequenceFacts(seq, fpsOr(this.core.config().sequenceFps));
    log(`[${seq.name}] image sequence: ${seq.files.length} frames`);
    const panel = vscode.window.createWebviewPanel(SEQUENCE_VIEW_TYPE, seq.name, vscode.ViewColumn.Active, {
      retainContextWhenHidden: true,
    });
    setPanelIcon(panel, new vscode.ThemeIcon('device-camera-video'));
    const clip = sourceClip('sequence', path.join(seq.dir, seq.name), {
      label: seq.name,
      ...facts,
      hasAudio: false,
      source: seq,
    });
    return this.deps.viewers.show(panel, clip);
  }

  /** The custom editor: a video file's own tab, unless a burst, Add Mode or another viewer takes the video. */
  async resolveVideo(rawUri: vs.Uri, panel: vs.WebviewPanel): Promise<undefined> {
    const { vscode, log, switches } = this.core;
    const { viewers } = this.deps;
    const burst = this.deps.burst();
    if (switches.debug) log(`[${path.basename(rawUri.path)}] player resolve started`);
    const closed = viewers.closeWatch(panel);
    const frag = rawUri.fragment ? this.core.links.gotoFrom(rawUri.fragment) : null;
    const uri = rawUri.fragment ? rawUri.with({ fragment: '' }) : rawUri;
    const key = uri.toString();
    const goto = this.deps.links().takeGoto(key) || frag;
    // git:, vscode-vfs: and other virtual files: fsPath would name a different file (git: the working tree).
    if (!isViewable(uri)) {
      fireAndLog(
        vscode.window.showWarningMessage(
          `Video Preview: can't play ${rawUri.scheme}: files. Open the file from the Explorer instead.`,
        ),
        'toast',
        log,
      );
      systemClock.set(() => panel.dispose(), 0);
      return undefined;
    }
    // A folder navigation's tab is never taken by Open Together or Compare's Add Mode.
    const handoff = this.railHandoffs.take(fileKey(uri), panel.viewColumn);
    viewers.setPanelUri(panel, key);
    const burstable = !goto && !handoff && burst.noteOpen(uri, { panel });
    if (burstable && (await burst.holdOpen(uri))) return undefined;
    const taken = (): boolean => closed() || viewers.hasPanel(panel);
    if (taken()) return undefined;
    let clip: FileClip;
    try {
      clip = await this.deps.prepare(uri, false);
    } catch (e) {
      log(`cannot open ${path.basename(uri.fsPath)}: ${stackOf(e)}`);
      fireAndLog(
        vscode.window.showErrorMessage(
          `Video Preview: cannot open ${path.basename(uri.fsPath)}: ${codeOf(e) === 'ENOENT' ? 'the file does not exist' : messageOf(e)}`,
        ),
        'toast',
        log,
      );
      systemClock.set(() => panel.dispose(), 0);
      return undefined;
    }
    // A video can still join a burst while it is probed: that burst may be making this very tab its viewer.
    if (burstable && (await burst.verdict(uri))) return undefined;
    if (taken()) return undefined;
    if (!goto && !handoff) {
      const routed = viewers.sessions.routeOpen(clip);
      if (routed.captured) {
        log(`${clip.label} ${routed.added ? 'joined' : 'not added to'} ${routed.session.title}`);
        systemClock.set(() => panel.dispose(), 0);
        return undefined;
      }
    }
    const savedPos = goto || (handoff && handoff.fromAutoNext) ? null : await this.deps.pages().resumeAt(uri.fsPath);
    const openTarget: ViewerOpenTarget | null =
      goto || savedPos || handoff
        ? ({
            ...(goto ? { goto } : {}),
            ...(savedPos ? { savedPos } : {}),
            ...(handoff
              ? { railCarry: handoff.rail, railBrowse: handoff.browse, fromAutoNext: !!handoff.fromAutoNext }
              : {}),
          } as ViewerOpenTarget)
        : null;
    const viewer = await viewers.show(panel, clip, openTarget);
    if (viewer && switches.debug) log(`[${clip.label}] session resolved`);
    return undefined;
  }

  async openFolderFile(
    viewer: UnifiedViewer,
    targetPath: string,
    { rail = null, fromAutoNext = false }: { rail?: unknown; fromAutoNext?: boolean } = {},
  ): Promise<void> {
    const { vscode, log, switches } = this.core;
    const f = viewer.session.clips.find((c) => c.uri && (!c.kind || c.kind === 'file'));
    const local = vscode.Uri.file(targetPath);
    const uri = f && f.uri ? (f.uri as vs.Uri).with({ path: local.path, fragment: '', query: '' }) : local;
    const key = fileKey(uri);
    const column = viewer.panel.viewColumn;
    const carry = folderRail.sanitizeRailCarry(rail);
    const browse = carry.open && viewer.railDir ? viewer.railDir() : null;
    const intent = { rail: carry, fromAutoNext: !!fromAutoNext, browse };
    if (switches.debug)
      log(
        `[${viewer.session.title}] folder: open ${path.basename(targetPath)}${fromAutoNext ? ' (autoplay next)' : ''}`,
      );
    const open = this.deps.viewers.list().find((v) => {
      const only = v.session.clips[0];
      const u = only && (only.uri as ViewerUri | undefined);
      return (
        v !== viewer &&
        !v.disposed &&
        v.session.clips.length === 1 &&
        !!u &&
        fileKey(u) === key &&
        v.panel.viewColumn === column
      );
    });
    if (open) {
      open.panel.reveal?.(column, false);
      await open.railHandoff(intent);
      if (!viewer.disposed) viewer.panel.dispose?.();
      return;
    }
    const token = this.railHandoffs.register(key, column, intent);
    try {
      await vscode.commands.executeCommand('vscode.openWith', uri, playerViewType(uri), {
        viewColumn: column,
        preview: false,
      });
    } catch (e) {
      this.railHandoffs.drop(token);
      throw e;
    }
    if (!viewer.disposed) viewer.panel.dispose?.();
  }
}
