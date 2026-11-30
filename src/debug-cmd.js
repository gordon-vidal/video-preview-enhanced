'use strict';
// VPE_LOG only, never a setting: a workspace could point it at any file and run commands.

// checkJs: start
/** Node's globals, untyped here (the check runs without @types/node). */
const node = /** @type {any} */ (globalThis);

// Opening files and closing editors only: never commands that change settings or install things.
const DEBUG_COMMANDS = new Set([
  'videoPreviewEnhanced.openWith', 'videoPreviewEnhanced.playSequence', 'videoPreviewEnhanced.compareWith',
  'videoPreviewEnhanced.addToCompareFromPlayer',
  'videoPreviewEnhanced.showLog', 'workbench.action.closeActiveEditor', 'workbench.action.closeAllEditors', 'workbench.action.reloadWindow',
  'videoPreviewEnhanced.loadSubtitles', 'notifications.clearAll', 'videoPreviewEnhanced.exportRange', 'videoPreviewEnhanced.addFromExplorer', 'videoPreviewEnhanced.stopAddFromExplorer', 'workbench.files.action.refreshFilesExplorer',
  'videoPreviewEnhanced.exportVideoRange', 'videoPreviewEnhanced.exportCompareVideoRange',
]);

/**
 * @param {object} deps
 * @param {any} deps.vscode
 * @param {any} deps.fs
 * @param {(msg: string) => void} deps.log
 * @param {string} deps.logFile
 * @param {Set<any>} deps.viewers
 * @param {any} deps.frameserver
 * @param {any} deps.remotestream
 * @param {(hook: ((items: any[]) => Promise<any>) | null) => void} deps.setPickHook
 * @param {(context: any, url: string, where: string) => Promise<any>} deps.openUrl
 * @param {(uri: any) => Promise<any>} deps.openLink
 * @param {() => number} [deps.popupShown]
 * @param {() => number} [deps.onboardingDecisions]
 * @param {() => boolean} [deps.onboardingPending]
 * @param {() => void} [deps.resetOffers]
 * @param {() => void} [deps.resetLinkSimulator]
 * @param {() => any} [deps.linkStats]
 * @param {() => void} deps.resetTools
 * @param {(files: any[] | undefined) => void} deps.setCompareFiles
 * @param {(viewer: any, index: number, uri: any) => Promise<any>} [deps.replaceClip]
 */
function createDebugCommands(deps) {
  const { vscode, fs, log, logFile, viewers, frameserver, remotestream, setPickHook, openUrl, openLink, resetTools, setCompareFiles } = deps;
  /** @param {any} v */
  const nameOf = (v) => String(v.session && v.session.title || '');
  /** @param {any} c */
  const named = (c) => [...viewers].filter((v) => !v.disposed && (!c.name || nameOf(v).includes(c.name)));
  const comparing = () => [...viewers].filter((v) => !v.disposed && v.session.clips.length >= 2);

  function benchFrameServer(/** @type {any} */ c) {
    if (c.benchFs !== 'http' && c.benchFs !== 'ws') return;
    const size = c.size || 3110400;
    const count = c.count || 60;
    let data;
    for (const sess of named(c)) {
      if (!sess.framePort || !sess.webviewOrigin || !sess.benchChannels) continue;
      data ||= node.Buffer.alloc(size, 7);
      const ch = new frameserver.Channel({
        origin: sess.webviewOrigin,
        expiresIn: 60000,
        onClose: () => sess.benchChannels.delete(ch),
        onConnect: () => {
          let i = 0;
          const pump = () => {
            while (i < count && ch.connected) {
              ch.sendFrame(0, i / 30, 0, 0, 0, data);
              i++;
              if (ch.buffered > 4 * size) { ch.onDrain(pump); return; }
            }
            if (i >= count) ch.sendEnd(0);
          };
          pump();
        },
        onLost: () => ch.close(),
      });
      sess.benchChannels.add(ch);
      const urls = ch.urls();
      sess.post({ type: 'benchFs', mode: c.benchFs, url: urls[c.benchFs], count, size });
    }
  }

  function install(/** @type {any} */ context) {
    if (logFile) {
      const cmdFile = `${logFile}.cmd`;
      let seen = 0;
      let savedClipboard;
      const restoreClipboard = async () => {
        if (savedClipboard === undefined) return;
        await vscode.env.clipboard.writeText(savedClipboard);
        savedClipboard = undefined;
      };
      fs.watchFile(cmdFile, { interval: 300 }, () => {
        fs.readFile(cmdFile, 'utf8', (err, text) => {
          if (err) return;
          const lines = text.split(String.fromCharCode(10)).map((l) => l.trim()).filter(Boolean);
          for (const line of lines.slice(seen)) {
            try {
              const c = JSON.parse(line);
              if (c.resetAndReload) {
                fs.writeFileSync(cmdFile, '');
                vscode.commands.executeCommand('workbench.action.reloadWindow');
                continue;
              }
              if (c.command) {
                if (DEBUG_COMMANDS.has(c.command)) vscode.commands.executeCommand(c.command, c.arg ? vscode.Uri.file(c.arg) : undefined);
                else log(`debug command not allowed: ${c.command}`);
                continue;
              }
              if (c.openUrl) { openUrl(context, String(c.openUrl), c.where === 'side' || c.where === 'window' ? c.where : 'active').catch((e) => log(`debug openUrl: ${e && e.stack || e}`)); continue; }
              if (c.openLink) { openLink(vscode.Uri.parse(String(c.openLink))).catch((e) => log(`debug openLink: ${e && e.stack || e}`)); continue; }
              if (c.compareFiles) {
                const list = c.compareFiles.map((f) => vscode.Uri.file(f));
                vscode.commands.executeCommand('videoPreviewEnhanced.compare', list[0], list);
                continue;
              }
              if (c.startCompare || c.addToCompare) {
                const action = c.startCompare ? 'startCompare' : 'addToCompare';
                const list = c[action].map((f) => vscode.Uri.file(f));
                vscode.commands.executeCommand(`videoPreviewEnhanced.${action}`, list[0], list.length > 1 ? list : undefined)
                  .then(() => log(`debug done ${c.id || ''} ${action}`), (e) => log(`debug ${action} failed: ${e.message}`));
                continue;
              }
              if (c.pickCompare) {
                setPickHook(async (items) => {
                  setPickHook(null);
                  log(`debug comparepick ${JSON.stringify(items.map((i) => i.label))}`);
                  return items.find((i) => i.uri && i.label.includes(c.pickCompare)) || undefined;
                });
                continue;
              }
              if (c.openFile) {
                vscode.commands.executeCommand('vscode.open', vscode.Uri.file(c.openFile), { preview: c.preview !== false, preserveFocus: c.preserveFocus !== false })
                  .then(() => log(`debug done ${c.id || ''} openFile`), (e) => log(`debug openFile failed: ${e && e.message || e}`));
                continue;
              }
              if (c.openWithBurst) {
                for (const f of c.openWithBurst) vscode.commands.executeCommand('vscode.openWith', vscode.Uri.file(f), c.viewType || 'videoPreviewEnhanced.player', { preview: false, preserveFocus: true }).then(undefined, (e) => log(`debug openWithBurst failed: ${e && e.message || e}`));
                continue;
              }
              if (c.compareAdd) {
                for (const v of comparing()) for (const f of c.compareAdd) v.addUri(vscode.Uri.file(f), { allowDuplicate: true }).catch((/** @type {any} */ e) => log(`debug compareAdd failed: ${e && e.message || e}`));
                continue;
              }
              if (c.settings) {
                const cfg = vscode.workspace.getConfiguration();
                Promise.all(Object.entries(c.settings).map(([k, v]) => cfg.update(k, v === null ? undefined : v, vscode.ConfigurationTarget.Global)))
                  .then(() => log(`debug done ${c.id} settings`), (e) => log(`debug done ${c.id} settings failed: ${e && e.message || e}`));
                continue;
              }
              if (c.env) {
                for (const [k, v] of Object.entries(c.env)) { if (v === null) delete node.process.env[k]; else node.process.env[k] = String(v); }
                resetTools();
                if ('VPE_SIMULATE_LINK' in c.env) deps.resetLinkSimulator?.();
                log(`debug done ${c.id} env`);
                continue;
              }
              if (c.resetState) {
                const reset = async () => {
                  const full = c.resetState.full === true;
                  if (full && c.resetState.closeEditors) {
                    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
                    await vscode.commands.executeCommand('notifications.clearAll');
                  }
                  if (full) {
                    await restoreClipboard();
                    deps.resetOffers?.();
                  }
                  const stores = [context.globalState, full && context.workspaceState].filter(Boolean);
                  const cfg = vscode.workspace.getConfiguration();
                  const keys = full ? c.resetState.settingsKeys || [] : [];
                  await Promise.all([
                    ...stores.flatMap((store) => store.keys().map((k) => store.update(k, undefined))),
                    ...keys.filter((/** @type {string} */ k) => !cfg.inspect || cfg.inspect(k)?.globalValue !== undefined)
                      .map((/** @type {string} */ k) => cfg.update(k, undefined, vscode.ConfigurationTarget.Global)),
                  ]);
                };
                reset().then(() => log(`debug done ${c.id} resetState`),
                  (e) => log(`debug done ${c.id} resetState failed: ${e && e.message || e}`));
                continue;
              }
              if (c.tabs) {
                const tabs = vscode.window.tabGroups.all.map((g) => g.tabs.map((t) => ({ label: t.label, active: t.isActive, viewType: t.input && t.input.viewType ? String(t.input.viewType) : '' })));
                log(`tabs ${JSON.stringify(tabs)}`);
                continue;
              }
              if (c.compareReplace) {
                for (const v of comparing()) {
                  if (deps.replaceClip) deps.replaceClip(v, Number(c.compareReplace.index), vscode.Uri.file(c.compareReplace.file)).catch((/** @type {any} */ e) => log(`debug compareReplace failed: ${e && e.message || e}`));
                }
                continue;
              }
              if (c.compareWith) {
                const from = named(c).map((v) => v.session.clips.find((/** @type {any} */ x) => x.uri && (!x.kind || x.kind === 'file'))).find(Boolean);
                if (from) {
                  setCompareFiles(c.compareWith.map((/** @type {string} */ f) => vscode.Uri.file(f)));
                  vscode.commands.executeCommand('videoPreviewEnhanced.compareWith', from.uri, { t: Number(c.t) || 0 })
                    .then(undefined, (/** @type {any} */ e) => log(`debug compareWith failed: ${e.message}`));
                }
                continue;
              }
              if (c.clipboard) {
                const action = async () => {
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
                continue;
              }
              if (c.hostState) {
                const tabs = (vscode.window.tabGroups?.all || []).flatMap((/** @type {any} */ group) =>
                  group.tabs.map((/** @type {any} */ t) => ({ label: t.label, active: t.isActive, viewType: t.input?.viewType })));
                log(`debug host ${JSON.stringify({ id: c.id, tabs, hostPid: node.process.pid, popupShown: deps.popupShown?.() ?? 0,
                  onboardingDecisions: deps.onboardingDecisions?.() ?? 0,
                  onboardingPending: deps.onboardingPending?.() ?? false,
                  restoredTabs: tabs.filter((t) => t.viewType?.startsWith('videoPreviewEnhanced.')).map((t) => t.label),
                  link: deps.linkStats?.() ?? null, viewers: named(c).map((v) => v.debugState()) })}`);
                continue;
              }
              if (c.compare) { for (const v of comparing()) v.post({ ...c, type: 'debug' }); continue; }
              if (c.pickSubtitles) {
                for (const v of viewers) if (nameOf(v) === c.name || nameOf(v).includes(c.name)) v.testPickSubtitles = c.pickSubtitles.map((/** @type {string} */ f) => vscode.Uri.file(f));
                log('debug subtitles picker ready');
                continue;
              }
              if (c.bench) {
                for (const sess of named(c)) {
                  const size = c.size || 3110400;
                  sess.post({ type: 'benchStart', count: c.count || 60, size });
                  for (let i = 0; i < (c.count || 60); i++) sess.post({ type: 'bench', i, data: new Uint8Array(size) });
                }
                continue;
              }
              if (c.benchFs) { benchFrameServer(c); continue; }
              if (c.action === 'remoteStreamKill') {
                for (const v of named(c)) {
                  for (const x of v.session.clips) {
                    const d = v.decoderOf(x.id);
                    if (d instanceof remotestream.RemoteStream) d.proc?.kill('SIGKILL');
                  }
                }
                continue;
              }
              if (c.action === 'defaultKeybindings') {
                vscode.commands.executeCommand('workbench.action.openDefaultKeybindingsFile').then(async () => {
                  await new Promise((r) => setTimeout(r, 1500));
                  const ed = vscode.window.activeTextEditor;
                  const text = ed ? ed.document.getText() : '';
                  const want = new Set((c.keys || []).map((k) => String(k).toLowerCase()));
                  const found = [];
                  for (const m of text.matchAll(/\{\s*"key":\s*"([^"]+)",\s*"command":\s*"([^"]+)"(?:,\s*"when":\s*"((?:[^"\\]|\\.)*)")?/g)) {
                    if (want.has(m[1].toLowerCase()) || [...want].some((w) => m[1].toLowerCase().startsWith(`${w} `))) found.push({ key: m[1], command: m[2], when: m[3] || '' });
                  }
                  log(`debug keybindings ${JSON.stringify({ id: c.id, size: text.length, found })}`);
                  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
                }, (e) => log(`debug keybindings failed: ${e && e.message || e}`));
                continue;
              }
              if (c.action === 'tabs') {
                const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => ({ label: t.label, active: t.isActive })));
                log(`debug tabs: ${JSON.stringify(tabs)}`);
                continue;
              }
              for (const v of named(c)) v.post({ ...c, type: 'debug' }); // type last: a line can't pose as another message
            } catch { log(`bad debug command: ${line}`); }
          }
          seen = lines.length;
        });
      });
      context.subscriptions.push({ dispose: () => fs.unwatchFile(cmdFile) });
    }
  }

  return { install, benchFrameServer };
}
// checkJs: end

module.exports = { createDebugCommands, DEBUG_COMMANDS };
