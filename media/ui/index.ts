import { h, render } from 'preact';
import { computed, effect, signal } from '@preact/signals';
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';

export { h, render, signal, computed, effect, computePosition, flip, shift, offset, autoUpdate };
export { showTopLayer, hideTopLayer, positionAtPoint, positionAnchored } from './floating';
export { ComparePanel, CompareVideoPanel } from './ComparePanels';
export type { ComparePanelProps, CompareVideoPanelProps, CompareRowData, OffsetUnit } from './ComparePanels';
export { TileOverlay } from './TileOverlay';
export { GLIDE_EASE, GLIDE_MS, Stage } from './Stage';
export type { CellSurface, CellSurfaces, StageActions, StageOptions } from './Stage';
export { KeyedCache, sameStage, stageView, tileStatsCard } from './stageView';
export type {
  CellPicture, CellView, StageCellInput, StageClipInput, StageFacts, StageRect, StageView, TileAct, TileStatsCard, TileStatsRow,
} from './stageView';
export { FloatingMenu, MenuItem, MenuSeparator } from './FloatingMenu';
export type { FloatingMenuOptions, MenuCloseReason, MenuEntry, MenuItemEntry, MenuOpenOptions, MenuSeparatorEntry } from './FloatingMenu';
export { PlayerMenu, playerMenuItems } from './PlayerMenu';
export { TileMenu, tileMenuItems } from './TileMenu';
export type { TileMenuAction, TileMenuContext, TileMenuItem, TileMenuOptions } from './TileMenu';
export type { PlayerMenuAction, PlayerMenuItem, PlayerMenuOptions, PlayerMenuRow, PlayerMenuSnapshot, PlayerMenuState } from './PlayerMenu';
export type { TileOverlayProps, TileOverlayIcons } from './TileOverlay';
export { renderFolderRailList } from './FolderRailList';
export { FolderRailView, nearEdge } from './FolderRailView';
export type { EdgeProbe, FolderRailSnapshot, FolderRailViewOptions } from './FolderRailView';
export { SubtitlePanel } from './SubtitlePanel';
export type { SubtitlePanelProps } from './SubtitlePanel';
export { createSubtitleOverlay } from './SubtitleOverlay';
export type { SubtitleOverlay, SubtitleFrame, ClientRect, BitmapPixels } from './SubtitleOverlay';
export type { FolderRailListProps } from './FolderRailList';

/** Set once the bundle has run: page scripts check it before using the rest. */
export const ready = true;

export { DesktopInputAdapter, keyCommand } from './DesktopInputAdapter';
export type { BarSink, BarSurface, DesktopInputOptions, IInputAdapter, StageBinding, StageSink, StageSurface, TileSurface } from './DesktopInputAdapter';
export type { RatioHandleSink } from './input/RatioHandle';
export type { SeekScrubBinding, SeekScrubSink } from './input/SeekScrubGesture';
export type { StageGestureSink } from './input/StageGestures';
export type { SplitInfo, TileCell, TileDragPreview, TileGestureBinding, TileGestureSink, TileRect } from './input/TileGestures';
export { SeekTip, formatSeekAria } from './SeekTip';
export type { SeekTipInfo, SeekTipOptions } from './SeekTip';
export { FullscreenChrome } from './FullscreenChrome';
export { SeekBarMapper } from './SeekBarMapper';
export type { SeekBarMapperOptions, SeekBarRect, SeekBarTimeline, SeekPoint } from './SeekBarMapper';
export { MountLifetime, ShellHost } from './ViewShell';
export type { MountScope, MountTimers, ShellContext, ShellHostOptions, ShellMount, ShellSession, ViewShell } from './ViewShell';
export {
  NAV, PANEL_SPEEDS, SPEEDS, SPEED_MAX, SPEED_MIN, SPEED_STEP, STEP_SIZES, TRANSCODE_HEIGHTS, basicFacts, clampRate, facts, keyGroups,
  navName, presetRate, qualityLabel, qualityRows, remoteChipState, resolutionChoices, speedText, stepAmount, stepBadge,
  stepName, stepSizeOf, stepTips,
} from './playerText';
export type {
  DecoderStreamInfo, Facts, FactsInput, KeyGroup, NavSize, QualityRow, QualityState, QualityVariant, RemoteChipInput,
  RemoteChipState, StepPrefs, StepSize, StepTips,
} from './playerText';
export { PlayerBar } from './PlayerBar';
export type {
  BarActions, BarElements, BarLayout, BarOpener, BarRangeDrag, BarThumbnails, PlayerBarOptions, RangeDragHandle,
} from './PlayerBar';
export { barFrame, barView, sameControls } from './barView';
export { PinDrag } from './input/PinDrag';
export type { PinDragSink, PinPoint, PinSide } from './input/PinDrag';
export { PressHold } from './input/PressHold';
export type { BarButton, BarFacts, BarFormat, BarView, CompareLayout, PictureWords, RangeMarks, TimeMode } from './barView';
export { createPlayFlash, createToast } from './toast';
export { PlayerPanels } from './PlayerPanels';
export type {
  PanelActions, PanelAudioTrack, PanelButtons, PanelKit, PanelPage, PanelState, PanelTool, PanelTranscode, PanelView, PictureNames,
  PlayerPanelsOptions, RangeDragApi,
} from './PlayerPanels';
export type { Toast } from './toast';
export { NoticeBanner, NOTICE_OPEN_CLASS } from './NoticeBanner';
export type { NoticeBannerOptions, NoticeSource } from './NoticeBanner';
export { Callout } from './Callout';
export type { CalloutOptions, CalloutSpec } from './Callout';
export { LifecycleOverlay, OVERLAY_ACTIONS } from './LifecycleOverlay';
export type { LifecycleOverlayOptions, OverlayError } from './LifecycleOverlay';
export { PixelInspector, LOUPE_PX, GRID_AT } from './PixelInspector';
export type { PixelInspectorOptions, PixelInspectorState, PixelRead, PixelTarget, Yuv } from './PixelInspector';
export {
  LOUPE_SCALE, besidePointer, drawLoupe, exactBlock, gridLayout, hexOf, objectFitRect, pixelUnder, readBlock, readout, yuvLine, yuvOf,
} from './PixelProbe';
export type { GridLayout, InspectMath, PixelReadout, PixelRect, ProbeDecoder } from './PixelProbe';
export type { InspectionPort, ScopesHandle, XrayHandle, XrayParts } from './inspectionPort';
export { InspectionTools, INSPECTOR_MODES, SCOPE_MODES, SCOPE_NAMES, STATS_MS } from './InspectionTools';
export type { InspectionEngine, InspectionState, InspectionToolsOptions, InspectionWidgets, StatsSink } from './InspectionTools';
export { CaptureTicket, ClipGenerations } from './CaptureTicket';
export type { TicketState } from './CaptureTicket';
export { EXPORT_FRAME_TIMEOUT_MS, FrameCapture, STALE_GRAB, fmtStamp } from './FrameCapture';
export type { CaptureEngine, FrameCaptureOptions, FrameContext } from './FrameCapture';
export { SubtitleView } from './SubtitleView';
export type { SubtitleEngine, SubtitleLayer, SubtitleShot, SubtitleSource, SubtitleViewOptions } from './SubtitleView';
