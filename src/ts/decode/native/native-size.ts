// Native frame sizes: caps per transport and HDR depth, sized to the picture, and the streams info the page reads.
import type * as Probe from '../../ffmpeg/probe-parse';
import type { FrameSize, ViewSize } from '../../geometry';
import type { ProbeResult, ProbedAudio, ProbedVideo } from '../contracts';

// A 4K frame costs ~2.4 cores across host, network, renderer and GPU processes (i7-9700K); 1080p ~0.8 at 30 fps.
export const VIEW_HEIGHTS: readonly number[] = [540, 720, 1080, 1440, 2160];

/** 'pending': waiting for the webview to connect to the frame server. */
export type FrameLink = 'pending' | 'stream' | 'message';

export interface SizeCaps {
  readonly maxHeight: number;
  readonly messageMaxHeight: number;
  /** 10-bit output for an HDR canvas. */
  readonly deep: boolean;
  /** From viewCap(): Infinity when frames are not sized to the picture. */
  readonly viewCap: number;
}

const sized = (v: Probe.ProbedVideo): v is Probe.ProbedVideo & ProbedVideo =>
  v.index !== undefined && v.codec !== undefined && v.width !== undefined && v.height !== undefined;
const indexed = (a: Probe.ProbedAudio): a is Probe.ProbedAudio & ProbedAudio =>
  a.index !== undefined && a.codec !== undefined;

/** ffmpeg's probe as a decoder takes it: a stream without index, codec or picture size is not decodable. */
export function decodableProbe(pr: Probe.ProbeResult): ProbeResult {
  return {
    ...pr,
    video: pr.video && sized(pr.video) ? pr.video : null,
    audio: pr.audio && indexed(pr.audio) ? pr.audio : null,
  };
}

export function viewOf(m: unknown): ViewSize | null {
  const o = m && typeof m === 'object' ? (m as { readonly w?: unknown; readonly h?: unknown }) : null;
  const w = Math.round(Number(o?.w));
  const h = Math.round(Number(o?.h));
  return w >= 16 && h >= 16 && w <= 32768 && h <= 32768 ? { w, h } : null;
}

/** The smallest view height that still covers the picture in either orientation (phone videos turn in the shader). */
export function viewCap(video: ProbedVideo | null | undefined, view: ViewSize | null | undefined): number {
  if (!video || !view) return Infinity;
  const r = video.height / Math.max(1, video.width);
  const need = Math.max(Math.min(view.h, view.w * r), Math.min(view.w, view.h * r));
  return VIEW_HEIGHTS.find((h) => h >= need) ?? Infinity;
}

/** Even width and height, aspect kept, never above the source or the link's and view's caps. */
export function videoSize(video: ProbedVideo, link: FrameLink, caps: SizeCaps): FrameSize {
  const cap8 = link === 'stream' ? caps.maxHeight : Math.min(caps.maxHeight, caps.messageMaxHeight);
  // HDR: two bytes per sample, so 1/sqrt(2) the height keeps the bytes per frame.
  const cap = Math.min(caps.deep ? Math.floor(cap8 / Math.SQRT2) : cap8, caps.viewCap);
  const h = Math.min(video.height, cap);
  const height = h - (h % 2);
  const w = Math.round((video.width * height) / video.height);
  return { width: w - (w % 2), height };
}

/** Bytes of one yuv420p frame (two per sample when deep). */
export function frameBytesOf(width: number, height: number, deep: boolean): number {
  return ((width * height * 3) / 2) * (deep ? 2 : 1);
}

export function isHdr(v: ProbedVideo | null | undefined): boolean {
  return !!v && (v.colorTransfer === 'smpte2084' || v.colorTransfer === 'arib-std-b67');
}

/** True when frames at this size are not the source's own pixels. */
export function isLossy(video: ProbedVideo | null | undefined, width: number, height: number): boolean {
  if (!video) return false;
  return height !== video.height || width !== video.width || !/^(yuv420p|yuvj420p|nv12)$/.test(video.pixFmt ?? '');
}

export function colourTags(v: ProbedVideo): { colorSpace: number; colorTrc: number; colorPrimaries: number } {
  const space = v.colorSpace ?? '';
  return {
    colorSpace: /^bt2020/.test(space)
      ? 9
      : space === 'bt709'
        ? 1
        : space === 'bt470bg'
          ? 5
          : space === 'smpte170m'
            ? 6
            : 0,
    colorTrc: v.colorTransfer === 'smpte2084' ? 16 : v.colorTransfer === 'arib-std-b67' ? 18 : 0,
    colorPrimaries: v.colorPrimaries === 'bt2020' ? 9 : v.colorPrimaries === 'bt709' ? 1 : 0,
  };
}

/** A sample rate the page may ask ffmpeg for, or 0. */
export function saneRate(r: unknown): number {
  return typeof r === 'number' && Number.isFinite(r) && r >= 8000 && r <= 192000 ? Math.round(r) : 0;
}

export interface StreamsShape {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly deep: boolean;
  readonly rate: number;
  readonly method: string;
}

/** The `streams` reply's info: what the page builds its player from. */
export function streamsInfo(pr: ProbeResult, s: StreamsShape): Record<string, unknown> {
  const v = pr.video;
  const a = pr.audio;
  return {
    duration: pr.duration,
    native: true,
    video: v
      ? {
          codec: v.codec,
          width: s.width,
          height: s.height,
          format: 0,
          sourceWidth: v.width,
          sourceHeight: v.height,
          pixFmt: v.pixFmt,
          fps: s.fps,
          bitRate: v.bitRate || 0,
          ...colourTags(v),
          ...(s.deep ? { depth: 10 } : {}),
          ...(v.dv ? { dv: v.dv } : {}),
        }
      : null,
    audio: a
      ? {
          codec: a.codec,
          sampleRate: s.rate,
          channels: 2,
          sourceRate: a.sampleRate || 0,
          sourceChannels: a.channels || 0,
          bitRate: a.bitRate || 0,
        }
      : null,
    method: s.method,
    trackCounts: pr.counts || null,
  };
}
