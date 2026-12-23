import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLinkSimulator, type LinkSimulator } from '../../src/ts/link-sim';
import { systemClock } from '../../src/ts/platform/clock';
import { GroupPlayhead } from '../../src/ts/remote-pipe/group-playhead';
import { shareOut } from '../../src/ts/remote-pipe/compare-budget';
import { COMPARE_CEILING_KBPS, LinkBudget } from '../../src/ts/remote-pipe/link-budget';
import { type PipeNeed, type PipeRank, RemotePipe } from '../../src/ts/remote-pipe/remote-pipe';

const KB = 1024;
const tile = { w: 576, h: 324, fps: 24 };
const eight = Array.from({ length: 8 }, () => tile);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

/** A pipe over the link simulator, confirmed as VS Code confirms a posted message: once it crossed, and back. */
class Rig {
  readonly pipe = new RemotePipe(systemClock);
  readonly playhead = new GroupPlayhead();
  readonly sim: LinkSimulator;
  readonly order: string[] = [];

  constructor(link: string) {
    this.sim = createLinkSimulator(link, {
      clock: { now: Date.now, setTimeout, clearTimeout: (h) => clearTimeout(h as never) },
    });
  }

  post(bytes: number): void {
    this.pipe.posted(
      bytes,
      new Promise((delivered) => {
        this.sim.sendDown(new Uint8Array(bytes), () => this.sim.sendUp('', () => delivered(true)));
      }),
    );
  }

  /** A sender with `aheadS` left to play that posts `bytes` when it gets its turn. */
  ask(name: string, rank: PipeRank, aheadS: number, bytes = 32 * KB): { rank: PipeRank } {
    const sender = { name, rank };
    const { playhead } = this;
    const asked = playhead.seconds;
    const need = (): PipeNeed => ({ rank: sender.rank, aheadS: aheadS - (playhead.seconds - asked) });
    const turn = (): void => {
      if (!this.pipe.admit(sender, need, turn)) return;
      this.order.push(name);
      this.post(bytes);
    };
    turn();
    return sender;
  }

  dispose(): void {
    this.pipe.dispose();
    this.sim.dispose();
  }
}

describe('what the pipe measures', () => {
  it.each([
    ['mbps=25,rtt=15', 25000],
    ['mbps=2.5,rtt=80', 2500],
    ['mbps=1,rtt=150', 1000],
  ])('reads %s from one probe behind a small message', async (link, kbps) => {
    const rig = new Rig(link);
    expect(rig.pipe.kbps()).toBeNull();
    rig.post(200);
    rig.post(32 * KB);
    await vi.advanceTimersByTimeAsync(2000);
    expect(rig.pipe.kbps()).toBeGreaterThan(kbps * 0.85);
    expect(rig.pipe.kbps()).toBeLessThan(kbps * 1.15);
    rig.dispose();
  });

  it('does not take a pause in what is sent for a slow link', async () => {
    const rig = new Rig('mbps=8,rtt=40');
    rig.post(200);
    for (let i = 0; i < 10; i++) {
      rig.post(32 * KB);
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(rig.pipe.kbps()).toBeGreaterThan(6500);
    rig.dispose();
  });

  it('follows a link that gets slower', async () => {
    const pipe = new RemotePipe(systemClock);
    const feed = async (ms: number, n: number): Promise<void> => {
      for (let i = 0; i < n; i++) {
        pipe.posted(32 * KB, new Promise((r) => systemClock.set(() => r(true), ms)));
        pipe.posted(32 * KB, new Promise((r) => systemClock.set(() => r(true), 2 * ms)));
        await vi.advanceTimersByTimeAsync(2 * ms);
      }
    };
    await feed(10, 40);
    const fast = pipe.kbps() ?? 0;
    await feed(200, 15);
    expect(fast).toBeGreaterThan(20000);
    expect(pipe.kbps()).toBeLessThan(1700);
    pipe.dispose();
  });

  /** One reply at a time, as a stream that has the link to itself sends them: never one behind another. */
  async function lone(rig: Rig, seconds: number, each: () => void = () => {}): Promise<void> {
    const until = Date.now() + seconds * 1000;
    let on = true;
    const next = (): void => {
      if (!on || Date.now() >= until) return;
      const crossed = new Promise((delivered) => {
        rig.sim.sendDown(new Uint8Array(128 * KB), () => rig.sim.sendUp('', () => delivered(true)));
      });
      rig.pipe.posted(128 * KB, crossed);
      void crossed.then(() => {
        each();
        next();
      });
    };
    next();
    await vi.advanceTimersByTimeAsync(seconds * 1000);
    on = false;
  }

  it('sees the link slow down, and recover, with one stream alone on it', async () => {
    const rig = new Rig('mbps=8,rtt=40,dip=1/10000/40000');
    rig.post(200);
    await lone(rig, 9);
    expect(rig.pipe.kbps()).toBeGreaterThan(6500);
    await lone(rig, 20);
    expect(rig.pipe.kbps()).toBeLessThan(1300);
    await lone(rig, 40);
    expect(rig.pipe.kbps()).toBeGreaterThan(5000);
    rig.dispose();
  });

  it('does not take a busy host that hears late of a lone delivery for a slow link', async () => {
    const pipe = new RemotePipe(systemClock);
    const send = async (bytes: number, ms: number): Promise<void> => {
      pipe.posted(bytes, new Promise((r) => systemClock.set(() => r(true), ms)));
      await vi.advanceTimersByTimeAsync(ms);
    };
    await send(200, 15);
    pipe.posted(200, new Promise((r) => systemClock.set(() => r(true), 15)));
    await send(64 * KB, 36);
    const known = pipe.kbps() ?? 0;
    for (let i = 0; i < 20; i++) await send(16 * KB, 100);
    expect(known).toBeGreaterThan(20000);
    expect(pipe.kbps()).toBeGreaterThan(0.9 * known);
    pipe.dispose();
  });

  it('gets the budget down when the only tile that still sends runs dry', async () => {
    const rig = new Rig('mbps=8,rtt=40,dip=1/10000/60000');
    const changes: number[] = [];
    const budget = new LinkBudget(rig.pipe, systemClock, (n) => changes.push(n));
    rig.post(200);
    rig.post(64 * KB);
    await vi.advanceTimersByTimeAsync(500);
    const planned = budget.kbps();
    const dry = (): void =>
      budget.report({ starved: Date.now() - from > 12000, behind: false, readMs: 900, hostWaitMs: 0 });
    const from = Date.now();
    await lone(rig, 30, dry);
    expect(planned).toBeGreaterThan(5500);
    expect(changes.at(-1)).toBeLessThan(1100);
    rig.dispose();
  });

  it('gives each visible panel an equal part', async () => {
    const rig = new Rig('mbps=8,rtt=0');
    rig.post(200);
    rig.post(64 * KB);
    await vi.advanceTimersByTimeAsync(500);
    const [a, b] = [{}, {}];
    rig.pipe.show(a, true);
    const alone = rig.pipe.panelKbps() ?? 0;
    rig.pipe.show(b, true);
    expect(rig.pipe.panelKbps()).toBeCloseTo(alone / 2);
    rig.pipe.show(b, false);
    expect(rig.pipe.panelKbps()).toBeCloseTo(alone);
    rig.dispose();
  });
});

describe('whose turn it is', () => {
  it('lets everything through while little is on the way', () => {
    const rig = new Rig('mbps=8,rtt=40');
    rig.ask('a', 'play', 0);
    rig.ask('b', 'extra', 0);
    expect(rig.order).toEqual(['a', 'b']);
    rig.dispose();
  });

  it('sends first pictures, then the emptiest tile, then what nothing waits for', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(512 * KB);
    rig.ask('still', 'extra', 0);
    rig.ask('full', 'play', 3);
    rig.ask('dry', 'play', 0.1);
    rig.ask('seek', 'first', 0);
    expect(rig.order).toEqual([]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.order).toEqual(['seek', 'dry', 'full', 'still']);
    rig.dispose();
  });

  it('gives a stream that has the link to itself full replies, and small ones once another asks too', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(200);
    rig.post(64 * KB);
    rig.post(64 * KB);
    await vi.advanceTimersByTimeAsync(1000);
    const [a, b] = [{}, {}];
    const need = () => ({ rank: 'play', aheadS: 0 }) as const;
    rig.pipe.admit(a, need, () => {});
    expect(rig.pipe.batchBytes(a)).toBe(128 * KB);
    rig.pipe.admit(b, need, () => {});
    expect(rig.pipe.batchBytes(a)).toBeLessThan(32 * KB);
    rig.pipe.leave(b);
    expect(rig.pipe.batchBytes(a)).toBe(128 * KB);
    rig.pipe.admit(b, need, () => {});
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.pipe.batchBytes(a)).toBe(128 * KB);
    rig.dispose();
  });

  it('does not pass over a tile that asked early with much left, once it has run low', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(512 * KB);
    const other = {};
    rig.playhead.report(other, 1, 10);
    rig.ask('patient', 'play', 1);
    await vi.advanceTimersByTimeAsync(900);
    rig.playhead.report(other, 1, 10.9);
    rig.ask('refilled', 'play', 0.5);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.order).toEqual(['patient', 'refilled']);
    rig.dispose();
  });

  it('takes a tile that starts to play while it waits for one that plays', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(512 * KB);
    const tile = rig.ask('starts', 'later', 1.6);
    rig.ask('plays', 'play', 3);
    tile.rank = 'play';
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.order).toEqual(['starts', 'plays']);
    rig.dispose();
  });

  it('serves the empty tile a group stands still for, not the one that asked long ago with much left', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(512 * KB);
    rig.ask('full', 'play', 1);
    await vi.advanceTimersByTimeAsync(1500);
    rig.ask('empty', 'play', 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.order).toEqual(['empty', 'full']);
    rig.dispose();
  });

  it('keeps little on a slow link, so what comes next is not held up', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(200);
    rig.post(32 * KB);
    await vi.advanceTimersByTimeAsync(1000);
    for (let i = 0; i < 20; i++) rig.ask(`t${i}`, 'play', i, 25 * KB);
    // 2.5 Mb/s for the round trip and 200 ms: 88 KB, and the message that crosses the line.
    expect(rig.order.length).toBeLessThanOrEqual(5);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.order).toHaveLength(20);
    rig.dispose();
  });

  it('never calls a sender that left', async () => {
    const rig = new Rig('mbps=2.5,rtt=80');
    rig.post(512 * KB);
    rig.pipe.leave(rig.ask('gone', 'first', 0));
    rig.ask('here', 'play', 0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(rig.order).toEqual(['here']);
    rig.dispose();
  });

  it('goes on when messages to a closed page are never confirmed', async () => {
    const pipe = new RemotePipe(systemClock);
    pipe.posted(512 * KB, new Promise(() => {}));
    const turn = vi.fn();
    expect(pipe.admit({}, () => ({ rank: 'play', aheadS: 0 }), turn)).toBe(false);
    await vi.advanceTimersByTimeAsync(13000);
    expect(turn).toHaveBeenCalledTimes(1);
    pipe.dispose();
  });

  it('dispose with senders waiting leaves no timer and calls nobody', async () => {
    const rig = new Rig('mbps=1,rtt=0');
    rig.post(512 * KB);
    rig.ask('a', 'play', 0);
    rig.dispose();
    await vi.advanceTimersByTimeAsync(10000);
    expect(rig.order).toEqual([]);
  });
});

describe('how far a group has played', () => {
  it('follows whichever tile reports, through seeks and loops, and never goes back', () => {
    const p = new GroupPlayhead();
    const [a, b] = [{}, {}];
    p.report(a, 1, 0);
    p.report(b, 1, 0.1);
    p.report(a, 1, 2);
    expect(p.seconds).toBe(2);
    p.report(b, 1, 1.6);
    expect(p.seconds).toBe(2);
    p.report(a, 2, 50); // a seek
    p.report(a, 2, 51);
    expect(p.seconds).toBe(3);
    p.report(a, 2, 0); // a loop
    p.report(a, 2, 1);
    expect(p.seconds).toBe(4);
  });
});

describe('what each tile of a Compare may send', () => {
  const total = (budget: number, sound = 128): number =>
    shareOut(eight, budget, sound).reduce((n, t) => n + t.kbps + (tile.fps * 100 * 8) / 1000, sound);

  it.each([12000, 6400, 2000, 800])('fits all tiles, their messages and the sound in %i kb/s', (budget) => {
    expect(total(budget)).toBeLessThanOrEqual(budget);
  });

  it('keeps the tile size while the bits are enough, then takes smaller pictures', () => {
    const heights = [12000, 6400, 2000, 800].map((b) => shareOut(eight, b, 128)[0]?.h);
    expect(heights).toEqual([324, 324, 216, 144]);
  });

  it('gives a larger tile more, tiles of one size the same', () => {
    const [large, a, b] = shareOut([{ w: 1280, h: 720, fps: 24 }, tile, tile], 4000, 0);
    expect(large?.kbps).toBeGreaterThan(2 * (a?.kbps ?? 0));
    expect(a).toEqual(b);
  });

  it('never makes a small video larger', () => {
    expect(shareOut([{ w: 128, h: 96, fps: 24 }], 60, 0)[0]?.h).toBe(96);
  });
});

describe('when the budget moves', () => {
  const setup = (kbps: number | null) => {
    const link = { rate: kbps };
    const changes: number[] = [];
    const budget = new LinkBudget({ kbps: () => link.rate }, systemClock, (n) => changes.push(n));
    return { link, changes, budget };
  };
  const dry = { starved: true, behind: false, readMs: 2000, hostWaitMs: 0 };
  const fine = { starved: false, behind: false, readMs: 500, hostWaitMs: 0 };

  it('starts at the measured link, or at the ceiling while nothing is known', () => {
    expect(setup(2500).budget.kbps()).toBe(2000);
    expect(setup(null).budget.kbps()).toBe(COMPARE_CEILING_KBPS);
    expect(setup(100000).budget.kbps()).toBe(COMPARE_CEILING_KBPS);
  });

  it('comes down before the group plays as soon as the link is known to be short', () => {
    const { budget, changes, link } = setup(null);
    budget.kbps();
    link.rate = 2500;
    budget.review();
    expect(changes).toEqual([2000]);
  });

  it('stays while the group plays well, however little the link seems to carry', () => {
    const { budget, changes, link } = setup(10000);
    budget.kbps();
    budget.report(fine);
    link.rate = 2500;
    vi.advanceTimersByTime(20000);
    budget.report(fine);
    expect(changes).toEqual([]);
  });

  it('comes down when a tile runs dry on a short link, and not again within 4 s', () => {
    const { budget, changes, link } = setup(10000);
    budget.kbps();
    budget.report(fine);
    link.rate = 5000;
    budget.report(dry);
    link.rate = 2500;
    budget.report(dry);
    expect(changes).toEqual([4000]);
    vi.advanceTimersByTime(4000);
    budget.report(dry);
    expect(changes).toEqual([4000, 2000]);
  });

  it('stays while the link carries what is planned, if with less in reserve', () => {
    const { budget, changes, link } = setup(2500);
    budget.kbps();
    link.rate = 2100;
    budget.review();
    budget.report(dry);
    expect(changes).toEqual([]);
  });

  it('keeps a first guess that is off by a little: a restart costs every tile its first picture', () => {
    const { budget, changes, link } = setup(2900);
    budget.kbps();
    link.rate = 2150;
    budget.review();
    expect(changes).toEqual([]);
  });

  it('corrects the first guess once: a machine too busy to tell must not restart the encoders over and over', () => {
    const { budget, changes, link } = setup(10000);
    budget.kbps();
    for (const rate of [4000, 3000, 2000]) {
      link.rate = rate;
      budget.review();
      vi.advanceTimersByTime(5000);
    }
    expect(changes).toEqual([3200]);
  });

  it('stays when the encoder is what a dry tile waits for, or the page decodes too slowly', () => {
    const { budget, changes, link } = setup(10000);
    budget.kbps();
    link.rate = 2500;
    budget.report({ ...dry, hostWaitMs: 1500 });
    budget.report({ ...dry, behind: true });
    expect(changes).toEqual([]);
  });

  it('goes up only for a clear gain after a calm while', () => {
    const { budget, changes, link } = setup(2500);
    budget.kbps();
    budget.report(dry);
    link.rate = 3000;
    vi.advanceTimersByTime(20000);
    budget.report(fine);
    expect(changes).toEqual([]);
    link.rate = 8000;
    budget.report(fine);
    expect(changes).toEqual([6400]);
  });
});
