import './styles/tokens-vscode.css';
import './styles/tokens-web.css';
import './styles/theme.css';

export { default as OverlayRoot } from './primitives/OverlayRoot.svelte';
export { default as IconButton } from './primitives/IconButton.svelte';
export { default as Popover } from './primitives/Popover.svelte';
export { default as Menu } from './primitives/Menu.svelte';
export { default as MenuRow } from './primitives/MenuRow.svelte';
export { default as SegmentedControl } from './primitives/SegmentedControl.svelte';
export { default as Switch } from './primitives/Switch.svelte';
export { default as Slider } from './primitives/Slider.svelte';
export { default as Button } from './primitives/Button.svelte';
export { default as Panel } from './primitives/Panel.svelte';
export { default as PanelRow } from './primitives/PanelRow.svelte';
export { default as SeekBar } from './features/SeekBar.svelte';
export { default as ComparePopover } from './features/ComparePopover.svelte';
export { default as PlayerBar } from './features/PlayerBar.svelte';
export { default as NoticeBanner } from './features/NoticeBanner.svelte';
export { default as Toast } from './features/Toast.svelte';
export { default as LifecycleOverlay } from './features/LifecycleOverlay.svelte';
export type { LifecycleAction, LifecycleError } from './features/LifecycleOverlay.svelte';
export { default as SettingsPanel } from './features/SettingsPanel.svelte';
export { default as ComparePanel } from './features/ComparePanel.svelte';
export { default as TileOverlay } from './features/TileOverlay.svelte';
export { default as Stage } from './features/Stage.svelte';
export { default as FolderRail } from './features/FolderRail.svelte';
export { default as PlayerShell } from './features/PlayerShell.svelte';
export { mountSvelte } from './mount';
export type { FolderRailSource } from './lib/folder';
export type { SubtitleControls } from './lib/subtitles';
export { fromSignal } from './lib/signal.svelte';
export type { SignalReader } from './lib/signal.svelte';
export { ICON_SIZE } from './lib/icons';
export type { OverlayHost } from './lib/overlay';
export { EMPTY_CLOCK, formatClock, formatTimecode } from './lib/clock';
export type {
  ClipSurfacePort, PageViewContext, PageViewHandle, PageViewMount, PlaybackClockSnapshot,
} from './lib/clock';
