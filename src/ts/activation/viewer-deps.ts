import * as ff from '../ffmpeg';
import { watchFile } from '../file-watch';
import * as folderRail from '../folder-rail';
import type { FullscreenController } from '../fullscreen-controller';
import type { LinkSimulator } from '../link-sim';
import type { RemotePipe } from '../remote-pipe/remote-pipe';
import { rotationOf } from '../rotation';
import { findSidecars } from '../sidecars';
import { createSequenceDecoder, createUrlDecoder } from '../unified-sources';
import type { RailDeps, ViewerDeps, ViewerUri } from '../viewer/ports';
import { linkWebview } from '../vscode/api';
import type { CompareCommands } from './compare-commands';
import type { Core } from './core';
import type { DecoderChoice } from './decoder-choice';
import type { EngineConfig } from './engine-config';
import { stackOf } from './errors';
import type { ExportCommands } from './export-commands';
import type { MachineState } from './machine';
import type { Notices } from './notices';
import type { OpenFlow } from './open-flow';
import type { PageMessages } from './page-messages';
import type { SetupFlow } from './setup-flow';
import type { ToolsLookup } from './tools';
import type { ViewerRegistry } from './viewer-registry';

const NOTICE_KEYS: Readonly<Record<string, string>> = {
  hideSlowPlaybackNotice: 'videoPreviewEnhanced.hideSlowPlaybackNotice',
  hideReducedResNotice: 'videoPreviewEnhanced.hideReducedResNotice',
};

export interface ViewerFeatures {
  readonly viewers: ViewerRegistry;
  readonly tools: ToolsLookup;
  readonly machine: MachineState;
  readonly notices: Notices;
  readonly setup: SetupFlow;
  readonly decoders: DecoderChoice;
  readonly engine: EngineConfig;
  readonly pages: PageMessages;
  readonly exports: ExportCommands;
  readonly compare: CompareCommands;
  readonly open: OpenFlow;
  readonly fullscreen: FullscreenController;
  readonly linkSim: () => LinkSimulator | null;
  readonly pipe: RemotePipe;
}

function railDeps(core: Core, tools: ToolsLookup): RailDeps {
  const { vscode, state } = core;
  return {
    cache: folderRail.createMetaCache(),
    probe: async (file, signal) => {
      if (!vscode.workspace.isTrusted || core.config().decoder === 'builtin') return null;
      const t = await tools.tools();
      if (!t || signal.aborted) return null;
      const pr = await ff.probe(t, file, signal);
      const v = pr.video;
      return {
        duration: pr.duration,
        width: v ? v.width : v,
        height: v ? v.height : v,
        codec: v ? v.codec : v,
      } as Awaited<ReturnType<RailDeps['probe']>>;
    },
    prefs: { get: () => state.get(folderRail.RAIL_PREFS_KEY), set: (v) => state.update(folderRail.RAIL_PREFS_KEY, v) },
    layout: () => core.config().railLayout,
    caseless: process.platform === 'win32' || process.platform === 'darwin',
  };
}

/** Everything a viewer asks of the extension: decoders, dialogs, settings, notices and the folder rail. */
export function createViewerDeps(core: Core, f: ViewerFeatures): ViewerDeps {
  const { vscode, context, state, log, switches, settings } = core;
  const { decoders, engine, pages, exports, compare, open, fullscreen, notices } = f;
  return {
    log,
    engineCfg: (w) => engine.engineCfg(w),
    nativeFor: (file, transport, tile, o) => decoders.nativeFor(file, transport, tile, o),
    nativeTransport: () => decoders.nativeTransport(),
    nativeQueue: () => engine.nativeQueue(),
    rotationOf,
    fitTiles: () => !!core.links.fitsView(core.config()),
    nativeFailed: (c, error, rejectedMedia) => decoders.nativeFailed(c, error, rejectedMedia),
    libavBuild: () => engine.libavBuild(),
    prefs: () => settings.prefsOf(core.config()),
    maxVideos: () => compare.maxVideos(),
    pick: (label, defaultUri, many) => compare.pickVideos(label, defaultUri, many),
    setPlaybackPrefs: (m, from) => settings.rememberPlaybackPrefs(m, from),
    rail: railDeps(core, f.tools),
    createStream: (c, o) => decoders.createStream(c, o),
    transcodePrefs: () => {
      const c = core.config();
      return { transcodeMaxBitrate: c.transcodeMaxBitrate, transcodeSplitBitrate: c.transcodeSplitBitrate };
    },
    openUrlStream: (c, io) => createUrlDecoder(c, io, decoders.urlDeps(c, io)),
    openSequence: (c, io) => createSequenceDecoder(c, io),
    findSidecars: (uri, logTo) => findSidecars(vscode, uri as Parameters<typeof findSidecars>[1], logTo),
    loadSubtitles: (c, viewer) => pages.loadSubtitles(c, viewer),
    saveFrame: (c, m, viewer) => exports.saveFrame(c, m, viewer),
    copyLink: (c, at, viewer) =>
      c.uri
        ? core.links.frameLink(
            context,
            c.uri as ViewerUri & Parameters<Core['links']['frameLink']>[1],
            at.frame,
            at.t,
            linkWebview(viewer.panel.webview),
          )
        : undefined,
    exportAb: (kind, c, m, viewer) => exports.exportAb(kind, c, m, viewer),
    grabExactFrame: (a) => exports.grabExactFrame(a),
    savePos: (c, pos) => pages.savePos(c.fsPath, pos),
    previewGpu: () => f.machine.previewGpu(),
    watchFile: (file, onChange, onError) => watchFile(file, onChange, onError),
    external: (c, viewer) => pages.openExternal(c, viewer),
    openUrl: async () => {
      const url = await open.promptUrl();
      if (url) await open.openUrl(url);
    },
    setupFfmpeg: () => f.setup.setupFfmpeg(),
    setSetting: (key, value) => settings.setSetting(key, value, vscode.ConfigurationTarget.Global),
    hideNotice: async (id) => {
      const key = Object.prototype.hasOwnProperty.call(NOTICE_KEYS, id) ? NOTICE_KEYS[id] : undefined;
      if (!key) return;
      await state.update(key, true);
      f.viewers.post({ type: id });
    },
    hiddenNotices: () =>
      Object.keys(NOTICE_KEYS).filter((id) => {
        const key = NOTICE_KEYS[id];
        return !!key && state.get(key);
      }),
    ffmpegState: () => f.setup.ffmpegState(),
    setTranscodePref: (m) => pages.setTranscodePref(m),
    onPageMessage: (m, viewer) => pages.onPageMessage(m, viewer),
    compareFolder: (folder, viewer) => compare.compareFolderRow(viewer, folder),
    openFolderFile: (viewer, target, opts) => open.openFolderFile(viewer, target, opts),
    fullscreen: (viewer) => fullscreen.toggle(viewer),
    fullscreenAnswer: (viewer, answer) => fullscreen.confirm(viewer, answer),
    onReady: (viewer) => fullscreen.sync(viewer),
    onOpened: (viewer) => {
      notices.center
        .request(notices.ffmpegPrompt.request(viewer.session.title))
        .catch((e: unknown) => log(`ffmpeg prompt failed: ${stackOf(e)}`));
    },
    adoptMs: switches.load.adoptMs,
    link: (name) => {
      const sim = f.linkSim();
      return sim ? sim.wrapChannel(name) : null;
    },
    pipe: core.remoteName() && core.remoteName() !== 'wsl' ? f.pipe : null,
    debug: switches.debug,
    remote: !!core.host().remoteName,
  };
}
