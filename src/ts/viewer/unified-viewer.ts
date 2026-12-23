// One webview panel's viewer: its session, the page's messages, and the lifetime of everything it started.
import { DirectPlay } from './direct-play';
import { EXT_ID } from '../activation/core';
import { WireProblemLog } from '../host-wire';
import { systemClock } from '../platform/clock';
import { createUnifiedSession } from '../unified-session';
import { BlockFiles } from './block-files';
import { ClipDecoders } from './clip-decoders';
import { ClipLoader } from './clip-loader';
import { SavedPositions, Subtitles } from './clip-memory';
import { fileKey, isFileClip } from './clip-prepare';
import { ClipWatch } from './clip-watch';
import { defaultDecoderFactory } from './decoder-factory';
import { FrameRequests } from './frame-requests';
import { renderHtml } from './page-html';
import { PanelLink } from './panel-link';
import type { UnifiedViewer, ViewerClip, ViewerInit, ViewerSession } from './ports';
import { RailHost } from './rail-host';
import { ViewerCore } from './viewer-core';
import { ViewerPrefs } from './viewer-prefs';
import { fireAndLog } from '../best-effort';
import { messageOf } from '../activation/errors';

const ORIGIN = /^vscode-webview:\/\/[a-z0-9-]+$/;

interface PageEnvelope {
  readonly type?: unknown;
  readonly page?: unknown;
  readonly origin?: unknown;
  readonly msg?: unknown;
}

/** The parts of one viewer, each owning its own state; the trunk wires them to the session and ends them together. */
interface Parts {
  readonly decoders: ClipDecoders;
  readonly blocks: BlockFiles;
  readonly frames: FrameRequests;
  readonly watch: ClipWatch;
  readonly positions: SavedPositions;
  readonly subs: Subtitles;
  readonly loader: ClipLoader;
  readonly prefs: ViewerPrefs;
  readonly rail: RailHost;
  readonly link: PanelLink;
}

function wireSession(
  core: ViewerCore,
  p: Parts,
  init: ViewerInit,
  media: ViewerInit['context']['extensionUri'],
): ViewerSession {
  const { deps, panel, vscode } = core;
  const v = (): UnifiedViewer => core.viewer;
  const wireProblems = new WireProblemLog(core.log);
  return createUnifiedSession<ViewerClip>({
    panel,
    initialClip: init.clip,
    maxVideos: deps.maxVideos ? deps.maxVideos() : undefined,
    renderHtml: (s) => renderHtml(core, media, s),
    openTarget: init.openTarget || null,
    onWireProblem: (problem) => wireProblems.report(problem),
    onPost: (m) => p.link.post(m),
    onPickVideo: () => p.loader.pickVideos(),
    onReplacePick: (oldId) => p.loader.replacePick(oldId),
    onReadBlock: (c, m) => p.blocks.read(c, m),
    onThumb: (c, m) => p.frames.thumb(c, m),
    onNative: (c, m) => p.decoders.route(c, m),
    onTileSize: () => p.decoders.resize(),
    onCopyText: (text) => vscode.env.clipboard.writeText(text),
    onOpenSettings: () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXT_ID}`),
    onFullscreen: () => deps.fullscreen?.(v()),
    onFullscreenAnswer: (answer) => deps.fullscreenAnswer?.(v(), answer),
    onPlaybackPrefs: (m) => (deps.setPlaybackPrefs ? deps.setPlaybackPrefs(m, v()) : undefined),
    onRailMessage: (m) => p.rail.onMessage(m),
    onLoadSubs: (c) => p.subs.load(c ? c : null),
    onSaveFrame: (m, s) => {
      const c = s.clipFor(m);
      return c && deps.saveFrame ? deps.saveFrame(c, m, v()) : undefined;
    },
    onCopyLink: (c, m) => p.frames.copyLink(c, m),
    onExportAb: (kind, c, m) => p.frames.exportAb(kind, c ? c : null, m),
    onExactFrame: (c, m) => p.frames.exactFrame(c, m),
    onPos: (c, pos) => p.positions.onPos(c, pos),
    onAction: (id, m) => p.prefs.action(id, m),
    onTranscodePref: (m) => p.prefs.transcodePref(m),
    onTranscodeResolution: (c, m) => p.prefs.transcodeResolution(c ? c : null, m),
    onOriginalTile: (c) => (p.decoders.kindOf(c.id) === 'stream' ? p.decoders.toBuiltIn(c.id) : undefined),
    onQuality: (c, m) => p.prefs.quality(c, m),
    onRailAdopted: (m) => p.rail.adopted(m),
    onExternal: (m) => {
      if (!deps.external) return undefined;
      const c = core.session.clipFor(m);
      return deps.external(c ? c : null, v());
    },
    onOpenUrl: () => (deps.openUrl ? deps.openUrl() : undefined),
    onOther: (m) => (deps.onPageMessage ? deps.onPageMessage(m, v()) : undefined),
  });
}

export function createUnifiedViewer(init: ViewerInit): UnifiedViewer {
  const { vscode, context, panel, clip, registry, openTarget, deps } = init;
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const webview = panel.webview;
  webview.options = { enableScripts: true, localResourceRoots: [media] };
  const core = new ViewerCore(
    deps,
    vscode,
    panel,
    clip,
    deps.clock || systemClock,
    deps.link ? deps.link(clip.label) : null,
  );
  const closing = new AbortController();
  const decoders = new ClipDecoders(core, deps.decoders || defaultDecoderFactory(deps));
  const loader = new ClipLoader(core, decoders);
  const p: Parts = {
    decoders,
    loader,
    blocks: new BlockFiles(core, decoders),
    frames: new FrameRequests(core, decoders),
    watch: new ClipWatch(core, (id, why) => loader.reprepare(id, why)),
    positions: new SavedPositions(core),
    subs: new Subtitles(core),
    prefs: new ViewerPrefs(core, decoders, loader),
    rail: new RailHost(core, loader, openTarget),
    link: new PanelLink(core, () => decoders.applyBudget()),
  };
  core.budget = p.link.budget;
  const directPlay = new DirectPlay(core, loader, () => deps.pipe?.panelKbps() ?? null);
  core.whenLinkMeasured = (then) => p.link.whenMeasured(then);
  /** Whether this panel showed the video before: not after a reload or a recreated document. */
  const shownVideos = new Set<string>();
  const videoKey = (c: ViewerClip): string => (c.uri ? fileKey(c.uri) : c.id);
  const sendSubs = (c: ViewerClip): void => {
    p.subs.send(c).catch((e: unknown) => core.log(`subtitles: ${messageOf(e)}`));
  };

  const session = wireSession(core, p, init, media);
  core.session = session;
  session.onChange((e) => {
    if (e !== 'clips') return;
    // Tests read this log line.
    if (!core.disposed && session.clips.length >= 2) core.log(`tiles: ${session.clips.length}`);
    if (session.clips.length < 2) core.budget?.reset();
    if (session.ready) directPlay.check();
    const shown = new Set(session.clips.map((c) => c.id));
    for (const id of p.blocks.ids()) if (!shown.has(id)) p.blocks.close(id);
    for (const id of decoders.ids()) if (!shown.has(id)) decoders.close(id);
    decoders.regroup();
    for (const id of p.watch.ids()) if (!shown.has(id)) p.watch.unwatch(id);
    for (const id of [...decoders.resolutions.keys()]) if (!shown.has(id)) decoders.resolutions.delete(id);
    p.subs.keepOnly(shown);
    p.positions.keepOnly(shown);
    for (const c of core.clips()) {
      p.watch.watch(c);
      if (!session.ready) continue;
      shownVideos.add(videoKey(c));
      sendSubs(c);
    }
  });
  p.watch.watch(clip);
  const unregister = registry ? registry.add(session) : () => {};

  function onPageReady(): void {
    p.link.measure();
    if (!p.link.whenMeasured(() => directPlay.check())) directPlay.check();
    p.subs.reset();
    for (const c of core.clips()) sendSubs(c);
    p.prefs.replayHiddenNotices();
    if (deps.ffmpegState) {
      const at = core.page;
      Promise.resolve(deps.ffmpegState()).then(
        (st: unknown) => {
          const s = st as { installed?: unknown; offer?: unknown; mb?: number } | null | undefined;
          if (s && !core.disposed && at === core.page)
            core.postAny({ type: 'ffmpegState', installed: !!s.installed, offer: !!s.offer, mb: s.mb });
        },
        () => {},
      );
    }
    p.rail.sendPos().catch((e: unknown) => core.log(`folder: ${(e as { code?: unknown } | null)?.code || e}`));
    if (deps.onReady) {
      try {
        deps.onReady(viewer);
      } catch (e) {
        core.log(`ready: ${messageOf(e)}`);
      }
    }
    const fresh = core.clips().filter((c) => !shownVideos.has(videoKey(c)));
    for (const c of fresh) shownVideos.add(videoKey(c));
    if (fresh.length && deps.onOpened) {
      try {
        deps.onOpened(viewer);
      } catch (e) {
        core.log(`opened: ${messageOf(e)}`);
      }
    }
  }

  function receive(raw: unknown): Promise<unknown> | undefined {
    if (core.disposed || !raw || typeof raw !== 'object') return undefined;
    const m = raw as PageEnvelope;
    if (m.page !== core.page) return undefined;
    if (m.type === 'ready') {
      // A new document (VS Code can recreate one from the same HTML): its decoders and exports start over.
      core.origin = typeof m.origin === 'string' && ORIGIN.test(m.origin) ? m.origin : null;
      decoders.closeAll();
      core.budget?.reset();
      p.frames.cancelExports();
    }
    if (m.type === 'log') {
      core.log(`webview: ${String(m.msg)}`);
      return undefined;
    }
    const done = Promise.resolve(session.onMessage(m)).catch((e: unknown) => {
      core.log(`${String(m.type)} failed: ${(e as { stack?: unknown } | null)?.stack || e}`);
      // Never leak raw OS error messages (e.g. fs.stat ENOENT paths) into the webview toast.
      if (!core.disposed) core.toast('Video Preview action failed.');
    });
    if (m.type === 'ready') onPageReady();
    return done;
  }
  webview.onDidReceiveMessage((m) => {
    const link = core.link;
    if (link && m) {
      link.sendUp(m, () => {
        const done = receive(m);
        if (done) fireAndLog(done, 'linked message', core.log);
      });
      return undefined;
    }
    return receive(m);
  });

  function dispose(): void {
    if (core.disposed) return;
    for (const c of core.clips()) p.positions.flush(c);
    core.disposed = true;
    closing.abort();
    p.frames.abortThumb();
    p.rail.cancelHandoff();
    p.frames.cancelExports();
    p.rail.dispose();
    p.watch.closeAll();
    decoders.closeAll();
    p.blocks.closeAll();
    unregister();
    p.link.dispose();
    if (core.link) core.link.dispose();
    session.dispose();
    if (viewer.onDispose) viewer.onDispose();
    core.log('session closed');
  }
  panel.onDidDispose(dispose);
  panel.onDidChangeViewState(() => {
    if (core.disposed) return;
    session.setActive(!!panel.active);
    p.rail.setVisible(!!panel.visible);
    if (!panel.visible) {
      p.frames.abortThumb();
      p.frames.cancelExports({ hidden: true });
    }
    p.link.setVisible(!!panel.visible);
    decoders.setHidden(!panel.visible);
    session.post({ type: 'setVisible', visible: !!panel.visible, active: !!panel.active });
  });
  session.setActive(!!panel.active);

  const viewer: UnifiedViewer = {
    session,
    panel,
    receive,
    dispose,
    addUri: (uri, o) => loader.addUri(uri, o),
    grabFrame: (frame, signal, clipId) => p.frames.grabFrame(frame, signal, clipId),
    railHandoff: (intent) => p.rail.handoff(intent),
    useFullRes: () => p.prefs.useFullRes(),
    railDir: () => p.rail.dir(),
    post: (m) => session.post(m as Parameters<ViewerSession['post']>[0]),
    queryAb: (then) => core.postAny(then ? { type: 'abQuery', then } : { type: 'abQuery' }),
    goto: (target, clipId) => session.goto(target, clipId),
    reloadClip: (clipId) => loader.reprepare(clipId, 'reload'),
    decoderOf: (clipId) => decoders.decoderOf(clipId),
    decoderKind: (clipId) => decoders.kindOf(clipId),
    debugExported: null,
    debugClipExported: null,
    debugExportPaused: false,
    debugExportWaits: 0,
    debugState: () => ({
      tiles: session.clips.map((c) => {
        const decision = decoders.kindOf(c.id) || 'builtin';
        const decoder = decoders.decoderOf(c.id)?.debugState?.() || null;
        return {
          decision,
          storedPosition: p.positions.saved(c.id),
          stream: decision === 'stream' ? decoder : null,
          ...(decoder as object | null),
        };
      }),
      exported: viewer.debugExported,
      clipExported: viewer.debugClipExported,
      exportPaused: viewer.debugExportPaused,
      exportWaits: viewer.debugExportWaits,
    }),
    busy: () => decoders.decoders().some((d) => typeof d.busy === 'function' && d.busy()),
    async reloadAll(why) {
      if (core.disposed) return;
      decoders.builtIn.clear();
      // Sequential (no N parallel encoder probes) in one batch, so Compare tiles start together with balanced caps.
      await session.batch(async () => {
        for (const c of core.clips().slice()) {
          if (core.disposed || !isFileClip(c)) continue;
          await loader.reprepare(c.id, why);
        }
      });
    },
    useOriginalVideo: () =>
      session.clips
        .filter((c) => decoders.kindOf(c.id) === 'stream')
        .map((c) => decoders.toBuiltIn(c.id))
        .some(Boolean),
    lossyTiles: () =>
      core.clips().filter((c) => {
        const d = decoders.decoderOf(c.id);
        return !!d && typeof d.lossy === 'function' && d.lossy();
      }),
    onDispose: null,
    get disposed() {
      return core.disposed;
    },
    closed: closing.signal,
    show() {
      if (!core.disposed) session.render();
      const n = session.clips.length;
      core.log(
        `opened, ${clip.size} bytes${clip.transcode ? ', live transcode' : clip.native ? ', native ffmpeg' : ''}${n >= 2 ? `, ${n} tiles` : ''}`,
      );
    },
  };
  core.viewer = viewer;
  return viewer;
}
