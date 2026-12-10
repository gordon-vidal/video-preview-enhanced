/** The part of vscode.Uri the link helpers use; the real Uri satisfies it. */
export interface LinkUri {
  readonly scheme: string;
  readonly authority: string;
  readonly path: string;
  readonly fsPath: string;
  toString(): string;
  with(change: { scheme?: string; authority?: string }): LinkUri;
}

export interface LinkUriFactory {
  file(path: string): LinkUri;
  parse(value: string): LinkUri;
  from(components: { scheme: string; authority: string; path: string }): LinkUri;
}

/** The part of the vscode API the link helpers use. `remoteAuthority` is proposed API and may throw. */
export interface LinkVsCode {
  readonly Uri: LinkUriFactory;
  readonly env: {
    readonly uriScheme: string;
    readonly remoteName?: string;
    readonly remoteAuthority?: string;
  };
}

export interface LinkWebview {
  asWebviewUri(uri: LinkUri): { readonly authority?: string };
}

export interface LinkContext {
  readonly extension: { readonly id: string };
}

export interface GotoTarget {
  t?: number;
  frame?: number;
}

export type FragmentParser = (text: string) => GotoTarget;

export interface NativeSizeConfig {
  readonly nativeMaxHeight: number;
  readonly nativeMaxAuto?: boolean;
  readonly sizeFramesToView?: boolean;
}

export interface NativeVideo {
  readonly index?: number;
  readonly codec?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
}

export interface NativeProbe {
  readonly video?: NativeVideo | null;
  readonly audio?: { readonly index?: number } | null;
}

export interface NativeTools {
  readonly ffmpeg?: string;
  readonly version?: string;
}

export interface DecodeRate {
  readonly fps: number;
  readonly method?: string | null;
}

export interface ProbeRecord {
  readonly results: Readonly<Record<string, DecodeRate>>;
}

export interface FrameLinkDeps {
  readonly vscode: LinkVsCode;
  readonly config: () => NativeSizeConfig;
  readonly decide: { streamHeight(v: NativeVideo | null | undefined): number };
  readonly nativeTransport: () => string;
  readonly probe: { readonly CLIP_FPS: number };
  readonly urlsource: { displayName(url: string): string };
  readonly parseFragment: FragmentParser;
}

export interface ParsedLink {
  target: LinkUri;
  goto: GotoTarget | null;
}

export type CompareMode = 'grid' | 'spotlight' | 'split';

export interface ParsedCompareLink {
  targets: LinkUri[];
  goto: GotoTarget | null;
  mode: CompareMode | null;
}

export interface CompareLinkOptions {
  readonly frame?: number;
  readonly t?: number;
  readonly mode?: string;
  readonly webview?: LinkWebview | null;
}

export interface NativeHeights {
  stream: number;
  message: number;
}

export interface FrameLink {
  gotoFrom(text: string): GotoTarget | null;
  parseLink(query: string): ParsedLink | null;
  parseCompareLink(query: string | null | undefined): ParsedCompareLink | null;
  remoteAuthority(webview: LinkWebview | null | undefined): string;
  localTarget(target: LinkUri): LinkUri | null;
  frameLink(
    context: LinkContext,
    uri: LinkUri,
    frame: number,
    t: number,
    webview: LinkWebview | null | undefined,
  ): string;
  compareLink(context: LinkContext, uris: readonly LinkUri[], opts?: CompareLinkOptions): string;
  nativeHeights(c?: NativeSizeConfig, v?: NativeVideo | null): NativeHeights;
  fitsView(c?: NativeSizeConfig): boolean | undefined;
  nativeKey(
    t: NativeTools,
    pr: NativeProbe,
    d: { readonly method?: string },
    c: NativeSizeConfig,
    framePort: unknown,
  ): string;
  nativeHeight(c?: NativeSizeConfig, v?: NativeVideo | null): number;
  probeSummary(rec: ProbeRecord): string;
  urlBase(url: string): string;
}

export interface FileStamp {
  readonly size?: number;
  readonly mtimeMs?: number;
}

export interface HlsVariant {
  readonly width?: number;
  readonly height?: number;
  readonly bandwidth?: number;
}

export interface HlsMaster {
  readonly media: readonly unknown[];
  readonly iframes: readonly unknown[];
}

export interface HlsPlaylist {
  readonly encrypted?: boolean;
}

export type HlsPlan =
  | { readonly master: null | undefined; readonly playlist: HlsPlaylist }
  | {
      readonly master: HlsMaster;
      readonly playlist: HlsPlaylist;
      readonly variant: HlsVariant;
      readonly variants: readonly HlsVariant[];
      readonly auto?: boolean;
      readonly throughput?: number;
    };

export function sameFile(a: FileStamp | null | undefined, b: FileStamp | null | undefined): boolean {
  return !!a && !!b && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

export function hlsPlanText(plan: HlsPlan): string {
  if (!plan.master) return plan.playlist.encrypted ? ', AES-128' : '';
  const v = plan.variant;
  const rate = plan.throughput ? `, measured ${(plan.throughput / 1e6).toFixed(1)} Mb/s` : '';
  return (
    `, ${plan.variants.length} variants, ${plan.auto ? 'auto' : 'chosen'}: ${v.width}x${v.height} ${v.bandwidth} b/s${rate}` +
    `${plan.master.media.length ? `, ${plan.master.media.length} renditions` : ''}${plan.master.iframes.length ? `, ${plan.master.iframes.length} I-frame playlists` : ''}${plan.playlist.encrypted ? ', AES-128' : ''}`
  );
}

export function gotoFrom(text: string, parseFragment: FragmentParser): GotoTarget | null {
  const g = parseFragment(text);
  return g.t !== undefined || g.frame !== undefined ? g : null;
}

export function createFrameLink(deps: FrameLinkDeps): FrameLink {
  const { vscode, config, decide, nativeTransport, probe, urlsource, parseFragment } = deps;

  const gotoOf = (text: string): GotoTarget | null => gotoFrom(text, parseFragment);

  // The file comes last and runs to the end, so paths with & or + survive (VS Code already decoded the query once).
  function parseLink(query: string): ParsedLink | null {
    const m = /(?:^|&)(file|uri)=(.*)$/s.exec(query);
    if (!m) return null;
    const value = m[2] ?? '';
    const target = m[1] === 'uri' ? vscode.Uri.parse(value) : vscode.Uri.file(value);
    return { target, goto: gotoOf(query.slice(0, m.index)) };
  }

  // Split on known parameter boundaries so file paths containing & survive.
  function parseCompareLink(query: string | null | undefined): ParsedCompareLink | null {
    const targets: LinkUri[] = [];
    const gotoParts: string[] = [];
    let mode: CompareMode | null = null;
    for (const part of String(query || '').split(/&(?=(?:file|uri|frame|t|mode|layout)=)/)) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      const k = part.slice(0, eq);
      const v = part.slice(eq + 1);
      if (!v) continue;
      if (k === 'file') targets.push(vscode.Uri.file(v));
      else if (k === 'uri') {
        try {
          targets.push(vscode.Uri.parse(v));
        } catch {
          /* an unparsable URI is skipped */
        }
      } else if (k === 'frame' || k === 't') gotoParts.push(part);
      else if (k === 'mode' || k === 'layout') {
        const lower = v.toLowerCase();
        if (lower === 'grid' || lower === 'spotlight') mode = lower;
        else if (lower === 'split' || lower === 'wipe') mode = 'split';
      }
    }
    if (!targets.length) return null;
    return { targets, goto: gotoOf(gotoParts.join('&')), mode };
  }

  let windowAuthority = '';

  // env.remoteAuthority is proposed API (throws for us); a webview resource URI's host name carries the same authority.
  function remoteAuthority(webview: LinkWebview | null | undefined): string {
    const name = vscode.env.remoteName;
    if (!name) return '';
    if (windowAuthority) return windowAuthority;
    let a = '';
    try {
      a = vscode.env.remoteAuthority || '';
    } catch {
      a = '';
    }
    if (!a && webview) {
      try {
        const host = String(webview.asWebviewUri(vscode.Uri.file('/')).authority || '');
        const m = /^vscode-remote\+((?:[A-Za-z0-9]|-[0-9a-f]{4})+)\./.exec(host);
        if (m)
          a = (m[1] ?? '').replace(/-([0-9a-f]{4})/g, (_: string, h: string) => String.fromCharCode(parseInt(h, 16)));
      } catch {
        a = '';
      }
    }
    if (a && a.startsWith(`${name}+`)) windowAuthority = a;
    return windowAuthority;
  }

  function localTarget(target: LinkUri): LinkUri | null {
    if (target.scheme !== 'vscode-remote') return target;
    const name = vscode.env.remoteName;
    const auth = String(target.authority || '').toLowerCase();
    const here = remoteAuthority(null).toLowerCase();
    // Before any player has opened, the authority may be unknown: the remote kind must still match.
    const ok = here ? auth === here : !!name && auth.startsWith(`${name.toLowerCase()}+`);
    return ok ? target.with({ scheme: 'file', authority: '' }) : null;
  }

  const linkPart = (uri: LinkUri): string =>
    uri.scheme === 'file' ? `file=${encodeURIComponent(uri.fsPath)}` : `uri=${encodeURIComponent(uri.toString())}`;

  function frameLink(
    context: LinkContext,
    uri: LinkUri,
    frame: number,
    t: number,
    webview: LinkWebview | null | undefined,
  ): string {
    const auth = uri.scheme === 'file' ? remoteAuthority(webview) : '';
    const target = auth ? vscode.Uri.from({ scheme: 'vscode-remote', authority: auth, path: uri.path }) : uri;
    return `${vscode.env.uriScheme}://${context.extension.id}/open?frame=${frame}&t=${t}&${linkPart(target)}`;
  }

  function compareLink(context: LinkContext, uris: readonly LinkUri[], opts: CompareLinkOptions = {}): string {
    const parts: string[] = [];
    if (opts.frame !== undefined) parts.push(`frame=${opts.frame}`);
    if (opts.t !== undefined) parts.push(`t=${opts.t}`);
    if (opts.mode === 'grid' || opts.mode === 'spotlight' || opts.mode === 'split') parts.push(`mode=${opts.mode}`);
    const auth = remoteAuthority(opts.webview || null);
    for (const uri of uris) {
      const target =
        uri.scheme === 'file' && auth
          ? vscode.Uri.from({ scheme: 'vscode-remote', authority: auth, path: uri.path })
          : uri;
      parts.push(linkPart(target));
    }
    return `${vscode.env.uriScheme}://${context.extension.id}/compare?${parts.join('&')}`;
  }

  function nativeHeights(c: NativeSizeConfig = config(), v: NativeVideo | null = null): NativeHeights {
    const message = vscode.env.remoteName === 'wsl' ? Math.min(720, c.nativeMaxHeight) : c.nativeMaxHeight;
    return { stream: c.nativeMaxAuto ? decide.streamHeight(v) : c.nativeMaxHeight, message };
  }

  function fitsView(c: NativeSizeConfig = config()): boolean | undefined {
    return c.nativeMaxAuto && c.sizeFramesToView;
  }

  function nativeKey(
    t: NativeTools,
    pr: NativeProbe,
    d: { readonly method?: string },
    c: NativeSizeConfig,
    framePort: unknown,
  ): string {
    const h = nativeHeights(c, pr.video);
    return JSON.stringify([
      t.ffmpeg,
      t.version,
      pr.video ? [pr.video.index, pr.video.codec, pr.video.width, pr.video.height, pr.video.fps] : null,
      pr.audio ? pr.audio.index : null,
      d.method,
      h.stream,
      h.message,
      fitsView(c),
      framePort ? nativeTransport() : 'message',
    ]);
  }

  function nativeHeight(c: NativeSizeConfig = config(), v: NativeVideo | null = null): number {
    const h = nativeHeights(c, v);
    return nativeTransport() === 'message' ? h.message : h.stream;
  }

  function probeSummary(rec: ProbeRecord): string {
    const all = Object.entries(rec.results);
    const rt = all.filter(([, r]) => r.fps >= probe.CLIP_FPS * 1.2);
    const methods = [...new Set(all.map(([, r]) => r.method).filter((m): m is string => !!m && m !== 'none'))];
    const slow = all
      .filter(([, r]) => r.fps < probe.CLIP_FPS * 1.2)
      .map(
        ([c, r]) =>
          `${c
            .replace(/\/(\d+)\//, ' $1-bit ')
            .replace(/ 2160$/, ' 4K')
            .replace(/ 1080$/, ' 1080p')}: ${r.fps} fps`,
      );
    return (
      `ffmpeg plays ${rt.length} of ${all.length} tested formats in real time here (30 fps)` +
      `${methods.length ? `, decoding on the GPU with ${methods.join(', ')} where that is fast enough` : ', on the CPU'}.${slow.length ? ` Slower: ${slow.join('; ')}.` : ''}`
    );
  }

  function urlBase(url: string): string {
    return (
      urlsource
        .displayName(url)
        .replace(/\.[^.]+$/, '')
        .replace(/[^\w.-]+/g, '_')
        .slice(0, 60) || 'video'
    );
  }

  return {
    gotoFrom: gotoOf,
    parseLink,
    parseCompareLink,
    remoteAuthority,
    localTarget,
    frameLink,
    compareLink,
    nativeHeights,
    fitsView,
    nativeKey,
    nativeHeight,
    probeSummary,
    urlBase,
  };
}

export function isLocalVideo(uri: LinkUri, videoExt: RegExp): boolean {
  return uri.scheme === 'file' && !uri.authority && !/^[\\/]{2}/.test(uri.fsPath || '') && videoExt.test(uri.path);
}
