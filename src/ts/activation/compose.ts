import * as fs from 'node:fs';
import type * as vs from 'vscode';
import { setPickHook } from '../comparepick';
import { createDebugCommands, type DebugCommandDeps } from '../debug-cmd';
import * as ff from '../ffmpeg';
import * as frameserver from '../frameserver';
import { FullscreenController } from '../fullscreen-controller';
import { linkSimulatorFromEnv, type LinkSimulator } from '../link-sim';
import { onGuessFailed } from '../native';
import { systemClock } from '../platform/clock';
import { RemotePipe } from '../remote-pipe/remote-pipe';
import { rotationOf } from '../rotation';
import * as unifiedViewer from '../unified-viewer';
import type { UnifiedViewer } from '../unified-viewer';
import type { ViewerDeps, ViewerUri } from '../viewer/ports';
import { VscodeWorkbench } from '../vscode-workbench';
import { linkWebview, type Vscode } from '../vscode/api';
import { BurstCapture, COMPARE_VIEW_TYPE } from './burst-capture';
import { registerCommands } from './commands';
import { CompareCommands } from './compare-commands';
import { createCore, type Core } from './core';
import { DebugSwitches, type LoadTimeEnv } from './debug-switches';
import { DecoderChoice } from './decoder-choice';
import { EngineConfig } from './engine-config';
import { ExportCommands } from './export-commands';
import type { LazyModules } from './lazy-modules';
import { Links } from './links';
import { MachineState } from './machine';
import { Notices } from './notices';
import { OpenFlow, SEQUENCE_VIEW_TYPE, URL_VIEW_TYPE, VIEW_TYPES, workspaceFolderOf } from './open-flow';
import { PageMessages } from './page-messages';
import { SetupFlow } from './setup-flow';
import { SetupGuide } from './setup-guide';
import { ToolsLookup } from './tools';
import { createViewerDeps } from './viewer-deps';
import { ViewerRegistry } from './viewer-registry';
import { fireAndLog } from '../best-effort';

export interface ActivationInput {
  readonly vscode: Vscode;
  readonly context: vs.ExtensionContext;
  readonly modules: LazyModules;
  readonly env: LoadTimeEnv;
}

/** One activation: everything it started ends in deactivate() or with context.subscriptions. */
export interface Activation {
  readonly core: Core;
  readonly viewers: ViewerRegistry;
  deactivate(): Promise<void>;
}

class LinkSimSlot {
  sim: LinkSimulator | null = null;
  constructor(private readonly log: (msg: string) => void) {
    this.reset();
  }
  reset(): void {
    this.sim?.dispose();
    this.sim = linkSimulatorFromEnv(process.env, this.log);
  }
  dispose(): void {
    this.sim?.dispose();
    this.sim = null;
  }
}

export function activateExtension({ vscode, context, modules, env }: ActivationInput): Activation {
  const startedAt = Date.now();
  const switches = new DebugSwitches(env, process.env, process.platform, process.arch);
  const viewers: ViewerRegistry = new ViewerRegistry({
    vscode,
    context,
    log: (m) => core.log(m),
    debug: switches.debug,
    framePort: () => engine.framePortForPage(),
    remoteAuthority: (webview) => core.links.remoteAuthority(linkWebview(webview)),
    viewerDeps: () => viewerDeps,
    fullscreen: () => fullscreen,
  });
  const core = createCore({
    vscode,
    context,
    modules,
    switches,
    pages: viewers.viewers,
    nativeTransport: () => decoders.nativeTransport(),
  });
  const { log, out } = core;
  const subs = context.subscriptions;

  const workbench = new VscodeWorkbench(
    vscode,
    core.state,
    viewers.viewers,
    new Set<string>([...VIEW_TYPES, COMPARE_VIEW_TYPE, URL_VIEW_TYPE, SEQUENCE_VIEW_TYPE]),
  );
  const fullscreen = new FullscreenController(workbench, (error) => log(`fullscreen: ${String(error)}`));
  const linkSim = new LinkSimSlot(log);
  subs.push(linkSim);
  const pipe = new RemotePipe(systemClock);
  subs.push(pipe);
  const runner = ff.activateRunner();
  const tools = new ToolsLookup(core, runner, () => viewers.reloadAll('ffmpeg found'));
  subs.push(runner, tools);
  const machine = new MachineState(core, {
    viewers,
    settledTools: () => tools.settled(),
    refreshTools: () => tools.refresh(),
    setupFfmpeg: () => setup.setupFfmpeg(),
  });
  const setup: SetupFlow = new SetupFlow(core, { tools, machine, viewers, notices: () => notices });
  const notices = new Notices(core, {
    tools,
    machine,
    viewers,
    setupFfmpeg: (o) => setup.setupFfmpeg(o),
    downloadMB: (here) => setup.downloadMB(here),
  });
  subs.push(notices);
  onGuessFailed(() => machine.guessFailed());
  subs.push({
    dispose: () => {
      onGuessFailed(null);
      setPickHook(null);
    },
  });

  const engine = new EngineConfig(core, {
    nativeAllowedHere: () => decoders.nativeAllowedHere(),
    nativeTransport: () => decoders.nativeTransport(),
  });
  const decoders: DecoderChoice = new DecoderChoice(core, {
    tools,
    machine,
    notices: () => notices,
    nativeQueue: () => engine.nativeQueue(),
    firstBytes: (plan, o) => open.firstBytes(plan, o),
    netOpts: () => open.netOpts(),
    pipe,
  });
  const prepare = (uri: ViewerUri, compare: boolean): ReturnType<typeof unifiedViewer.prepareClip> =>
    unifiedViewer.prepareClip(uri, {
      rotationOf,
      nativeFor: (file, transport, tile, o) => decoders.nativeFor(file, transport, tile, o),
      transport: () => decoders.nativeTransport(),
      log,
      streams: true,
      compare,
    });
  const workspaceFolder = (): vs.Uri | undefined => workspaceFolderOf(vscode);
  const compare = new CompareCommands(core, { viewers, prepare });
  const pages = new PageMessages(core, {
    machine,
    notices: () => notices,
    wcFailed: engine.wcFailed,
    workspaceFolder,
    addDropped: (viewer, dropped) => compare.addDropped(viewer, dropped),
  });
  const exports = new ExportCommands(core, { viewers, tools, workspaceFolder });
  const links: Links = new Links(core, {
    viewers,
    maxVideos: () => compare.maxVideos(),
    openCompare: (uris, o) => compare.openCompare(uris, o),
  });
  const burst = new BurstCapture(core, { viewers, prepare, maxVideos: () => compare.maxVideos() });
  subs.push(burst);
  burst.watchTabs(subs);
  const open: OpenFlow = new OpenFlow(core, {
    viewers,
    burst: () => burst,
    links: () => links,
    pages: () => pages,
    prepare,
  });
  const guide = new SetupGuide(core, () => notices);

  const provider: vs.CustomReadonlyEditorProvider<vs.CustomDocument> = {
    openCustomDocument: (uri) => ({ uri, dispose() {} }),
    resolveCustomEditor: (doc, panel) => open.resolveVideo(doc.uri, panel),
  };
  for (const viewType of VIEW_TYPES) {
    subs.push(
      vscode.window.registerCustomEditorProvider(viewType, provider, {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: true,
      }),
    );
  }
  subs.push(
    ...registerCommands(core, { viewers, tools, machine, setup, guide, open, compare, exports, links, fullscreen }),
    { dispose: () => machine.flushSpeeds() },
    {
      dispose: () => {
        viewers.disposeAll();
        frameserver.stop();
      },
    },
    out,
  );
  fireAndLog(core.associations.autoDefault(), 'default editor', core.log);
  fireAndLog(core.associations.fileIcons(), 'file icons', core.log);

  const viewerDeps: ViewerDeps = createViewerDeps(core, {
    viewers,
    tools,
    machine,
    notices,
    setup,
    decoders,
    engine,
    pages,
    exports,
    compare,
    open,
    fullscreen,
    linkSim: () => linkSim.sim,
    pipe,
  });

  // DebugViewer is the loose shape the debug commands script against; the registry holds real viewers.
  const debugDeps = {
    vscode,
    fs,
    log,
    logFile: switches.logFile,
    viewers: viewers.viewers,
    remotestream: modules.remotestream,
    setPickHook,
    openUrl: (_ctx: unknown, url: string, where: string) =>
      open.openUrl(url, where as Parameters<OpenFlow['openUrl']>[1]),
    popupShown: () => notices.center.snapshot().kinds.ffmpeg?.shown ?? 0,
    onboardingDecisions: () => notices.center.snapshot().kinds.ffmpeg?.decided ?? 0,
    onboardingPending: () => notices.center.snapshot().showing === 'ffmpeg',
    resetOffers: () => {
      notices.center.resetSession();
      notices.gpuTestOffer.resetSession();
    },
    resetLinkSimulator: () => linkSim.reset(),
    linkStats: () => linkSim.sim?.stats() ?? null,
    openLink: (uri: vs.Uri) => links.openLink(uri),
    resetTools: () => tools.refresh(),
    setCompareFiles: (files: vs.Uri[] | undefined) => compare.setTestFiles(files),
    replaceClip: async (viewer: UnifiedViewer, index: number, uri: ViewerUri) => {
      const old = viewer.session.clips[index];
      if (!old) return false;
      const clip = await prepare(uri, viewer.session.clips.length >= 2);
      return viewer.session.replaceClip(old.id, clip);
    },
  };
  createDebugCommands(debugDeps as unknown as DebugCommandDeps).install(context);
  guide.maybeOpen(); // after the commands above are registered
  if (switches.debug)
    log(
      `activated: module load ${startedAt - env.loadedAt} ms, activate() ${Date.now() - startedAt} ms, pid ${process.pid}`,
    );

  return {
    core,
    viewers,
    async deactivate() {
      await fullscreen.dispose();
      viewers.disposeAll();
      await pages.dispose();
    },
  };
}
