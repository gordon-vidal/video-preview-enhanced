import { effect, untracked, type ReadonlySignal } from '@preact/signals-core';
import type { FolderRail } from '../session/FolderRail';
import type {
  HostActions, HostQuickAction, HostToolAction, InspectionControls, MediaInfoControls, QualityControls, SourceActions, TrackControls,
  TranscodeControls,
} from '../session/HostPorts';
import type { InspectionPort } from '../ui/inspectionPort';
import type { IPageNotices } from '../session/NoticeCenter';
import type { SubtitleSettings } from '../session/subtitles/SubtitleSettings';
import type { NavSize } from '../ui/playerText';
import type { PageViewContext, PageViewHandle, PageViewMount } from '../ui/view-mount';

/** What the Svelte player reads besides the view context: the page's standalone view (SveltePageView) lends it. */
export interface SvelteSources {
  readonly folder: FolderRail | null;
  /** The page's mount of the session notices: theater fullscreen, slow playback, an open error and the like. */
  readonly notices?: IPageNotices | null;
  readonly subtitles: SubtitleSettings | null;
  readonly tracks?: TrackControls | null;
  readonly transcode?: TranscodeControls | null;
  /** The sidebar's Inspect rows: a signal, as their `active` flags follow the keys too. */
  readonly extraTools?: ReadonlySignal<readonly HostToolAction[]> | null;
  readonly extraQuickActions?: ReadonlySignal<readonly HostQuickAction[]> | null;
  /** The page's frame copy and save, and the extension settings. */
  readonly actions?: HostActions | null;
  /** The user's seek sizes of ← →, Shift, Ctrl, the wheel and Shift+wheel (settings `jump`). */
  readonly jump?: SeekJumps | null;
  /** The InspectionTools' switches; the page adds its scopes, X-ray strip and pixel reads (InspectionSurface). */
  readonly inspection?: InspectionControls | null;
  readonly mediaInfo?: MediaInfoControls | null;
  readonly quality?: QualityControls | null;
  readonly sourceActions?: SourceActions | null;
  /** The open error: a signal, as the host may report it after the mount. */
  readonly error?: ReadonlySignal<SvelteLifecycleError | null> | null;
  /** The error card's buttons, by action id. */
  readonly onAction?: ((id: string) => void) | null;
  readonly autoplay?: SvelteAutoplay | null;
  readonly timeDisplay?: SvelteTimeDisplay | null;
  readonly stepSize?: SvelteStepSize | null;
}

/** ui/src/features/LifecycleOverlay.svelte's error card, as the page fills it. */
export interface SvelteLifecycleError {
  readonly message: string;
  readonly detail?: string;
  readonly action?: { readonly id: string; readonly label: string } | null;
}

/** The bar's time display mode (ui/src/lib/host.ts TimeDisplayControls). */
export interface SvelteTimeDisplay {
  readonly state: ReadonlySignal<0 | 1 | 2>;
  set(mode: 0 | 1 | 2): void;
}

/** The step buttons' size (ui/src/lib/host.ts StepSizeControls). */
export type StepSizeValue = 'frame' | 'frames5' | number;

export interface SvelteStepSize {
  readonly state: ReadonlySignal<StepSizeValue | null>;
  readonly mode: ReadonlySignal<'frame' | 'jump'>;
  readonly ctrlJump: ReadonlySignal<NavSize>;
  set(size: 'frame' | 'frames5' | number): void;
}

/** "Play when opened" (ui/src/lib/host.ts AutoplayControls). */
export interface SvelteAutoplay {
  readonly state: ReadonlySignal<boolean>;
  set(on: boolean): void;
}

export interface SeekJumps {
  readonly arrow: NavSize;
  readonly shift: NavSize;
  readonly ctrl: NavSize;
  readonly wheel: NavSize;
  readonly wheelShift: NavSize;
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
  readonly inspection?: InspectionPort;
  readonly mediaInfo?: MediaInfoControls;
  readonly quality?: QualityControls;
  readonly sourceActions?: SourceActions;
  readonly error?: ReadonlySignal<SvelteLifecycleError | null>;
  readonly onAction?: (id: string) => void;
  readonly autoplay?: SvelteAutoplay;
  readonly timeDisplay?: SvelteTimeDisplay;
  readonly stepSize?: SvelteStepSize;
}

/** media/dist/vpe-ui.js (ui/, ADR 0010), as the root uses it. */
export interface SvelteUiApi {
  createSvelteMount(options?: SvelteMountOptions): PageViewMount;
  ownsPlayerKey(event: KeyboardEvent, win?: Window): boolean;
}

const SVELTE_ROOT_ID = 'vpe-svelte';

/**
 * The Svelte player (ui/, ADR 0010), the page's only view. The page's
 * SveltePageView bridges the workspace to the session and owns the hotkeys, which ask the Svelte overlays first.
 */
export class SvelteShell {
  private constructor(private readonly api: SvelteUiApi, private readonly root: HTMLElement) {}

  /** The page cannot run without the player: a missing bundle or root fails the boot (autoBoot says so on the page). */
  static open(doc: Document, api: SvelteUiApi | null | undefined): SvelteShell {
    const root = doc.getElementById(SVELTE_ROOT_ID);
    if (api && typeof api.createSvelteMount === 'function' && root) return new SvelteShell(api, root);
    throw new Error(`svelte ui: ${api ? `#${SVELTE_ROOT_ID} is missing` : 'media/dist/vpe-ui.js is missing'}`);
  }

  readonly ownsKey = (event: KeyboardEvent): boolean =>
    this.api.ownsPlayerKey(event, this.root.ownerDocument.defaultView ?? undefined);

  /** `inspection`: the page's InspectionSurface over `sources.inspection`. */
  mount(ctx: Omit<PageViewContext, 'root'>, sources: SvelteSources | null, inspection: InspectionPort | null = null): PageViewHandle {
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
      ...(inspection ? { inspection } : {}),
      ...(sources?.mediaInfo ? { mediaInfo: sources.mediaInfo } : {}),
      ...(sources?.quality ? { quality: sources.quality } : {}),
      ...(sources?.sourceActions ? { sourceActions: sources.sourceActions } : {}),
      ...(sources?.error ? { error: sources.error } : {}),
      ...(sources?.onAction ? { onAction: sources.onAction } : {}),
      ...(sources?.autoplay ? { autoplay: sources.autoplay } : {}),
      ...(sources?.timeDisplay ? { timeDisplay: sources.timeDisplay } : {}),
      ...(sources?.stepSize ? { stepSize: sources.stepSize } : {}),
    };
    // The session opens the sidebar; the rail asks the host for its listing only once it hears so.
    // Both ways: the host's `show` and a folder handoff open the rail, and the sidebar with it.
    const stopRail = folder ? syncRailOpen(ctx.session, folder) : null;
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

function syncRailOpen(session: PageViewContext['session'], folder: FolderRail): () => void {
  let seeded = false;
  const toRail = effect(() => {
    const { open, available } = session.chrome.value.rail;
    untracked(() => {
      if (!seeded) {
        if (!available) return;
        seeded = true;
        // A rail carried open across folder navigation must open the session, not be closed by it.
        if (folder.isOpenNow && !open) { session.execute({ type: 'toggleRail' }); return; }
      }
      folder.setOpen(open);
    });
  });
  const toSession = effect(() => {
    const open = folder.openState.value;
    untracked(() => {
      const rail = session.chrome.peek().rail;
      if (rail.available && rail.open !== open) session.execute({ type: 'toggleRail' });
    });
  });
  return () => { toSession(); toRail(); };
}
