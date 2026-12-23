// The picture size each running decoder makes as tiles resize: native heights under the transport budget, stream caps.
import { compareCapsKbps, compareTileSize } from '../transcode_policy';
import type { TileSize } from '../unified-session';
import { applyNativeBudget, isLargeGrid, nativeHeightFor } from './native-budget';
import type { FrameSize, ViewSize } from '../geometry';
import type { ClipDecision, DecoderEntry, ViewerClip, ViewerDecoder } from './ports';
import type { ViewerCore } from './viewer-core';

const FULL = 16384;

/** The picture one video's native decoder must cover, in device pixels: a zoomed picture is a larger one. */
export function pictureView(size: TileSize): ViewSize {
  if (size.actual) return { w: FULL, h: FULL };
  const zoom = Math.max(1, size.zoom ?? 1);
  return { w: Math.min(FULL, size.w * zoom), h: Math.min(FULL, size.h * zoom) };
}

function crossesRemoteLink(d: ClipDecision | null | undefined): boolean {
  return !!d?.stream && 'remote' in d.stream && d.stream.remote === true;
}

/** A Compare tile's Live transcode height and bitrate cap, shared fairly with the other transcoded tiles. */
export function streamOutput(
  core: ViewerCore,
  c: ViewerClip,
  opening: ViewSize | null = null,
): { height: number; kbps: number | undefined } | null {
  const { session, deps } = core;
  const shown = core.clips().filter((x) => x.transcode && x.decision?.probed?.video);
  if (!shown.some((x) => x.id === c.id)) return null;
  const outputs = shown.map((x) => {
    const own = session.tileSize(x.id);
    // Until the first tile report, the picture the page measured at its 'open' approximates this tile's box.
    const size = own ? { ...own, cols: 1, rows: 1 } : session.lastTileSize || opening || {};
    const d = x.decision;
    const video = d?.probed?.video;
    if (!d || !video) throw new Error('a transcoded tile without a probed video');
    return compareTileSize(video, d.maxHeight, size, x.rotation % 180 !== 0);
  });
  const prefs = (deps.transcodePrefs ? deps.transcodePrefs() : null) || {};
  const caps = compareCapsKbps(
    outputs,
    Number(prefs.transcodeMaxBitrate) || 0,
    prefs.transcodeSplitBitrate !== false,
    session.clips.length >= 2 && shown.some((x) => crossesRemoteLink(x.decision)),
  );
  const i = shown.findIndex((x) => x.id === c.id);
  const out = outputs[i];
  return out ? { height: out.h, kbps: caps[i] } : null;
}

function frameSizeOf(dec: ViewerDecoder, pending = false): FrameSize | null {
  if (typeof dec.videoSize !== 'function' || !(Number(dec.w) > 0) || !(Number(dec.h) > 0)) return null;
  if (pending) return dec.videoSize();
  return { width: Number(dec.w), height: Number(dec.h) };
}

export interface SizingState {
  entry(id: string): DecoderEntry | undefined;
  entries(): Iterable<DecoderEntry>;
  /** One video's smaller frames waiting for the next seek. */
  readonly lazyShrink: Set<string>;
}

function nativeBudget(core: ViewerCore, st: SizingState): Map<string, number> | null {
  const { session, deps } = core;
  const entries: Array<{ clip: ViewerClip; height: number }> = [];
  if (core.fitTiles() && session.clips.length >= 2) {
    for (const c of core.clips()) {
      const e = st.entry(c.id);
      if (!e || !c.decision || e.kind !== 'native' || typeof e.decoder.resize !== 'function') continue;
      const own = session.tileSize(c.id);
      const size = own || session.lastTileSize;
      if (!size) continue;
      const h = nativeHeightFor(c, size, !!own);
      if (h > 0) entries.push({ clip: c, height: h });
    }
  }
  if (!entries.length) return null;
  const onMessages =
    (deps.nativeTransport ? deps.nativeTransport() : '') === 'message' ||
    [...st.entries()].some((e) => e.decoder.link === 'message');
  return applyNativeBudget(entries, {
    rate: session.lastTileSize ? session.lastTileSize.rate : 1,
    onMessages,
    large: isLargeGrid(session.clips.length),
  });
}

/** Native ffmpeg in a tile: returns whether the page must restart the tile at its new size. */
function resizeNative(
  core: ViewerCore,
  st: SizingState,
  c: ViewerClip,
  dec: ViewerDecoder,
  size: TileSize,
  own: boolean,
  budgeted: Map<string, number> | null,
): boolean {
  const resize = dec.resize;
  if (typeof resize !== 'function' || !c.decision) return false;
  const h = (budgeted && budgeted.has(c.id) ? budgeted.get(c.id) : nativeHeightFor(c, size, own)) || 0;
  const ownMax = c.decision.messageMaxHeight;
  const mmh = ownMax !== undefined && ownMax > 0 ? ownMax : h;
  if (!h) return false;
  const had = frameSizeOf(dec);
  let changed = resize.call(dec, h, Math.min(h, mmh));
  const now = frameSizeOf(dec, true);
  // A smaller size waiting for the next seek (below) is not applied again; a larger one meanwhile is.
  if (!changed && st.lazyShrink.has(c.id) && had && now) {
    if (now.height > had.height) changed = true;
    else if (now.height === had.height) st.lazyShrink.delete(c.id);
  }
  if (!changed) return false;
  const view = `native: picture ${Math.round(Number(size.w) || 0)}x${Math.round(Number(size.h) || 0)}`;
  if (had && now && had.height > now.height && core.session.clips.length < 2) {
    // One video: smaller frames wait for the next seek or loop; resizing across a step must not restart ffmpeg.
    st.lazyShrink.add(c.id);
    core.clipLog(c, `${view}: frames ${had.width}x${had.height} -> ${now.width}x${now.height} at the next seek`);
    return false;
  }
  st.lazyShrink.delete(c.id);
  if (had && now && had.height !== now.height)
    core.clipLog(c, `${view}: frames ${had.width}x${had.height} -> ${now.width}x${now.height}`);
  return true;
}

/** Applies the page's tile sizes to every running decoder; the page restarts the tiles this names ('resize'). */
export function resizeDecoders(core: ViewerCore, st: SizingState): string[] {
  const { session } = core;
  const fit = core.fitTiles();
  const budgeted = nativeBudget(core, st);
  const resized: string[] = [];
  for (const c of core.clips()) {
    const e = st.entry(c.id);
    if (!e || !c.decision) continue;
    const own = session.tileSize(c.id);
    const size = own || session.lastTileSize;
    if (!size) continue;
    const dec = e.decoder;
    if (e.kind === 'native' && fit && session.clips.length < 2 && typeof dec.setView === 'function') {
      dec.setView(pictureView(size));
    } else if (e.kind === 'native' && fit && typeof dec.resize === 'function') {
      if (resizeNative(core, st, c, dec, size, !!own, budgeted)) resized.push(c.id);
    } else if (e.kind === 'stream') {
      if (session.clips.length < 2) {
        if (fit && typeof dec.setView === 'function') dec.setView({ w: size.w, h: size.h });
      } else if (typeof dec.setCompareOutput === 'function') {
        const out = streamOutput(core, c);
        // A grown picture (zoomed in) is not restarted at once: the page seeks it once ('resize').
        if (out && dec.setCompareOutput(out.height, out.kbps, { deferGrow: true })) resized.push(c.id);
      }
    }
  }
  return resized;
}
