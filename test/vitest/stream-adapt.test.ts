import { describe, expect, it } from 'vitest';
import {
  LINK_SETTLE_MS,
  LINK_TIERS,
  LinkAdaptController,
  LinkSessionMemory,
  snapshotFor,
} from '../../src/ts/stream-adapt';
import type { LinkDecision, LinkSample } from '../../src/ts/stream-adapt';

const last = LINK_TIERS.length - 1;
const bad = (kbps: number, more: Partial<LinkSample> = {}): LinkSample => ({
  kbps,
  videoKbps: 8000,
  mediaRate: 0.6,
  buffer: 0.05,
  starved: true,
  behind: false,
  readMs: 1500,
  hostWaitMs: 0,
  ...more,
});
const good = (kbps: number, more: Partial<LinkSample> = {}): LinkSample => ({
  kbps,
  videoKbps: 2000,
  mediaRate: 1,
  buffer: 1,
  starved: false,
  behind: false,
  readMs: 800,
  hostWaitMs: 0,
  ...more,
});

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
      tier: 0,
      topKbps: 0,
      topPeak: 0,
      fastKbps: 0,
      slowKbps: 0,
      linkRun: 0,
      upRun: 4,
      lastUpgradeAt: -Infinity,
      lastLinkSample: 0,
      settleAt: Infinity,
      noticed: [],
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

  it('steps down once for a burst of queued samples after a stall', () => {
    const { c, feed, now } = settled();
    const panic = bad(6000, { buffer: 0.01, mediaRate: 0.2 });
    expect(feed(panic).change).toBe('tier');
    expect(c.tier).toBe(1);
    expect(c.onSample(panic, now(), 0)?.change).toBe('none');
    expect(c.onSample(panic, now() + 100, 0)?.change).toBe('none');
    expect(c.tier).toBe(1);
    expect(c.onSample(panic, now() + 2100, 0)?.change).toBe('tier');
  });

  it('does not panic on the first window after an outage', () => {
    const { c, feed, now } = settled();
    feed(good(20000));
    const panic = bad(6000, { buffer: 0.01, mediaRate: 0.2 });
    const d = c.onSample(panic, now() + 30000, 0);
    expect(d).toMatchObject({ down: true, panic: false, change: 'none' });
    expect(c.tier).toBe(0);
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
    expect(feed(bad(100, { hostWaitMs: 200 })).detail).toBe(
      '100 kb/s delivered, 0.05 s buffered, 200 of 1500 ms waiting for ffmpeg',
    );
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

describe('LinkAdaptController ladder', () => {
  it('has an intermediate 1080p tier before 720p and restarts the run after a step', () => {
    const { c, feed } = settled();
    expect(LINK_TIERS[1]).toEqual({ height: 1080, kbps: 5500 });
    expect(feed(bad(6000)).change).toBe('none');
    expect(c.state().linkRun).toBe(1);
    const d = feed(bad(6000));
    expect(d).toMatchObject({ change: 'tier', down: true, panic: false });
    expect(c.tier).toBe(1);
    expect(c.state().linkRun).toBe(0);
  });

  it('breaks a run with a good window, and with a gap between samples', () => {
    const { c, feed, now } = settled();
    feed(bad(6000));
    feed(good(6000));
    expect(c.state().linkRun).toBe(0);
    feed(bad(6000));
    expect(c.tier).toBe(0);
    c.onSample(bad(6000), now() + 4000, 0);
    expect(c.tier).toBe(0);
  });

  it('skips the tiers the link cannot carry, counting the sound, straight to the floor', () => {
    const a = settled();
    a.feed(bad(1500), 1536);
    expect(a.feed(bad(1500), 1536).change).toBe('tier');
    expect(a.c.tier).toBe(last);
    const b = settled();
    b.feed(bad(4000));
    b.feed(bad(4000));
    expect(b.c.tier).toBe(2);
    const c = settled();
    c.feed(bad(2000));
    c.feed(bad(2000));
    expect(c.c.tier).toBe(3);
  });

  it('reports a due step down at the floor as floor and stays', () => {
    const f = settled();
    f.feed(bad(100), 1536);
    f.feed(bad(100), 1536);
    expect(f.c.tier).toBe(last);
    f.feed(bad(100), 1536);
    expect(f.feed(bad(100), 1536).change).toBe('floor');
    expect(f.c.tier).toBe(last);
  });

  it('panics in one window only below 0.1 s buffered and 0.5 of the media rate, and only when link-limited', () => {
    const { c, feed } = settled();
    const d = feed(bad(4000, { buffer: 0.05, mediaRate: 0.3 }));
    expect(d).toMatchObject({ panic: true, change: 'tier' });
    expect(c.tier).toBe(2);
    expect(settled().feed(bad(4000, { buffer: 0.05, mediaRate: 0.5 }))).toMatchObject({ panic: false, change: 'none' });
    expect(settled().feed(bad(4000, { buffer: 0.1, mediaRate: 0.2 }))).toMatchObject({ panic: false, change: 'none' });
    const enc = settled();
    expect(enc.feed(bad(500, { buffer: 0.01, mediaRate: 0.1, readMs: 1500, hostWaitMs: 1200 }))).toMatchObject({
      linkLimited: false,
      panic: false,
      change: 'none',
    });
    expect(enc.c.tier).toBe(0);
  });

  it('steps up after four good windows with 30 % headroom and 0.35 s buffered, never above the top tier', () => {
    const { c, feed } = settled();
    c.tier = 3;
    for (let i = 0; i < 3; i++) expect(feed(good(5000)).change).toBe('none');
    expect(c.state().linkRun).toBe(-3);
    expect(feed(good(5000)).change).toBe('tier');
    expect(c.tier).toBe(2);
    expect(c.state().linkRun).toBe(0);
    for (let i = 0; i < 6; i++) feed(good(7000));
    expect(c.tier).toBe(2);
    const r = settled();
    r.c.tier = 3;
    for (let i = 0; i < 3; i++) r.feed(good(5000));
    r.feed(good(5000, { buffer: 0.3 }));
    expect(r.c.state().linkRun).toBe(0);
    r.feed(good(5000, { buffer: 0.35 }));
    expect(r.c.state().linkRun).toBe(-1);
    expect(r.c.tier).toBe(3);
    const top = settled();
    for (let i = 0; i < 8; i++) top.feed(good(50000));
    expect(top.c.tier).toBe(0);
  });

  it('does not let a brief burst after a slow link start an upgrade (dual average)', () => {
    const { c, feed } = settled();
    c.tier = 3;
    feed(good(2000));
    const burst = feed(good(7000));
    expect(burst).toMatchObject({ fastKbps: 4500, slowKbps: 3750 });
    expect(c.state().linkRun).toBe(0);
    for (let i = 0; i < 3; i++) expect(feed(good(10000)).change).toBe('none');
    expect(feed(good(10000)).change).toBe('tier');
    expect(c.tier).toBe(2);
  });

  it('backs off exponentially after oscillation and resets after 45 s of stability', () => {
    const { c, feed } = settled();
    c.tier = 3;
    for (let i = 0; i < 4; i++) feed(good(6000));
    expect(c.tier).toBe(2);
    expect(c.state().upRun).toBe(4);
    for (let i = 0; i < 20; i++) feed(good(6000));
    feed(bad(2000, { buffer: 0.05, mediaRate: 0.3 }));
    expect(c.tier).toBe(3);
    expect(c.state().upRun).toBe(8);
    for (let i = 0; i < 13; i++) expect(feed(good(8000)).change).toBe('none');
    expect(c.state().linkRun).toBe(0);
    for (let i = 0; i < 7; i++) expect(feed(good(8000)).change).toBe('none');
    expect(c.state().linkRun).toBe(-7);
    expect(c.tier).toBe(3);
    expect(feed(good(8000)).change).toBe('tier');
    expect(c.tier).toBe(2);
    feed(bad(2000, { buffer: 0.05, mediaRate: 0.3 }));
    expect(c.tier).toBe(3);
    expect(c.state().upRun).toBe(16);

    const s = settled();
    s.c.tier = 3;
    for (let i = 0; i < 4; i++) s.feed(good(6000));
    s.feed(bad(2000, { buffer: 0.05, mediaRate: 0.3 }));
    expect(s.c.state().upRun).toBe(8);
    for (let i = 0; i < 21; i++) s.feed(good(6000));
    expect(s.c.tier).toBe(2);
    for (let i = 0; i < 23; i++) s.feed(good(6000));
    expect(s.c.state().upRun).toBe(4);
  });

  it('holds 720p through a flaky link whose blackout windows carry no completed reads', () => {
    const { c, feed } = settled();
    feed(bad(4000, { mediaRate: 0.3 }));
    expect(c.tier).toBe(2);
    for (let seconds = 2; seconds <= 40; seconds += 2) {
      const sample = seconds % 8 ? good(9000, { buffer: 3.25 }) : good(0, { readMs: 0, mediaRate: 0, buffer: 1.75 });
      expect(feed(sample).change, `at +${seconds} s`).toBe('none');
    }
    expect(c.tier).toBe(2);
    for (let i = 0; i < 3; i++) expect(feed(good(9000, { buffer: 3.25 })).change).toBe('none');
    expect(feed(good(9000, { buffer: 3.25 })).change).toBe('tier');
  });

  it('does not read a window without completed reads as zero bandwidth', () => {
    const { feed } = settled();
    feed(good(4000));
    expect(feed(good(0, { readMs: 0, mediaRate: 0, buffer: 3 }))).toMatchObject({ fastKbps: 4000, slowKbps: 4000 });
  });

  it('does not blame the link for a slow encoder, and does when a read outlasts the window', () => {
    const { c, feed } = settled();
    for (let i = 0; i < 6; i++) expect(feed(bad(1500, { readMs: 1500, hostWaitMs: 1200 })).linkLimited).toBe(false);
    expect(c.tier).toBe(0);
    expect(c.state().fastKbps).toBe(0);
    expect(feed(bad(0, { readMs: 0 })).linkLimited).toBe(true);
  });

  it('tracks the top rate at tier 0 only', () => {
    const { c, feed } = settled();
    expect(feed(good(9000, { videoKbps: 8000 })).nextCap).toBe(8000);
    feed(good(9000, { videoKbps: 4000 }));
    expect(c.state().topKbps).toBe(0.75 * 8000 + 0.25 * 4000);
    expect(c.state().topPeak).toBe(0.9 * 8000);
    feed(bad(6000));
    feed(bad(6000));
    expect(c.tier).toBe(1);
    const before = c.state();
    expect(feed(good(500, { videoKbps: 1 })).nextCap).toBe(Math.max(5500, before.topKbps, before.topPeak));
    expect(c.state().topKbps).toBe(before.topKbps);
  });

  it('shows quality and slow notices once each, in order', () => {
    const { c } = settled();
    expect(c.firstNotice('quality')).toBe(true);
    expect(c.firstNotice('quality')).toBe(false);
    expect(c.firstNotice('slow')).toBe(true);
    expect(c.state().noticed).toEqual(['quality', 'slow']);
  });

  it('notes sample times during the settle window and counts from the window end', () => {
    const c = new LinkAdaptController();
    c.noteFirstOutput(1000);
    expect(c.state().settleAt).toBe(1000 + LINK_SETTLE_MS);
    for (let t = 1000; t < 1000 + LINK_SETTLE_MS; t += 500) expect(c.onSample(bad(100), t, 0)).toBeNull();
    expect(c.state().linkRun).toBe(0);
    c.resetForSeek(9000);
    expect(c.onSample(bad(100), 9000 + LINK_SETTLE_MS - 1, 0)).toBeNull();
    expect(c.onSample(bad(100), 9000 + LINK_SETTLE_MS, 0)).not.toBeNull();
  });
});

describe('LinkSessionMemory', () => {
  it('expires a snapshot at ten minutes, so another window starts fresh', () => {
    const memory = new LinkSessionMemory();
    const timestamp = 1000;
    const snapshot = { fastKbps: 4000, slowKbps: 4200, tier: 2, timestamp };
    memory.update(snapshot);
    expect(new LinkSessionMemory().read(timestamp)).toBeUndefined();
    expect(memory.read(timestamp + 599999)).toBe(snapshot);
    expect(memory.read(timestamp + 600000)).toBeUndefined();
    expect(new LinkAdaptController(memory.read(timestamp + 600001)).tier).toBe(0);
  });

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
  it('runs from uncapped down to 180p at 150 kb/s, so a link too slow for 360p still plays', () => {
    expect(LINK_TIERS[0]).toBeNull();
    expect(LINK_TIERS.slice(1)).toEqual([
      { height: 1080, kbps: 5500 },
      { height: 720, kbps: 3000 },
      { height: 480, kbps: 1200 },
      { height: 360, kbps: 450 },
      { height: 270, kbps: 280 },
      { height: 180, kbps: 150 },
    ]);
  });

  it('steps a 300 kb/s link without sound to 270p and a 200 kb/s one to 180p', () => {
    for (const [kbps, height] of [
      [300, 270],
      [200, 180],
    ] as const) {
      const { c, feed } = settled();
      feed(bad(kbps));
      expect(feed(bad(kbps)).change).toBe('tier');
      expect(LINK_TIERS[c.tier]?.height).toBe(height);
    }
  });
});

describe('snapshotFor', () => {
  it('starts on the top tier without a measurement and on a link that carries it', () => {
    expect(snapshotFor(null, 0, 5)).toBeUndefined();
    expect(snapshotFor(50000, 96, 5)).toBeUndefined();
  });

  it.each([
    [8000, 1080],
    [2500, 480],
    [1000, 360],
    [50, 180],
  ])('starts a %i kb/s link at %ip', (kbps, height) => {
    const from = snapshotFor(kbps, 96, 5);
    expect(LINK_TIERS[from?.tier ?? 0]?.height).toBe(height);
    expect(from?.timestamp).toBe(5);
  });

  it('leaves room for uncompressed sound', () => {
    expect(snapshotFor(8000, 1536, 0)?.tier).toBeGreaterThan(snapshotFor(8000, 0, 0)?.tier ?? 0);
  });
});
