import type { ReadonlySignal } from '@preact/signals-core';
import type { FolderRail } from '../session/FolderRail';
import type { HostQuickAction, HostToolAction, TrackControls, TranscodeControls } from '../session/HostPorts';
import type { SubtitleSettings } from '../session/subtitles/SubtitleSettings';
import type { VsCodePagePlatform } from '../session/VsCodePagePlatform';
import type { PageViewContext, PageViewHandle, PageViewMount } from '../ui/view-mount';

/** What the Svelte player reads besides the view context; the legacy view still owns both. */
export interface SvelteSources {
  readonly folder: FolderRail | null;
  readonly subtitles: SubtitleSettings | null;
  readonly tracks?: TrackControls | null;
  readonly transcode?: TranscodeControls | null;
  /** The sidebar's Inspect rows: a signal, as their `active` flags follow the keys too. */
  readonly extraTools?: ReadonlySignal<readonly HostToolAction[]> | null;
  readonly extraQuickActions?: ReadonlySignal<readonly HostQuickAction[]> | null;
}

export interface SvelteMountOptions {
  readonly folder?: FolderRail;
  readonly subtitles?: SubtitleSettings;
  readonly tracks?: TrackControls;
  readonly transcode?: TranscodeControls;
  readonly extraTools?: ReadonlySignal<readonly HostToolAction[]>;
  readonly extraQuickActions?: ReadonlySignal<readonly HostQuickAction[]>;
}

/** media/dist/vpe-ui.js (ui/, ADR 0010), as the root uses it. */
export interface SvelteUiApi {
  createSvelteMount(options?: SvelteMountOptions): PageViewMount;
  ownsPlayerKey(event: KeyboardEvent, win?: Window): boolean;
}

export const SVELTE_BODY_CLASS = 'vpe-svelte';
const SVELTE_ROOT_ID = 'vpe-svelte';

/**
 * The Svelte player over the legacy view (#cfg ui: 'svelte'). The legacy controller stays mounted underneath, laid out
 * but hidden (media/svelte-host.css): it still bridges the workspace state to the session and owns the hotkeys, which
 * ask the Svelte overlays first.
 */
export class SvelteShell {
  private constructor(private readonly api: SvelteUiApi, private readonly root: HTMLElement) {}

  /** Null, with the legacy view shown again, when the page asked for it but the bundle or its root is missing. */
  static open(doc: Document, api: SvelteUiApi | null | undefined, log: (line: string) => void): SvelteShell | null {
    const root = doc.getElementById(SVELTE_ROOT_ID);
    if (api && typeof api.createSvelteMount === 'function' && root) return new SvelteShell(api, root);
    log(`svelte ui: ${api ? `#${SVELTE_ROOT_ID} is missing` : 'media/dist/vpe-ui.js is missing'}; showing the legacy view`);
    doc.body.classList.remove(SVELTE_BODY_CLASS);
    root?.remove();
    return null;
  }

  readonly ownsKey = (event: KeyboardEvent): boolean =>
    this.api.ownsPlayerKey(event, this.root.ownerDocument.defaultView ?? undefined);

  mount(ctx: Omit<PageViewContext, 'root'>, sources: SvelteSources | null): PageViewHandle {
    const options: SvelteMountOptions = {
      ...(sources?.folder ? { folder: sources.folder } : {}),
      ...(sources?.subtitles ? { subtitles: sources.subtitles } : {}),
      ...(sources?.tracks ? { tracks: sources.tracks } : {}),
      ...(sources?.transcode ? { transcode: sources.transcode } : {}),
      ...(sources?.extraTools ? { extraTools: sources.extraTools } : {}),
      ...(sources?.extraQuickActions ? { extraQuickActions: sources.extraQuickActions } : {}),
    };
    return this.api.createSvelteMount(options)({ ...ctx, root: this.root });
  }
}

/** The visible stage reports the tile sizes the host transcodes for; the hidden legacy one must not. */
export function withoutTileReports(platform: VsCodePagePlatform): VsCodePagePlatform {
  return new Proxy(platform, {
    get: (target, key) => {
      if (key === 'reportTileSize') return () => {};
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
