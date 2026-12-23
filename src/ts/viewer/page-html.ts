// The page's HTML input for one render: its config (clips, tiles, prefs, rail) and asset URIs under the media root.
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as folderRail from '../folder-rail';
import { inlineAssetsFor } from '../page-assets';
import { DEBUG_SCRIPTS, ENTRY_SCRIPT, unifiedAssets, type UnifiedHtmlInput } from '../unified-html';
import { clipDescriptor, sourceKindOf } from '../unified-session';
import { isFileClip } from './clip-prepare';
import type { ViewerSession, ViewerUri } from './ports';
import type { ViewerCore } from './viewer-core';

export function renderHtml(core: ViewerCore, media: ViewerUri, s: ViewerSession): UnifiedHtmlInput {
  const { deps, panel, vscode } = core;
  const webview = panel.webview;
  const uri = (...p: string[]): string => webview.asWebviewUri(vscode.Uri.joinPath(media, ...p)).toString();
  const build = deps.libavBuild();
  const ec = deps.engineCfg(webview);
  const first = s.clips[0];
  const folder = !!deps.rail && isFileClip(first);
  const target = s.openTarget;
  const cfg: Record<string, unknown> = {
    page: ++core.page,
    debug: !!deps.debug,
    engine: ec,
    clips: s.clips.map((c) => ({ ...clipDescriptor(c), id: c.id })),
    tiles: s.order,
    prefs: deps.prefs(),
    rail:
      deps.rail && folder
        ? { ...folderRail.sanitizeRailPrefs(deps.rail.prefs.get()), layout: deps.rail.layout() }
        : null,
    sourceKind: first ? sourceKindOf(first) : 'file',
  };
  if (target && target.goto) cfg['goto'] = target.goto;
  if (target && target.savedPos) cfg['savedPos'] = target.savedPos;
  if (target && target.railCarry) cfg['railCarry'] = target.railCarry;
  if (target && target.fromAutoNext) cfg['fromAutoNext'] = true;
  // The VSIX ships without the test probes (.vscodeignore): all of them or none.
  const probes = !!deps.debug && Object.values(DEBUG_SCRIPTS).every((f) => fs.existsSync(path.join(media.fsPath, f)));
  const { cssFiles, scriptFiles } = unifiedAssets({ entry: ENTRY_SCRIPT, debug: probes });
  const { inlineCss, inlineScripts } = inlineAssetsFor(media.fsPath, {
    cssFiles,
    scriptFiles,
    inlineScripts: !!deps.remote,
  });
  return {
    cspSource: webview.cspSource,
    uri,
    base: webview.asWebviewUri(build.dir).toString(),
    loader: build.loader,
    nonce: crypto.randomBytes(16).toString('base64'),
    cfg,
    framePort: deps.framePort,
    transport: deps.nativeTransport ? deps.nativeTransport() : 'message',
    debug: !!deps.debug,
    probes,
    inlineCss,
    inlineScripts,
  };
}
