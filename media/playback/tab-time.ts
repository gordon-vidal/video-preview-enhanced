import { fpsOr } from './frameRate';
import type { Decoder } from './decoder-port';
import type { Options, TabIntent } from './player-model';
import * as timeline from './timeline';

/** A tab's clock in seconds and each tile's frame on it: the conversions the playback core and the group join share. */
export class TabTime {
  constructor(private readonly options: Options) {}

  clockFpsOf(t: TabIntent): number {
    return fpsOr(t.fps);
  }

  clockSecOf(t: TabIntent): timeline.TimelineSec {
    return timeline.clockFrameToSec(timeline.clockFrame(t.frame), this.clockFpsOf(t));
  }

  durationSecOf(t: TabIntent): timeline.TimelineSec {
    return timeline.timelineSec(t.maxFrame > 0 ? t.maxFrame / this.clockFpsOf(t) : 0);
  }

  loopOf(t: TabIntent): timeline.TimelineLoop | null {
    if (this.options.loopRangeOf) return this.options.loopRangeOf(t);
    return this.options.effectiveLoop(t) && t.maxFrame > 0
      ? { start: timeline.timelineSec(0), end: this.durationSecOf(t) }
      : null;
  }

  offsetSecOf(t: TabIntent, id: string, fps: number): number {
    return timeline.offsetSeconds(this.options.offsetOf(t, id), fps);
  }

  decoderTarget(t: TabIntent, id: string, frame: number): number | null {
    const target = this.options.targetOf(t, id, frame);
    return target === null && t.tiles.length < 2 ? Math.max(0, Math.round(Number(frame) || 0)) : target;
  }

  tileFpsOf(t: TabIntent, p: Decoder): number {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    if (info && info.fps > 0) return info.fps;
    const st = typeof p.syncState === 'function' ? p.syncState() : null;
    if (st && st.fps > 0) return st.fps;
    return this.clockFpsOf(t);
  }

  predictForTile(t: TabIntent, id: string, p: Decoder, deltaSec: timeline.TimelineSec) {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    const tileRange =
      info && info.fps > 0
        ? {
            timing: { fps: info.fps, frames: info.frames > 0 ? info.frames : null },
            offset: this.options.offsetOf(t, id),
          }
        : undefined;
    const pred = timeline.predictTimeline(this.clockSecOf(t), deltaSec, {
      durationSec: this.durationSecOf(t),
      loop: this.loopOf(t),
      tile: tileRange,
    });
    if (tileRange) return pred;
    const f = this.decoderTarget(t, id, timeline.secToClockFrame(pred.sec, this.clockFpsOf(t)));
    return { ...pred, tileFrame: f === null ? null : timeline.tileFrame(f) };
  }
}
