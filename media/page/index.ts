import { boot } from './boot';
import { autoBoot } from './autoBoot';

export { boot } from './boot';
export { applySessionState, clipsOf, readCfg } from './clipSpecs';
export { DECODER_TYPES, deliverToDecoder } from './decoderRoutes';
export { ClipSurfaces, PlaybackClockFeed, STOPPED_CLOCK } from './ClipSurfaces';
export type { ClipSurfacesDeps, PixelReader } from './ClipSurfaces';
export type { BootEnv, DesktopLegacyInputs, LegacyViewMount } from './legacy';
export type { UnifiedApp } from './UnifiedPage';
export { InspectionSurface } from './InspectionSurface';
export type { InspectionToolHosts } from './InspectionSurface';
export { TileBudgets, frameCacheSettingOf } from './TileBudgets';
export type { BudgetTarget, BudgetTile, FrameCacheSetting } from './TileBudgets';

autoBoot(boot);
