import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as vs from 'vscode';
import {
  collectFolderVideos,
  compareTargets,
  droppedVideos,
  getPickHook,
  pickRows,
  pushRecent,
  VIDEO_EXT as COMPARE_VIDEO_EXT,
  type PickItem,
} from '../comparepick';
import * as folderRail from '../folder-rail';
import { isLocalVideo } from '../framelink';
import { VIDEO_EXT, videoPickerOptions } from '../open-video';
import type { GotoTarget } from '../unified-session';
import { isViewable } from '../unified-viewer';
import { PREPARE_LIMIT, settleBounded } from '../viewer/clip-loader';
import type { FileClip, UnifiedViewer, ViewerUri } from '../viewer/ports';
import { linkWebview, setPanelIcon, symlinkType, tabGroupsOf, toUri, type Vscode } from '../vscode/api';
import { COMPARE_VIEW_TYPE, FS_SCHEMES } from './burst-capture';
import type { Core } from './core';
import { messageOf } from './errors';
import { clampMaxVideos } from './media-js';
import { fileKey, type ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

const RECENT_KEY = 'videoPreviewEnhanced.compareRecent';
const WORKSPACE_VIDEOS = '**/*.{avi,mkv,mov,wmv,flv,mpg,mpeg,m2ts,mts,3gp,ogv,m4v,vob,divx,asf,mxf,y4m,mp4,webm}';

interface PickEntry extends vs.QuickPickItem {
  readonly browse?: boolean;
  readonly explorer?: boolean;
  readonly uri?: string | undefined;
}

export interface CompareCommandsDeps {
  readonly viewers: ViewerRegistry;
  readonly prepare: (uri: ViewerUri, compare: boolean) => Promise<FileClip>;
}

export const maxVideosOf = (vscode: Vscode): number =>
  clampMaxVideos(vscode.workspace.getConfiguration('videoPreviewEnhanced').get('compare.maxVideos'));

/** Compare: from a selection, a folder, a list or a link; adding to the open Compare; the video picker. */
export class CompareCommands {
  private testCompareFiles: vs.Uri[] | undefined;

  constructor(
    private readonly core: Core,
    private readonly deps: CompareCommandsDeps,
  ) {}

  maxVideos(): number {
    return maxVideosOf(this.core.vscode);
  }

  /** Debug: the files the next picker returns. */
  setTestFiles(files: vs.Uri[] | undefined): void {
    this.testCompareFiles = files;
  }

  private async prepareUris(uris: readonly ViewerUri[]): Promise<FileClip[]> {
    const viewable = uris.filter(isViewable);
    const settled = await settleBounded(viewable, PREPARE_LIMIT, (u) => this.deps.prepare(u, true));
    return settled.flatMap((r, i) => {
      if (r.status === 'fulfilled') return [r.value];
      this.core.log(`compare: cannot open ${path.basename(viewable[i]?.fsPath ?? '')}: ${messageOf(r.reason)}`);
      return [];
    });
  }

  private rememberRecent(uris: readonly ViewerUri[]): void {
    let recent = this.core.state.get<string[]>(RECENT_KEY) || [];
    for (const u of uris) recent = pushRecent(recent, u.toString());
    fireAndLog(this.core.state.update(RECENT_KEY, recent), 'state update', this.core.log);
  }

  async openCompare(
    uris: readonly ViewerUri[],
    { goto = null, allowDuplicate = false }: { goto?: GotoTarget | null; allowDuplicate?: boolean } = {},
  ): Promise<UnifiedViewer | null> {
    const { vscode, log } = this.core;
    const max = this.maxVideos();
    if (uris.length > max)
      fireAndLog(
        vscode.window.showWarningMessage(`Video Preview: compare shows up to ${max} videos; showing the first ${max}.`),
        'toast',
        log,
      );
    const [first, ...rest] = await this.prepareUris(uris.slice(0, max));
    if (!first) {
      fireAndLog(vscode.window.showWarningMessage('Video Preview: none of these videos can be opened.'), 'toast', log);
      return null;
    }
    const clips = [first, ...rest];
    log(`compare: ${clips.map((c) => c.label).join(' <-> ')}`);
    this.rememberRecent(uris.slice(0, max));
    const panel = vscode.window.createWebviewPanel(
      COMPARE_VIEW_TYPE,
      clips.map((c) => c.label).join(' · '),
      vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    );
    setPanelIcon(panel, new vscode.ThemeIcon('split-horizontal'));
    return this.deps.viewers.show(panel, first, goto ? { goto } : null, rest, { allowDuplicate });
  }

  async addToViewer(viewer: UnifiedViewer, uris: readonly ViewerUri[]): Promise<UnifiedViewer> {
    const have = new Set(
      viewer.session.clips
        .map((c) => c.uri)
        .filter((u): u is ViewerUri => !!u)
        .map(fileKey),
    );
    const fresh = uris.filter(
      (u, i) => !have.has(fileKey(u)) && uris.findIndex((x) => fileKey(x) === fileKey(u)) === i,
    );
    if (!fresh.length) {
      viewer.post({ type: 'toast', text: 'Already in Compare', ms: 2500 });
      return viewer;
    }
    const room = Math.max(0, viewer.session.maxVideos - viewer.session.clips.length);
    if (fresh.length > room) {
      const skipped = fresh.length - room;
      fireAndLog(
        this.core.vscode.window.showInformationMessage(
          `Video Preview: skipped ${skipped} video${skipped === 1 ? '' : 's'} because Compare is full.`,
        ),
        'toast',
        this.core.log,
      );
      fresh.length = room;
    }
    for (const u of fresh) {
      try {
        await viewer.addUri(u);
      } catch (e) {
        this.core.log(`compare: cannot add ${path.basename(u.fsPath)}: ${messageOf(e)}`);
      }
    }
    this.rememberRecent(fresh);
    viewer.panel.reveal?.(undefined, false);
    return viewer;
  }

  private async selectionVideos(uri: unknown): Promise<vs.Uri[]> {
    const { vscode, log } = this.core;
    if (!(uri instanceof vscode.Uri) || !FS_SCHEMES.has(uri.scheme)) return [];
    try {
      const dir = vscode.FileType.Directory;
      const stat = await vscode.workspace.fs.stat(uri);
      if (!(stat.type & dir)) return COMPARE_VIDEO_EXT.test(uri.path) ? [uri] : [];
      return await collectFolderVideos<vs.Uri>(
        uri,
        (folder) => Promise.resolve(vscode.workspace.fs.readDirectory(folder)),
        (folder, name) => vscode.Uri.joinPath(folder, name),
        {
          dir,
          symlink: symlinkType(vscode),
          stat: (u) => Promise.resolve(vscode.workspace.fs.stat(u)),
          realPath: (u) =>
            FS_SCHEMES.has(u.scheme) && u.fsPath ? fs.promises.realpath(u.fsPath) : Promise.resolve(u.toString()),
          key: fileKey,
          log: (m) => log(`compare folder: ${m}`),
        },
      );
    } catch (e) {
      log(`compare selection ${uri.toString()}: ${messageOf(e)}`);
      return [];
    }
  }

  async compareSelection(uri: vs.Uri | undefined, uris: readonly vs.Uri[] | undefined): Promise<UnifiedViewer | null> {
    const { viewers } = this.deps;
    const groups = tabGroupsOf(this.core.vscode)?.all as Parameters<typeof compareTargets<unknown>>[2];
    const selection = compareTargets<unknown>(
      uri,
      uris,
      groups,
      (u) => COMPARE_VIDEO_EXT.test((u as ViewerUri).path ?? ''),
      (u) => fileKey(u as ViewerUri),
    );
    const videos = (await Promise.all(selection.map((u) => this.selectionVideos(u)))).flat();
    if (!videos.length) {
      fireAndLog(
        this.core.vscode.window.showInformationMessage('Video Preview: no videos in the selection.'),
        'toast',
        this.core.log,
      );
      return null;
    }
    const single = viewers.active();
    const target = viewers.recentCompare() || (single && viewers.isFileViewer(single) ? single : null);
    if (target) return this.addToViewer(target, videos);
    const viewer = await this.openCompare(videos);
    if (viewer && viewer.session.clips.length === 1) viewer.session.setCapture(true);
    return viewer;
  }

  async compareList(uri: vs.Uri | undefined, uris: readonly vs.Uri[] | undefined): Promise<UnifiedViewer | null> {
    const { vscode } = this.core;
    const list = (uris && uris.length ? uris : uri ? [uri] : []).filter((u) => COMPARE_VIDEO_EXT.test(u.path));
    if (list.length >= 2) return this.openCompare(list, { allowDuplicate: true });
    const a =
      list[0] ||
      this.deps.viewers.activeVideo() ||
      ((await this.pickVideos('Compare: video A', undefined, false)) || [])[0];
    if (!a) return null;
    const b = ((await this.pickVideos(
      `Compare with ${path.basename(a.fsPath)} (B)`,
      vscode.Uri.joinPath(toUri(a), '..'),
      false,
    )) || [])[0];
    return b ? this.openCompare([a, b]) : null;
  }

  async compareWith(uri: vs.Uri | undefined): Promise<UnifiedViewer | null> {
    const { vscode } = this.core;
    const a =
      uri ||
      this.deps.viewers.activeVideo() ||
      ((await this.pickVideos('Compare: video A', undefined, false)) || [])[0];
    if (!a) return null;
    const more = await this.pickVideos(
      `Compare with ${path.basename(a.fsPath)}`,
      vscode.Uri.joinPath(toUri(a), '..'),
      true,
    );
    const files = (more || []).filter((u) => FS_SCHEMES.has(u.scheme) && fileKey(u) !== fileKey(a));
    if (!files.length) return null;
    const v = this.deps.viewers.viewerOf(a);
    return v ? this.addToViewer(v, files) : this.openCompare([a, ...files]);
  }

  private async pickItems(a: ViewerUri | null, folderUri: ViewerUri | undefined): Promise<PickEntry[]> {
    const { vscode, state } = this.core;
    const dir = folderUri ? toUri(folderUri) : a ? vscode.Uri.joinPath(toUri(a), '..') : null;
    let folder: string[] = [];
    if (dir) {
      try {
        folder = (await vscode.workspace.fs.readDirectory(dir))
          .filter(([, ty]) => ty !== 2)
          .map(([n]) => vscode.Uri.joinPath(dir, n).toString());
      } catch {
        folder = [];
      }
    }
    let workspace: string[] = [];
    try {
      workspace = (await vscode.workspace.findFiles(WORKSPACE_VIDEOS, '**/node_modules/**', 300)).map((u) =>
        u.toString(),
      );
    } catch {
      workspace = [];
    }
    return pickRows({
      current: a ? a.toString() : '',
      folder,
      workspace,
      recent: state.get<string[]>(RECENT_KEY) || [],
    }).map(
      (r): PickEntry =>
        r.kind === 'sep'
          ? { kind: vscode.QuickPickItemKind.Separator, label: r.label }
          : {
              label:
                r.kind === 'browse'
                  ? '$(folder-opened) Browse…'
                  : r.kind === 'explorer'
                    ? '$(list-tree) Click videos in the Explorer…'
                    : r.label,
              browse: r.kind === 'browse',
              explorer: r.kind === 'explorer',
              uri: r.uri,
              description:
                r.uri && !folder.includes(r.uri) ? vscode.workspace.asRelativePath(vscode.Uri.parse(r.uri), false) : '',
            },
    );
  }

  async pickVideos(label: string, defaultUri: ViewerUri | undefined, many: boolean): Promise<vs.Uri[] | undefined> {
    const { vscode } = this.core;
    const hook = getPickHook();
    if (hook) {
      const chosen = (await hook((await this.pickItems(this.deps.viewers.activeVideo(), defaultUri)) as PickItem[])) as
        | { readonly uri?: unknown; readonly browse?: boolean }
        | null
        | undefined;
      if (chosen && typeof chosen.uri === 'string' && chosen.uri) return [vscode.Uri.parse(chosen.uri)];
      if (!chosen || !chosen.browse) return undefined;
    }
    const files = this.testCompareFiles;
    this.testCompareFiles = undefined;
    if (files) return files;
    return vscode.window.showOpenDialog({
      canSelectMany: !!many,
      openLabel: label,
      defaultUri: defaultUri ? toUri(defaultUri) : undefined,
      filters: videoPickerOptions().filters,
    });
  }

  async addToCompareFromPlayer(uri: vs.Uri | undefined): Promise<UnifiedViewer | null> {
    const video = uri || this.deps.viewers.activeVideo();
    if (!video || !FS_SCHEMES.has(video.scheme) || !COMPARE_VIDEO_EXT.test(video.path ?? '')) return null;
    const compare = this.deps.viewers.recentCompare();
    return compare ? this.addToViewer(compare, [video]) : null;
  }

  async compareFolderRow(viewer: UnifiedViewer, folderUri: ViewerUri | null | undefined): Promise<void> {
    if (!folderUri || !FS_SCHEMES.has(folderUri.scheme)) return;
    const videos = await this.selectionVideos(folderUri);
    if (viewer.disposed) return;
    const max = this.maxVideos();
    const comparing = viewer.session.clips.length >= 2;
    const plan = folderRail.planFolderCompare({
      videoKeys: videos.map(fileKey),
      compareKeys: comparing
        ? viewer.session.clips
            .map((c) => c.uri)
            .filter((u): u is ViewerUri => !!u)
            .map(fileKey)
        : null,
      max,
    });
    const name = path.basename(folderUri.fsPath);
    const say = (text: string): void => viewer.post({ type: 'toast', text, ms: 3000 });
    const byKey = new Map(videos.map((u) => [fileKey(u), u]));
    const uris = plan.keys.map((k) => byKey.get(k)).filter((u): u is vs.Uri => !!u);
    this.core.log(`compare: folder rail: ${name} (${videos.length} videos) -> ${plan.action}`);
    if (plan.action === 'open') {
      const only = viewer.session.clips[0];
      const [first, ...rest] = await this.prepareUris(uris);
      if (!first || viewer.disposed) return;
      if (!only || !viewer.session.replaceClip(only.id, first)) viewer.session.addClip(first, { compare: true });
      for (const c of rest) viewer.session.addClip(c, { compare: true });
      this.core.log(`compare: ${[first, ...rest].map((c) => c.label).join(' <-> ')}`);
      if (plan.skipped) say(`Compare shows up to ${max} videos: the first ${max} of ${name}`);
      return;
    }
    if (plan.action === 'add') {
      await this.addToViewer(viewer, uris);
      say(`Added ${uris.length} from ${name} to Compare${plan.skipped ? `; Compare is full (${max} videos)` : ''}`);
      return;
    }
    say(
      plan.action === 'few'
        ? comparing
          ? `No videos in ${name}`
          : `${name} has fewer than 2 videos to compare`
        : plan.action === 'full'
          ? `Compare is full (${max} videos)`
          : `The videos of ${name} are in Compare already`,
    );
  }

  async addDropped(viewer: UnifiedViewer, dropped: readonly unknown[]): Promise<UnifiedViewer | undefined> {
    const { vscode, links } = this.core;
    if (!this.deps.viewers.isFileViewer(viewer)) return undefined;
    const authority = links.remoteAuthority(linkWebview(viewer.panel.webview));
    const files = droppedVideos(dropped.filter((x): x is string => typeof x === 'string').slice(0, 20))
      .map((s) => {
        try {
          const u = vscode.Uri.parse(s);
          if (u.scheme !== 'vscode-remote') return u;
          if (authority && u.authority === authority) return u.with({ scheme: 'file', authority: '' });
          return null;
        } catch {
          return null;
        }
      })
      .filter((u): u is vs.Uri => !!u && isLocalVideo(u, VIDEO_EXT));
    return files.length ? this.addToViewer(viewer, files) : undefined;
  }
}
