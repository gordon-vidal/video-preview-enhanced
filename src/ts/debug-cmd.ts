// VPE_LOG only, never a setting: a workspace could point it at any file and run commands.
import { setTimeout as sleep } from 'node:timers/promises';
import type { Disposable } from './disposable';

// Opening files and closing editors only: never commands that change settings or install things.
export const DEBUG_COMMANDS: ReadonlySet<string> = new Set([
  'videoPreviewEnhanced.openWith', 'videoPreviewEnhanced.playSequence', 'videoPreviewEnhanced.compareWith',
  'videoPreviewEnhanced.addToCompareFromPlayer',
  'videoPreviewEnhanced.showLog', 'workbench.action.closeActiveEditor', 'workbench.action.closeAllEditors', 'workbench.action.reloadWindow',
  'videoPreviewEnhanced.loadSubtitles', 'notifications.clearAll', 'videoPreviewEnhanced.exportRange', 'videoPreviewEnhanced.addFromExplorer', 'videoPreviewEnhanced.stopAddFromExplorer', 'workbench.files.action.refreshFilesExplorer',
  'videoPreviewEnhanced.exportVideoRange', 'videoPreviewEnhanced.exportCompareVideoRange',
]);

/** A vscode.Uri as this module sees it: only ever created by `Uri.file` / `Uri.parse` and handed on. */
export type DebugUri = object;

/** One line of the `.cmd` file after JSON parsing: free-form, so every field is narrowed where it is read. */
export type DebugCommand = Readonly<Record<string, unknown>>;

export interface DebugClip {
  readonly id?: unknown;
  readonly uri?: DebugUri | undefined;
  readonly kind?: string | undefined;
}

/** A frame-server channel (src/frameserver.js Channel) as the bench uses it. */
export interface DebugChannel {
  readonly connected: boolean;
  readonly buffered: number;
  urls(): Readonly<Record<'http' | 'ws', string>>;
  sendFrame(kind: number, t: number, w: number, h: number, ys: number, payload: Uint8Array): unknown;
  sendEnd(gen: number): unknown;
  onDrain(callback: () => void): void;
  close(): void;
}

export interface DebugChannelOptions {
  readonly origin: string;
  readonly expiresIn: number;
  readonly onClose: () => void;
  readonly onConnect: () => void;
  readonly onLost: () => void;
}

export interface DebugFrameserver {
  readonly Channel: new (options: DebugChannelOptions) => DebugChannel;
}

export interface DebugRemoteStream {
  readonly proc?: { kill(signal: string): unknown } | null | undefined;
}

export interface DebugRemotestream {
  readonly RemoteStream: abstract new (...args: never[]) => DebugRemoteStream;
}

export interface DebugViewer {
  readonly disposed: boolean;
  readonly session: {
    readonly title?: string | undefined;
    readonly clips: readonly DebugClip[];
  };
  readonly framePort?: unknown;
  readonly webviewOrigin?: string | undefined;
  readonly benchChannels?: Set<DebugChannel> | undefined;
  testPickSubtitles?: DebugUri[];
  post(message: Readonly<Record<string, unknown>>): void;
  addUri(uri: DebugUri, options: { readonly allowDuplicate: boolean }): Promise<unknown>;
  debugState(): unknown;
  decoderOf(clipId: unknown): unknown;
}

export interface DebugFs {
  watchFile(file: string, options: { readonly interval: number }, listener: () => void): void;
  unwatchFile(file: string): void;
  readFile(file: string, encoding: 'utf8', callback: (error: Error | null, text: string) => void): void;
  writeFileSync(file: string, data: string): void;
}

export interface DebugMemento {
  keys(): readonly string[];
  update(key: string, value: unknown): PromiseLike<void>;
}

export interface DebugContext {
  readonly globalState: DebugMemento;
  readonly workspaceState?: DebugMemento | undefined;
  readonly subscriptions: Disposable[];
}

interface DebugTab {
  readonly label: string;
  readonly isActive: boolean;
  readonly input?: unknown;
}

export interface DebugVscode {
  readonly Uri: { file(path: string): DebugUri; parse(value: string): DebugUri };
  readonly ConfigurationTarget: { readonly Global: unknown };
  readonly commands: { executeCommand(command: string, ...args: unknown[]): PromiseLike<unknown> };
  readonly workspace: {
    getConfiguration(): {
      inspect?(section: string): { readonly globalValue?: unknown } | undefined;
      update(section: string, value: unknown, target: unknown): PromiseLike<void>;
    };
  };
  readonly env: {
    readonly clipboard: { readText(): PromiseLike<string>; writeText(text: string): PromiseLike<void> };
  };
  readonly window: {
    readonly tabGroups?: { readonly all: readonly { readonly tabs: readonly DebugTab[] }[] } | undefined;
    readonly activeTextEditor?: { readonly document: { getText(): string } } | undefined;
  };
}

export interface PickEntry {
  readonly label: string;
  readonly uri?: unknown;
}

export interface DebugCommandDeps {
  readonly vscode: DebugVscode;
  readonly fs: DebugFs;
  readonly log: (message: string) => void;
  readonly logFile: string;
  readonly viewers: Iterable<DebugViewer>;
  readonly frameserver: DebugFrameserver;
  readonly remotestream: DebugRemotestream;
  readonly setPickHook: (hook: ((items: PickEntry[]) => Promise<unknown>) | null) => void;
  readonly openUrl: (context: DebugContext, url: string, where: string) => Promise<unknown>;
  readonly openLink: (uri: DebugUri) => Promise<unknown>;
  readonly popupShown?: () => number;
  readonly onboardingDecisions?: () => number;
  readonly onboardingPending?: () => boolean;
  readonly resetOffers?: () => void;
  readonly resetLinkSimulator?: () => void;
  readonly linkStats?: () => unknown;
  readonly resetTools: () => void;
  readonly setCompareFiles: (files: DebugUri[] | undefined) => void;
  readonly replaceClip?: (viewer: DebugViewer, index: number, uri: DebugUri) => Promise<unknown>;
}

export interface DebugCommands {
  install(context: DebugContext): void;
  benchFrameServer(command: DebugCommand): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const messageOf = (e: unknown): string => {
  const message = typeof e === 'object' && e !== null && 'message' in e ? e.message : undefined;
  return String(message || e);
};

const stackOf = (e: unknown): string => {
  const stack = typeof e === 'object' && e !== null && 'stack' in e ? e.stack : undefined;
  return String(stack || e);
};

const viewTypeOf = (input: unknown): unknown =>
  typeof input === 'object' && input !== null && 'viewType' in input ? input.viewType : undefined;

const listOf = (value: unknown, what: string): unknown[] => {
  if (!Array.isArray(value)) throw new TypeError(`${what}: a list was expected`);
  return value;
};

export function createDebugCommands(deps: DebugCommandDeps): DebugCommands {
  const { vscode, fs, log, logFile, viewers, frameserver, remotestream, setPickHook, openUrl, openLink, resetTools, setCompareFiles } = deps;
  const fileUri = (path: unknown): DebugUri => {
    if (typeof path !== 'string') throw new TypeError('a file path was expected');
    return vscode.Uri.file(path);
  };
  const fileUris = (paths: unknown, what: string): DebugUri[] => listOf(paths, what).map(fileUri);
  const nameOf = (v: DebugViewer): string => String(v.session && v.session.title || '');
  const named = (c: DebugCommand): DebugViewer[] =>
    [...viewers].filter((v) => !v.disposed && (!c.name || nameOf(v).includes(String(c.name))));
  const comparing = (): DebugViewer[] => [...viewers].filter((v) => !v.disposed && v.session.clips.length >= 2);
  const tabLists = (): { label: string; active: boolean; viewType: unknown }[][] =>
    (vscode.window.tabGroups?.all ?? []).map((g) => g.tabs.map((t) => ({ label: t.label, active: t.isActive, viewType: viewTypeOf(t.input) })));

  function benchFrameServer(c: DebugCommand): void {
    if (c.benchFs !== 'http' && c.benchFs !== 'ws') return;
    const mode = c.benchFs;
    const size = Number(c.size) || 3110400;
    const count = Number(c.count) || 60;
    let data: Uint8Array | undefined;
    for (const sess of named(c)) {
      const channels = sess.benchChannels;
      const origin = sess.webviewOrigin;
      if (!sess.framePort || !origin || !channels) continue;
      data ||= Buffer.alloc(size, 7);
      const payload = data;
      const ch: DebugChannel = new frameserver.Channel({
        origin,
        expiresIn: 60000,
        onClose: () => channels.delete(ch),
        onConnect: () => {
          let i = 0;
          const pump = (): void => {
            while (i < count && ch.connected) {
              ch.sendFrame(0, i / 30, 0, 0, 0, payload);
              i++;
              if (ch.buffered > 4 * size) { ch.onDrain(pump); return; }
            }
            if (i >= count) ch.sendEnd(0);
          };
          pump();
        },
        onLost: () => ch.close(),
      });
      channels.add(ch);
      const urls = ch.urls();
      sess.post({ type: 'benchFs', mode, url: urls[mode], count, size });
    }
  }

  function install(context: DebugContext): void {
    if (!logFile) return;
    const cmdFile = `${logFile}.cmd`;
    let seen = 0;
    const lifetime = new AbortController();
    let savedClipboard: string | undefined;
    const restoreClipboard = async (): Promise<void> => {
      if (savedClipboard === undefined) return;
      await vscode.env.clipboard.writeText(savedClipboard);
      savedClipboard = undefined;
    };

    const run = (c: DebugCommand): void => {
      if (c.resetAndReload) {
        fs.writeFileSync(cmdFile, '');
        void vscode.commands.executeCommand('workbench.action.reloadWindow');
        return;
      }
      if (c.command) {
        if (typeof c.command === 'string' && DEBUG_COMMANDS.has(c.command)) void vscode.commands.executeCommand(c.command, c.arg ? fileUri(c.arg) : undefined);
        else log(`debug command not allowed: ${c.command}`);
        return;
      }
      if (c.openUrl) {
        openUrl(context, String(c.openUrl), c.where === 'side' || c.where === 'window' ? c.where : 'active').catch((e: unknown) => log(`debug openUrl: ${stackOf(e)}`));
        return;
      }
      if (c.openLink) { openLink(vscode.Uri.parse(String(c.openLink))).catch((e: unknown) => log(`debug openLink: ${stackOf(e)}`)); return; }
      if (c.compareFiles) {
        const list = fileUris(c.compareFiles, 'compareFiles');
        void vscode.commands.executeCommand('videoPreviewEnhanced.compare', list[0], list);
        return;
      }
      if (c.startCompare || c.addToCompare) {
        const action = c.startCompare ? 'startCompare' : 'addToCompare';
        const list = fileUris(c[action], action);
        vscode.commands.executeCommand(`videoPreviewEnhanced.${action}`, list[0], list.length > 1 ? list : undefined)
          .then(() => log(`debug done ${c.id || ''} ${action}`), (e: unknown) => log(`debug ${action} failed: ${messageOf(e)}`));
        return;
      }
      if (c.pickCompare) {
        const wanted = String(c.pickCompare);
        setPickHook(async (items) => {
          setPickHook(null);
          log(`debug comparepick ${JSON.stringify(items.map((i) => i.label))}`);
          return items.find((i) => i.uri && i.label.includes(wanted)) || undefined;
        });
        return;
      }
      if (c.openFile) {
        vscode.commands.executeCommand('vscode.open', fileUri(c.openFile), { preview: c.preview !== false, preserveFocus: c.preserveFocus !== false })
          .then(() => log(`debug done ${c.id || ''} openFile`), (e: unknown) => log(`debug openFile failed: ${messageOf(e)}`));
        return;
      }
      if (c.openWithBurst) {
        for (const f of listOf(c.openWithBurst, 'openWithBurst')) {
          vscode.commands.executeCommand('vscode.openWith', fileUri(f), c.viewType || 'videoPreviewEnhanced.player', { preview: false, preserveFocus: true })
            .then(undefined, (e: unknown) => log(`debug openWithBurst failed: ${messageOf(e)}`));
        }
        return;
      }
      if (c.compareAdd) {
        const files = fileUris(c.compareAdd, 'compareAdd');
        for (const v of comparing()) {
          for (const f of files) v.addUri(f, { allowDuplicate: true }).catch((e: unknown) => log(`debug compareAdd failed: ${messageOf(e)}`));
        }
        return;
      }
      if (c.settings) {
        if (!isRecord(c.settings)) throw new TypeError('settings: an object was expected');
        const cfg = vscode.workspace.getConfiguration();
        Promise.all(Object.entries(c.settings).map(([k, v]) => cfg.update(k, v === null ? undefined : v, vscode.ConfigurationTarget.Global)))
          .then(() => log(`debug done ${c.id} settings`), (e: unknown) => log(`debug done ${c.id} settings failed: ${messageOf(e)}`));
        return;
      }
      if (c.env) {
        if (!isRecord(c.env)) throw new TypeError('env: an object was expected');
        for (const [k, v] of Object.entries(c.env)) { if (v === null) delete process.env[k]; else process.env[k] = String(v); }
        resetTools();
        if ('VPE_SIMULATE_LINK' in c.env) deps.resetLinkSimulator?.();
        log(`debug done ${c.id} env`);
        return;
      }
      if (c.resetState) {
        const options = isRecord(c.resetState) ? c.resetState : {};
        const reset = async (): Promise<void> => {
          const full = options.full === true;
          if (full && options.closeEditors) {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await vscode.commands.executeCommand('notifications.clearAll');
          }
          if (full) {
            await restoreClipboard();
            deps.resetOffers?.();
          }
          const stores = [context.globalState, full ? context.workspaceState : undefined].filter((s): s is DebugMemento => !!s);
          const cfg = vscode.workspace.getConfiguration();
          const keys = full && Array.isArray(options.settingsKeys) ? options.settingsKeys.map(String) : [];
          await Promise.all([
            ...stores.flatMap((store) => store.keys().map((k) => store.update(k, undefined))),
            ...keys.filter((k) => !cfg.inspect || cfg.inspect(k)?.globalValue !== undefined)
              .map((k) => cfg.update(k, undefined, vscode.ConfigurationTarget.Global)),
          ]);
        };
        reset().then(() => log(`debug done ${c.id} resetState`),
          (e: unknown) => log(`debug done ${c.id} resetState failed: ${messageOf(e)}`));
        return;
      }
      if (c.tabs) {
        const tabs = tabLists().map((g) => g.map((t) => ({ label: t.label, active: t.active, viewType: t.viewType ? String(t.viewType) : '' })));
        log(`tabs ${JSON.stringify(tabs)}`);
        return;
      }
      if (c.compareReplace) {
        const replace = isRecord(c.compareReplace) ? c.compareReplace : {};
        const { replaceClip } = deps;
        if (replaceClip) {
          for (const v of comparing()) {
            replaceClip(v, Number(replace.index), fileUri(replace.file)).catch((e: unknown) => log(`debug compareReplace failed: ${messageOf(e)}`));
          }
        }
        return;
      }
      if (c.compareWith) {
        const files = fileUris(c.compareWith, 'compareWith');
        const from = named(c).map((v) => v.session.clips.find((x) => x.uri && (!x.kind || x.kind === 'file'))).find(Boolean);
        if (from) {
          setCompareFiles(files);
          vscode.commands.executeCommand('videoPreviewEnhanced.compareWith', from.uri, { t: Number(c.t) || 0 })
            .then(undefined, (e: unknown) => log(`debug compareWith failed: ${messageOf(e)}`));
        }
        return;
      }
      if (c.clipboard) {
        const action = async (): Promise<boolean> => {
          if (c.clipboard === 'snapshot') {
            await restoreClipboard();
            savedClipboard = await vscode.env.clipboard.readText();
            await vscode.env.clipboard.writeText('');
          } else if (c.clipboard === 'restore') {
            await restoreClipboard();
          } else if (c.clipboard === 'verify' && savedClipboard !== undefined) {
            const current = await vscode.env.clipboard.readText();
            return current.startsWith('vscode://')
              && current.includes(encodeURIComponent(String(c.expected)));
          } else {
            throw new Error('invalid clipboard check');
          }
          return true;
        };
        action().then((matched) => log(`debug clipboard ${JSON.stringify({ id: c.id, matched })}`),
          () => log(`debug clipboard ${JSON.stringify({ id: c.id, error: 'clipboard operation failed' })}`));
        return;
      }
      if (c.hostState) {
        const tabs = tabLists().flat();
        log(`debug host ${JSON.stringify({ id: c.id, tabs, hostPid: process.pid, popupShown: deps.popupShown?.() ?? 0,
          onboardingDecisions: deps.onboardingDecisions?.() ?? 0,
          onboardingPending: deps.onboardingPending?.() ?? false,
          restoredTabs: tabs.filter((t) => typeof t.viewType === 'string' && t.viewType.startsWith('videoPreviewEnhanced.')).map((t) => t.label),
          link: deps.linkStats?.() ?? null, viewers: named(c).map((v) => v.debugState()) })}`);
        return;
      }
      if (c.compare) { for (const v of comparing()) v.post({ ...c, type: 'debug' }); return; }
      if (c.pickSubtitles) {
        const files = fileUris(c.pickSubtitles, 'pickSubtitles');
        const name = c.name === undefined || c.name === null ? undefined : String(c.name);
        for (const v of viewers) if (name !== undefined && nameOf(v).includes(name)) v.testPickSubtitles = files;
        log('debug subtitles picker ready');
        return;
      }
      if (c.bench) {
        const size = Number(c.size) || 3110400;
        const count = Number(c.count) || 60;
        for (const sess of named(c)) {
          sess.post({ type: 'benchStart', count, size });
          for (let i = 0; i < count; i++) sess.post({ type: 'bench', i, data: new Uint8Array(size) });
        }
        return;
      }
      if (c.benchFs) { benchFrameServer(c); return; }
      if (c.action === 'remoteStreamKill') {
        for (const v of named(c)) {
          for (const x of v.session.clips) {
            const d = v.decoderOf(x.id);
            if (d instanceof remotestream.RemoteStream) d.proc?.kill('SIGKILL');
          }
        }
        return;
      }
      if (c.action === 'defaultKeybindings') {
        const wanted = new Set(listOf(c.keys ?? [], 'keys').map((k) => String(k).toLowerCase()));
        const report = async (): Promise<void> => {
          try {
            await vscode.commands.executeCommand('workbench.action.openDefaultKeybindingsFile');
            await sleep(1500, undefined, { signal: lifetime.signal });
            const ed = vscode.window.activeTextEditor;
            const text = ed ? ed.document.getText() : '';
            const found: { key: string; command: string; when: string }[] = [];
            for (const m of text.matchAll(/\{\s*"key":\s*"([^"]+)",\s*"command":\s*"([^"]+)"(?:,\s*"when":\s*"((?:[^"\\]|\\.)*)")?/g)) {
              const [, key, command, when] = m;
              if (key === undefined || command === undefined) continue;
              if (wanted.has(key.toLowerCase()) || [...wanted].some((w) => key.toLowerCase().startsWith(`${w} `))) found.push({ key, command, when: when || '' });
            }
            log(`debug keybindings ${JSON.stringify({ id: c.id, size: text.length, found })}`);
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
          } catch (e) {
            log(`debug keybindings failed: ${messageOf(e)}`);
          }
        };
        void report();
        return;
      }
      if (c.action === 'tabs') {
        const tabs = tabLists().flatMap((g) => g.map((t) => ({ label: t.label, active: t.active })));
        log(`debug tabs: ${JSON.stringify(tabs)}`);
        return;
      }
      for (const v of named(c)) v.post({ ...c, type: 'debug' }); // type last: a line can't pose as another message
    };

    fs.watchFile(cmdFile, { interval: 300 }, () => {
      fs.readFile(cmdFile, 'utf8', (err, text) => {
        if (err) return;
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        for (const line of lines.slice(seen)) {
          try {
            const parsed: unknown = JSON.parse(line);
            if (!isRecord(parsed)) throw new TypeError('a JSON object was expected');
            run(parsed);
          } catch { log(`bad debug command: ${line}`); }
        }
        seen = lines.length;
      });
    });
    context.subscriptions.push({ dispose: () => { lifetime.abort(); fs.unwatchFile(cmdFile); } });
  }

  return { install, benchFrameServer };
}
