// The unified viewer's entry point for src/ (src/ts/viewer/ holds the viewer itself).
export { createUnifiedViewer } from './viewer/unified-viewer';
export { clipIdOf, isViewable, prepareClip, sourceClip } from './viewer/clip-prepare';
export { nativeHeightFor } from './viewer/native-budget';
export { ENTRY_SCRIPT } from './unified-html';
export type { DecoderFactory, PanelPort, UnifiedViewer, ViewerClip, ViewerDeps, ViewerInit } from './viewer/ports';
