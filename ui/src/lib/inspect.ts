export type {
  ChapterMark,
  InspectionView,
  InspectorMode,
  MediaFacts,
  MediaInfoControls,
  MediaInfoState,
  ScopeMode,
  SourceActions,
} from '../../../media/session/HostPorts';
export type { InspectionPort, ScopesHandle, XrayHandle, XrayParts } from '../../../media/ui/inspectionPort';
export {
  GRID_AT,
  LOUPE_PX,
  LOUPE_SCALE,
  besidePointer,
  drawLoupe,
  gridLayout,
  pixelUnder,
  readout,
  yuvLine,
} from '../../../media/ui/PixelProbe';
export type { GridLayout, PixelRead, PixelReadout, PixelTarget } from '../../../media/ui/PixelProbe';

import type { InspectorMode, ScopeMode } from '../../../media/session/HostPorts';

export const SCOPE_OPTIONS: readonly { readonly value: ScopeMode; readonly label: string }[] = [
  { value: 'waveform', label: 'Waveform' },
  { value: 'parade', label: 'Parade' },
  { value: 'vector', label: 'Vector' },
  { value: 'histogram', label: 'Hist' },
];

export const SCOPE_TITLES: Readonly<Record<ScopeMode, string>> = {
  waveform: 'Luma waveform',
  parade: 'RGB parade',
  vector: 'Vectorscope',
  histogram: 'Histogram',
};

export const INSPECTOR_OPTIONS: readonly { readonly value: InspectorMode; readonly label: string }[] = [
  { value: 'loupe', label: 'Loupe' },
  { value: 'readout', label: 'Readout' },
];

/** The scopes card's canvas, in device-independent pixels: media/scopes.js draws to this size. */
export const SCOPES_SIZE = { width: 512, height: 288 } as const;
