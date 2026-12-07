import { effect, untracked, type ReadonlySignal } from '@preact/signals-core';
import type { FolderRail } from '../session/FolderRail';
import type { HostActions, HostQuickAction, HostToolAction, TrackControls, TranscodeControls } from '../session/HostPorts';
import type { IPageNotices } from '../session/NoticeCenter';
import type { SubtitleSettings } from '../session/subtitles/SubtitleSettings';
import type { VsCodePagePlatform } from '../session/VsCodePagePlatform';
import type { NavSize } from '../ui/playerText';
import type { PageViewContext, PageViewHandle, PageViewMount } from '../ui/view-mount';

/** What the Svelte player reads besides the view context; the legacy view still owns both. */
export interface SvelteSources {
  readonly folder: FolderRail | null;
  /** The legacy view's mount of the session notices: theater fullscreen, slow playback and the like. */
  readonly notices?: IPageNotices | null;
  readonly subtitles: SubtitleSettings | null;
  readonly tracks?: TrackControls | null;
  readonly transcode?: TranscodeControls | null;
  /** The sidebar's Inspect rows: a signal, as their `active` flags follow the keys too. */
  readonly extraTools?: ReadonlySignal<readonly HostToolAction[]> | null;
  readonly extraQuickActions?: ReadonlySignal<readonly HostQuickAction[]> | null;
  /** The legacy view's frame copy and save, and the extension settings. */
  readonly actions?: HostActions | null;
  /** The user's seek sizes of ← →, Shift and Ctrl (settings `jump`). */
  readonly jump?: SeekJumps | null;
}

export interface SeekJumps {
  readonly arrow: NavSize;
  readonly shift: NavSize;
  readonly ctrl: NavSize;
}

export interface SvelteMountOptions {
  readonly folder?: FolderRail;
  readonly notices?: IPageNotices;
  readonly subtitles?: SubtitleSettings;
  readonly tracks?: TrackControls;
  readonly transcode?: TranscodeControls;
  readonly extraTools?: ReadonlySignal<readonly HostToolAction[]>;
  readonly extraQuickActions?: ReadonlySignal<readonly HostQuickAction[]>;
  readonly actions?: HostActions;
  readonly jump?: SeekJumps;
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
    const folder = sources?.folder ?? null;
    const options: SvelteMountOptions = {
      ...(folder ? { folder } : {}),
      ...(sources?.notices ? { notices: sources.notices } : {}),
      ...(sources?.subtitles ? { subtitles: sources.subtitles } : {}),
      ...(sources?.tracks ? { tracks: sources.tracks } : {}),
      ...(sources?.transcode ? { transcode: sources.transcode } : {}),
      ...(sources?.extraTools ? { extraTools: sources.extraTools } : {}),
      ...(sources?.extraQuickActions ? { extraQuickActions: sources.extraQuickActions } : {}),
      ...(sources?.actions ? { actions: sources.actions } : {}),
      ...(sources?.jump ? { jump: sources.jump } : {}),
    };
    // The session opens the sidebar; the rail asks the host for its listing only once it hears so.
    const stopRail = folder
      ? effect(() => {
        const open = ctx.session.chrome.value.rail.open;
        untracked(() => folder.setOpen(open));
      })
      : null;
    let view: PageViewHandle | null = null;
    try {
      view = this.api.createSvelteMount(options)({ ...ctx, root: this.root });
    } finally {
      if (!view) stopRail?.();
    }
    const mounted = view;
    let live = true;
    return {
      dispose: () => {
        if (!live) return;
        live = false;
        stopRail?.();
        mounted.dispose();
      },
    };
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
