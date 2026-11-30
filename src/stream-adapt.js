'use strict';

// checkJs: start
const LINK_TIERS = [
  null,
  { height: 1080, kbps: 5500 },
  { height: 720, kbps: 3000 },
  { height: 480, kbps: 1200 },
  { height: 360, kbps: 450 },
];
const TOP_TIER_CAP_KBPS = 5500;
// Ignore samples until this long after ffmpeg's first output, so its start-up stall is not taken for a slow link.
const LINK_SETTLE_MS = 2500;
// A window counts as link-limited only when the host waited for ffmpeg less than this share of the read time.
const ENCODER_WAIT_SHARE = 0.5;
// Dual EWMA smoothing factors (fast tracks drops quickly; slow resists brief SSH throughput bursts).
const EWMA_FAST_ALPHA = 0.5;
const EWMA_SLOW_ALPHA = 0.35;
const DOWN_RUN = 2;
const UP_RUN = 4;
const MAX_UP_RUN = 16;
const PANIC_BUFFER_S = 0.1;
const PANIC_MEDIA_RATE = 0.5;
// Need this much buffer before stepping up, or restart latency rebuffers right away.
const UP_BUFFER_S = 0.35;
const OSCILLATION_WINDOW_MS = 45000;
const UP_COOLDOWN_MS = 28000;
const LINK_MEMORY_TTL_MS = 10 * 60 * 1000;
// A gap longer than this between samples ends the run (the player was paused or hidden).
const SAMPLE_GAP_MS = 3500;

/**
 * @typedef {object} LinkSample a window from media/engine.js sampleRemoteLink
 * @property {number} kbps
 * @property {number} [videoKbps]
 * @property {number} mediaRate
 * @property {number} buffer
 * @property {boolean} starved
 * @property {boolean} behind
 * @property {number} [readMs]
 * @property {number} [hostWaitMs]
 */

/**
 * @typedef {{fastKbps: number, slowKbps: number, tier: number, timestamp: number, upAfter?: number}} LinkSnapshot
 */

class LinkSessionMemory {
  constructor() {
    /** @type {LinkSnapshot | undefined} */
    this.latest = undefined;
  }

  /** @param {number} [now] */
  read(now = Date.now()) {
    if (this.latest && now - this.latest.timestamp >= LINK_MEMORY_TTL_MS) this.latest = undefined;
    return this.latest;
  }

  /** @param {LinkSnapshot} snapshot */
  update(snapshot) { this.latest = snapshot; }
}

/**
 * @typedef {object} LinkDecision
 * @property {boolean} down
 * @property {boolean} panic
 * @property {number} nextCap
 * @property {number} fastKbps
 * @property {number} slowKbps
 * @property {boolean} linkLimited
 * @property {string} detail
 * @property {'none' | 'tier' | 'floor'} change
 */

class LinkAdaptController {
  /** @param {LinkSnapshot} [initialLink] */
  constructor(initialLink) {
    this.tier = initialLink?.tier ?? 0;
    this.topKbps = 0;
    this.topPeak = 0;
    this.fastKbps = initialLink?.fastKbps ?? 0;
    this.slowKbps = initialLink?.slowKbps ?? 0;
    this.bwSamples = initialLink ? 1 : 0;
    this.linkRun = 0; // + bad windows in a row, - good ones
    this.upRun = UP_RUN;
    this.lastUpgradeAt = -Infinity;
    this.upAfter = this.tier && initialLink
      ? (initialLink.upAfter !== undefined ? initialLink.upAfter : initialLink.timestamp + UP_COOLDOWN_MS)
      : -Infinity;
    this.lastLinkSample = 0;
    this.settleAt = Infinity;
    this.noticed = new Set();
  }

  waitForOutput() { this.settleAt = Infinity; }

  resetForRestart() {
    this.settleAt = Infinity;
    this.linkRun = 0;
  }

  resetForSeek(now) {
    this.linkRun = 0;
    this.settleAt = now + LINK_SETTLE_MS;
  }

  noteFirstOutput(now) { this.settleAt = now + LINK_SETTLE_MS; }

  firstNotice(kind) {
    if (this.noticed.has(kind)) return false;
    this.noticed.add(kind);
    return true;
  }

  state() {
    return {
      tier: this.tier, topKbps: this.topKbps, topPeak: this.topPeak,
      fastKbps: this.fastKbps, slowKbps: this.slowKbps,
      linkRun: this.linkRun, upRun: this.upRun, lastUpgradeAt: this.lastUpgradeAt,
      lastLinkSample: this.lastLinkSample, settleAt: this.settleAt, noticed: [...this.noticed],
    };
  }

  // now is ms; pcm is the kb/s the sound adds (0 without sound).
  /**
   * @param {LinkSample} m
   * @param {number} now
   * @param {number} pcm
   * @returns {LinkDecision | null}
   */
  onSample(m, now, pcm) {
    if (now - this.lastLinkSample > SAMPLE_GAP_MS) this.linkRun = 0;
    this.lastLinkSample = now;
    if (now < this.settleAt) return null;
    const videoKbps = m.videoKbps ?? 0;
    if (!this.tier && videoKbps > 0) {
      this.topKbps = this.topKbps ? 0.75 * this.topKbps + 0.25 * videoKbps : videoKbps;
      this.topPeak = Math.max(videoKbps, 0.9 * this.topPeak);
    }
    const readMs = m.readMs ?? 0;
    const linkLimited = !(readMs > 0) || (m.hostWaitMs || 0) < ENCODER_WAIT_SHARE * readMs;
    // Count zero delivery only in link starvation (a full buffer delivers nothing too); skip encoder-limited stalls.
    if ((linkLimited && (m.kbps > 0 || m.starved)) || (m.kbps > 0 && !m.starved && !m.behind)) {
      if (this.bwSamples === 0) {
        this.fastKbps = m.kbps;
        this.slowKbps = m.kbps;
      } else {
        this.fastKbps = EWMA_FAST_ALPHA * m.kbps + (1 - EWMA_FAST_ALPHA) * this.fastKbps;
        this.slowKbps = EWMA_SLOW_ALPHA * m.kbps + (1 - EWMA_SLOW_ALPHA) * this.slowKbps;
      }
      this.bwSamples++;
    }
    const nextCap = LINK_TIERS[this.tier - 1]?.kbps ?? Math.max(TOP_TIER_CAP_KBPS, this.topKbps, this.topPeak);
    const down = linkLimited && m.starved && (m.mediaRate < 0.95 || m.behind);
    const panic = down && m.buffer < PANIC_BUFFER_S && m.mediaRate < PANIC_MEDIA_RATE;
    const upKbps = Math.min(this.fastKbps, this.slowKbps);
    const up = this.tier > 0 && now >= this.upAfter && m.kbps > 0
      && m.buffer >= UP_BUFFER_S && !m.starved && !m.behind
      && upKbps > 1.3 * (nextCap + pcm);
    if (!down && this.lastUpgradeAt !== -Infinity && now - this.lastUpgradeAt > OSCILLATION_WINDOW_MS) {
      this.upRun = UP_RUN;
      this.lastUpgradeAt = -Infinity;
    }
    const step = down ? 1 : up ? -1 : 0;
    const healthyIdle = !down && this.tier > 0 && m.kbps === 0 && !m.starved && !m.behind
      && m.mediaRate >= 0.95 && m.buffer >= UP_BUFFER_S;
    const detail = `${Math.round(m.kbps)} kb/s delivered, ${m.buffer.toFixed(2)} s buffered${m.hostWaitMs ? `, ${Math.round(m.hostWaitMs)} of ${Math.round(readMs)} ms waiting for ffmpeg` : ''}`;
    /** @type {LinkDecision} */
    const decision = {
      down, panic, nextCap, fastKbps: this.fastKbps, slowKbps: this.slowKbps,
      linkLimited, detail, change: 'none',
    };
    const run = this.linkRun;
    if (!healthyIdle) this.linkRun = step && (Math.sign(run) === step ? run + step : step);
    const downNeed = panic ? 1 : DOWN_RUN;
    if (this.linkRun < downNeed && this.linkRun > -this.upRun) return decision;
    this.linkRun = 0;
    const last = LINK_TIERS.length - 1;
    if (down) {
      this.upAfter = now + UP_COOLDOWN_MS;
      if (now - this.lastUpgradeAt <= OSCILLATION_WINDOW_MS) {
        this.upRun = Math.min(MAX_UP_RUN, this.upRun * 2);
        this.lastUpgradeAt = -Infinity;
      }
      if (this.tier === last) { decision.change = 'floor'; return decision; }
      let tier = this.tier + 1;
      while (tier < last && (LINK_TIERS[tier]?.kbps ?? 0) + pcm > this.fastKbps) tier++;
      this.tier = tier;
      decision.change = 'tier';
      return decision;
    }
    this.tier = Math.max(0, this.tier - 1);
    this.lastUpgradeAt = now;
    decision.change = 'tier';
    return decision;
  }
}
// checkJs: end

module.exports = { LinkAdaptController, LinkSessionMemory, LINK_TIERS, LINK_SETTLE_MS, ENCODER_WAIT_SHARE };
