import { randomBytes } from 'node:crypto';
import type * as vs from 'vscode';
import { VIDEO_EXT as COMPARE_VIDEO_EXT } from '../comparepick';
import type { FullscreenController } from '../fullscreen-controller';
import { playerViewType } from '../open-video';
import { PREFS } from '../settings';
import { onActiveEditorChange } from '../vscode/api';
import { FS_SCHEMES } from './burst-capture';
import { agentPanelMessage, clickedArg, setupStepArg, uriArg, urisArg } from './command-args';
import type { CompareCommands } from './compare-commands';
import type { Core } from './core';
import type { ExportCommands } from './export-commands';
import type { MachineState } from './machine';
import type { OpenFlow } from './open-flow';
import type { SetupFlow } from './setup-flow';
import type { SetupGuide } from './setup-guide';
import type { ToolsLookup } from './tools';
import type { ViewerRegistry } from './viewer-registry';
import { stackOf } from './errors';
import type { Links } from './links';
import { fireAndLog } from '../best-effort';

export interface CommandFeatures {
  readonly viewers: ViewerRegistry;
  readonly tools: ToolsLookup;
  readonly machine: MachineState;
  readonly setup: SetupFlow;
  readonly guide: SetupGuide;
  readonly open: OpenFlow;
  readonly compare: CompareCommands;
  readonly exports: ExportCommands;
  readonly links: Links;
  readonly fullscreen: FullscreenController;
}

const TRANSCODE_SETTINGS = [
  'transcode',
  'transcodeMaxBitrate',
  'transcodeSplitBitrate',
  'transcodeResolution',
  'remoteStream',
];

/** The single-webview "AI Tool Video-Link Instructions" page: one at a time, revealed when asked again. */
class AgentInstructionsPanel {
  private panel: vs.WebviewPanel | null = null;

  constructor(private readonly core: Core) {}

  show(): void {
    const {
      vscode,
      modules: { agentInstructions, walkthrough },
    } = this.core;
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'videoPreviewEnhanced.agentInstructions',
      'AI Tool Video-Link Instructions',
      vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [] },
    );
    this.panel = panel;
    panel.onDidDispose(() => {
      if (this.panel === panel) this.panel = null;
    });
    const nonce = randomBytes(16).toString('hex');
    panel.webview.html = agentInstructions.renderHtml({
      snippet: walkthrough.AGENT_SNIPPET,
      skillCommand: walkthrough.SKILL_COMMAND,
      nonce,
    });
    panel.webview.onDidReceiveMessage(async (msg: unknown) => {
      const m = agentPanelMessage(msg);
      if (!m) return;
      if (m.type === 'copy') {
        await vscode.env.clipboard.writeText(
          m.which === 'skill' ? walkthrough.SKILL_COMMAND : walkthrough.AGENT_SNIPPET,
        );
      } else if (m.type === 'runSkill') {
        await vscode.commands.executeCommand('videoPreviewEnhanced.installAgentSkill');
      }
    });
  }
}

/** Every contributed command (package.json contributes.commands) plus the listeners that keep viewers in step with settings. */
export function registerCommands(core: Core, f: CommandFeatures): vs.Disposable[] {
  const { vscode, log, out } = core;
  const agentPanel = new AgentInstructionsPanel(core);
  const command = (id: string, run: (...args: unknown[]) => unknown): vs.Disposable =>
    vscode.commands.registerCommand(id, run);
  const viewers = f.viewers;
  const activeEditorChange = onActiveEditorChange(vscode);
  return [
    command('videoPreviewEnhanced.openWith', (arg?: unknown) => {
      const target = uriArg(arg) || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
      if (target)
        fireAndLog(vscode.commands.executeCommand('vscode.openWith', target, playerViewType(target)), 'command', log);
    }),
    command('videoPreviewEnhanced.openVideoFile', () => f.open.openLocalVideo('active')),
    command('videoPreviewEnhanced.playToSide', (uri?: unknown) => f.open.openLocalVideo('side', clickedArg(uri))),
    command('videoPreviewEnhanced.playInNewWindow', (uri?: unknown) =>
      f.open.openLocalVideo('window', clickedArg(uri)),
    ),
    command('videoPreviewEnhanced.playSequence', async (arg?: unknown) => {
      let target = uriArg(arg);
      if (!target) {
        const pick = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: true,
          openLabel: 'Play sequence',
        });
        if (!pick || !pick[0]) return;
        target = pick[0];
      }
      await f.open.openSequence(target);
    }),
    command('videoPreviewEnhanced.showLog', () => out.show()),
    command('videoPreviewEnhanced.exitFullscreen', () => f.fullscreen.exit()),
    // Arguments are ignored: the URL comes from the input box only (never from a command link or a page).
    command('videoPreviewEnhanced.openUrl', async () => {
      const url = await f.open.promptUrl();
      if (url) await f.open.openUrl(url);
    }),
    command('videoPreviewEnhanced.openUrlToSide', async () => {
      const url = await f.open.promptUrl();
      if (url) await f.open.openUrl(url, 'side');
    }),
    command('videoPreviewEnhanced.openUrlInNewWindow', async () => {
      const url = await f.open.promptUrl();
      if (url) await f.open.openUrl(url, 'window');
    }),
    vscode.window.registerUriHandler({
      handleUri: (uri) => f.links.openLink(uri).catch((e: unknown) => log(`link failed: ${stackOf(e)}`)),
    }),
    command('videoPreviewEnhanced.setupFfmpeg', () => f.setup.setupFfmpeg()),
    command('videoPreviewEnhanced.retestFfmpeg', () => f.machine.retestFfmpeg()),
    command('videoPreviewEnhanced.makeDefault', () => core.associations.makeDefault(true)),
    command('videoPreviewEnhanced.undoDefault', () => core.associations.undoDefault()),
    command('videoPreviewEnhanced.openSetupGuide', () => f.guide.openGuide()),
    command('videoPreviewEnhanced.setupNext', (id?: unknown) => f.guide.next(setupStepArg(id))),
    command('videoPreviewEnhanced.setupFfmpegFromGuide', async (arg?: unknown) => {
      const id = setupStepArg(arg);
      await f.setup.setupFfmpeg({ fromGuide: true });
      f.tools.refresh();
      if (await f.tools.settled()) await f.guide.next(id, { skipped: false });
    }),
    command('videoPreviewEnhanced.chooseTranscode', () => f.guide.chooseTranscode()),
    // Types the skills.sh install command into a terminal without running it: the user sees what runs and presses Enter.
    command('videoPreviewEnhanced.installAgentSkill', () => {
      const term = vscode.window.createTerminal('Install AI agent skill');
      term.show();
      term.sendText(core.modules.walkthrough.SKILL_COMMAND, false);
    }),
    command('videoPreviewEnhanced.copyAgentSnippet', () => agentPanel.show()),
    command('videoPreviewEnhanced.openSampleVideo', async () => {
      const sample = vscode.Uri.joinPath(core.context.extensionUri, 'media', 'probe', 'h264_8_1080.mkv');
      await vscode.commands.executeCommand('vscode.openWith', sample, playerViewType(sample));
    }),
    command('videoPreviewEnhanced.loadSubtitles', () => {
      const v = viewers.active();
      if (v) return v.session.onMessage({ type: 'loadSubs' });
      fireAndLog(
        vscode.window.showInformationMessage('Video Preview: open a video first, then load subtitles for it.'),
        'toast',
        log,
      );
      return undefined;
    }),
    command('videoPreviewEnhanced.exportRange', () => f.exports.askRange('export')),
    command('videoPreviewEnhanced.copyFfmpegRange', () => f.exports.askRange('ffmpeg')),
    command('videoPreviewEnhanced.exportVideoRange', () => f.exports.askClipRange(false)),
    command('videoPreviewEnhanced.exportCompareVideoRange', () => f.exports.askClipRange(true)),
    command('videoPreviewEnhanced.startCompare', (uri?: unknown, uris?: unknown) =>
      f.compare.compareSelection(uriArg(uri), urisArg(uris)),
    ),
    command('videoPreviewEnhanced.addToCompare', (uri?: unknown, uris?: unknown) =>
      f.compare.compareSelection(uriArg(uri), urisArg(uris)),
    ),
    command('videoPreviewEnhanced.compareFolder', (uri?: unknown, uris?: unknown) =>
      f.compare.compareSelection(uriArg(uri), urisArg(uris)),
    ),
    command('videoPreviewEnhanced.compare', (uri?: unknown, uris?: unknown) =>
      f.compare.compareList(uriArg(uri), urisArg(uris)),
    ),
    command('videoPreviewEnhanced.compareWith', (uri?: unknown) => f.compare.compareWith(uriArg(uri))),
    command('videoPreviewEnhanced.addToCompareFromPlayer', (uri?: unknown) =>
      f.compare.addToCompareFromPlayer(uriArg(uri)),
    ),
    command('videoPreviewEnhanced.addFromExplorer', () => {
      const v = viewers.active();
      if (viewers.isFileViewer(v)) v.session.setCapture(!v.session.capture);
    }),
    command('videoPreviewEnhanced.stopAddFromExplorer', () => viewers.stopAllCapture('stopped')),
    // (test doubles of the vscode API may lack the event)
    ...(activeEditorChange
      ? [
          activeEditorChange((editor) => {
            if (!editor) return;
            const doc = editor.document && editor.document.uri;
            if (doc && FS_SCHEMES.has(doc.scheme) && COMPARE_VIDEO_EXT.test(doc.path) && viewers.sessions.capturing())
              return;
            viewers.stopAllCapture('switched editor');
          }),
        ]
      : []),
    vscode.workspace.onDidChangeConfiguration((e) => onConfigChange(core, f, e)),
  ];
}

function onConfigChange(core: Core, f: CommandFeatures, e: vs.ConfigurationChangeEvent): void {
  const affects = (key: string): boolean => e.affectsConfiguration(`videoPreviewEnhanced.${key}`);
  const viewers = f.viewers;
  if (affects('ffmpegPath')) f.tools.refresh();
  if (affects('overrideFileIcons')) fireAndLog(core.associations.fileIcons({ force: true }), 'file icons', core.log);
  if (affects('frameCacheMB')) viewers.post({ type: 'frameCache', mb: core.config().frameCacheMB });
  if (affects('folderRail.layout')) viewers.post({ type: 'rail', op: 'layout', layout: core.config().railLayout });
  if (Object.keys(PREFS).some(affects) || TRANSCODE_SETTINGS.some(affects)) {
    const c = core.config();
    if (affects('transcodeMaxBitrate')) {
      for (const v of viewers.viewers) {
        const streams = v.session.clips.filter((x) => v.decoderKind(x.id) === 'stream');
        const only = streams.length === 1 ? streams[0] : undefined;
        const s = only ? v.decoderOf(only.id) : null;
        if (s && s.setMaxBitrateMbps) s.setMaxBitrateMbps(c.transcodeMaxBitrate);
      }
    }
    viewers.post({ type: 'prefs', prefs: core.settings.prefsOf(c, false) });
  }
}
