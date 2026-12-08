import { hostOf } from './url-check';

export const RATE_TTL_MS = 10 * 60 * 1000;
export const MEASURE_MIN = 128 * 1024; // less says more about latency than about the rate

export interface RateMemoryOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

interface Rate {
  readonly bps: number;
  readonly at: number;
}

/** The link rate last measured per host, so the next HLS load picks a variant without measuring again. */
export class LinkRateMemory {
  private readonly rates = new Map<string, Rate>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor({ ttlMs = RATE_TTL_MS, now = Date.now }: RateMemoryOptions = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** Records `bytes` read in `ms`; returns the measured bits per second, 0 if the sample is too small to count. */
  note(url: string, bytes: number, ms: number): number {
    if (!(bytes >= MEASURE_MIN) || !(ms > 0)) return 0;
    const bps = (bytes * 8 * 1000) / ms;
    const old = this.rateFor(url);
    this.rates.set(hostOf(url), { bps: old ? (old + bps) / 2 : bps, at: this.now() });
    return bps;
  }

  /** The remembered bits per second for the URL's host, 0 if none or stale. */
  rateFor(url: string): number {
    const r = this.rates.get(hostOf(url));
    return r && this.now() - r.at < this.ttlMs ? r.bps : 0;
  }

  clear(): void {
    this.rates.clear();
  }
}

export const defaultRateMemory = new LinkRateMemory();

export function noteRate(url: string, bytes: number, ms: number): number {
  return defaultRateMemory.note(url, bytes, ms);
}

export function rateFor(url: string): number {
  return defaultRateMemory.rateFor(url);
}
