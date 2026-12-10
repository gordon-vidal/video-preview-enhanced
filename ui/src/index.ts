import './styles/tokens-vscode.css';
import './styles/tokens-web.css';
import './styles/theme.css';

export { default as OverlayRoot } from './primitives/OverlayRoot.svelte';
export { default as IconButton } from './primitives/IconButton.svelte';
export { default as Popover } from './primitives/Popover.svelte';
export { default as Menu } from './primitives/Menu.svelte';
export { default as MenuRow } from './primitives/MenuRow.svelte';
export { default as ContextMenu } from './primitives/ContextMenu.svelte';
export { default as Dialog } from './primitives/Dialog.svelte';
export { default as Tabs } from './primitives/Tabs.svelte';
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
export { default as ShortcutsOverlay } from './features/ShortcutsOverlay.svelte';
export { default as PlayerShell } from './features/PlayerShell.svelte';
export { createSvelteMount, mountSvelte } from './mount';
export type { SvelteMountOptions } from './mount';
export type { FolderRailSource } from './lib/folder';
export type { PageNoticeSource } from './lib/notices';
export type { SubtitleControls } from './lib/subtitles';
export type { InspectionPort, MediaInfoControls, SourceActions } from './lib/inspect';
export type { QualityControls, QualityView } from './lib/quality';
export { unifyQuality } from './lib/quality';
export { default as MediaInfoCard } from './features/inspect/MediaInfoCard.svelte';
export { default as InspectionOverlays } from './features/inspect/InspectionOverlays.svelte';
export { default as XrayStrip } from './features/inspect/XrayStrip.svelte';
export { fromSignal } from './lib/signal.svelte';
export type { SignalReader } from './lib/signal.svelte';
export { claimModal, ownsPlayerKey, ownsPlayerWheel } from './lib/inputRouter';
export type { ModalClaim } from './lib/inputRouter';
export { ICON_SIZE } from './lib/icons';
export type { OverlayHost } from './lib/overlay';
export { EMPTY_CLOCK, formatClock, formatTimecode } from './lib/clock';
export type {
  ClipSurfacePort,
  PageViewContext,
  PageViewHandle,
  PageViewMount,
  PlaybackClockSnapshot,
} from './lib/clock';
