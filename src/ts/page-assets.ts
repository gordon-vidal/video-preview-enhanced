import * as fs from 'node:fs';
import * as path from 'node:path';

/** Small helper scripts up to this size are inlined on remote hosts: each webview resource is an SSH round trip. */
export const INLINE_SCRIPT_MAX_BYTES = 16 * 1024;
const mediaCache = new Map<string, string>();

export interface InlineAssetOptions {
  readonly cssFiles?: readonly string[];
  readonly scriptFiles?: readonly string[];
  readonly inlineScripts?: boolean;
}

export interface InlineAssets {
  readonly inlineCss: string[];
  readonly inlineScripts: Record<string, string>;
}

export interface AssetTagInput {
  readonly uri: (...p: string[]) => string;
  readonly nonce: string;
  readonly cssFiles: readonly string[];
  readonly scriptFiles: readonly string[];
  readonly inlineCss?: readonly string[] | undefined;
  readonly inlineScripts?: Readonly<Record<string, string>> | undefined;
}

export interface AssetTags {
  readonly styles: string;
  readonly scripts: string;
}

export interface FrameSourceInput {
  readonly framePort?: number | undefined;
  readonly transport: string;
  readonly debug: boolean;
}

export type FetchPriority = 'low' | 'high';

export function escapeStyle(css: string): string {
  return String(css).replace(/<\/style/gi, '<\\/style');
}

export function escapeScript(js: string): string {
  return String(js)
    .replace(/<\/script/gi, '<\\/script')
    .replace(/<!--/g, '<\\!--');
}

export function readMediaAsset(mediaDir: string, file: string): string | null {
  if (!mediaDir || !file) return null;
  const full = path.join(mediaDir, file);
  const cached = mediaCache.get(full);
  if (cached !== undefined) return cached;
  try {
    const text = fs.readFileSync(full, 'utf8');
    mediaCache.set(full, text);
    return text;
  } catch {
    return null;
  }
}

export function inlineAssetsFor(
  mediaDir: string,
  { cssFiles = [], scriptFiles = [], inlineScripts = false }: InlineAssetOptions = {},
): InlineAssets {
  const inlineCss: string[] = [];
  let cssOk = cssFiles.length > 0;
  for (const f of cssFiles) {
    const text = readMediaAsset(mediaDir, f);
    if (text === null) {
      cssOk = false;
      break;
    }
    inlineCss.push(text);
  }
  const scripts: Record<string, string> = {};
  if (inlineScripts && mediaDir) {
    for (const f of scriptFiles) {
      const text = readMediaAsset(mediaDir, f);
      if (text !== null && text.length <= INLINE_SCRIPT_MAX_BYTES) scripts[f] = text;
    }
  }
  return { inlineCss: cssOk ? inlineCss : [], inlineScripts: scripts };
}

export function assetTags({ uri, nonce, cssFiles, scriptFiles, inlineCss, inlineScripts }: AssetTagInput): AssetTags {
  const styles =
    Array.isArray(inlineCss) && inlineCss.length
      ? inlineCss.map((css) => `<style nonce="${nonce}">${escapeStyle(css)}</style>`).join('\n')
      : cssFiles.map((f) => `<link rel="stylesheet" href="${uri(f)}">`).join('\n');
  const inlined: Readonly<Record<string, string>> = inlineScripts || {};
  const scripts = scriptFiles
    .map((s) => {
      const text = Object.prototype.hasOwnProperty.call(inlined, s) ? inlined[s] : undefined;
      return text !== undefined
        ? `<script nonce="${nonce}" data-src="${s}">${escapeScript(text)}</script>`
        : `<script nonce="${nonce}" src="${uri(s)}"></script>`;
    })
    .join('\n');
  return { styles, scripts };
}

export function frameSourcesOf({ framePort, transport, debug }: FrameSourceInput): string[] {
  const loopback = framePort ? `127.0.0.1:${framePort}` : '';
  if (!loopback) return [];
  return [
    ...(debug || transport === 'http' ? [`http://${loopback}`] : []),
    // 'http' too: a Compare that grows to a large grid moves its new tiles to WebSockets.
    ...(debug || transport === 'ws' || transport === 'http' ? [`ws://${loopback}`] : []),
  ];
}

export const jsonForScript = (v: unknown): string => String(JSON.stringify(v)).replace(/</g, '\\u003c');

/**
 * The head script that starts downloading the decoder's files before any other script runs: the first decoder takes
 * `self.vpeEarly` (media/decoder-boot.js), the page aborts it if none does (media/page/EarlyFetch.ts).
 * @param priority a web page passes 'low' so its own scripts and styles load first
 */
export function earlyFetchScript(urls: readonly string[], nonce?: string, priority?: FetchPriority): string {
  const attr = nonce ? ` nonce="${nonce}"` : '';
  const opts = priority
    ? `{priority:${jsonForScript(priority)},signal:controller.signal}`
    : '{signal:controller.signal}';
  return `<script${attr}>{const controller=new AbortController(), responses={};self.vpeEarly={controller,responses};for(const u of ${jsonForScript(urls)})responses[u]=fetch(u,${opts}).catch(()=>null);}</script>`;
}
