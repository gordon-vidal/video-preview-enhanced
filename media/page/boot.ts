import type { PageTag, VsCodeApi } from '../session/VsCodeWebviewPort';
import { readCfg } from './clipSpecs';
import { releaseUnclaimedEarlyFetch } from './EarlyFetch';
import type { BootEnv, EngineAdapterApi, LegacyUiApi, Playback, StateApi } from './legacy';
import { ReleaseStack } from './ReleaseStack';
import { UnifiedPage, type PageParts, type UnifiedApp } from './UnifiedPage';
import { WidgetLookup } from './WidgetLookup';

type ClockHost = Parameters<Playback['clock']['createSystemClock']>[0];

interface BrowserGlobals {
  readonly window?: Window;
  readonly acquireVsCodeApi?: () => VsCodeApi;
  readonly VpePlayerState?: StateApi;
  readonly VpeEngineAdapter?: EngineAdapterApi;
  readonly VpePlayerUi?: LegacyUiApi;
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
    try { if (platform) platform.dispose(); } catch {}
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
  const vscode = env.vscode || (typeof G.acquireVsCodeApi === 'function' ? G.acquireVsCodeApi() : null);
  if (!vscode) throw new Error('VpeUnified.boot: the webview API (vscode) is required');
  const cfg = env.cfg || readCfg(doc);
  const widgets = new WidgetLookup(env.widgets || {}, win);
  const S = need('VpePlayerState', env.stateApi || G.VpePlayerState);
  const EngineApi = need('VpeEngineAdapter', env.engineApi || G.VpeEngineAdapter);
  const Session = need('VpeSession', widgets.get('VpeSession'));
  const UiApi = need('VpePlayerUi', env.uiApi || G.VpePlayerUi);
  const playbackApi = widgets.require('VpePlayback');
  // The clock reads the window's timers on every call: the simulator swaps them after the page loads.
  const clock = env.clock || playbackApi.clock.createSystemClock(win as ClockHost);
  const canFrame = !!env.clock || !!(win && typeof win.requestAnimationFrame === 'function');

  const host = new Session.VsCodeWebviewPort({ vscode, win, page: tagOf(cfg.page), boot: tagOf(cfg.boot) });
  undo.add(() => host.dispose());
  const location = win && win.location ? win.location : null;
  const platform = new Session.VsCodePagePlatform({
    port: host, timers: Session.pageSchedulerOf(win || globalThis), win, doc, origin: location ? location.origin : undefined,
    goto: cfg.goto, fragment: location ? location.hash : null, folderCarry: cfg.railCarry,
  });
  undo.add(() => platform.dispose());
  return {
    env, win, doc, vscode, cfg, S, EngineApi, UiApi, widgets, Session, playbackApi, clock, canFrame, host, platform,
  };
}
