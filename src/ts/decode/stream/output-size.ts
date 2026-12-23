// The stream's output picture: its size (view, zoom, lock, link tier) and bitrate cap, and what a change of either restarts.
import { leadStart } from '../../back-lead';
import { GroupPlayhead } from '../../remote-pipe/group-playhead';
import type { CompareGroup } from '../../remote-pipe/link-budget';
import { LINK_TIERS, LinkAdaptController, snapshotFor } from '../../stream-adapt';
import type { LinkSnapshot } from '../../stream-adapt';
import { effectiveMaxKbps, resolutionOf } from '../../transcode_policy';
import { PCM_KBPS } from './audio-track';
import type { StreamLinkReport } from '../contracts';
import type { ViewSize } from '../../geometry';
import type { StreamView, StreamVideo } from './stream-view';
import { fpsOr } from '../../frame-rate';

export const STEP_BACK_SPAN_S = 4;
export const STEP_BACK_LEAD_S = 1;
export const REMOTE_STEP_BACK_LEAD_S = 2.5;
const VIEW_HEIGHTS = [540, 720, 1080, 1440, 2160];
const SOUND_BACK_BUFFER_S = 0.35;
const SAME_BITRATE = 0.15;

export interface StepBackFrom {
  readonly from: number;
  readonly base: number;
  readonly hasPackets: boolean;
  readonly fps: number;
  readonly remote?: boolean;
}

/** Where a seek a little before the held packets starts, so stepping back again stays in memory. */
export function stepBackStart(t: number, { from, base, hasPackets, fps, remote = false }: StepBackFrom): number {
  const near = (x: number): boolean => t < x && x - t <= STEP_BACK_SPAN_S;
  if (!(hasPackets && t < from && (near(from) || near(base)))) return t;
  const lead = remote ? REMOTE_STEP_BACK_LEAD_S : STEP_BACK_LEAD_S;
  return leadStart(Math.floor(t * fps + 1e-6), Math.round(fps * lead), fps).t;
}

/** The quick picture's side: a quarter, even, at least 2. */
export const quickSize = (x: number): number => Math.max(2, Math.round(x / 4) * 2);

/** The smallest standard height that fills the page's picture, or Infinity when the view does not limit it. */
export function viewCapOf(
  video: { readonly width: number; readonly height: number },
  view: ViewSize | null | undefined,
  fitView: boolean,
): number {
  if (!fitView || !view) return Infinity;
  const r = video.height / video.width;
  const { w, h } = view;
  const need = Math.max(Math.min(h, w * r), Math.min(w, h * r));
  return VIEW_HEIGHTS.find((x) => x >= need) || Infinity;
}

export interface FitInput {
  readonly lockHeight: number;
  readonly maxHeight: number;
  readonly viewCap: number;
  readonly tierHeight: number;
}

/** Even width and height at the source's aspect, no taller than the source, the lock or the smallest cap. */
export function fitSizeOf(
  video: { readonly width: number; readonly height: number },
  o: FitInput,
): { w: number; h: number } {
  const fit = o.lockHeight
    ? Math.min(video.height, o.lockHeight)
    : Math.min(video.height, o.maxHeight, o.viewCap, o.tierHeight);
  const h = fit - (fit % 2);
  const w = Math.round((video.width * h) / video.height);
  return { w: w - (w % 2), h };
}

export function videoOf(s: { readonly pr: { readonly video: StreamVideo | null | undefined } }): StreamVideo {
  const v = s.pr.video;
  if (!v) throw new Error('no video stream');
  return v;
}

export function fitSize(s: StreamView, linkLimited: boolean): { w: number; h: number } {
  const tierHeight = linkLimited ? Math.min(LINK_TIERS[s.tier]?.height ?? Infinity, s.linkHeight) : Infinity;
  return fitSizeOf(videoOf(s), { lockHeight: s.lockHeight, maxHeight: s.maxHeight, viewCap: s.viewCap(), tierHeight });
}

export function viewCap(s: StreamView): number {
  return viewCapOf(videoOf(s), s.view, s.fitView);
}

export function activeCapKbps(s: StreamView): number {
  // The group's budget is what the link carries: no floor above it.
  if (s.group && s.maxBitrateMbps > 0) return Math.round(s.maxBitrateMbps * 1000);
  const tierCap = LINK_TIERS[s.tier]?.kbps || 0;
  const v = s.pr.video;
  const baseCap =
    s.maxBitrateMbps > 0 || !s.remote
      ? effectiveMaxKbps({
          maxBitrateMbps: s.maxBitrateMbps,
          w: s.w || (v?.width ?? 0),
          h: s.h || (v?.height ?? 0),
          fps: fpsOr(s.fps || v?.fps),
          remote: s.remote,
        })
      : 0;
  if (tierCap > 0 && baseCap > 0) return Math.min(tierCap, baseCap);
  return tierCap || baseCap || 0;
}

export function sizeVideo(s: StreamView): void {
  const { w, h } = s.fitSize(true);
  if (h !== s.h && s.standby) s.takeStandby(NaN);
  s.h = h;
  s.w = w;
  s.resizePending = false;
  s.cutPending = false;
  s.growQueued = false;
}

/** Keeps the size of what is on the page until the next seek restarts at the new one (or restarts now when it grows while playing). */
function holdSize(s: StreamView, w: number, h: number): void {
  s.w = w;
  s.h = h;
  s.resizePending = true;
}

/** Restarts a running video pipeline at a new cap; deferred seeks and hidden tabs pick it up on spawn. */
function restartForCap(s: StreamView): void {
  if (!s.fps && !s.disposed && s.pr && s.pr.video) {
    s.pipelineMode = s.defaultPipelineMode();
  } else if (s.fps && !s.disposed && !s.hidden && !s.startTimer && (s.proc || (s.restored && !s.videoEnded))) {
    s.transitionVideo(s.playing && !!s.proc);
  }
}

export function setMaxBitrateMbps(s: StreamView, mbps: unknown): void {
  const next = Number(mbps) > 0 ? Number(mbps) : 0;
  if (next === s.maxBitrateMbps) return;
  s.maxBitrateMbps = next;
  s.buf.invalidateRegions();
  s.takeStandby(NaN);
  s.log(`live transcode: max bitrate ${next > 0 ? `${next} Mb/s` : 'auto'}`);
  restartForCap(s);
}

export function setResolution(s: StreamView, height: unknown): void {
  const next = resolutionOf(height);
  if (next === s.lockHeight) return;
  s.lockHeight = next;
  const tier = s.tier;
  if (next) s.tier = 0;
  s.log(`live transcode: resolution ${next ? `${next}p (fixed)` : 'auto'}`);
  if (s.disposed || !s.pr || !s.pr.video) return;
  if (next) s.linkSound.unmuteIf(() => true);
  s.buf.invalidateRegions();
  s.takeStandby(NaN);
  const { w, h } = s;
  s.sizeVideo();
  const changed = s.w !== w || s.h !== h || s.tier !== tier;
  if (!s.fps) {
    s.pipelineMode = s.defaultPipelineMode();
  } else if (changed && !s.hidden && !s.startTimer && s.playing && s.proc) {
    s.transitionVideo(true);
    if ((s.pipelineMode === 'direct-stream') !== s.useDirectStream()) s.pipelineMode = s.defaultPipelineMode();
  } else if (changed) {
    holdSize(s, w, h);
    if (!s.hidden) s.post({ type: 'refresh' });
  }
  s.post({ type: 'transcodeInfo', transcode: s.transcodeInfo() });
}

export interface CompareOutputOptions {
  /** A taller output waits for the caller's seek (then this returns true): one ffmpeg start for a crisp frame. */
  readonly deferGrow?: boolean;
  /** The tallest playing picture the link pays for. */
  readonly linkHeight?: number | undefined;
  /** A paused tile keeps what it has: it changes at the next seek, or, when it has to send less, at play. */
  readonly onlyPlaying?: boolean;
}

/** The picture stays as it is and its bitrate about so: not worth a new encoder and a gap. */
function sameEncode(s: StreamView, height: number, mbps: number, linkHeight: number): boolean {
  if (s.lockHeight || Math.abs(mbps - s.maxBitrateMbps) > SAME_BITRATE * s.maxBitrateMbps) return false;
  const size = (maxHeight: number, link: number): number =>
    fitSizeOf(videoOf(s), { lockHeight: 0, maxHeight, viewCap: s.viewCap(), tierHeight: link }).h;
  return size(height, linkHeight) === size(s.maxHeight, s.linkHeight);
}

export function setCompareOutput(
  s: StreamView,
  height: number,
  kbps: unknown,
  { deferGrow = false, linkHeight = Infinity, onlyPlaying = false }: CompareOutputOptions = {},
): boolean {
  const mbps = Number(kbps) > 0 ? Number(kbps) / 1000 : 0;
  if (s.maxHeight === height && s.maxBitrateMbps === mbps && s.linkHeight === linkHeight) return false;
  const { w, h } = s;
  if (s.group && s.fps && sameEncode(s, height, mbps, linkHeight)) {
    s.maxHeight = height;
    return false;
  }
  const cut = mbps < s.maxBitrateMbps;
  const hold = onlyPlaying && !s.playing && s.gotOutput;
  s.maxHeight = height;
  s.linkHeight = linkHeight;
  s.maxBitrateMbps = mbps;
  s.buf.invalidateRegions();
  s.takeStandby(NaN);
  s.cancelOverlap();
  if (s.disposed) return false;
  if (!s.fps) {
    if (s.pr && s.pr.video) {
      s.sizeVideo();
      s.pipelineMode = s.defaultPipelineMode();
    }
    return false;
  }
  if (hold) {
    holdSize(s, w, h);
    s.cutPending = cut;
    return false;
  }
  return changeOutput(s, w, h, deferGrow);
}

/** Restarts at the size just set; true: it grew, and the caller's seek is to do that. */
function changeOutput(s: StreamView, w: number, h: number, deferGrow: boolean): boolean {
  if (deferGrow && !s.hidden) {
    s.sizeVideo();
    if (s.h > h) {
      holdSize(s, w, h);
      return true;
    }
  }
  if (!s.hidden && !s.startTimer && (s.proc || (s.restored && !s.videoEnded))) {
    s.sizeVideo();
    s.restartVideo();
  } else {
    holdSize(s, w, h);
  }
  return false;
}

/** One video became a Compare tile: from now on the group's budget sets its output (setCompareOutput). */
export function joinGroup(s: StreamView, group: CompareGroup): void {
  if (s.group === group) return;
  s.group = group;
  s.playhead = group.playhead;
  s.fitView = false;
  s.warmWanted = true;
  restartLadder(s, undefined);
  // The budget sets the sound's part aside.
  s.linkSound.unmuteIf(() => true);
}

export interface OwnOutput {
  readonly height: number;
  readonly kbps: number | undefined;
  readonly fitView: boolean;
}

/** No budget sets this stream's output any more: it follows the link by itself again, from what the link carries now. */
export function leaveGroup(s: StreamView, { height, kbps, fitView }: OwnOutput): void {
  if (!s.group) return;
  s.group = null;
  s.playhead = new GroupPlayhead();
  s.fitView = fitView;
  s.maxHeight = height;
  s.linkHeight = Infinity;
  s.maxBitrateMbps = Number(kbps) > 0 ? Number(kbps) / 1000 : 0;
  const now = s.hostClock.now();
  restartLadder(s, s.lockHeight ? undefined : snapshotFor(s.pipe?.kbps() ?? null, s.linkSound.kbps(), now));
  s.buf.invalidateRegions();
  s.takeStandby(NaN);
  s.cancelOverlap();
  if (s.disposed || !s.pr?.video) return;
  if (s.fps) reSize(s, s.playing);
  else s.sizeVideo();
}

function restartLadder(s: StreamView, from: LinkSnapshot | undefined): void {
  s.link = new LinkAdaptController(from);
  if (s.gotOutput) s.link.noteFirstOutput(s.hostClock.now());
}

/** A cut that waited for play: what the paused encoder would go on to send is more than the link carries. */
export function applyCut(s: StreamView): void {
  if (!s.cutPending || !s.proc || s.hidden || s.startTimer) return;
  s.sizeVideo();
  s.restartVideo();
}

export function setView(
  s: StreamView,
  view: { readonly w?: unknown; readonly h?: unknown } | null | undefined,
  playing = false,
): void {
  if (!view || typeof view.w !== 'number' || typeof view.h !== 'number') return;
  if (!(view.w > 0 && view.h > 0) || !Number.isFinite(view.w + view.h)) return;
  s.view = { w: view.w, h: view.h };
  reSize(s, playing);
}

export function reSize(s: StreamView, playing = false): void {
  if (!s.fps) return;
  const { w, h } = s;
  const queued = s.growQueued;
  s.sizeVideo();
  const grow = s.h > h;
  const changed = s.w !== w || s.h !== h;
  if (changed) s.buf.invalidateRegions();
  if (changed)
    s.log(
      `remote stream: picture ${s.view?.w}x${s.view?.h}: frames ${w}x${h} -> ${s.w}x${s.h}${grow ? '' : ' at the next seek'}`,
    );
  if (grow && playing && !s.hidden && !s.startTimer && s.proc) {
    s.transitionVideo(true);
    return;
  }
  s.resizePending = changed;
  s.debugResizeTarget = changed ? [s.w, s.h] : null;
  s.w = w;
  s.h = h;
  // One page seek per growth: more view messages for the same size (zoom, resize jitter) add none.
  s.growQueued = grow && !s.hidden;
  if (grow && !queued && !s.hidden) s.post({ type: 'refresh' });
}

/** A link sample from the page: may move the quality tier, which resizes and re-encodes the video. */
export function adapt(
  s: StreamView,
  m: StreamLinkReport,
  onLinkUpdate: ((snapshot: LinkSnapshot) => void) | undefined,
): void {
  if (!s.allowLinkAdapt) return;
  if (m.gen !== s.gen || (!s.proc && s.vNext === s.vAll.length)) return;
  if (s.group) {
    // A paused tile that waits for its picture is not short of link.
    if (s.playing && s.hostClock.now() >= s.link.settleAt) s.group.report(m);
    return;
  }
  if (s.lockHeight) return;
  const pcm = s.linkSound.kbps();
  const timestamp = s.hostClock.now();
  const samples = s.link.bwSamples;
  const from = s.tier;
  const d = s.link.onSample(m, timestamp, pcm);
  if (!d) return;
  const last = LINK_TIERS.length - 1;
  const floorShort = s.tier === last && (LINK_TIERS[last]?.kbps ?? 0) + pcm > d.fastKbps;
  const muted =
    pcm === PCM_KBPS && (d.change === 'floor' || (d.change === 'tier' && d.down && floorShort)) && s.linkSound.mute();
  if (muted && d.change === 'tier') s.link.refit(from);
  if (!m.starved && !m.behind && m.buffer >= SOUND_BACK_BUFFER_S)
    s.linkSound.unmuteIf((kbps) => s.link.carries(kbps, timestamp));
  if (onLinkUpdate && !m.debugRate && (samples !== s.link.bwSamples || d.change === 'tier')) {
    onLinkUpdate({ fastKbps: d.fastKbps, slowKbps: d.slowKbps, tier: s.tier, upAfter: s.link.upAfter, timestamp });
  }
  const { down, detail } = d;
  if (s.stats && (s.tier || m.starved))
    s.log(
      `live transcode link: ${detail}, video ${m.mediaRate.toFixed(2)}x, starved=${m.starved}, behind=${m.behind}, link-limited=${d.linkLimited}, next profile ${Math.round(d.nextCap + pcm)} kb/s`,
    );
  if (d.change === 'none') return;
  if (d.change === 'floor') {
    if (!muted) s.slowLink(detail);
    return;
  }
  s.buf.invalidateRegions();
  s.takeStandby(NaN);
  s.sizeVideo();
  s.log(`remote stream: quality ${down ? 'down' : 'up'} to ${s.h}p (${detail})`);
  if (down && !muted && floorShort) s.slowLink(detail);
  else if (down && !muted)
    s.notice(
      'quality',
      `Slow connection: live transcode lowered the picture to ${s.h}p to keep playing. It goes back up when the connection allows.`,
    );
  s.transitionVideo(!down);
  if ((s.pipelineMode === 'direct-stream') !== s.useDirectStream()) s.pipelineMode = s.defaultPipelineMode();
  s.post({ type: 'transcodeInfo', transcode: s.transcodeInfo({ adaptingDir: down ? 'down' : 'up' }) });
}

export function slowLink(s: StreamView, detail: string): void {
  s.debugSlowLink = true;
  s.log(
    `remote stream: the link can't carry the lowest quality${s.audioOn ? ' with its sound' : ''} (${detail}); staying at ${s.h}p`,
  );
  s.notice(
    'slow',
    `The connection is too slow for this video${s.audioOn ? ' with its sound' : ''}, even at ${s.h}p. Playback may pause to load.`,
  );
}

export function notice(s: StreamView, kind: string, text: string): void {
  if (!s.link.firstNotice(kind)) return;
  s.post({ type: 'remoteNotice', kind, text });
}
