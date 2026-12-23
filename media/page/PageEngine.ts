import { bestEffort } from '../playback/best-effort';
import { factsOf } from '../playback/decoder-port';
import { FALLBACK_FPS } from '../playback/frameRate';
import * as pictureGeometry from '../playback/picture-geometry';
import * as timeline from '../playback/timeline';
import type { StreamQualityView } from '../session/HostPorts';
import type { Picture } from '../ui/FrameCapture';
import { type PictureProvenance, samePicture } from '../ui/PictureProvenance';
import type { Facts, FactsInput } from '../ui/playerText';
import type {
  AbMarkInfo,
  ClipFacts,
  ClipMeta,
  DrawOptions,
  ExactFrameResult,
  OffsetSpec,
  PictureInfo,
  PictureRect,
  PixelSample,
  ShownFrame,
  TranscodeInfo,
} from '../unified-contracts';
import { isRec } from '../wire/schema';
import { committedOf, type ExactFrames } from './ExactFrames';
import type {
  ClipSpec,
  DecoderThumb,
  DecoderTracks,
  PageDecoder,
  PageEngine,
  PictureCompositor,
  ToolHosts,
} from './types';

export interface PageEngineOptions {
  readonly clips: readonly ClipSpec[];
  /** The page's decoders by clip, read at each call: they come, restart and go. */
  readonly players: Pick<ReadonlyMap<string, PageDecoder>, 'get' | 'values'>;
  readonly exact: Pick<ExactFrames, 'usable' | 'grab'>;
  readonly compositor?: PictureCompositor | null;
  readonly factsApi?: { facts?(o: FactsInput): Facts } | null;
  readonly doc?: Document | null;
  readonly hostCommands?: boolean;
  /** The remote stream's variants (HLS); null for a file. */
  quality(clipId: string): StreamQualityView | null;
  /** The decoder's stats text since `mark`, and the next mark; null without media/playback/inspect.ts. */
  stats(p: PageDecoder, mark: unknown): { readonly text: string; readonly mark: unknown } | null;
  /** The tool hosts: made after the engine, so read at each call. */
  tools(): Pick<ToolHosts, 'pictureClientRect' | 'chaptersOf'> & {
    readonly xrayHost: Pick<ToolHosts['xrayHost'], 'packetIndex' | 'indexKeys'>;
  };
  selectSubtitleStream(clipId: string, trackId: number | string | null): void;
  disposed(): boolean;
}

interface ThumbShot {
  readonly clipId: string;
  readonly seconds: number;
  readonly frame: number;
  readonly width: number;
  readonly height: number;
  readonly picture?: DecoderThumb;
}

interface ThumbAsk {
  readonly clipId: string;
  readonly seconds: number;
  readonly target: HTMLCanvasElement | ((shot: ThumbShot) => void) | null;
  readonly scrub: boolean;
  readonly shown: ((frame: number) => void) | undefined;
}

interface Still {
  readonly clipId: string;
  readonly frame: number;
  readonly width: number;
  readonly height: number;
  readonly mimeType: 'image/png';
  readonly data: Uint8Array<ArrayBuffer>;
}

const FALLBACK = { fps: FALLBACK_FPS, frames: 240, width: 1920, height: 1080 };
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const EXACT_TOOLS = new Set(['inspector', 'scopes', 'save', 'copy']);
/** CSS px per video pixel from which pixels show as squares, as in media/playback/inspect.ts. */
const NEAREST_AT = 2;
const FIT_MODES: readonly pictureGeometry.FitMode[] = ['fit', 'fill', 'stretch', 'actual'];

const pos = (v: unknown): number => (Number(v) > 0 ? Number(v) : 0);
const firstPos = (...vs: readonly unknown[]): number => pos(vs.find((v) => pos(v)));
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const clamp01 = (v: unknown): number => Math.max(0, Math.min(1, Number(v) || 0));
const clampFrame = (frame: number, frames: number): number => Math.max(0, Math.min(frames - 1, Math.round(frame)));
const isTurned = (deg: unknown): boolean => deg === 90 || deg === 270;
const dprNow = (): number => (typeof window !== 'undefined' && pos(window.devicePixelRatio)) || 1;
const hex2 = (v: number): string => v.toString(16).padStart(2, '0');

/** Where a clip that is not a local file comes from. */
function originOf(spec: ClipSpec, meta: { readonly [k: string]: unknown }): Partial<ClipMeta> {
  const kind = str(spec['sourceKind']) || str(spec['kind']) || (meta['url'] ? 'url' : 'file');
  const host = str(spec['host']) || str(meta['host']);
  return {
    ...(kind !== 'file' ? { sourceKind: kind, kind } : {}),
    ...(spec['live'] || meta['live'] ? { live: true } : {}),
    ...(host ? { host } : {}),
  };
}

/** A clip's picture size: the spec's, else what its decoder read. */
function sizeOf(spec: ClipSpec, p: PageDecoder | null): { width: number; height: number } {
  const { width, height } = p?.meta ?? {};
  const video = p?.info?.video;
  return {
    width: firstPos(spec.width, width, video?.sourceWidth, video?.width, FALLBACK.width),
    height: firstPos(spec.height, height, video?.sourceHeight, video?.height, FALLBACK.height),
  };
}

function pixelSample(rgba: ArrayLike<number>, x: number, y: number): PixelSample {
  const [r = 0, g = 0, b = 0, a = 255] = Array.from(rgba);
  return { r, g, b, a, text: `x=${x} y=${y} rgb=(${r},${g},${b}) #${hex2(r)}${hex2(g)}${hex2(b)}` };
}

/** The bytes of a PNG data URL; null for anything else (an empty canvas answers `data:,`). */
function pngOf(url: string): Uint8Array<ArrayBuffer> | null {
  const bytes = Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0));
  return bytes.length > PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b) ? bytes : null;
}

/** A seek thumbnail (media/thumbs.js `{ bmp, w, h, rot }`, or a drawable) turned upright and fitted into `cv`. */
function drawThumbPicture(cv: HTMLCanvasElement, pic: DecoderThumb): boolean {
  const ctx = cv.getContext('2d');
  if (!ctx) return false;
  const [src, sw, sh] = pic.bmp ? [pic.bmp, pos(pic.w), pos(pic.h)] : [pic, pos(pic.width), pos(pic.height)];
  if (!sw || !sh) return false;
  const rot = pic.bmp ? Number(pic.rot) || 0 : 0;
  const [w, h] = isTurned(rot) ? [sh, sw] : [sw, sh];
  if (!(cv.width > 0 && cv.height > 0)) {
    cv.width = w;
    cv.height = h;
  }
  const s = Math.min(cv.width / w, cv.height / h);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  ctx.translate(cv.width / 2, cv.height / 2);
  ctx.rotate((rot * Math.PI) / 180);
  ctx.drawImage(src as CanvasImageSource, (-sw * s) / 2, (-sh * s) / 2, sw * s, sh * s);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return true;
}

function tracksOf(p: PageDecoder): DecoderTracks | null {
  try {
    return p.tracks?.() ?? null;
  } catch {
    return null;
  }
}

type Rgba = ArrayLike<number>;

/** One pixel of the picture `gl` shows, y counted from its top. */
function glPixel(gl: WebGL2RenderingContext, x: number, y: number, h: number): Rgba {
  // GL rows start at the bottom; read the default framebuffer, as media/playback/inspect.ts does.
  const buf = new Uint8Array(4);
  const prev: unknown = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  gl.readPixels(x, h - 1 - y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, prev as WebGLFramebuffer | null);
  return buf;
}

/** One pixel of `src`, through a 1x1 canvas of `doc` where it has no 2D context of its own. */
function canvasPixel(src: HTMLCanvasElement, x: number, y: number, doc: Document | null): Rgba | null {
  const own = src.getContext('2d');
  if (own) return own.getImageData(x, y, 1, 1).data;
  const one = doc?.createElement('canvas');
  if (!one) return null;
  one.width = 1;
  one.height = 1;
  const ctx = one.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(src, x, y, 1, 1, 0, 0, 1, 1);
  return ctx.getImageData(0, 0, 1, 1).data;
}

/** RGBA of one pixel of the canvas `p` presents; null outside it. */
function samplePresented(p: PageDecoder, x: number, y: number, doc: Document | null): Rgba | null {
  const src = p.snapshotSource?.() || p.canvas;
  if (!src || !(x >= 0 && y >= 0 && x < src.width && y < src.height)) return null;
  const gl = p.gl?.gl;
  if (gl) return glPixel(gl, x, y, src.height);
  return p.ctx ? p.ctx.getImageData(x, y, 1, 1).data : canvasPixel(src, x, y, doc);
}

/**
 * The one engine the view, the session and the tools talk to: each clip's facts, picture, thumbnails, stills, sound
 * and inspection, read from its decoder at the call.
 */
class DecoderPageEngine implements PageEngine {
  // Members are arrow functions: the view and the tools take them off the object and call them unbound.

  /** Changed in place by registerClip / unregisterClip: whoever holds the array sees each clip come and go. */
  readonly clips: ClipSpec[];
  private readonly byId: Map<string, ClipSpec>;
  private readonly statsMarks = new Map<string, unknown>();
  /** A scrub is coalesced to one microtask so thumbnailLeave() can cancel it. */
  private pendingThumb: ThumbAsk | null = null;
  private thumbGen = 0;
  private soundSource: string | null = null;
  /** The last tile heard: a mute (no source) keeps its sound coming for an instant unmute. */
  private soundTile: string | null = null;
  private volume = 1;
  private muted = false;

  constructor(private readonly o: PageEngineOptions) {
    this.byId = new Map(o.clips.map((c) => [c.id, c]));
    this.clips = [...this.byId.values()];
  }

  // ---- clips ----

  readonly registerClip = (clip: ClipSpec): ClipMeta | null => {
    const known = this.byId.get(clip.id);
    if (known) this.clips[this.clips.indexOf(known)] = clip;
    else this.clips.push(clip);
    this.byId.set(clip.id, clip);
    this.applySound();
    return this.getClip(clip.id);
  };

  /** Never moves the sound on its own: if this was the sound source, no tile is heard. */
  readonly unregisterClip = (clipId: string): boolean => {
    const spec = this.byId.get(clipId);
    if (!spec) return false;
    bestEffort(() => this.playerOf(clipId)?.setVolume?.(this.volume, true));
    this.byId.delete(clipId);
    this.statsMarks.delete(clipId);
    this.clips.splice(this.clips.indexOf(spec), 1);
    if (this.soundSource === clipId) this.soundSource = null;
    const wasHeard = this.soundTile === clipId;
    if (wasHeard) this.soundTile = null;
    if (wasHeard || this.clips.length === 1) this.applySound();
    return true;
  };

  /** The spec's own numbers win: the host may know them before the decoder. Unknown ones are made up (FALLBACK). */
  readonly getClip = (id: string): ClipMeta | null => {
    const spec = this.byId.get(id);
    if (!spec) return null;
    const p = this.playerOf(id);
    const meta = p?.meta ?? {};
    const fps = firstPos(spec.fps, p?.fps, meta['fps'], FALLBACK.fps);
    const seconds = firstPos(spec.duration, meta['duration']);
    const frames = Math.round(firstPos(spec.frames, p?.n, seconds * fps)) || FALLBACK.frames;
    return {
      id,
      name: typeof spec.name === 'string' ? spec.name : id,
      fps,
      frames,
      duration: frames / fps,
      ...sizeOf(spec, p),
      hasAudio: spec.hasAudio ?? !!(p?.audio || p?.info?.audio || meta['hasAudio']),
      codec: spec.codec || p?.info?.video?.codec || '',
      size: firstPos(spec.size, meta['size']),
      ...originOf(spec, meta),
    };
  };

  readonly naturalSize = (id: string): { width: number; height: number } => {
    const { width, height } = this.clipOrFirst(id) ?? FALLBACK;
    return { width, height };
  };

  readonly hasAudio = (id: string): boolean => !!this.clipOrFirst(id)?.hasAudio;

  readonly quality = (id: string): StreamQualityView | null => this.o.quality(id);

  readonly facts = (id: string): ClipFacts => {
    const c = this.clipOrFirst(id);
    if (!c) return { title: id, sub: '', rows: [['Video', 'not open']] };
    try {
      const f = this.o.factsApi?.facts?.(this.factsInput(c));
      if (f?.rows.length) return f;
    } catch {
      // A facts() failure must not break the About panel: the plain summary below.
    }
    const video = [c.codec, `${c.width}×${c.height}`, `${+c.fps.toFixed(3)} fps`].filter(Boolean);
    return {
      title: c.name,
      sub: video.join(' · '),
      rows: [
        ['Video', video.join(', ')],
        ['Duration', `${c.duration.toFixed(3)} s (${c.frames} frames)`],
        ['Audio', c.hasAudio ? 'Yes' : 'None'],
      ],
    };
  };

  readonly pictureInfo = (clipId: string): PictureInfo | null => {
    const c = this.clipOrFirst(clipId);
    if (!c) return null;
    const p = this.playerOf(c.id);
    const quality = this.quality(c.id);
    const remote = !!p?.remoteStream;
    const sent = remote ? p?.info?.transcode : null;
    return {
      clipId: c.id,
      nativeLossy: !!p?.nativeLossy,
      transcoded: this.byId.get(c.id)?.['transcoded'] === true || remote,
      streaming: !!quality || remote,
      video: p?.info?.video || null,
      stream: p?.info?.remoteStream || null,
      display: sent?.w && sent.h ? { width: sent.w, height: sent.h } : null,
      ...(quality ? { quality } : {}),
    };
  };

  readonly transcodeInfo = (clipId?: string): TranscodeInfo | null => {
    for (const id of clipId === undefined ? [...this.byId.keys()] : [clipId]) {
      const pi = this.pictureInfo(id);
      if (!pi?.clipId || !pi.transcoded) continue;
      const transcode = this.playerOf(pi.clipId)?.info?.transcode || null;
      return {
        clipId: pi.clipId,
        lossy: !!(transcode?.lossy ?? pi.nativeLossy),
        transcode,
        stream: pi.stream,
        quality: this.quality(pi.clipId),
      };
    }
    return null;
  };

  readonly bufferedRanges = (clipId: string): readonly (readonly number[])[] => {
    try {
      return this.playerOf(clipId)?.bufferedRanges?.() ?? [];
    } catch {
      return [];
    }
  };

  // ---- the shared clock ----

  readonly shownFrame = (clipId: string, clockFrame: number, offset?: OffsetSpec, clockFps?: number): ShownFrame => {
    const c = this.clipOrFirst(clipId);
    if (!c) return { frame: null, outOfRange: true };
    const clock = { fps: Number(clockFps) };
    const { frame, outOfRange } = timeline.clockToTile(clockFrame, clock, c, offset, timeline.presentation);
    return { frame: outOfRange ? null : frame, outOfRange };
  };

  /** Not clamped: the caller keeps it inside the timeline. */
  readonly clockFrameFromDecoder = (
    clipId: string,
    decoderFrame: number,
    offset?: OffsetSpec,
    clockFps?: number,
  ): number => {
    const clock = { fps: Number(clockFps) };
    const tile = { fps: this.clipOrFirst(clipId)?.fps ?? pos(clockFps) };
    return timeline.tileToClock(decoderFrame, tile, clock, offset, timeline.presentation);
  };

  /** null before the clip shows a picture. */
  readonly markOf = (clipId: string): AbMarkInfo | null => {
    const c = this.clipOrFirst(clipId);
    const p = c && this.playerOf(c.id);
    if (!p || p.shownT === null || p.shownT === undefined) return null;
    try {
      const shownRel = p.rel(p.shownT);
      if (!Number.isFinite(shownRel)) return null;
      const own = p.shownMarkTime?.() ?? NaN;
      return {
        shownRel,
        markRel: Number.isFinite(own) ? own : shownRel,
        fps: pos(p.fps) || c.fps,
        synthetic: !!(p.shownFrame?.nativeTimestamp || p.remoteStream),
      };
    } catch {
      return null;
    }
  };

  // ---- pictures ----

  readonly pictureRect = (
    clipId: string,
    cellW: number,
    cellH: number,
    ...view: [picMode?: string, zoom?: number, panX?: number, panY?: number]
  ): PictureRect => {
    const [picMode, zoom, panX, panY] = view;
    const { width: w, height: h } = this.naturalSize(clipId);
    const mode = FIT_MODES.find((m) => m === picMode) ?? 'fit';
    const viewport = { w: Math.max(0, Number(cellW) || 0), h: Math.max(0, Number(cellH) || 0) };
    // Centred here and shifted after: rectOf's own pan clamps to keep the picture covering the area.
    const r = pictureGeometry.rectOf(
      { mode, zoom: pos(zoom) || 1, cx: 0.5, cy: 0.5 },
      { drawn: { w, h }, source: { w, h }, viewport, dpr: dprNow() },
    );
    return { x: r.x + (Number(panX) || 0), y: r.y + (Number(panY) || 0), w: r.w, h: r.h };
  };

  /** Never throws. */
  readonly draw = (canvas: HTMLCanvasElement, clipId: string, frame: number, o: DrawOptions = {}): void => {
    const { compositor } = this.o;
    bestEffort(() => {
      if (compositor?.present) compositor.present(canvas, clipId, frame, o);
      else this.drawPresented(canvas, clipId, o);
    });
  };

  /** `opts`: a drag's scrub flag, and what hears the frame of each decoded picture drawn into a canvas target. */
  readonly thumbnail = (
    clipId: string,
    seconds: number,
    target: ThumbAsk['target'],
    ...opts: [scrubbing?: boolean, shown?: (frame: number) => void]
  ): void => {
    const [scrub = false, shown] = opts;
    const ask: ThumbAsk = { clipId, seconds, target, scrub, shown };
    if (!scrub) {
      this.pendingThumb = null;
      this.deliverThumb(ask);
      return;
    }
    const waiting = !!this.pendingThumb;
    this.pendingThumb = ask;
    if (waiting) return;
    const gen = this.thumbGen;
    queueMicrotask(() => {
      const latest = this.pendingThumb;
      this.pendingThumb = null;
      if (latest && gen === this.thumbGen) this.deliverThumb(latest);
    });
  };

  readonly thumbnailLeave = (immediate?: boolean): void => {
    this.thumbGen++;
    this.pendingThumb = null;
    for (const { id } of this.clips) bestEffort(() => this.playerOf(id)?.thumbnailLeave?.(immediate));
  };

  /** The picture on the clip's canvas now, labelled `frame`: the caller seeks to it first. */
  readonly snapshot = (clipId: string, frame?: number): Still | null => {
    const c = this.clipOrFirst(clipId);
    const p = c && this.playerOf(c.id);
    const src = p?.snapshotSource?.();
    if (!p || !src) return null;
    // The canvas shows the picture turned upright: a quarter turn swaps the video's stored width and height.
    const [width, height] = isTurned(p.rotation) ? [c.height, c.width] : [c.width, c.height];
    try {
      const data = pngOf(this.sizedTo(src, width, height).toDataURL('image/png'));
      const label = clampFrame(Number(frame ?? p.currentFrame?.()) || 0, c.frames);
      return data && { clipId: c.id, frame: label, width, height, mimeType: 'image/png', data };
    } catch {
      return null;
    }
  };

  readonly still = async (picture: PictureProvenance): Promise<Picture | null> => {
    const { exact, players } = this.o;
    const id = picture.clip;
    const p = players.get(id);
    if (exact.usable(p)) {
      const grab: unknown = await Promise.resolve(exact.grab(id, p, { picture })).catch(() => null);
      if (!isRec(grab)) return null;
      if (grab['png']) return grab['png'] as Picture;
      if (this.o.disposed() || players.get(id) !== p) return null;
    }
    // The display pixels, while they still show `picture` and are not a quick still of it.
    const now = committedOf(p);
    if (!now || now.quality === 'quick' || !samePicture(picture, now)) return null;
    return this.snapshot(id, picture.frame ?? undefined)?.data ?? null;
  };

  readonly exactFrame = async (clipId: string): Promise<ExactFrameResult | null> => {
    const p = this.playerOf(clipId);
    try {
      return p && ((await this.o.exact.grab(clipId, p)) as ExactFrameResult | null);
    } catch {
      return null;
    }
  };

  readonly exactFrames = (id: string, tool: string): boolean =>
    EXACT_TOOLS.has(tool) && this.o.exact.usable(this.o.players.get(id));

  readonly hasPicture = (clipId: string): boolean => factsOf(this.playerOf(clipId)).presented;

  /** (x, y) are canvas pixels. */
  readonly pixelAt = (clipId: string, x: number, y: number): PixelSample | null => {
    const p = this.playerOf(clipId);
    if (!p || !this.hasPicture(clipId)) return null;
    const [px, py] = [Math.floor(x), Math.floor(y)];
    try {
      const rgba = samplePresented(p, px, py, this.o.doc ?? null);
      return rgba && pixelSample(rgba, px, py);
    } catch {
      return null;
    }
  };

  // ---- sound ----

  readonly unlockAudio = (): void => {
    for (const p of this.o.players.values()) p.unlockAudio?.();
  };

  readonly setSoundSource = (clipId: string | null): void => {
    this.soundSource = clipId !== null && this.byId.has(clipId) ? clipId : null;
    if (this.soundSource !== null) this.soundTile = this.soundSource;
    this.applySound();
  };

  readonly setVolume = (volume: number, muted: boolean): void => {
    this.volume = clamp01(volume);
    this.muted = !!muted;
    this.applySound();
  };

  /** Until a tile was heard it is the first: a Compare is heard from there. */
  readonly carriesSound = (id: string): boolean =>
    this.clips.length < 2 || id === (this.soundTile ?? this.clips[0]?.id);

  readonly sound = (): { soundSource: string | null; volume: number; muted: boolean } => ({
    soundSource: this.soundSource,
    volume: this.volume,
    muted: this.muted,
  });

  // ---- subtitles and inspection ----

  readonly selectSubtitleStream = (clipId: string, trackId: number | string | null): void =>
    this.o.selectSubtitleStream(clipId, trackId);

  readonly subtitleFrame = (id: string): { seconds: number; gen?: number } => {
    const p = this.o.players.get(id);
    if (!p) return { seconds: NaN };
    let seconds = NaN;
    bestEffort(() => {
      seconds = Number(p.currentTime?.());
    });
    return { seconds, gen: factsOf(p).gen };
  };

  readonly subtitlePicture = () => this.o.tools().pictureClientRect();
  readonly packetIndex = (id: string) => this.o.tools().xrayHost.packetIndex(id);
  readonly indexKeys = (id: string, dir: number) => this.o.tools().xrayHost.indexKeys(id, dir);
  readonly chapters = (id: string) => this.o.tools().chaptersOf(id);

  readonly statsText = (id: string): string => {
    const p = this.playerOf(id);
    const now = p && this.o.stats(p, this.statsMarks.get(id) ?? null);
    if (!now) return '';
    this.statsMarks.set(id, now.mark);
    return now.text;
  };

  // ---- private ----

  private playerOf(id: string): PageDecoder | null {
    return (this.byId.has(id) && this.o.players.get(id)) || null;
  }

  private clipOrFirst(id: string): ClipMeta | null {
    return this.getClip(id) ?? (this.clips[0] ? this.getClip(this.clips[0].id) : null);
  }

  private applySound(): void {
    for (const { id } of this.clips) {
      const p = this.playerOf(id);
      bestEffort(() => p?.setVolume?.(this.volume, id !== this.soundSource || this.muted));
      bestEffort(() => p?.setWantsAudio?.(this.carriesSound(id)));
    }
  }

  private factsInput(c: ClipMeta): FactsInput {
    const p = this.playerOf(c.id);
    const quality = this.quality(c.id);
    const variant = quality?.variants.find((v) => v.id === quality.current) ?? null;
    const tracks = p && tracksOf(p);
    return {
      name: c.name,
      size: c.size,
      duration: c.duration,
      width: c.width,
      height: c.height,
      fps: c.fps,
      info: p?.info ?? {},
      vmode: p?.vmode,
      amode: p?.amode,
      native: !!p?.cfg?.native,
      remoteStream: !!p?.remoteStream,
      hasSound: c.hasAudio,
      hostCommands: this.o.hostCommands,
      stream: c.sourceKind === 'url' ? { host: c.host ?? '', live: !!c.live, variant } : null,
      tracks: { audio: tracks?.audio?.length ?? (c.hasAudio ? 1 : 0), sub: tracks?.sub?.length ?? 0 },
    };
  }

  /** `src` itself, or scaled to the video's own size: a native tile may hold a smaller frame. */
  private sizedTo(src: HTMLCanvasElement, width: number, height: number): HTMLCanvasElement {
    const { doc } = this.o;
    if (!doc || (src.width === width && src.height === height)) return src;
    const cv = doc.createElement('canvas');
    cv.width = width;
    cv.height = height;
    cv.getContext('2d')?.drawImage(src, 0, 0, width, height);
    return cv;
  }

  private drawPresented(canvas: HTMLCanvasElement, clipId: string, o: DrawOptions): void {
    const dpr = dprNow();
    const cssW = firstPos(o.width, canvas.clientWidth, 320);
    const cssH = firstPos(o.height, canvas.clientHeight, 180);
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    const split = typeof o.splitClipX === 'number' ? (o.splitClipX * dpr) / w : o.splitClipRatio;
    if (typeof split === 'number') {
      const sx = Math.round(w * clamp01(split));
      ctx.beginPath();
      ctx.rect(sx, 0, w - sx, h);
      ctx.clip();
    }
    const src = this.playerOf(clipId)?.snapshotSource?.();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    if (src && src.width > 0 && src.height > 0) {
      const r = this.pictureRect(clipId, cssW, cssH, o.picMode, o.zoom, o.panX, o.panY);
      const nearest = r.w / src.width >= NEAREST_AT;
      ctx.imageSmoothingEnabled = !nearest;
      canvas.style.imageRendering = nearest ? 'pixelated' : '';
      ctx.drawImage(src, r.x * dpr, r.y * dpr, r.w * dpr, r.h * dpr);
    }
    ctx.restore();
  }

  private paintThumb(target: HTMLCanvasElement, picture: DecoderThumb): boolean {
    try {
      return drawThumbPicture(target, picture);
    } catch {
      return false;
    }
  }

  private deliverThumb(ask: ThumbAsk): void {
    const c = this.clipOrFirst(ask.clipId);
    if (!c) return;
    const frame = clampFrame((Number(ask.seconds) || 0) * c.fps, c.frames);
    const shot: ThumbShot = { clipId: c.id, seconds: frame / c.fps, frame, width: c.width, height: c.height };
    const p = this.playerOf(c.id);
    const gen = this.thumbGen;
    const give = (picture: DecoderThumb | null): void => {
      const { target } = ask;
      if (gen !== this.thumbGen || !target) return;
      if (typeof target === 'function') {
        target(picture ? { ...shot, picture } : shot);
        return;
      }
      if (picture && this.paintThumb(target, picture)) {
        // The frame the picture is, not the one asked for; a stand-in from elsewhere in the cache (exact: false) is no
        // answer for the hovered place, and neither is the stage's picture below.
        const seconds = typeof picture.t === 'number' && p ? p.rel(picture.t) : shot.seconds;
        if (picture.exact !== false) ask.shown?.(clampFrame(seconds * c.fps, c.frames));
        return;
      }
      // The canvas' own backing size: sized from its clientWidth x dpr it grew on every hover on HiDPI screens.
      const dpr = dprNow();
      this.draw(target, c.id, frame, { width: (target.width || 320) / dpr, height: (target.height || 180) / dpr });
    };
    let asked = false;
    try {
      asked = !!p?.thumbnail && p.thumbnail(shot.seconds, give, ask.scrub) !== false;
    } catch {
      asked = false;
    }
    if (!asked) give(null);
  }
}

/** The page engine's one constructor, as the page root (UnifiedPage) and the tests call it. */
export const EngineApi = {
  create: (o: PageEngineOptions): PageEngine => new DecoderPageEngine(o),
};
