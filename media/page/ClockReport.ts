import type { PlaybackClockSnapshot } from '../ui/view-mount';
import type { ClipCatalog } from './ClipCatalog';
import type { PlaybackClockFeed } from './ClipSurfaces';
import type { PageScope } from './PageScope';
import type { TabReadings } from './TabReadings';
import type { PageEngine, PagePort } from './types';

export interface ClockReportDeps {
  readonly read: TabReadings;
  readonly catalog: ClipCatalog;
  readonly engine: PageEngine;
  readonly feed: PlaybackClockFeed;
  readonly host: PagePort;
}

/** Where the clock clip is: fed to the view's playback clock, reported to the host, and offered as the start clock. */
export class ClockReport {
  private lastPosAt = -Infinity;

  constructor(
    private readonly scope: PageScope,
    private readonly deps: ClockReportDeps,
  ) {}

  /** The view's playback clock: its tab and the clock clip's numbers, set only when they changed. */
  feedClock(): void {
    const { scope } = this;
    if (scope.disposed || !scope.view) return;
    const adapter = this.deps.catalog.adapter;
    const t = scope.tab();
    const cid = this.deps.read.clockIdOf(t);
    const c = cid ? adapter.getClip(cid) : null;
    const fps = Number(t.fps) > 0 ? Number(t.fps) : 0;
    // The tab's maxFrame is the slider's extent, at least 1: a one-frame clip would show a frame it does not have.
    const known = cid ? this.deps.read.knownLength(cid).frames : 0;
    const frames = known || Math.max(0, Number(t.maxFrame) + 1) || 0;
    const frame = frames > 0 ? Math.min(t.frame, frames - 1) : t.frame;
    const ranges = cid && typeof adapter.bufferedRanges === 'function' ? adapter.bufferedRanges(cid) : [];
    const last: unknown = Array.isArray(ranges) && ranges.length ? ranges[ranges.length - 1] : null;
    const bufferedEnd = Array.isArray(last) && Number.isFinite(Number(last[1])) ? Number(last[1]) : 0;
    const snapshot: PlaybackClockSnapshot = {
      time: fps > 0 ? frame / fps : 0,
      frame,
      duration: (c && c.duration) || (fps > 0 ? frames / fps : 0),
      frames,
      fps,
      playing: !!t.playing,
      bufferedEnd,
    };
    this.deps.feed.update(snapshot);
  }

  /** While playing it is sent at most every 2 s; forced on a stop, a seek, a hide or the end. */
  reportPos(force = true, atEnd = false): void {
    const { scope } = this;
    if (scope.disposed || !scope.view) return;
    const now = scope.clock.now();
    if (!force && now - this.lastPosAt < 2000) return;
    const t = scope.tab();
    const cid = this.deps.read.clockIdOf(t);
    const c = cid ? this.deps.engine.getClip(cid) : null;
    const fps = (c && c.fps) || t.fps || 0;
    const d = (c && c.duration) || (fps > 0 && t.maxFrame > 0 ? t.maxFrame / fps : 0);
    if (cid && fps > 0 && d > 0) {
      this.lastPosAt = now;
      this.deps.host.post({ type: 'pos', clipId: cid, t: atEnd ? d : t.frame / fps, d });
    }
  }

  startClock() {
    const { scope } = this;
    if (scope.disposed || !scope.view) return null;
    const cid = this.deps.read.clockIdOf(scope.tab());
    if (!cid) return null;
    const { fps, frames, duration } = this.deps.read.knownLength(cid);
    const live = this.deps.catalog.specs.get(cid)?.['live'];
    return { clipId: cid, fps, frames, ...(duration ? { duration } : {}), ...(live ? { live: true } : {}) };
  }
}
