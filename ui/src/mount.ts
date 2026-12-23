import type { ReadonlySignal } from '@preact/signals-core';
import { mount, unmount } from 'svelte';
import type { HostQuickAction, HostToolAction } from '../../media/session/HostPorts';
import type { AutoplayControls, HostActions, StepSizeControls, TimeDisplayControls, UiPrefsStore } from './lib/host';
import { pageStatePrefs } from './lib/prefs';
import PlayerShell from './features/PlayerShell.svelte';
import type { SidebarToolAction } from './features/FolderRail.svelte';
import type { QuickActionItem } from './features/QuickActions.svelte';
import type { LifecycleError } from './features/LifecycleOverlay.svelte';
import type { PageViewContext, PageViewHandle, PageViewMount } from './lib/clock';
import type { FolderRailSource } from './lib/folder';
import type { InspectionPort, MediaInfoControls, SourceActions } from './lib/inspect';
import type { QualityControls } from './lib/quality';
import type { PageNoticeSource } from './lib/notices';
import type { OverlaySource } from './lib/overlayTrack';
import type { ShortcutJumps } from './lib/shortcuts';
import type { SubtitleControls } from './lib/subtitles';
import type { TrackControls } from './lib/tracks';
import type { TranscodeControls } from './lib/transcode';
import { fromSignal } from './lib/signal.svelte';

/** What the page lends the shell besides the PageViewContext: the folder's rows, subtitle look, a lifecycle error. */
export interface SvelteMountOptions {
  readonly folder?: FolderRailSource;
  /** The page's own notices (theater fullscreen, slow playback...); the session lists only its own. */
  readonly notices?: PageNoticeSource;
  readonly subtitles?: SubtitleControls;
  readonly tracks?: TrackControls;
  readonly transcode?: TranscodeControls;
  /** A signal when the page reports the error after the mount (the open error arrives from the decoder). */
  readonly error?: LifecycleError | null | ReadonlySignal<LifecycleError | null>;
  readonly onAction?: (id: string) => void;
  readonly mac?: boolean;
  readonly jump?: ShortcutJumps;
  /** The frame copy and save, and the extension settings: the page's, which the session has no command for. */
  readonly actions?: HostActions;
  /** Where the bar mode and the sidebar's side and dock are kept; the page's saved state when left out. */
  readonly prefs?: UiPrefsStore;
  /** A signal when the rows change while mounted (A–B export follows the clip kind and the tile count). */
  readonly extraQuickActions?: readonly QuickActionItem[] | ReadonlySignal<readonly QuickActionItem[]>;
  /** A signal when the rows' `active` flags change while mounted (the page's inspection tools). */
  readonly extraTools?: readonly SidebarToolAction[] | ReadonlySignal<readonly SidebarToolAction[]>;
  /** media/page/InspectionSurface.ts: the Inspect switches, the stage overlays and the X-ray strip. */
  readonly inspection?: InspectionPort;
  readonly mediaInfo?: MediaInfoControls;
  readonly quality?: QualityControls;
  readonly sourceActions?: SourceActions;
  /** The "Play when opened" switch of the ⚙ panel; the row is left out without it. */
  readonly autoplay?: AutoplayControls;
  /** The bar's time display mode, kept by the page; the bar keeps its own without it. */
  readonly timeDisplay?: TimeDisplayControls;
  /** The step buttons' size, kept by the page (shared across tabs); the bar keeps its own without it. */
  readonly stepSize?: StepSizeControls;
  /** Shapes drawn over each clip's picture (detections), looked up by the source time of the picture shown. */
  readonly overlays?: OverlaySource;
}

/** The page's rows (media/session/HostPorts.ts) must stay assignable to the shell's: this fails the check if they drift. */
const hostRowsFit = (tool: HostToolAction, quick: HostQuickAction): [SidebarToolAction, QuickActionItem] => [
  tool,
  quick,
];
void hostRowsFit;

const isSignal = <T>(v: T | ReadonlySignal<T>): v is ReadonlySignal<T> =>
  typeof v === 'object' &&
  v !== null &&
  !Array.isArray(v) &&
  typeof (v as { subscribe?: unknown }).subscribe === 'function';

/** A PageViewMount for the Svelte player; the session, the platform and the surfaces stay the caller's. */
export function createSvelteMount(options: SvelteMountOptions = {}): PageViewMount {
  return (ctx: PageViewContext): PageViewHandle => {
    const { extraTools, extraQuickActions, error, ...rest } = options;
    const state = ctx.platform?.state;
    const prefs = rest.prefs ?? (state && typeof state.merge === 'function' ? pageStatePrefs(state) : undefined);
    const props = {
      session: ctx.session,
      surfaces: ctx.surfaces,
      platform: ctx.platform,
      ...rest,
      ...(prefs ? { prefs } : {}),
    };
    if (extraTools !== undefined) {
      const tools = isSignal(extraTools) ? fromSignal(extraTools) : { current: extraTools };
      // A getter, not a copy: the shell re-reads it, so a signal's change reaches the open sidebar.
      Object.defineProperty(props, 'extraTools', { enumerable: true, get: () => tools.current });
    }
    if (extraQuickActions !== undefined) {
      const quick = isSignal(extraQuickActions) ? fromSignal(extraQuickActions) : { current: extraQuickActions };
      Object.defineProperty(props, 'extraQuickActions', { enumerable: true, get: () => quick.current });
    }
    if (error !== undefined) {
      const err = isSignal(error) ? fromSignal(error) : { current: error };
      Object.defineProperty(props, 'error', { enumerable: true, get: () => err.current });
    }
    const app = mount(PlayerShell, { target: ctx.root, props });
    let mounted = true;
    const dispose = (): void => {
      if (!mounted) return;
      mounted = false;
      void unmount(app);
    };
    ctx.scope.onDispose(dispose);
    return { dispose, showMediaInfo: () => mounted && app.showMediaInfo() };
  };
}

export const mountSvelte: PageViewMount = createSvelteMount();
