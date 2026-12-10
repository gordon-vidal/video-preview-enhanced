import * as path from 'node:path';
import type * as vs from 'vscode';
import {
  BURST_WINDOW_MS,
  createBurst,
  leftoverTabs,
  type Burst,
  type BurstCollector,
  type BurstSource,
} from '../burst';
import { VIDEO_EXT as COMPARE_VIDEO_EXT } from '../comparepick';
import { systemClock, type TimerHandle } from '../platform/clock';
import type { UnifiedSession } from '../unified-session';
import { isViewable } from '../unified-viewer';
import type { FileClip, PanelPort, UnifiedViewer, ViewerUri } from '../viewer/ports';
import { setPanelIcon, tabGroupsOf } from '../vscode/api';
import type { Core } from './core';
import { messageOf, stackOf } from './errors';
import type { ViewerRegistry } from './viewer-registry';
import { bestEffort, fireAndLog } from '../best-effort';

export const COMPARE_VIEW_TYPE = 'videoPreviewEnhanced.compare';
export const FS_SCHEMES: ReadonlySet<string> = new Set(['file', 'vscode-remote']);
// Opens VS Code delivered together are all noted within one macrotask; a burst gives up after 10 s.
const BURST_VERDICT_MS = 10000;

interface TabInputLike {
  readonly uri?: vs.Uri;
  readonly viewType?: unknown;
}

export const inputOf = (tab: vs.Tab | undefined): TabInputLike =>
  (tab && tab.input && typeof tab.input === 'object' ? tab.input : {}) as TabInputLike;

export const isPlayerTab = (tab: vs.Tab | undefined): boolean => {
  const inp = inputOf(tab);
  return !!(inp.uri && typeof inp.viewType === 'string' && inp.viewType.startsWith('videoPreviewEnhanced.'));
};

type Opened = BurstCollector<ViewerUri, PanelPort, vs.Tab>;

export interface BurstCaptureDeps {
  readonly viewers: ViewerRegistry;
  readonly prepare: (uri: ViewerUri, compare: boolean) => Promise<FileClip>;
  readonly maxVideos: () => number;
}

/** "Open together": videos opened in one gesture become one Compare; and Add Mode takes videos opened elsewhere. */
export class BurstCapture {
  private readonly burst: Opened;
  private readonly capturedTabs = new WeakSet<vs.Tab>();
  private captureCheck: ReturnType<typeof setImmediate> | null = null;

  constructor(
    private readonly core: Core,
    private readonly deps: BurstCaptureDeps,
  ) {
    const windowMs = core.switches.burstMs() || BURST_WINDOW_MS;
    this.burst = createBurst<ViewerUri, PanelPort, vs.Tab>({
      windowMs,
      max: deps.maxVideos,
      onBurst: (b) => this.openBurst(b),
      log: core.log,
    });
  }

  private openTogether(): boolean {
    return (
      this.core.vscode.workspace.getConfiguration('videoPreviewEnhanced').get<boolean>('compare.openTogether', true) !==
      false
    );
  }

  noteOpen(uri: ViewerUri | undefined, source: BurstSource<PanelPort, vs.Tab>): boolean {
    if (
      !uri ||
      !isViewable(uri) ||
      !COMPARE_VIDEO_EXT.test(uri.path ?? '') ||
      !this.openTogether() ||
      this.deps.viewers.sessions.capturing()
    )
      return false;
    this.burst.add(uri.toString(), uri, source);
    return true;
  }

  /** One macrotask first, so opens VS Code delivered together are all noted. */
  async holdOpen(uri: ViewerUri): Promise<boolean> {
    if (!this.burst.waiting) return false;
    await new Promise((done) => setImmediate(done));
    return this.verdict(uri);
  }

  async verdict(uri: ViewerUri): Promise<boolean> {
    const held = this.burst.wait(uri.toString());
    if (!held) return false;
    let timer: TimerHandle | undefined;
    const cap = new Promise<boolean>((r) => {
      timer = systemClock.set(() => r(false), BURST_VERDICT_MS);
    });
    return Promise.race([held, cap]).finally(() => systemClock.clear(timer));
  }

  private closeTab(tab: vs.Tab): void {
    const groups = tabGroupsOf(this.core.vscode);
    bestEffort(() => groups?.close(tab));
  }

  private async captureOpened(uri: vs.Uri, tab: vs.Tab, target: UnifiedSession): Promise<void> {
    let clip;
    try {
      clip = await this.deps.prepare(uri, true);
    } catch (e) {
      this.core.log(`capture: cannot open ${path.basename(uri.fsPath)}: ${messageOf(e)}`);
      return;
    }
    if (target.disposed || !target.shouldCapture() || this.deps.viewers.sessions.capturing() !== target) return;
    const added = target.addClip(clip);
    this.core.log(`${clip.label} ${added ? 'joined' : 'not added to'} ${target.title} (from another editor)`);
    this.closeTab(tab);
  }

  private checkCaptureEditor(): void {
    const { viewers } = this.deps;
    const capturing = viewers.list().filter((v) => !v.disposed && v.session.capture);
    if (!capturing.length) return;
    const group = tabGroupsOf(this.core.vscode)?.activeTabGroup;
    const tab = group && group.activeTab;
    if (!group || !tab || this.capturedTabs.has(tab)) return;
    // The viewer's own tab, by identity: its panel's `active` can lag the tab events (a captured tab just closed).
    const own = (v: UnifiedViewer): boolean => {
      if (group.viewColumn !== undefined && v.panel.viewColumn !== undefined && group.viewColumn !== v.panel.viewColumn)
        return false;
      const inp = inputOf(tab);
      if (inp.uri) return isPlayerTab(tab) && inp.uri.toString() === viewers.panelUri(v.panel);
      // Compare / URL / sequence panels: a webview tab (VS Code prefixes its view type) with the panel's title.
      return (
        typeof inp.viewType === 'string' &&
        inp.viewType.includes('videoPreviewEnhanced.') &&
        tab.label === v.panel.title
      );
    };
    for (const v of capturing) {
      if (v.panel.active || own(v)) continue;
      viewers.stopCapture(v, 'switched editor');
    }
  }

  // Tab and webview notifications arrive in either order: a new video tab gets first refusal.
  private scheduleCaptureCheck(): void {
    if (this.captureCheck) return;
    this.captureCheck = setImmediate(() => {
      this.captureCheck = null;
      this.checkCaptureEditor();
    });
  }

  watchTabs(subscriptions: { push(d: vs.Disposable): unknown }): void {
    const groups = tabGroupsOf(this.core.vscode);
    if (!groups || typeof groups.onDidChangeTabs !== 'function') return;
    const previewState = new WeakMap<vs.Tab, boolean>();
    for (const group of groups.all || [])
      for (const tab of group.tabs || []) if (isPlayerTab(tab)) previewState.set(tab, tab.isPreview);
    subscriptions.push(
      groups.onDidChangeTabs((e) => {
        for (const tab of e.closed || []) previewState.delete(tab);
        for (const tab of e.changed || []) {
          if (!isPlayerTab(tab)) {
            previewState.delete(tab);
            continue;
          }
          // Enter / Open With on a selection pins the single click's preview tab instead of opening a new one.
          if (previewState.get(tab) === true && tab.isPreview === false)
            this.noteOpen(inputOf(tab).uri, { tab, changed: true });
          previewState.set(tab, tab.isPreview);
        }
        for (const tab of e.opened || []) {
          const uri = inputOf(tab).uri;
          if (!uri) continue;
          const video = FS_SCHEMES.has(uri.scheme) && COMPARE_VIDEO_EXT.test(uri.path);
          const target = video ? this.deps.viewers.sessions.capturing() : null;
          if (target) this.capturedTabs.add(tab);
          if (isPlayerTab(tab)) {
            previewState.set(tab, tab.isPreview);
            this.noteOpen(uri, { tab });
            continue;
          }
          if (target)
            this.captureOpened(uri, tab, target).catch((err: unknown) =>
              this.core.log(`capture failed: ${stackOf(err)}`),
            );
        }
        this.scheduleCaptureCheck();
      }),
    );
    if (typeof groups.onDidChangeTabGroups === 'function')
      subscriptions.push(groups.onDidChangeTabGroups(() => this.scheduleCaptureCheck()));
  }

  private closeBurstTabs(
    viewer: UnifiedViewer,
    items: Burst<ViewerUri, PanelPort, vs.Tab>['items'],
    viewColumn: number | undefined,
  ): void {
    const groups = tabGroupsOf(this.core.vscode);
    if (!groups) return;
    const own = this.deps.viewers.panelUri(viewer.panel);
    const ownColumn = viewer.panel.viewColumn;
    const isOwn = (tab: vs.Tab): boolean => {
      const uri = inputOf(tab).uri;
      const column = (tab.group as Partial<vs.TabGroup> | undefined)?.viewColumn;
      return (
        !!own &&
        !!uri &&
        uri.toString() === own &&
        (column === undefined || ownColumn === undefined || column === ownColumn)
      );
    };
    const tabs = new Set(items.flatMap((it) => it.tabs));
    for (const tab of leftoverTabs(
      groups.all || [],
      items.map((it) => it.key),
      viewColumn ?? ownColumn,
    ))
      tabs.add(tab);
    for (const tab of tabs) if (!isOwn(tab)) this.closeTab(tab);
  }

  private async openBurst({ items, extra, viewColumn }: Burst<ViewerUri, PanelPort, vs.Tab>): Promise<boolean> {
    const { vscode, log } = this.core;
    const { viewers } = this.deps;
    const currentPanels = (): PanelPort[] => items.flatMap((it) => it.panels);
    const hostOf = (): UnifiedViewer | null =>
      currentPanels()
        .map((p) => viewers.ofPanel(p))
        .find((v) => v && !v.disposed) || null;
    let host = hostOf();
    const clips: FileClip[] = [];
    for (const it of items) {
      if (host && host.session.clips.some((c) => c.uri && c.uri.toString() === it.key)) continue;
      try {
        clips.push(await this.deps.prepare(it.uri, true));
      } catch (e) {
        log(`open together: cannot open ${path.basename(it.uri.fsPath)}: ${messageOf(e)}`);
      }
    }
    host = host || hostOf();
    const [first, ...rest] = clips;
    if (!host && clips.length < 2) return false;
    if (host && (!clips.length || host.session.clips.length + clips.length > host.session.maxVideos)) return false;
    const panels = currentPanels();
    let viewer = host;
    if (viewer) {
      for (const c of clips) viewer.session.addClip(c, { compare: true });
    } else if (first && panels[0]) {
      viewer = await viewers.show(panels[0], first, null, rest, { join: true });
    } else if (first) {
      // Tab events can fire before VS Code resolves any custom editor (e.g. several videos dropped in the editor area).
      const panel = vscode.window.createWebviewPanel(
        COMPARE_VIEW_TYPE,
        clips.map((c) => c.label).join(' · '),
        viewColumn ?? vscode.ViewColumn.Active,
        { retainContextWhenHidden: true },
      );
      setPanelIcon(panel, new vscode.ThemeIcon('split-horizontal'));
      viewer = await viewers.show(panel, first, null, rest);
    }
    if (!viewer) return false;
    for (const p of currentPanels()) if (p !== viewer.panel) bestEffort(() => p.dispose?.());
    this.closeBurstTabs(viewer, items, viewColumn);
    log(
      `${viewer.session.clips.length} videos opened together -> one compare${extra.length ? `, ${extra.length} more stay as tabs` : ''}`,
    );
    if (extra.length)
      fireAndLog(
        vscode.window.showWarningMessage(
          `Video Preview: compare shows up to ${this.deps.maxVideos()} videos; the other ${extra.length} stay open as they are.`,
        ),
        'toast',
        log,
      );
    return true;
  }

  dispose(): void {
    this.burst.cancel();
    if (this.captureCheck) {
      clearImmediate(this.captureCheck);
      this.captureCheck = null;
    }
  }
}
