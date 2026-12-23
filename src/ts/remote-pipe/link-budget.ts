import type { HostClock } from '../platform/clock';
import { GroupPlayhead } from './group-playhead';

/** What the page tells of one playing tile (media/engine/remote-link.ts). */
export interface TilePlay {
  readonly starved: boolean;
  /** The page decodes too slowly: a smaller picture may help, more bandwidth does not. */
  readonly behind: boolean;
  readonly readMs?: number;
  readonly hostWaitMs?: number;
}

/** The tiles of one remote Compare, as each of their streams sees them. */
export interface CompareGroup {
  readonly playhead: GroupPlayhead;
  /** How a playing tile fares on the link. */
  report(m: TilePlay): void;
}

export interface LinkRate {
  kbps(): number | null;
}

/** All Live transcode tiles of remote Compares together, however fast the link is. */
export const COMPARE_CEILING_KBPS = 12000;
/** The rest is for retransmits, control messages and a buffer that has to grow. */
const USABLE = 0.8;
const ENCODER_WAIT_SHARE = 0.5;
const SYMPTOM_MS = 2500;
/** Before the first pictures a restart costs up to 2 s: only a plan the link carries less than this part of is worth it. */
const WRONG_GUESS = 0.75;
const DOWN_EVERY_MS = 4000;
/** Every step restarts all the encoders, so up needs a clear gain and a calm while. */
const UP_GAIN = 1.5;
const CALM_MS = 10000;

/**
 * How much the tiles of one Compare may send together. It is set from the measured link before the group plays; while
 * it plays it goes down only when the link is short and a tile runs dry because of it (ADR 0012), and up rarely.
 */
export class LinkBudget implements CompareGroup {
  readonly playhead = new GroupPlayhead();
  private total: number | null = null;
  private plannedAt = Number.NEGATIVE_INFINITY;
  private changedAt = Number.NEGATIVE_INFINITY;
  private starvedAt = Number.NEGATIVE_INFINITY;
  private played = false;
  private corrected = false;

  constructor(
    private readonly link: LinkRate,
    private readonly clock: Pick<HostClock, 'now'>,
    private readonly onChange: (kbps: number, why: string) => void,
  ) {}

  /** What the encoders are set to from now on. */
  kbps(): number {
    if (this.total === null) {
      this.total = this.measured() ?? COMPARE_CEILING_KBPS;
      this.plannedAt = this.clock.now();
    }
    return this.total;
  }

  report(m: TilePlay): void {
    const now = this.clock.now();
    this.played = true;
    const readMs = m.readMs ?? 0;
    const byLink = !(readMs > 0) || (m.hostWaitMs ?? 0) < ENCODER_WAIT_SHARE * readMs;
    if (m.starved && byLink && !m.behind) this.starvedAt = now;
    this.review();
  }

  /** After a delivery or a report: the budget moves when the measurements call for it. */
  review(): void {
    const measured = this.measured();
    const planned = this.total;
    if (measured === null || planned === null) return;
    const now = this.clock.now();
    const since = now - this.changedAt;
    if (this.isShort(planned, now)) {
      if (since < DOWN_EVERY_MS) return;
      this.corrected = true;
      this.set(measured, 'down');
    } else if (measured > UP_GAIN * planned && Math.min(since, now - this.plannedAt, now - this.starvedAt) >= CALM_MS) {
      this.set(measured, 'up');
    }
  }

  /** The page starts over: what it played before says nothing any more. */
  reset(): void {
    this.played = false;
    this.corrected = false;
    this.total = null;
    this.starvedAt = Number.NEGATIVE_INFINITY;
  }

  /** The link carries less than planned, the reserve included; while it plays, a tile must also run dry of it. */
  private isShort(planned: number, now: number): boolean {
    const kbps = this.link.kbps() ?? Infinity;
    if (!this.played) return !this.corrected && kbps < WRONG_GUESS * planned;
    return kbps < planned && now - this.starvedAt <= SYMPTOM_MS;
  }

  private measured(): number | null {
    const kbps = this.link.kbps();
    return kbps === null ? null : Math.min(COMPARE_CEILING_KBPS, Math.round(kbps * USABLE));
  }

  private set(kbps: number, why: string): void {
    this.total = kbps;
    this.changedAt = this.clock.now();
    this.onChange(kbps, why);
  }
}
