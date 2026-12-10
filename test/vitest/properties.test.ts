import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { LeadResampler, backFrames, leadStart, slotTime } from '../../src/ts/back-lead';
import { nextRangeFrame, quote, rangeFrameCount, rangeFrames } from '../../src/ts/rangecmd';
import { LINK_SETTLE_MS, LINK_TIERS, LinkAdaptController } from '../../src/ts/stream-adapt';
import type { LinkSample } from '../../src/ts/stream-adapt';

const SEED = 0x5eed;
const prop = <T extends unknown[]>(property: fc.IProperty<T>, numRuns = 150): void =>
  fc.assert(property, { seed: SEED, numRuns });

const fps = fc.double({ min: 1, max: 240, noNaN: true });
const frameIdx = fc.double({ min: 0, max: 1e7, noNaN: true });
const oddFps = fc.oneof(fps, fc.constantFrom(0, -1, Number.NaN, Number.POSITIVE_INFINITY));
const oddFrames = fc.oneof(fc.double({ min: -10, max: 600 }), fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY));

describe('back-lead properties', () => {
  it('leadStart stays on the frame grid, never before 0, never after the target', () => {
    prop(
      fc.property(frameIdx, oddFrames, oddFps, (idx, frames, rate) => {
        const { index, t } = leadStart(idx, frames, rate);
        expect(Number.isInteger(index)).toBe(true);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThanOrEqual(Math.floor(idx));
        expect(t).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(t)).toBe(true);
      }),
    );
  });

  it('leadStart is monotone: later targets start no earlier, more lead starts no later', () => {
    prop(
      fc.property(
        frameIdx,
        frameIdx,
        fc.integer({ min: 0, max: 600 }),
        fc.integer({ min: 0, max: 600 }),
        fps,
        (a, b, f1, f2, rate) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          expect(leadStart(lo, f1, rate).index).toBeLessThanOrEqual(leadStart(hi, f1, rate).index);
          const [less, more] = f1 <= f2 ? [f1, f2] : [f2, f1];
          expect(leadStart(lo, more, rate).index).toBeLessThanOrEqual(leadStart(lo, less, rate).index);
        },
      ),
    );
  });

  it('backFrames is a whole number in [0, cap] for any input and monotone in a valid request', () => {
    prop(
      fc.property(fc.anything(), fc.integer({ min: 1, max: 1024 }), (back, cap) => {
        const n = backFrames(back, cap);
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(0);
        expect(n).toBeLessThanOrEqual(cap);
      }),
    );
    prop(
      fc.property(
        fc.double({ min: 0, max: 1e4, noNaN: true }),
        fc.double({ min: 0, max: 1e4, noNaN: true }),
        (a, b) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          expect(backFrames(lo)).toBeLessThanOrEqual(backFrames(hi));
        },
      ),
    );
  });

  it('slotTime is strictly increasing in the slot and exact on the frame grid', () => {
    prop(
      fc.property(
        fc.double({ min: 0, max: 1e5, noNaN: true }),
        fc.integer({ min: 0, max: 2000 }),
        oddFps,
        (base, i, rate) => {
          expect(slotTime(base, i + 1, rate)).toBeGreaterThan(slotTime(base, i, rate));
        },
      ),
    );
    prop(
      fc.property(fc.integer({ min: 0, max: 1e6 }), fc.integer({ min: 0, max: 2000 }), fps, (k, i, rate) => {
        expect(slotTime(k / rate, i, rate)).toBe((k + i) / rate);
      }),
    );
  });

  it('LeadResampler without source times covers every slot up to the last picture once (a repeat is dropped)', () => {
    const steps = fc.array(fc.double({ min: 0, max: 0.5, noNaN: true }), { minLength: 1, maxLength: 40 });
    prop(
      fc.property(steps, fps, fc.integer({ min: 0, max: 8 }), (deltas, rate, lead) => {
        const times: number[] = [];
        deltas.reduce((t, d) => {
          times.push(t + d);
          return t + d;
        }, 0);
        const r = new LeadResampler(rate, lead, Number.NaN);
        let slots = 0;
        for (const t of times) {
          const placed = r.place(t, Number.NaN);
          if (placed) {
            expect(placed.hold).toBeGreaterThanOrEqual(0);
            slots += placed.hold + 1;
          }
        }
        const span = (times[times.length - 1] ?? 0) - (times[0] ?? 0);
        expect(slots).toBe(Math.floor(span * rate + 0.5 + 1e-6) + 1);
      }),
    );
  });
});

const specials = [
  "'",
  '"',
  ' ',
  '$',
  '`',
  '\n',
  '\r',
  '\\',
  '%',
  '!',
  '^',
  '‘',
  '’',
  '‚',
  '‛',
  '*',
  '&',
  ';',
  '-',
  'a',
  'é',
];
const text = fc.oneof(
  fc.string({ unit: fc.constantFrom(...specials), maxLength: 24 }),
  fc.string({ unit: 'binary', maxLength: 24 }),
);

const unquotePosix = (q: string): string => {
  const m = /^(?:'[^']*'|\\')+$/.exec(q);
  if (!m) throw new Error(`not a posix word: ${q}`);
  return [...q.matchAll(/'([^']*)'|\\'/g)].map((x) => x[1] ?? "'").join('');
};
const unquotePowerShell = (q: string): string => {
  if (!/^'[^'‘-‛]*(?:(['‘-‛])\1[^'‘-‛]*)*'$/.test(q)) throw new Error(`not a powershell literal: ${q}`);
  return q.slice(1, -1).replace(/(['‘-‛])\1/g, '$1');
};
const unquoteFish = (q: string): string => {
  if (!/^'(?:[^\\']|\\[\\'])*'$/.test(q)) throw new Error(`not a fish literal: ${q}`);
  return q.slice(1, -1).replace(/\\([\\'])/g, '$1');
};

describe('rangecmd quote properties', () => {
  it('posix quoting is one word that round-trips any string', () => {
    prop(
      fc.property(text, (s) => {
        const q = quote(s, 'linux', '/bin/bash');
        expect(unquotePosix(q)).toBe(s);
        expect(quote(s, 'win32', 'bash.exe')).toBe(q);
      }),
    );
  });

  it('powershell quoting is one literal that round-trips any string', () => {
    prop(
      fc.property(text, fc.constantFrom('linux', 'win32'), (s, platform) => {
        expect(unquotePowerShell(quote(s, platform, 'pwsh.exe'))).toBe(s);
      }),
    );
  });

  it('fish quoting is one literal that round-trips any string', () => {
    prop(
      fc.property(text, (s) => {
        expect(unquoteFish(quote(s, 'linux', '/usr/bin/fish'))).toBe(s);
      }),
    );
  });

  it('cmd quoting either refuses an unsafe name or wraps it unchanged', () => {
    prop(
      fc.property(text, (s) => {
        if (/[%"!^]/.test(s)) {
          expect(() => quote(s, 'win32', 'cmd.exe')).toThrow();
        } else {
          expect(quote(s, 'win32', 'cmd.exe')).toBe(`"${s}"`);
        }
      }),
    );
  });
});

describe('rangecmd frame range properties', () => {
  const range = fc.record({
    fa: fc.integer({ min: 0, max: 1e6 }),
    len: fc.integer({ min: 0, max: 400 }),
    stride: fc.integer({ min: 1, max: 50 }),
  });

  it('rangeFrames lists exactly rangeFrameCount frames, stride apart, inside the range', () => {
    prop(
      fc.property(range, ({ fa, len, stride }) => {
        const r = { fa, fb: fa + len };
        const frames = rangeFrames(r, stride);
        expect(frames).toHaveLength(rangeFrameCount(r, stride));
        expect(frames[0]).toBe(fa);
        for (let i = 1; i < frames.length; i++) expect((frames[i] ?? 0) - (frames[i - 1] ?? 0)).toBe(stride);
        expect(frames[frames.length - 1]).toBeLessThanOrEqual(r.fb);
        expect((frames[frames.length - 1] ?? 0) + stride).toBeGreaterThan(r.fb);
      }),
      60,
    );
  });

  it('an empty or invalid range has no frames', () => {
    prop(
      fc.property(fc.integer({ min: 1, max: 1e6 }), fc.integer({ min: 1, max: 1e6 }), (fa, back) => {
        expect(rangeFrameCount({ fa, fb: fa - back })).toBe(0);
        expect(rangeFrames({ fa, fb: fa - back })).toEqual([]);
      }),
    );
  });

  it('nextRangeFrame always advances in whole strides and never lands behind the shown frame', () => {
    prop(
      fc.property(
        fc.integer({ min: 0, max: 1e6 }),
        fc.integer({ min: 0, max: 2e6 }),
        fc.integer({ min: 1, max: 50 }),
        (k, shown, stride) => {
          const next = nextRangeFrame(k, shown, stride);
          expect(next).toBeGreaterThan(k);
          expect((next - k) % stride).toBe(0);
          if (shown >= k + stride) expect(next).toBeGreaterThan(shown);
          else expect(next).toBe(k + stride);
        },
      ),
    );
  });
});

const last = LINK_TIERS.length - 1;
const sample = fc.record({
  kbps: fc.oneof(fc.constant(0), fc.double({ min: 0, max: 50000, noNaN: true })),
  videoKbps: fc.option(fc.double({ min: 0, max: 20000, noNaN: true }), { nil: undefined }),
  mediaRate: fc.double({ min: 0, max: 2, noNaN: true }),
  buffer: fc.double({ min: 0, max: 5, noNaN: true }),
  starved: fc.boolean(),
  behind: fc.boolean(),
  readMs: fc.option(fc.double({ min: 0, max: 3000, noNaN: true }), { nil: undefined }),
  hostWaitMs: fc.option(fc.double({ min: 0, max: 3000, noNaN: true }), { nil: undefined }),
});
const sampleRun = fc.array(
  fc.record({ m: sample, dt: fc.integer({ min: 100, max: 6000 }), pcm: fc.constantFrom(0, 0, 128, 384) }),
  { minLength: 1, maxLength: 80 },
);

describe('LinkAdaptController properties', () => {
  it('keeps its tier on the ladder and its state bounded over any sample sequence', () => {
    prop(
      fc.property(sampleRun, fc.integer({ min: 0, max: last }), (run, startTier) => {
        const c = new LinkAdaptController(
          startTier ? { tier: startTier, fastKbps: 2000, slowKbps: 2000, timestamp: 0 } : undefined,
        );
        c.noteFirstOutput(0);
        let now = LINK_SETTLE_MS;
        for (const { m, dt, pcm } of run) {
          const before = c.tier;
          const d = c.onSample(m as LinkSample, (now += dt), pcm);
          expect(d).not.toBeNull();
          expect(Number.isInteger(c.tier)).toBe(true);
          expect(c.tier).toBeGreaterThanOrEqual(0);
          expect(c.tier).toBeLessThanOrEqual(last);
          expect(Number.isFinite(c.fastKbps) && c.fastKbps >= 0).toBe(true);
          expect(Number.isFinite(c.slowKbps) && c.slowKbps >= 0).toBe(true);
          expect(c.linkRun).toBeLessThan(2);
          expect(c.linkRun).toBeGreaterThan(-c.upRun);
          expect(c.upRun % 4 === 0 && c.upRun >= 4 && c.upRun <= 16).toBe(true);
          expect(d?.nextCap).toBeGreaterThan(0);
          if (d?.change === 'none' || d?.change === 'floor') expect(c.tier).toBe(before);
          if (d?.change === 'tier') expect(c.tier).not.toBe(before);
          if (d?.panic) expect(d.down).toBe(true);
          if (d && !d.down && d.change === 'tier') expect(c.tier).toBe(before - 1);
          if (d?.down && d.change === 'tier') expect(c.tier).toBeGreaterThan(before);
          if (d?.change === 'floor') expect(before).toBe(last);
        }
      }),
      100,
    );
  });

  it('never changes tier while samples fall inside the settle window or before first output', () => {
    prop(
      fc.property(sampleRun, fc.boolean(), (run, settling) => {
        const c = new LinkAdaptController();
        if (settling) c.noteFirstOutput(1000);
        let now = 1000;
        for (const { m, dt } of run) {
          now = settling ? Math.min(now + dt, 1000 + LINK_SETTLE_MS - 1) : now + dt;
          expect(c.onSample(m as LinkSample, now, 0)).toBeNull();
          expect(c.tier).toBe(0);
        }
      }),
    );
  });

  it('a healthy, fully buffered link never steps down', () => {
    const healthy = fc.record({
      kbps: fc.double({ min: 0, max: 50000, noNaN: true }),
      mediaRate: fc.double({ min: 0.95, max: 2, noNaN: true }),
      buffer: fc.double({ min: 0.4, max: 5, noNaN: true }),
      starved: fc.constant(false),
      behind: fc.constant(false),
    });
    prop(
      fc.property(
        fc.array(healthy, { minLength: 1, maxLength: 60 }),
        fc.integer({ min: 0, max: last }),
        (run, startTier) => {
          const c = new LinkAdaptController(
            startTier ? { tier: startTier, fastKbps: 500, slowKbps: 500, timestamp: 0 } : undefined,
          );
          c.noteFirstOutput(0);
          let now = LINK_SETTLE_MS;
          let tier = c.tier;
          for (const m of run) {
            c.onSample(m, (now += 2000), 0);
            expect(c.tier).toBeLessThanOrEqual(tier);
            tier = c.tier;
          }
        },
      ),
    );
  });
});
