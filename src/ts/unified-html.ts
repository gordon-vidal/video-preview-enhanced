import { decoderUrls, earlyFetchUrls } from './decoder-assets';
import { assetTags, earlyFetchScript, frameSourcesOf, jsonForScript } from './page-assets';
import * as pageManifest from '../../media/page-manifest.json';

interface PageManifest {
  readonly css: readonly string[];
  readonly scripts: readonly string[];
  readonly debugScripts: Readonly<Record<string, string>>;
  readonly entry: string;
}

// Bundled by esbuild into dist/extension.js and src/unified-html.js: nothing is read from disk at activation.
const MANIFEST: PageManifest = pageManifest;

export const UNIFIED_CSS: readonly string[] = MANIFEST.css;
// Load order matters (media/page-manifest.json): each script reads globals the ones before it define.
export const UNIFIED_SCRIPTS: readonly string[] = MANIFEST.scripts;
// The test probes (about 1,700 lines), only with cfg.debug: each goes after the script it needs.
export const DEBUG_SCRIPTS: Readonly<Record<string, string>> = MANIFEST.debugScripts;
export const ENTRY_SCRIPT: string = MANIFEST.entry;

export interface UnifiedHtmlInput {
  readonly cspSource: string;
  readonly uri: (...p: string[]) => string;
  readonly base: string;
  readonly loader: string;
  readonly nonce: string;
  readonly cfg: unknown;
  readonly sequence?: boolean | undefined;
  readonly framePort?: number | undefined;
  readonly transport?: string | undefined;
  readonly debug?: boolean | undefined;
  /** Load the test probes; `debug` alone only widens the CSP. */
  readonly probes?: boolean | undefined;
  readonly bodyClass?: string | undefined;
  readonly entryScript?: string | undefined;
  readonly inlineCss?: readonly string[] | undefined;
  readonly inlineScripts?: Readonly<Record<string, string>> | undefined;
}

export interface UnifiedAssetOptions {
  readonly entry?: string | undefined;
  readonly debug?: boolean | undefined;
}

export interface UnifiedAssets {
  readonly cssFiles: readonly string[];
  readonly scriptFiles: readonly string[];
}

/** The page's stylesheets and scripts, `entry` last; the test probes only with `debug`. */
export function unifiedAssets({ entry, debug }: UnifiedAssetOptions = {}): UnifiedAssets {
  const base = debug
    ? UNIFIED_SCRIPTS.flatMap((f) => {
        const probe = DEBUG_SCRIPTS[f];
        return probe ? [f, probe] : [f];
      })
    : UNIFIED_SCRIPTS;
  return { cssFiles: UNIFIED_CSS, scriptFiles: entry ? [...base, entry] : base };
}

export function unifiedHtml(p: UnifiedHtmlInput): string {
  const { cspSource, uri, base, nonce } = p;
  const csp = [
    "default-src 'none'",
    `img-src ${cspSource} blob: data:`,
    `media-src ${cspSource} blob: data:`,
    `style-src 'nonce-${nonce}' ${cspSource}`,
    // The decoder worker is created from a blob and imports libav.js and its WebAssembly.
    `script-src 'nonce-${nonce}' ${cspSource} blob: 'wasm-unsafe-eval'`,
    'worker-src blob:',
    [
      'connect-src',
      cspSource,
      'blob:',
      ...frameSourcesOf({ framePort: p.framePort, transport: p.transport || 'message', debug: !!p.debug }),
    ].join(' '),
  ].join('; ');
  // Early decoder fetch: engine.js takes self.vpeEarly; image sequences have no decoder.
  const early = p.sequence ? [] : earlyFetchUrls(decoderUrls({ media: (f) => uri(f), base, loader: p.loader }));
  const earlyJs = early.length ? `${earlyFetchScript(early, nonce)}\n` : '';
  const { cssFiles, scriptFiles } = unifiedAssets({ entry: p.entryScript, debug: !!p.probes });
  const { styles, scripts } = assetTags({
    uri,
    nonce,
    cssFiles,
    scriptFiles,
    inlineCss: p.inlineCss,
    inlineScripts: p.inlineScripts,
  });
  const classes = [p.bodyClass ? String(p.bodyClass).replace(/[^\w -]/g, '') : '', 'vpe-svelte'].filter(Boolean);
  const bodyClass = ` class="${classes.join(' ')}"`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp};">
<meta name="viewport" content="width=device-width, initial-scale=1">
${earlyJs}${styles}
</head><body${bodyClass}>
<script type="application/json" id="cfg">${jsonForScript(p.cfg)}</script>
<div id="vpe-svelte"></div>
<div id="subs" hidden></div>
${scripts}
</body></html>`;
}
