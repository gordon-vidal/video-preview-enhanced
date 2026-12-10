import type { PageTag, VsCodeApi } from '../session/VsCodeWebviewPort';
import { bestEffort } from '../playback/best-effort';
import { readCfg } from './clipSpecs';
import { releaseUnclaimedEarlyFetch } from './EarlyFetch';
import type { BootEnv, EngineAdapterApi, Playback } from './types';
import { ReleaseStack } from './ReleaseStack';
import { UnifiedPage, type PageParts, type UnifiedApp } from './UnifiedPage';
import { WidgetLookup } from './WidgetLookup';

type ClockHost = Parameters<Playback['clock']['createSystemClock']>[0];

interface BrowserGlobals {
  readonly window?: Window;
  readonly acquireVsCodeApi?: () => VsCodeApi;
  readonly VpeEngineAdapter?: EngineAdapterApi;
}

/** Boots the page: everything it makes is released, newest first, by its dispose or by a boot that throws. */
export function boot(env: BootEnv = {}): UnifiedApp {
  const undo = new ReleaseStack();
  let platform: { dispose(): void } | null = null;
  try {
    const parts = openPage(env, undo);
    platform = parts.platform;
    const page = new UnifiedPage(parts, undo);
    page.begin();
    return page;
  } catch (error) {
    undo.stop();
    // A page that never finished starting saves nothing: its platform goes before the view's last save.
    bestEffort(() => platform?.dispose());
    undo.release();
    throw error;
  }
}

function need<T>(name: string, v: T | null | undefined): T {
  if (!v) throw new Error(`VpeUnified.boot: ${name} is missing`);
  return v;
}

const tagOf = (v: unknown): PageTag | undefined => (typeof v === 'string' || typeof v === 'number' ? v : undefined);

function openPage(env: BootEnv, undo: ReleaseStack): PageParts {
  const G = globalThis as unknown as BrowserGlobals;
  const win = env.win || G.window || null;
  undo.add(releaseUnclaimedEarlyFetch(win));
  const doc = env.doc || (win && win.document);
  if (!doc) throw new Error('VpeUnified.boot: a document is required');
  const channel = env.channel || null;
  const vscode = channel
    ? channel.api
    : env.vscode || (typeof G.acquireVsCodeApi === 'function' ? G.acquireVsCodeApi() : null);
  if (!vscode) throw new Error('VpeUnified.boot: the webview API (vscode) is required');
  const cfg = env.cfg || readCfg(doc);
  const widgets = new WidgetLookup(env.widgets || {}, win);
  const EngineApi = need('VpeEngineAdapter', env.engineApi || G.VpeEngineAdapter);
  const Session = need('VpeSession', widgets.get('VpeSession'));
  const playbackApi = widgets.require('VpePlayback');
  // The clock reads the window's timers on every call: the simulator swaps them after the page loads.
  const clock = env.clock || playbackApi.clock.createSystemClock(win as ClockHost);
  const canFrame = !!env.clock || !!(win && typeof win.requestAnimationFrame === 'function');

  // A channel's own events only: the window's messages (HMR, extensions, frames) never reach a web page's session.
  const host = new Session.VsCodeWebviewPort({
    vscode,
    win: channel ? channel.events : win,
    page: tagOf(cfg.page),
    boot: tagOf(cfg.boot),
  });
  undo.add(() => host.dispose());
  const timers = Session.pageSchedulerOf(win || globalThis);
  const location = win && win.location ? win.location : null;
  const platform = env.platformFactory
    ? env.platformFactory({ port: host, timers, win, doc, cfg })
    : new Session.VsCodePagePlatform({
        port: host,
        timers,
        win,
        doc,
        origin: location ? location.origin : undefined,
        goto: cfg.goto,
        fragment: location ? location.hash : null,
        folderCarry: cfg.railCarry,
      });
  undo.add(() => platform.dispose());
  return {
    env,
    win,
    doc,
    vscode,
    cfg,
    EngineApi,
    widgets,
    Session,
    playbackApi,
    clock,
    canFrame,
    host,
    platform,
  };
}
