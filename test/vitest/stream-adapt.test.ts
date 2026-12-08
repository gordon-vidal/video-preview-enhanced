import { describe, expect, it } from 'vitest';
import { LINK_SETTLE_MS, LINK_TIERS, LinkAdaptController, LinkSessionMemory } from '../../src/ts/stream-adapt';
import type { LinkDecision, LinkSample } from '../../src/ts/stream-adapt';

const last = LINK_TIERS.length - 1;
const bad = (kbps: number, more: Partial<LinkSample> = {}): LinkSample =>
  ({ kbps, videoKbps: 8000, mediaRate: 0.6, buffer: 0.05, starved: true, behind: false, readMs: 1500, hostWaitMs: 0, ...more });
const good = (kbps: number, more: Partial<LinkSample> = {}): LinkSample =>
  ({ kbps, videoKbps: 2000, mediaRate: 1, buffer: 1, starved: false, behind: false, readMs: 800, hostWaitMs: 0, ...more });

/** A controller past its settle window; each sample advances the clock 2 s. */
function settled(start?: ConstructorParameters<typeof LinkAdaptController>[0]) {
  const c = new LinkAdaptController(start);
  c.noteFirstOutput(0);
  let t = LINK_SETTLE_MS;
  const feed = (m: LinkSample, pcm = 0): LinkDecision => {
    const d = c.onSample(m, (t += 2000), pcm);
    if (!d) throw new Error('a settled controller always decides');
    return d;
  };
  return { c, feed, now: () => t };
}

describe('LinkAdaptController', () => {
  it('starts at the top tier and waits for ffmpeg output', () => {
    const c = new LinkAdaptController();
    expect(c.state()).toEqual({
      tier: 0, topKbps: 0, topPeak: 0, fastKbps: 0, slowKbps: 0, linkRun: 0, upRun: 4,
      lastUpgradeAt: -Infinity, lastLinkSample: 0, settleAt: Infinity, noticed: [],
    });
    expect(c.onSample(bad(100), 1e9, 0)).toBeNull();
    expect(c.state().lastLinkSample).toBe(1e9);
  });

  it('ignores samples inside the settle window after first output and after a seek', () => {
    const c = new LinkAdaptController();
    c.noteFirstOutput(1000);
    expect(c.onSample(bad(100), 1000 + LINK_SETTLE_MS - 1, 0)).toBeNull();
    expect(c.onSample(bad(100), 1000 + LINK_SETTLE_MS, 0)).not.toBeNull();
    expect(c.linkRun).toBe(1);
    c.resetForSeek(9000);
    expect(c.linkRun).toBe(0);
    expect(c.settleAt).toBe(9000 + LINK_SETTLE_MS);
    c.resetForRestart();
    expect(c.settleAt).toBe(Infinity);
    c.noteFirstOutput(5);
    c.waitForOutput();
    expect(c.settleAt).toBe(Infinity);
  });

  it('steps down after two bad windows', () => {
    const { c, feed } = settled();
    expect(feed(bad(6000)).change).toBe('none');
    const d = feed(bad(6000));
    expect(d).toMatchObject({ change: 'tier', down: true, panic: false, linkLimited: true });
    expect(c.tier).toBe(1);
  });

  it('steps down at once in a panic and skips tiers the link cannot carry', () => {
    const { c, feed } = settled();
    const d = feed(bad(1000, { buffer: 0.01, mediaRate: 0.2 }));
    expect(d).toMatchObject({ panic: true, change: 'tier' });
    expect(LINK_TIERS[c.tier]?.kbps).toBe(450);
  });

  it('reports the floor at the last tier', () => {
    const { c, feed } = settled();
    c.tier = last;
    feed(bad(100));
    expect(feed(bad(100)).change).toBe('floor');
    expect(c.tier).toBe(last);
  });

  it('counts the sound on top of a tier', () => {
    const { c, feed } = settled();
    feed(bad(3200), 0);
    feed(bad(3200), 0);
    expect(c.tier).toBe(2);
    const s = settled();
    s.feed(bad(3200), 500);
    s.feed(bad(3200), 500);
    expect(s.c.tier).toBe(3);
  });

  it('ignores encoder-limited stalls', () => {
    const { c, feed } = settled();
    const d = feed(bad(0, { hostWaitMs: 1000 }));
    expect(d.linkLimited).toBe(false);
    feed(bad(0, { hostWaitMs: 1000 }));
    expect(c.tier).toBe(0);
    expect(c.bwSamples).toBe(0);
  });

  it('steps up only after the cooldown, with headroom and four good windows', () => {
    const { c, feed, now } = settled({ tier: 2, fastKbps: 20000, slowKbps: 20000, timestamp: 0 });
    expect(c.upAfter).toBe(28000);
    while (now() < 28000 - 2000) expect(feed(good(20000)).change).toBe('none');
    for (let i = 0; i < 3; i++) expect(feed(good(20000)).change).toBe('none');
    expect(feed(good(20000)).change).toBe('tier');
    expect(c.tier).toBe(1);
    expect(c.lastUpgradeAt).toBe(now());
  });

  it('needs headroom over the next tier plus the sound to step up', () => {
    const { c, feed } = settled({ tier: 2, fastKbps: 6000, slowKbps: 6000, timestamp: -1e6, upAfter: 0 });
    for (let i = 0; i < 8; i++) feed(good(6000));
    expect(c.tier).toBe(2);
  });

  it('doubles the up run when a step down follows a recent upgrade', () => {
    const { c, feed } = settled({ tier: 1, fastKbps: 20000, slowKbps: 20000, timestamp: -1e6, upAfter: 0 });
    for (let i = 0; i < 4; i++) feed(good(20000));
    expect(c.tier).toBe(0);
    feed(bad(4000));
    feed(bad(4000));
    expect(c.tier).toBeGreaterThan(0);
    expect(c.upRun).toBe(8);
    expect(c.lastUpgradeAt).toBe(-Infinity);
  });

  it('a long gap between samples ends the run', () => {
    const c = new LinkAdaptController();
    c.noteFirstOutput(0);
    c.onSample(bad(100), 10000, 0);
    expect(c.linkRun).toBe(1);
    c.onSample(bad(100), 20000, 0);
    expect(c.linkRun).toBe(1);
  });

  it('keeps the run through healthy idle windows', () => {
    const { c, feed } = settled({ tier: 2, fastKbps: 20000, slowKbps: 20000, timestamp: -1e6, upAfter: 0 });
    feed(good(20000));
    expect(c.linkRun).toBe(-1);
    feed(good(0));
    expect(c.linkRun).toBe(-1);
  });

  it('tracks the top tier bitrate and its peak', () => {
    const { c, feed } = settled();
    feed(good(9000, { videoKbps: 4000 }));
    feed(good(9000, { videoKbps: 8000 }));
    expect(c.topKbps).toBe(5000);
    expect(c.topPeak).toBe(8000);
    expect(feed(good(9000, { videoKbps: 0 })).nextCap).toBe(8000);
  });

  it('smooths bandwidth with a fast and a slow average', () => {
    const { c, feed } = settled();
    feed(good(1000));
    const d = feed(good(3000));
    expect(c.fastKbps).toBe(2000);
    expect(c.slowKbps).toBe(1700);
    expect(d).toMatchObject({ fastKbps: 2000, slowKbps: 1700 });
  });

  it('describes the window', () => {
    const { feed } = settled();
    expect(feed(good(1234.4)).detail).toBe('1234 kb/s delivered, 1.00 s buffered');
    expect(feed(bad(100, { hostWaitMs: 200 })).detail).toBe('100 kb/s delivered, 0.05 s buffered, 200 of 1500 ms waiting for ffmpeg');
  });

  it('shows each notice once', () => {
    const c = new LinkAdaptController();
    expect(c.firstNotice('slow')).toBe(true);
    expect(c.firstNotice('slow')).toBe(false);
    expect(c.state().noticed).toEqual(['slow']);
  });

  it('takes upAfter from a snapshot only below the top tier', () => {
    expect(new LinkAdaptController({ tier: 0, fastKbps: 1, slowKbps: 1, timestamp: 5 }).upAfter).toBe(-Infinity);
    expect(new LinkAdaptController({ tier: 1, fastKbps: 1, slowKbps: 1, timestamp: 5, upAfter: 9 }).upAfter).toBe(9);
    const c = new LinkAdaptController({ tier: 3, fastKbps: 700, slowKbps: 600, timestamp: 5 });
    expect(c.state()).toMatchObject({ tier: 3, fastKbps: 700, slowKbps: 600 });
    expect(c.bwSamples).toBe(1);
  });
});

describe('LinkSessionMemory', () => {
  it('remembers the latest snapshot for ten minutes', () => {
    const memory = new LinkSessionMemory();
    expect(memory.read(0)).toBeUndefined();
    const snapshot = { fastKbps: 1, slowKbps: 1, tier: 2, timestamp: 1000 };
    memory.update(snapshot);
    expect(memory.read(1000 + 10 * 60 * 1000 - 1)).toBe(snapshot);
    expect(memory.read(1000 + 10 * 60 * 1000)).toBeUndefined();
    expect(memory.latest).toBeUndefined();
  });
});

describe('LINK_TIERS', () => {
  it('runs from uncapped down to 360p', () => {
    expect(LINK_TIERS[0]).toBeNull();
    expect(LINK_TIERS.slice(1).map((t) => t?.height)).toEqual([1080, 720, 480, 360]);
  });
});
