import type { BootEnv, PageWidgets } from './legacy';
import type { UnifiedApp } from './UnifiedPage';

declare const VpeUi: unknown;
declare const VpeAbLoop: unknown;
declare const VpeAutoplay: unknown;
declare const VpeTime: unknown;
declare const VpePicture: unknown;
declare const VpeModes: unknown;
declare const VpeRangeDrag: unknown;
declare const VpeScopes: unknown;
declare const VpeInspect: unknown;
declare const createXray: unknown;
declare const VpeHdr: unknown;
declare const VpeExact: unknown;
declare const VpeFramePlayer: unknown;
declare const VpeDebugProbe: unknown;
declare const VpeCompareDebug: unknown;
declare const CompareGrid: unknown;
declare const VpePlayerUiInput: unknown;

interface PageGlobals {
  acquireVsCodeApi?: unknown;
  document?: Document;
  vpeUnified?: UnifiedApp;
}

// Classic <script> top-level `const` widgets live in the global lexical scope, not on `window`.
function browserWidgets(): PageWidgets {
  return {
    VpeUi: typeof VpeUi !== 'undefined' ? VpeUi : undefined,
    VpeAbLoop: typeof VpeAbLoop !== 'undefined' ? VpeAbLoop : undefined,
    VpeAutoplay: typeof VpeAutoplay !== 'undefined' ? VpeAutoplay : undefined,
    VpeTime: typeof VpeTime !== 'undefined' ? VpeTime : undefined,
    VpePicture: typeof VpePicture !== 'undefined' ? VpePicture : undefined,
    VpeModes: typeof VpeModes !== 'undefined' ? VpeModes : undefined,
    VpeRangeDrag: typeof VpeRangeDrag !== 'undefined' ? VpeRangeDrag : undefined,
    VpeScopes: typeof VpeScopes !== 'undefined' ? VpeScopes : undefined,
    VpeInspect: typeof VpeInspect !== 'undefined' ? VpeInspect : undefined,
    createXray: typeof createXray !== 'undefined' ? createXray : undefined,
    VpeHdr: typeof VpeHdr !== 'undefined' ? VpeHdr : undefined,
    VpeExact: typeof VpeExact !== 'undefined' ? VpeExact : undefined,
    VpeFramePlayer: typeof VpeFramePlayer !== 'undefined' ? VpeFramePlayer : undefined,
    VpeDebugProbe: typeof VpeDebugProbe !== 'undefined' ? VpeDebugProbe : undefined,
    VpeCompareDebug: typeof VpeCompareDebug !== 'undefined' ? VpeCompareDebug : undefined,
    CompareGrid: typeof CompareGrid !== 'undefined' ? CompareGrid : undefined,
    VpePlayerUiInput: typeof VpePlayerUiInput !== 'undefined' ? VpePlayerUiInput : undefined,
  } as PageWidgets;
}

/** In a webview page with its #cfg only: Node and the mock-up load the bundle without booting it. */
export function autoBoot(boot: (env: BootEnv) => UnifiedApp): void {
  const G = globalThis as unknown as PageGlobals;
  const doc = G.document;
  if (typeof G.acquireVsCodeApi !== 'function' || !doc || !doc.getElementById('cfg')) return;
  try { G.vpeUnified = boot({ widgets: browserWidgets() }); } catch (err) {
    console.error('VpeUnified.boot failed', err);
    const msg = doc.getElementById('message');
    if (msg) msg.textContent = `Unified viewer boot failed: ${(err as { message?: unknown } | null)?.message || err}`;
  }
}
