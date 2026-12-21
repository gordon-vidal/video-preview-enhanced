// media/dist/webview-ui.js (VpeWebviewUi): what the page (media/page/SveltePageView.ts) and its classic helper scripts
// (player-tool-hosts.js, player-probe.js, player-engine-adapter.js) read from the bundle.

/** Set once the bundle has run: page scripts check it before using the rest. */
export const ready = true;

export { createSubtitleOverlay } from './SubtitleOverlay';
export { DesktopInputAdapter } from './DesktopInputAdapter';
export { MountLifetime } from './ViewShell';
export {
  SPEED_STEP,
  basicFacts,
  clampRate,
  facts,
  muteFeedback,
  qualityLabel,
  qualityRows,
  speedText,
  zoomFeedback,
} from './playerText';
export { PictureReads } from './PictureProvenance';
export { InspectionTools, STATS_MS } from './InspectionTools';
export { EXPORT_FRAME_TIMEOUT_MS, FrameCapture, STALE_GRAB, SUPERSEDED_GRAB, fmtStamp } from './FrameCapture';
export { SubtitleView } from './SubtitleView';
