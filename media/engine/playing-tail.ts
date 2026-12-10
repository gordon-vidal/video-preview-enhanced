import type { StoredFrame } from './types';

/**
 * The last few pictures shown while playing that are still VideoFrames: a copy per picture at 60 fps (or in a
 * Compare grid) would stall playback, so they wait here and go to the frame store on pause. Owns every VideoFrame it
 * takes: each is handed on (shift, drain) or closed exactly once.
 */
export class PlayingTail<F extends StoredFrame = StoredFrame> {
  private readonly frames: F[] = [];
  private disposed = false;

  /** capacity: GPU surfaces the tail may hold (the decoder stalls when its surfaces are all held). */
  constructor(readonly capacity: number) {}

  get size(): number {
    return this.frames.length;
  }

  /** Takes ownership. Returns the oldest picture pushed out, which the caller now owns; null when none was. */
  push(fr: F): F | null {
    if (this.disposed || this.capacity < 1 || !Number.isFinite(fr.t)) {
      closeQuietly(fr);
      return null;
    }
    const last = this.frames[this.frames.length - 1];
    if (last && !(fr.t > last.t)) this.clear();
    this.frames.push(fr);
    return this.frames.length > this.capacity ? (this.frames.shift() ?? null) : null;
  }

  /** Hands every picture over, oldest first. */
  drain(): F[] {
    return this.frames.splice(0);
  }

  clear(): void {
    for (const fr of this.frames.splice(0)) closeQuietly(fr);
  }

  dispose(): void {
    this.disposed = true;
    this.clear();
  }
}

function closeQuietly(fr: StoredFrame): void {
  try {
    fr.vf?.close();
  } catch {
    /* already closed */
  }
}
