import { FRAME_SERVER_BPS, webcodecsPlays } from './decide';
import { fpsOr } from './frame-rate';

export type TranscodeMode = 'auto' | 'always' | 'off';

/** The probed video stream fields the transcode policy reads (src/probe.js). */
export interface TranscodeVideo {
  readonly codec?: string;
  readonly width: number;
  readonly height: number;
  readonly fps?: number;
  readonly pixFmt?: string;
  readonly depth?: number;
  readonly bitRate?: number;
  readonly rotation?: number;
  readonly dv?: { readonly profile?: number } | null;
  readonly colorTrc?: number;
  readonly colorTransfer?: string;
  readonly colorSpace?: string;
}

export interface TranscodeSettings {
  readonly transcode?: string;
  readonly transcodeExplicit?: boolean;
  readonly remoteStream?: string;
  readonly remoteStreamExplicit?: boolean;
}

export interface DirectStreamOptions {
  readonly tier?: number;
  readonly h?: number;
  readonly height?: number;
  readonly w?: number;
  readonly width?: number;
  readonly maxKbps?: number;
  readonly rotation?: number;
}

export interface RemoteBudget {
  readonly maxBitrateMbps?: number;
  readonly viewHeight?: number;
  readonly sourceKbps?: number;
  readonly linkKbps?: number;
}

export interface TileSpec {
  readonly w: number;
  readonly h: number;
  readonly fps?: number;
  readonly remote?: boolean;
}

export interface BitrateCapInput extends TileSpec {
  readonly maxBitrateMbps?: number;
}

/** The Compare grid a tile sits in. */
export interface TileView {
  readonly w?: number;
  readonly h?: number;
  readonly cols?: number;
  readonly rows?: number;
  readonly factor?: number;
  readonly zoom?: number;
  readonly actual?: boolean;
}

export interface TileSize {
  readonly w: number;
  readonly h: number;
  readonly fps: number | undefined;
}

export interface ToneMapSupport {
  readonly cpu: boolean;
  readonly any: boolean;
}

export interface OpenPolicyInput {
  readonly mode: TranscodeMode;
  readonly remote: string | null | undefined;
  readonly video: TranscodeVideo | null | undefined;
  readonly maxBitrateMbps?: number;
  readonly viewHeight?: number;
  readonly sourceKbps?: number;
  /** What the measured link has for this video; 0 or absent: not known. */
  readonly linkKbps?: number;
  readonly forced?: boolean;
  readonly compare?: boolean;
  readonly toneMap?: ToneMapSupport | null;
}

export interface OpenDecision {
  readonly action: 'stream' | 'skip';
  readonly reason: string;
  readonly hdrTonemap?: boolean;
}

export interface StallInput {
  readonly mode: TranscodeMode;
  readonly slowWindows: number;
  readonly hostKeepsUp: boolean;
  readonly playing: boolean;
  readonly rate: number;
  readonly hidden: boolean;
  readonly sinceEventMs: number;
  readonly video: TranscodeVideo | null | undefined;
  readonly alreadyTranscoding: boolean;
}

export const MODES: readonly TranscodeMode[] = ['auto', 'always', 'off'];
export const BITRATE_PRESETS: readonly number[] = [0, 2, 5, 10, 20, 40]; // 0 = Auto, else Mb/s cap
export const MIN_BITRATE_KBPS = 250; // 0.25 Mb/s floor for explicit bitrate caps
export const STALL_FPS_RATIO = 0.95;
export const STALL_WINDOWS = 3;
export const STALL_SETTLE_MS = 1500;
const REMOTE_H264_AUTO_BPS = 12e6; // 12 Mb/s: transcode high-bitrate H.264 over remote links
const REMOTE_H264_DOWNSCALE_BPS = 6e6; // 6 Mb/s when downscaling > 1.3x over remote links
const REMOTE_COMPARE_AUTO_KBPS = REMOTE_H264_AUTO_BPS / 1000; // all remote Compare tiles together, in Auto
export const ZOOM_UPGRADE_THRESHOLD = 1.5; // Compare tiles upgrade toward the source's size when zoomed in this far
export const RESOLUTIONS: readonly number[] = [2160, 1440, 1080, 720, 480, 360];

const isMode = (m: unknown): m is TranscodeMode => (MODES as readonly unknown[]).includes(m);
const positive = (n: number | null | undefined): n is number => n !== undefined && n !== null && n > 0;

export function resolutionOf(v: unknown): number {
  const n = Number(v);
  return RESOLUTIONS.includes(n) ? n : 0;
}

export function resolveSetting(o: TranscodeSettings = {}): TranscodeMode {
  // Retired value: a stored 'ask' behaves as 'auto'.
  const transcode = o.transcode === 'ask' ? 'auto' : o.transcode;
  if (o.transcodeExplicit && isMode(transcode)) return transcode;
  if (o.remoteStreamExplicit) {
    if (o.remoteStream === 'off') return 'off';
    if (o.remoteStream === 'on') return 'always';
    if (o.remoteStream === 'auto') return 'auto';
  }
  return isMode(transcode) ? transcode : 'auto';
}

export function isHdr(v: TranscodeVideo | null | undefined): boolean {
  if (!v) return false;
  if (v.dv) return true;
  if (v.colorTrc === 16 || v.colorTrc === 18) return true;
  return /^(smpte2084|arib-std-b67)$/i.test(String(v.colorTransfer || ''));
}

/** Dolby Vision profile 5 (IPTPQc2, no HDR10/HLG base layer): ordinary tone-mapping would turn it purple/green. */
export function isDvProfile5(v: TranscodeVideo | null | undefined): boolean {
  return !!(v && v.dv && v.dv.profile === 5) || /^ipt/i.test(String((v && v.colorSpace) || ''));
}

// Roughly above 4K 30 fps: 3840*2160*1.5*32 ≈ 398 MB/s.
export function exceedsRawTransfer(v: TranscodeVideo | null | undefined): boolean {
  if (!v || !(v.width > 0 && v.height > 0)) return false;
  const fps = fpsOr(v.fps);
  return v.width * v.height * 1.5 * fps > FRAME_SERVER_BPS * 0.98;
}

export function canDirectStreamVideo(
  video: TranscodeVideo | null | undefined,
  opts: DirectStreamOptions = {},
): boolean {
  if (!video) return false;
  if (video.codec !== 'h264') return false;
  if ((Number(video.depth) || 8) > 8) return false;
  if (!/^(yuv420p|yuvj420p)$/.test(video.pixFmt || '')) return false;
  if (isHdr(video)) return false;
  if (Number(video.rotation) || Number(opts.rotation)) return false;
  if (Number(opts.tier) > 0) return false;
  const outH = opts.h !== undefined ? opts.h : opts.height;
  if (outH !== undefined && outH > 0 && outH !== video.height) return false;
  const outW = opts.w !== undefined ? opts.w : opts.width;
  if (outW !== undefined && outW > 0 && outW !== video.width) return false;
  const maxKbps = Number(opts.maxKbps) || 0;
  if (maxKbps > 0) {
    const srcKbps = (Number(video.bitRate) || 0) / 1000;
    if (srcKbps > maxKbps) return false;
  }
  return true;
}

export function fileKbpsOf(
  probed:
    | { readonly bitRate?: number; readonly duration?: number; readonly video?: { readonly bitRate?: number } | null }
    | null
    | undefined,
  sizeBytes: number,
): number {
  const container = Number(probed?.bitRate) || 0;
  if (container > 0) return container / 1000;
  const duration = Number(probed?.duration) || 0;
  if (sizeBytes > 0 && duration > 0) return (sizeBytes * 8) / duration / 1000;
  return (Number(probed?.video?.bitRate) || 0) / 1000;
}

export function remoteQualifies(
  v: TranscodeVideo | null | undefined,
  { maxBitrateMbps = 0, viewHeight = 0, sourceKbps = 0, linkKbps = 0 }: RemoteBudget = {},
): boolean {
  if (!v) return false;
  if (!webcodecsPlays(v)) return true;
  if (v.codec === 'h264') {
    const bps = sourceKbps > 0 ? sourceKbps * 1000 : Number(v.bitRate) || 0;
    if (maxBitrateMbps > 0 && bps > maxBitrateMbps * 1e6 * 1.1) return true;
    if (bps > REMOTE_H264_AUTO_BPS) return true;
    if (linkKbps > 0 && bps > linkKbps * 1000) return true;
    if (viewHeight > 0 && v.height > viewHeight * 1.3 && bps > REMOTE_H264_DOWNSCALE_BPS) return true;
  }
  return false;
}

export function autoMaxKbps({ w, h, fps = 30, remote = false }: TileSpec): number {
  const px = (w || 1920) * (h || 1080);
  const f = fpsOr(fps);
  let kbps: number;
  if (px > 2560 * 1440)
    kbps = f > 45 ? 24000 : 16000; // 4K60 -> 24 Mb/s, 4K30 -> 16 Mb/s
  else if (px > 1920 * 1088)
    kbps = f > 45 ? 18000 : 12000; // 1440p
  else if (px > 1280 * 720)
    kbps = f > 45 ? 12000 : 8000; // 1080p
  else kbps = 4000;
  return remote ? Math.min(kbps, 20000) : kbps;
}

// Shared by the initial open and live cap updates, so Auto stays consistent.
export function effectiveMaxKbps(o: BitrateCapInput): number {
  const mbps = Number(o.maxBitrateMbps) || 0;
  if (mbps > 0) return Math.max(MIN_BITRATE_KBPS, Math.round(mbps * 1000));
  return autoMaxKbps(o);
}

/** Bitrate caps of a Compare's transcoded tiles; `sharedLink`: they all cross one remote link, which Auto splits too. */
export function compareCapsKbps(
  tiles: readonly TileSpec[],
  maxBitrateMbps: number | null | undefined,
  split = true,
  sharedLink = false,
): number[] {
  if (!positive(maxBitrateMbps)) {
    const autoShare = split && sharedLink ? Math.floor(REMOTE_COMPARE_AUTO_KBPS / tiles.length) : Infinity;
    return tiles.map((tile) => Math.max(MIN_BITRATE_KBPS, Math.min(autoMaxKbps(tile), autoShare)));
  }
  const share = (maxBitrateMbps * 1000) / (split ? tiles.length : 1);
  return tiles.map(() => Math.max(MIN_BITRATE_KBPS, Math.floor(share)));
}

// Below ZOOM_UPGRADE_THRESHOLD keep the cell's size: a small Ctrl+wheel tweak must not restart ffmpeg.
export function compareTileSize(
  video: Pick<TranscodeVideo, 'width' | 'height' | 'fps'>,
  maxHeight: number,
  { w, h, cols, rows, factor, zoom, actual }: TileView = {},
  rotated = false,
): TileSize {
  const factorScale = Math.max(0.1, Math.min(64, Number(factor) || 1));
  const z = Number(zoom) > 0 ? Math.max(0.1, Math.min(64, Number(zoom))) : 0;
  let scale = factorScale;
  if (z >= ZOOM_UPGRADE_THRESHOLD) scale = Math.max(factorScale, z);
  else if (z > 1 && factorScale <= z + 0.05) scale = 1;
  const cellW = !actual && positive(w) ? (w * scale) / Math.max(1, Number(cols) || 1) : Infinity;
  const cellH = !actual && positive(h) ? (h * scale) / Math.max(1, Number(rows) || 1) : Infinity;
  const [width, height] = rotated ? [cellH, cellW] : [cellW, cellH];
  const hOut = Math.max(
    2,
    Math.floor(Math.min(video.height, maxHeight, height, (width * video.height) / video.width) / 2) * 2,
  );
  const wOut = Math.max(2, Math.floor(Math.round((hOut * video.width) / video.height) / 2) * 2);
  return { w: wOut, h: hOut, fps: video.fps };
}

// HDR streams only with tone-mapping: remote in auto/always (it can't show HDR); local auto keeps the exact HDR path.
export function shouldTranscodeOnOpen(o: OpenPolicyInput): OpenDecision {
  const { mode, remote, video, maxBitrateMbps = 0, viewHeight = 0, forced = false, compare = false } = o;
  if (!video) return { action: 'skip', reason: 'no video stream' };
  const isRemoteLink = !!remote && remote !== 'wsl';
  if (isHdr(video)) {
    if (mode === 'off' && !forced) return { action: 'skip', reason: 'transcode off' };
    if (!(isRemoteLink || mode === 'always' || forced))
      return { action: 'skip', reason: 'local HDR stays on the exact native path' };
    if (isDvProfile5(video))
      return { action: 'skip', reason: 'Dolby Vision profile 5 cannot be tone-mapped faithfully' };
    if (!(o.toneMap && o.toneMap.any)) return { action: 'skip', reason: 'no HDR tone-mapping filter in this ffmpeg' };
    return {
      action: 'stream',
      hdrTonemap: true,
      reason: `HDR tone-mapped to SDR (${isRemoteLink ? `remote window (${remote})` : 'forced'}, transcode ${mode})`,
    };
  }
  if (forced) return { action: 'stream', reason: 'enabled for this session' };
  if (mode === 'off') return { action: 'skip', reason: 'transcode off' };
  if (mode === 'always') {
    return {
      action: 'stream',
      reason: isRemoteLink
        ? `remote window (${remote}), transcode always`
        : `transcode always${compare ? ' in Compare' : ''}`,
    };
  }

  if (isRemoteLink) {
    if (
      !remoteQualifies(video, { maxBitrateMbps, viewHeight, sourceKbps: o.sourceKbps ?? 0, linkKbps: o.linkKbps ?? 0 })
    ) {
      return { action: 'skip', reason: '8-bit H.264/VP8 within link budget plays directly on WebCodecs' };
    }
    return { action: 'stream', reason: `remote window (${remote}), transcode ${mode}` };
  }

  // Local or WSL window: 8-bit H.264 and VP8 play directly on WebCodecs at zero cost.
  if (webcodecsPlays(video)) return { action: 'skip', reason: 'WebCodecs plays this directly locally' };
  if (compare && mode === 'auto' && exceedsRawTransfer(video)) {
    return { action: 'stream', reason: 'Compare tile exceeds the raw frame transfer threshold' };
  }
  return { action: 'skip', reason: `local ${mode}: start on native raw path` };
}

export function evaluateLocalStall(o: StallInput): 'switch' | 'none' {
  if (o.mode === 'off' || o.alreadyTranscoding || isHdr(o.video)) return 'none';
  if (!o.playing || o.hidden || Math.abs((o.rate || 1) - 1) > 0.01) return 'none';
  if (o.sinceEventMs < STALL_SETTLE_MS) return 'none';
  if (!o.hostKeepsUp) return 'none'; // decode bottleneck: leave to the GPU decode test
  if (o.slowWindows < STALL_WINDOWS) return 'none';
  return 'switch';
}
