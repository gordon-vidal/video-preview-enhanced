import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LINK_PRESETS,
  createLinkSimulator,
  effectiveRemoteName,
  estimateMessageBytes,
  linkSimulatorFromEnv,
  parseLinkSpec,
} from '../../src/ts/link-sim';
import type { LinkClock, LinkSimulator, LinkSimulatorOptions } from '../../src/ts/link-sim';

interface Timer {
  readonly at: number;
  readonly fn: () => void;
}

/** A clock moved by hand; `lateMs` makes every timer fire that much late (a busy event loop). */
class FakeClock implements LinkClock {
  t: number;
  lateMs = 0;
  readonly timers = new Map<number, Timer>();
  private seq = 0;

  constructor(start = 0) {
    this.t = start;
  }

  now(): number {
    return this.t;
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = ++this.seq;
    this.timers.set(id, { at: this.t + ms + this.lateMs, fn });
    return id;
  }

  clearTimeout(id: unknown): void {
    if (typeof id === 'number') this.timers.delete(id);
  }

  /** Runs the timers due within `ms`, in time order (ties: the order they were set). */
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, Timer] | undefined;
      for (const entry of this.timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = Math.max(this.t, next[1].at);
      next[1].fn();
    }
    this.t = end;
  }
}

const sims: LinkSimulator[] = [];
afterEach(() => {
  for (const sim of sims.splice(0)) sim.dispose();
});

function rig(spec: Parameters<typeof createLinkSimulator>[0], opts: LinkSimulatorOptions = {}, start = 0) {
  const clock = new FakeClock(start);
  const sim = createLinkSimulator(spec, { clock, ...opts });
  sims.push(sim);
  const log: Array<[string, number]> = [];
  const down = (name: string, msg: unknown, via: Pick<LinkSimulator, 'sendDown'> = sim) =>
    via.sendDown(msg, () => log.push([name, clock.now()]));
  const up = (name: string, msg: unknown, via: Pick<LinkSimulator, 'sendUp'> = sim) =>
    via.sendUp(msg, () => log.push([name, clock.now()]));
  return { clock, sim, log, down, up };
}

/** `n` bytes on the link: a typed array counts its byteLength. */
const bytes = (n: number) => new Uint8Array(n);

describe('LINK_PRESETS and parseLinkSpec', () => {
  it('has the four documented links, frozen', () => {
    expect(Object.keys(LINK_PRESETS)).toEqual(['fast-ssh', 'typical-ssh', 'slow-ssh', 'flaky-ssh']);
    expect(LINK_PRESETS['flaky-ssh']).toEqual({
      label: 'Flaky SSH',
      downMbps: 4,
      upMbps: 4,
      rttMs: 120,
      jitterMs: 40,
      blackoutEveryMs: 8000,
      blackoutDurationMs: 1500,
    });
    expect(Object.isFrozen(LINK_PRESETS)).toBe(true);
    expect(Object.isFrozen(LINK_PRESETS['fast-ssh'])).toBe(true);
  });

  it('reads a preset in any case with every field filled in', () => {
    expect(parseLinkSpec(' Typical-SSH ')).toEqual({
      label: 'Typical SSH',
      downMbps: 8,
      upMbps: 8,
      rttMs: 40,
      jitterMs: 10,
      blackoutEveryMs: 0,
      blackoutDurationMs: 0,
      seed: 1,
    });
    expect(parseLinkSpec('FLAKY-SSH')).toMatchObject({ blackoutEveryMs: 8000, blackoutDurationMs: 1500 });
  });

  it('treats empty, off and none as no simulation', () => {
    for (const off of ['', '  ', 'off', 'OFF', 'none', undefined, null]) expect(parseLinkSpec(off)).toBeNull();
  });

  it('reads key=val specs', () => {
    expect(parseLinkSpec('mbps=5, rtt=60 ,jitter=15,blackout=1500/8000,seed=42,label=My link')).toEqual({
      label: 'My link',
      downMbps: 5,
      upMbps: 5,
      rttMs: 60,
      jitterMs: 15,
      blackoutEveryMs: 8000,
      blackoutDurationMs: 1500,
      seed: 42,
    });
    expect(parseLinkSpec('down=10,up=2')).toMatchObject({
      label: '10/2 Mb/s',
      downMbps: 10,
      upMbps: 2,
      rttMs: 0,
      jitterMs: 0,
    });
    expect(parseLinkSpec('down=3')).toMatchObject({ downMbps: 3, upMbps: 3 });
    expect(parseLinkSpec('up=3')).toMatchObject({ downMbps: 3, upMbps: 3 });
    expect(parseLinkSpec('MBPS=1,seed=2.9')).toMatchObject({ downMbps: 1, seed: 2 });
    expect(parseLinkSpec('mbps=1,seed=0')?.seed).toBe(1);
  });

  it('uses a preset as the base whatever the key order', () => {
    expect(parseLinkSpec('rtt=200,preset=Slow-SSH')).toEqual({
      label: 'Slow SSH',
      downMbps: 2.5,
      upMbps: 2.5,
      rttMs: 200,
      jitterMs: 20,
      blackoutEveryMs: 0,
      blackoutDurationMs: 0,
      seed: 1,
    });
    expect(parseLinkSpec('preset=flaky-ssh,blackout=0/8000')).toMatchObject({
      blackoutEveryMs: 0,
      blackoutDurationMs: 0,
    });
  });

  it('drops half a blackout', () => {
    expect(parseLinkSpec('mbps=1,blackout=0/500')).toMatchObject({ blackoutEveryMs: 0, blackoutDurationMs: 0 });
    expect(parseLinkSpec('mbps=1,blackout=100/0')).toMatchObject({ blackoutEveryMs: 0, blackoutDurationMs: 0 });
  });

  it.each([
    ['dialup', /unknown spec "dialup" \(presets: fast-ssh, typical-ssh, slow-ssh, flaky-ssh;/],
    ['mbps=1,rtt', /expected key=val, got "rtt"/],
    ['=5', /expected key=val, got "=5"/],
    ['preset=lan', /unknown preset "lan"/],
    ['mbps=1,loss=5', /unknown key "loss" in "mbps=1,loss=5"/],
    ['rtt=10', /"rtt=10" has no bandwidth/],
    ['mbps=0', /mbps must be a positive number, got "0"/],
    ['mbps=-1', /mbps must be a positive number, got "-1"/],
    ['mbps=fast', /mbps must be a positive number, got "fast"/],
    ['mbps=1,rtt=-5', /rtt must be a non-negative number/],
    ['mbps=1,blackout=1500', /blackout needs <ms>\/<every ms>, got "1500"/],
    ['mbps=1,blackout=1/2/3', /blackout needs <ms>\/<every ms>/],
    ['mbps=1,blackout=10.5/100', /blackout times are whole milliseconds \(got 10.5 ms every 100 ms\)/],
    ['mbps=1,blackout=100/100', /a 100 ms blackout needs a period longer than that \(got 100 ms\)/],
  ])('refuses %j', (spec, message) => {
    expect(() => parseLinkSpec(spec)).toThrow(message);
  });
});

describe('estimateMessageBytes', () => {
  it('counts JSON-like sizes for plain values', () => {
    expect(estimateMessageBytes('abc')).toBe(JSON.stringify('abc').length);
    expect(estimateMessageBytes({ a: 1 })).toBe(JSON.stringify({ a: 1 }).length);
    expect(estimateMessageBytes(12345)).toBe(5);
    expect(estimateMessageBytes(-0.5)).toBe(4);
    expect(estimateMessageBytes(10n)).toBe(2);
    expect(estimateMessageBytes(true)).toBe(4);
    expect(estimateMessageBytes(false)).toBe(5);
    expect(estimateMessageBytes(null)).toBe(4);
    expect(estimateMessageBytes([1, 2])).toBe(2 + 2 + 2);
  });

  it('counts UTF-8 bytes, a surrogate pair as one 4-byte code point', () => {
    expect(estimateMessageBytes('é')).toBe(2 + 2);
    expect(estimateMessageBytes('€')).toBe(3 + 2);
    expect(estimateMessageBytes('😀')).toBe(4 + 2);
    expect(estimateMessageBytes('a\ud800')).toBe(1 + 3 + 2);
    expect(estimateMessageBytes({ 'é': 'x' })).toBe(2 + 2 + 3 + 3);
  });

  it('drops what JSON drops', () => {
    expect(estimateMessageBytes(undefined)).toBe(0);
    expect(estimateMessageBytes(() => 1)).toBe(0);
    expect(estimateMessageBytes(Symbol('s'))).toBe(0);
    expect(estimateMessageBytes({ a: undefined })).toBe(2 + 1 + 3);
  });

  it('counts binary data by its bytes and a Date as 8', () => {
    expect(estimateMessageBytes(new Uint8Array(1000))).toBe(1000);
    expect(estimateMessageBytes(new Float64Array(10))).toBe(80);
    expect(estimateMessageBytes(new ArrayBuffer(64))).toBe(64);
    expect(estimateMessageBytes(new DataView(new ArrayBuffer(16)))).toBe(16);
    expect(estimateMessageBytes(new SharedArrayBuffer(32))).toBe(32);
    expect(estimateMessageBytes(new Date(0))).toBe(8);
    expect(estimateMessageBytes({ data: new Uint8Array(100) })).toBe(2 + 4 + 3 + 100);
  });

  it('counts maps and sets by their entries', () => {
    expect(estimateMessageBytes(new Map([['k', 1]]))).toBe(2 + 3 + 1 + 2);
    expect(estimateMessageBytes(new Set([true]))).toBe(2 + 4 + 1);
  });

  it('counts a cycle once and a repeated object each time', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(estimateMessageBytes(cyclic)).toBe(2 + (1 + 3 + 1) + (4 + 3 + 0));
    const shared = { x: 1 };
    expect(estimateMessageBytes([shared, shared])).toBe(2 + 2 * (estimateMessageBytes(shared) + 1));
  });

  it('stops below 32 levels and never throws', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 40; i++) deep = [deep];
    expect(estimateMessageBytes(deep)).toBe(33 * 2 + 33);
    const getter = Object.defineProperty({ ok: 1 }, 'bad', {
      enumerable: true,
      get() {
        throw new Error('no');
      },
    });
    expect(estimateMessageBytes(getter)).toBe(2 + (2 + 3 + 1));
    expect(
      estimateMessageBytes(
        new Proxy(
          {},
          {
            ownKeys() {
              throw new Error('no');
            },
          },
        ),
      ),
    ).toBe(0);
  });
});

describe('createLinkSimulator timing', () => {
  it('delivers after the send time plus half the round trip', () => {
    const { clock, log, down } = rig('mbps=8,rtt=40');
    const h = down('a', bytes(1000));
    expect(h).toMatchObject({ at: 21, bytes: 1000 });
    clock.advance(20);
    expect(log).toEqual([]);
    clock.advance(1);
    expect(log).toEqual([['a', 21]]);
  });

  it('queues messages behind each other on one direction, not across directions', () => {
    const { clock, sim, log, down, up } = rig('down=8,up=1,rtt=0');
    down('d1', bytes(1000));
    down('d2', bytes(1000));
    up('u1', bytes(125));
    clock.advance(10);
    expect(log).toEqual([
      ['d1', 1],
      ['u1', 1],
      ['d2', 2],
    ]);
    expect(sim.stats()).toEqual({
      downBytes: 2000,
      upBytes: 125,
      downMsgs: 2,
      upMsgs: 1,
      downPending: 0,
      upPending: 0,
      inBlackout: false,
    });
  });

  it('never delivers out of order, even with jitter', () => {
    const { clock, log, down } = rig('mbps=100,rtt=50,jitter=40,seed=7');
    for (let i = 0; i < 20; i++) down(`m${i}`, 'x');
    clock.advance(1000);
    expect(log.map(([name]) => name)).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
    const times = log.map(([, t]) => t);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(Math.min(...times)).toBeGreaterThanOrEqual(5);
    expect(Math.max(...times)).toBeLessThanOrEqual(46);
  });

  it('repeats the same jitter for the same seed, and opts.seed overrides the spec', () => {
    const times = (spec: string, opts: LinkSimulatorOptions = {}) => {
      const { sim } = rig(spec, opts);
      return Array.from({ length: 8 }, () => sim.sendDown('x', () => {})?.at);
    };
    expect(times('mbps=100,rtt=100,jitter=80,seed=3')).toEqual(times('mbps=100,rtt=100,jitter=80,seed=3'));
    expect(times('mbps=100,rtt=100,jitter=80,seed=3')).not.toEqual(times('mbps=100,rtt=100,jitter=80,seed=4'));
    expect(times('mbps=100,rtt=100,jitter=80,seed=9', { seed: 3 })).toEqual(times('mbps=100,rtt=100,jitter=80,seed=3'));
    expect(rig('mbps=1', { seed: 0 }).sim.config.seed).toBe(1);
    expect(rig('mbps=1', { seed: 5.7 }).sim.config.seed).toBe(5);
  });

  it('takes a config object and refuses an off spec', () => {
    expect(rig({ downMbps: 2, rttMs: 10 }).sim.config).toEqual({
      label: '2/2 Mb/s',
      downMbps: 2,
      upMbps: 2,
      rttMs: 10,
      jitterMs: 0,
      blackoutEveryMs: 0,
      blackoutDurationMs: 0,
      seed: 1,
    });
    expect(() => createLinkSimulator('off', { clock: new FakeClock() })).toThrow('nothing to simulate');
    expect(() => createLinkSimulator({ upMbps: -1 }, { clock: new FakeClock() })).toThrow(
      /downMbps must be a positive number/,
    );
  });
});

describe('createLinkSimulator blackouts', () => {
  it('sends only while the link is up: a send across a blackout resumes after it', () => {
    const { clock, sim, down } = rig('mbps=8,rtt=0,blackout=100/1000');
    clock.advance(990);
    expect(down('a', bytes(20000))?.at).toBe(1110);
    expect(sim.stats().inBlackout).toBe(false);
    clock.advance(10);
    expect(sim.stats().inBlackout).toBe(true);
    clock.advance(100);
    expect(sim.stats().inBlackout).toBe(false);
  });

  it('skips whole periods for a long send', () => {
    const { clock, down } = rig('mbps=8,rtt=0,blackout=100/1000');
    clock.advance(500);
    // 2000 ms of sending from 500: 500 up to the first blackout, 900 in the next period, the last 600 after the second.
    expect(down('long', bytes(2_000_000))?.at).toBe(2700);
  });

  it('holds a message that would arrive in a blackout until the link is back', () => {
    const { clock, log, down } = rig('mbps=100,rtt=200,blackout=100/1000');
    clock.advance(950);
    expect(down('late', 'x')?.at).toBe(1100);
    clock.advance(1000);
    expect(log).toEqual([['late', 1100]]);
  });

  it('starts a send made in a blackout when it ends', () => {
    const { clock, down } = rig('mbps=8,rtt=0,blackout=100/1000');
    clock.advance(1000);
    expect(down('a', bytes(1000))?.at).toBe(1101);
  });

  it('waits out a blackout a late timer lands in', () => {
    const { clock, log, down } = rig('mbps=100,rtt=0,blackout=100/1000');
    clock.advance(994);
    clock.lateMs = 10;
    down('a', 'x');
    clock.lateMs = 0;
    clock.advance(20);
    expect(log).toEqual([]);
    clock.advance(200);
    expect(log).toEqual([['a', 1100]]);
  });

  it('counts blackouts from when the simulator was made', () => {
    const { clock, sim } = rig('mbps=1,blackout=50/500', {}, 10_000);
    clock.advance(499);
    expect(sim.stats().inBlackout).toBe(false);
    clock.advance(1);
    expect(sim.stats().inBlackout).toBe(true);
  });
});

describe('createLinkSimulator cancel, errors and dispose', () => {
  it('cancels a pending message and re-arms the timer for the next', () => {
    const { clock, sim, log, down } = rig('mbps=8,rtt=40');
    const a = down('a', bytes(1000));
    down('b', bytes(1000));
    expect(sim.stats().downPending).toBe(2);
    a?.cancel();
    a?.cancel();
    expect(sim.stats().downPending).toBe(1);
    expect(clock.timers.size).toBe(1);
    clock.advance(100);
    expect(log).toEqual([['b', 22]]);
  });

  it('cancels a message behind the head without touching the timer', () => {
    const { clock, log, down } = rig('mbps=8,rtt=40');
    down('a', bytes(1000));
    const b = down('b', bytes(1000));
    const timers = [...clock.timers.keys()];
    b?.cancel();
    expect([...clock.timers.keys()]).toEqual(timers);
    clock.advance(100);
    expect(log).toEqual([['a', 21]]);
  });

  it('reports a throwing delivery and keeps delivering', () => {
    const errors: unknown[] = [];
    const { clock, sim, log, down } = rig('mbps=8,rtt=0', { onError: (e) => errors.push(e) });
    const boom = new Error('boom');
    sim.sendDown('x', () => {
      throw boom;
    });
    down('after', 'x');
    clock.advance(10);
    expect(errors).toEqual([boom]);
    expect(log.map(([name]) => name)).toEqual(['after']);
    const quiet = rig('mbps=8,rtt=0');
    quiet.sim.sendDown('x', () => {
      throw boom;
    });
    expect(() => quiet.clock.advance(10)).not.toThrow();
  });

  it('delivers nothing after dispose and frees its timers', () => {
    const { clock, sim, log, down, up } = rig('mbps=8,rtt=40');
    down('a', 'x');
    up('b', 'x');
    sim.dispose();
    expect(clock.timers.size).toBe(0);
    expect(sim.stats()).toMatchObject({ downPending: 0, upPending: 0 });
    expect(down('c', 'x')).toBeNull();
    clock.advance(1000);
    expect(log).toEqual([]);
  });

  it('stops delivering mid-batch when a delivery disposes the simulator', () => {
    const { clock, sim, log, down } = rig('mbps=1000,rtt=10');
    sim.sendDown('first', () => {
      log.push(['first', clock.now()]);
      sim.dispose();
    });
    down('second', 'x');
    clock.advance(100);
    expect(log.map(([name]) => name)).toEqual(['first']);
  });
});

describe('createLinkSimulator channels', () => {
  it('tracks each channel and cancels only its own sends on dispose', () => {
    const { clock, sim, log, down, up } = rig('mbps=8,rtt=40');
    const a = sim.wrapChannel('tile-a');
    const b = sim.wrapChannel('tile-b');
    expect(a.id).toBe('tile-a');
    down('a1', 'x', a);
    up('a2', 'x', a);
    down('b1', 'x', b);
    expect([a.pending(), b.pending()]).toEqual([2, 1]);
    a.dispose();
    expect(a.pending()).toBe(0);
    expect(down('a3', 'x', a)).toBeNull();
    clock.advance(100);
    expect(log.map(([name]) => name)).toEqual(['b1']);
    expect(b.pending()).toBe(0);
  });

  it('forgets a cancelled channel send at once', () => {
    const { sim } = rig('mbps=8,rtt=40');
    const ch = sim.wrapChannel('x');
    const h = ch.sendDown('x', () => {});
    expect(ch.pending()).toBe(1);
    h?.cancel();
    expect(ch.pending()).toBe(0);
    expect(sim.stats().downPending).toBe(0);
  });

  it('closes channels with the simulator, and opens closed ones after it', () => {
    const { sim } = rig('mbps=8,rtt=40');
    const ch = sim.wrapChannel('x');
    ch.sendDown('x', () => {});
    sim.dispose();
    expect(ch.pending()).toBe(0);
    expect(ch.sendDown('y', () => {})).toBeNull();
    const late = sim.wrapChannel('late');
    expect(late.sendUp('z', () => {})).toBeNull();
    expect(late.pending()).toBe(0);
  });
});

describe('linkSimulatorFromEnv', () => {
  const clock = new FakeClock();

  it('simulates nothing without VPE_SIMULATE_LINK or when it is off', () => {
    const log = vi.fn();
    expect(linkSimulatorFromEnv({}, log, { clock })).toBeNull();
    expect(linkSimulatorFromEnv({ VPE_SIMULATE_LINK: 'off' }, log, { clock })).toBeNull();
    expect(log).not.toHaveBeenCalled();
  });

  it('logs what it simulates', () => {
    const lines: string[] = [];
    const sim = linkSimulatorFromEnv({ VPE_SIMULATE_LINK: 'typical-ssh' }, (m) => lines.push(m), { clock });
    if (sim) sims.push(sim);
    expect(sim?.config.downMbps).toBe(8);
    const asym = linkSimulatorFromEnv(
      { VPE_SIMULATE_LINK: 'down=4,up=2,rtt=30,blackout=100/1000,seed=5,label=Test' },
      (m) => lines.push(m),
      { clock },
    );
    if (asym) sims.push(asym);
    expect(lines).toEqual([
      '[link-sim] active: Typical SSH: 8 Mb/s, 40 ms RTT, 10 ms jitter, seed 1',
      '[link-sim] active: Test: 4 down / 2 up Mb/s, 30 ms RTT, 0 ms jitter, 100 ms blackout every 1000 ms, seed 5',
    ]);
    const silent = linkSimulatorFromEnv({ VPE_SIMULATE_LINK: 'mbps=1' }, undefined, { clock });
    if (silent) sims.push(silent);
    expect(silent).not.toBeNull();
  });

  it('ignores a bad spec with the reason, so a typo never changes the window', () => {
    const lines: string[] = [];
    expect(linkSimulatorFromEnv({ VPE_SIMULATE_LINK: 'mbsp=5' }, (m) => lines.push(m), { clock })).toBeNull();
    expect(lines).toEqual(['[link-sim] ignored VPE_SIMULATE_LINK: link simulator: unknown key "mbsp" in "mbsp=5"']);
    expect(linkSimulatorFromEnv({ VPE_SIMULATE_LINK: 'nope' })).toBeNull();
  });
});

describe('effectiveRemoteName', () => {
  const local = { env: {} };
  const ssh = { env: { remoteName: 'ssh-remote' } };

  it('passes the real remote name through without simulation', () => {
    expect(effectiveRemoteName(local, {})).toBeUndefined();
    expect(effectiveRemoteName({ env: { remoteName: 'wsl' } }, {})).toBe('wsl');
  });

  it('takes a forced remote name, and off forces none', () => {
    expect(effectiveRemoteName(local, { VPE_SIMULATE_REMOTE: ' dev-container ' })).toBe('dev-container');
    expect(effectiveRemoteName(ssh, { VPE_SIMULATE_REMOTE: 'OFF', VPE_SIMULATE_LINK: 'slow-ssh' })).toBe('ssh-remote');
    expect(effectiveRemoteName(local, { VPE_SIMULATE_REMOTE: 'off', VPE_SIMULATE_LINK: 'slow-ssh' })).toBeUndefined();
  });

  it('acts as Remote-SSH while a valid link is simulated', () => {
    expect(effectiveRemoteName(local, { VPE_SIMULATE_LINK: 'slow-ssh' })).toBe('ssh-remote');
    expect(effectiveRemoteName(local, { VPE_SIMULATE_LINK: 'off' })).toBeUndefined();
    expect(effectiveRemoteName(local, { VPE_SIMULATE_LINK: 'garbage' })).toBeUndefined();
    expect(effectiveRemoteName(local, { VPE_SIMULATE_REMOTE: '', VPE_SIMULATE_LINK: 'mbps=1' })).toBe('ssh-remote');
  });

  it('reads process.env by default', () => {
    vi.stubEnv('VPE_SIMULATE_REMOTE', 'from-env');
    try {
      expect(effectiveRemoteName(local)).toBe('from-env');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
