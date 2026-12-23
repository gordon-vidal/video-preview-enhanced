/** A message on its way to the page. */
export interface InFlight {
  readonly bytes: number;
  readonly at: number;
  /** Nothing else was on the way when it left. */
  readonly alone: boolean;
}

interface Span {
  readonly bytes: number;
  readonly ms: number;
  readonly at: number;
}

/** One span is long enough that jitter on the arrivals is a small part of it. */
const SPAN_MS = 50;
const SPAN_BYTES = 32 * 1024;
const LONG_SPAN_MS = 500;
/** The estimate covers this much busy time, and nothing older than MAX_AGE_MS. */
const HORIZON_MS = 3000;
const MAX_AGE_MS = 20000;
/** Small enough that its trip is the round trip: it says nothing about how much the link carries. */
const PING_BYTES = 2048;
const FASTEST_KBPS = 1_000_000;
/** A lone message this long on its way was held by the link, not by a busy host that heard of it late. */
const LONE_SLOW_MS = 150;
/** Shorter trips are mostly rounding. */
const LONE_MIN_MS = 10;
/** With no two messages behind each other for this long, lone ones are the only news of the link. */
const QUEUED_FRESH_MS = 3000;

/**
 * What the link carries, from when each message left and when its delivery was confirmed. Only time with something on
 * the way counts, so a pause or a full buffer never reads as a slow link.
 */
export class PipeMeter {
  private readonly flying = new Set<InFlight>();
  private bytesFlying = 0;
  private lastArrival = Number.NEGATIVE_INFINITY;
  private lastQueued = Number.NEGATIVE_INFINITY;
  private roundTrip = Number.POSITIVE_INFINITY;
  private spans: Span[] = [];
  private bytes = 0;
  private ms = 0;

  get inFlight(): number {
    return this.bytesFlying;
  }

  get rttMs(): number {
    return Number.isFinite(this.roundTrip) ? this.roundTrip : 0;
  }

  /** kb/s; null until enough arrived to tell. */
  kbps(now: number): number | null {
    const recent = this.spans.filter((s) => now - s.at <= MAX_AGE_MS);
    // An old measurement still beats none.
    const used = recent.length ? recent : this.spans.slice(-1);
    let { bytes, ms } = this;
    if (used.length || bytes < SPAN_BYTES / 2) {
      bytes = used.reduce((n, s) => n + s.bytes, 0);
      ms = used.reduce((n, s) => n + s.ms, 0);
    }
    return bytes > 0 ? Math.min(FASTEST_KBPS, (bytes * 8) / Math.max(ms, 0.01)) : null;
  }

  sent(bytes: number, now: number): InFlight {
    const message = { bytes, at: now, alone: this.flying.size === 0 };
    this.flying.add(message);
    this.bytesFlying += bytes;
    return message;
  }

  arrived(message: InFlight, now: number): void {
    if (!this.lost(message)) return;
    const { alone, at, bytes } = message;
    const before = this.lastArrival;
    this.lastArrival = now;
    if (bytes <= PING_BYTES) {
      this.roundTrip = Math.min(this.roundTrip, now - at);
      return;
    }
    // A message that waited behind another tells the rate. Into an idle line, how late a busy host hears of the
    // delivery counts as if the link were slow (BBR leaves such application-limited samples out too).
    const queued = !alone && at + this.rttMs <= before;
    const ms = queued ? now - before : now - at - this.rttMs;
    if (queued) this.lastQueued = now;
    else if (!this.loneTells(bytes, ms, now)) return;
    this.bytes += bytes;
    this.ms += ms;
    if (this.ms >= LONG_SPAN_MS || (this.ms >= SPAN_MS && this.bytes >= SPAN_BYTES)) this.close(now);
  }

  /** It will not be confirmed any more; false: it was already. */
  lost(message: InFlight): boolean {
    if (!this.flying.delete(message)) return false;
    this.bytesFlying -= message.bytes;
    return true;
  }

  /** Messages sent before `before` with no confirmation yet. */
  overdue(before: number): InFlight[] {
    return [...this.flying].filter((m) => m.at < before);
  }

  /** The link carries at least what a lone message shows; less than known only if nothing better tells. */
  private loneTells(bytes: number, ms: number, now: number): boolean {
    const known = this.kbps(now);
    if (known === null || ms < LONE_MIN_MS) return false;
    if ((bytes * 8) / ms >= known) return true;
    return ms >= LONE_SLOW_MS && now - this.lastQueued >= QUEUED_FRESH_MS;
  }

  private close(now: number): void {
    this.spans.push({ bytes: this.bytes, ms: this.ms, at: now });
    this.bytes = 0;
    this.ms = 0;
    let covered = 0;
    let keep = this.spans.length;
    while (keep > 0 && covered < HORIZON_MS) covered += this.spans[--keep]?.ms ?? 0;
    this.spans = this.spans.slice(keep);
  }
}
