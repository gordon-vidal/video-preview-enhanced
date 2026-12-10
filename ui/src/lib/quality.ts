import type { StreamQualityView, TranscodeStatus } from '../../../media/session/HostPorts';
import type { TranscodeMode } from '../../../media/session/contracts';
import { qualityLabel, qualityRows, type QualityRow } from '../../../media/ui/playerText';

export type { QualityControls, StreamQualityView, StreamVariantView } from '../../../media/session/HostPorts';
export type { QualityRow } from '../../../media/ui/playerText';

/** What the Quality row, its picker and the bar chip show. */
export interface QualityView {
  /** remote: the stream's own variants; transcode: the Live transcode resolution; none: no Quality row. */
  readonly kind: 'remote' | 'transcode' | 'none';
  /** The Quality row's value. */
  readonly label: string;
  /** The bar chip's text; null hides the chip. */
  readonly chip: string | null;
  /** remote: Auto and each variant. */
  readonly rows: readonly QualityRow[];
  /** remote while a Live transcode also runs: the picker keeps its resolution cap below the variants. */
  readonly transcodeCap: boolean;
}

const NONE: QualityView = { kind: 'none', label: '', chip: null, rows: [], transcodeCap: false };

const heightName = (h: number): string => (h === 2160 ? '4K' : `${h}p`);

/** The Resolution picker's value: a locked height, or Auto with the height playing now. */
export function resolutionLabel(height: number, playing?: number): string {
  if (height === 0) return playing ? `Auto (${heightName(playing)})` : 'Auto';
  return height === 2160 ? '2160p (4K)' : `${height}p`;
}

/**
 * One Quality for the ⚙ panel and the bar: a remote stream's variants when it has several (keeping a Live transcode's
 * cap when one also runs), else the Live transcode resolution while transcoding can run, else nothing.
 */
export function unifyQuality(
  remote: StreamQualityView | null,
  tc: TranscodeStatus | null,
  mode: TranscodeMode | 'off',
): QualityView {
  const transcoding = !!tc && mode !== 'off';
  if (remote && remote.variants.length > 1) {
    const rows = qualityRows(remote);
    const current = rows.find((r) => r.id !== 'auto' && r.id === remote.current) ?? null;
    return {
      kind: 'remote',
      label: qualityLabel(remote),
      rows,
      transcodeCap: transcoding && !!tc?.active,
      chip: current?.label ?? (remote.pick === 'auto' ? 'Auto' : null),
    };
  }
  if (transcoding && tc) {
    return {
      kind: 'transcode',
      label: resolutionLabel(tc.resolution, tc.active ? tc.height : undefined),
      rows: [],
      transcodeCap: false,
      chip: tc.active ? (tc.height ? `${tc.height}p` : 'Live') : null,
    };
  }
  return NONE;
}
