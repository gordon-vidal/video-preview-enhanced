/** The host judges the link by windows of this length. */
const WINDOW_MS = 2000;
/** Less picture queued than this counts as a starved moment. */
const LOW_S = 0.2;
const EMPTY = { readMs: 0, hostWaitMs: 0, frames: 0, bytes: 0, videoBytes: 0, lowMs: 0, bufferMs: 0 } as const;

interface Window {
  /** A read asked for before this began in other conditions: a seek, a pause, another speed. */
  readonly eligibleSince: number;
  start: number;
  last: number;
  readMs: number;
  hostWaitMs: number;
  frames: number;
  bytes: number;
  videoBytes: number;
  lowMs: number;
  bufferMs: number;
}

export interface LinkRead {
  readonly bytes: number;
  readonly videoBytes: number;
  /** Whole pictures: a part of one counts with its last piece. */
  readonly frames: number;
  /** How long the host itself waited for its encoder before it answered. */
  readonly hostWaitMs: number;
}

export interface LinkPace {
  readonly fps: number;
  readonly decodeFps: number | null;
  /** The player ran late a moment ago. */
  readonly late: boolean;
}

/** One window of the link, for the host's tier ladder (src/ts/decode/stream). */
export interface LinkReport {
  readonly kbps: number;
  readonly readMs: number;
  readonly hostWaitMs: number;
  readonly videoKbps: number;
  readonly mediaRate: number;
  readonly buffer: number;
  readonly starved: boolean;
  /** The page decodes slower than real time: a smaller picture helps, more bandwidth does not. */
  readonly behind: boolean;
}

/** How fast a remote stream's reads come in while it plays, and how much picture they keep queued. */
export class RemoteLinkMeter {
  private window: Window | null = null;
  private readAt = Number.NEGATIVE_INFINITY;

  reset(): void {
    this.window = null;
  }

  /** A read goes out. */
  asked(nowMs: number): void {
    this.readAt = nowMs;
  }

  received(read: LinkRead, nowMs: number): void {
    const w = this.window;
    if (!w || this.readAt < w.eligibleSince) return;
    w.videoBytes += read.videoBytes;
    w.frames += read.frames;
    w.bytes += read.bytes;
    w.readMs += nowMs - this.readAt;
    w.hostWaitMs += read.hostWaitMs;
  }

  /** Once per tick of steady playback, with the seconds of picture queued; a report when a window is full. */
  sample(nowMs: number, aheadS: number, pace: () => LinkPace): LinkReport | null {
    this.window ??= { eligibleSince: nowMs, start: nowMs, last: nowMs, ...EMPTY };
    const w = this.window;
    const dt = nowMs - w.last;
    if (aheadS < LOW_S) w.lowMs += dt;
    w.bufferMs += aheadS * dt;
    w.last = nowMs;
    const span = nowMs - w.start;
    if (span < WINDOW_MS) return null;
    const { fps, decodeFps, late } = pace();
    const mediaMs = (w.frames * 1000) / fps;
    const linkMs = w.readMs - w.hostWaitMs;
    const report = {
      kbps: linkMs > 0 ? (w.bytes * 8) / linkMs : 0,
      readMs: w.readMs,
      hostWaitMs: w.hostWaitMs,
      videoKbps: mediaMs ? (w.videoBytes * 8) / mediaMs : 0,
      mediaRate: mediaMs / span,
      buffer: w.bufferMs / span,
      starved: w.lowMs > span * 0.6,
      behind: late && decodeFps !== null && decodeFps < 0.9 * fps,
    };
    // A read spanning two windows is charged once, when it arrives.
    Object.assign(w, { start: nowMs, ...EMPTY });
    return report;
  }
}
