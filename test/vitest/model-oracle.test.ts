// The production page against an independent sequential reference player (reference-player.ts): bounded traces of
// seeks, reversals, steps, Play, the transport's settings, decoder and clip replacement, cancelled, slow and lost
// seeks, capture and disposal mid-interaction, on literal picture lists with gaps, repeated numbers, dense VFR
// (15 -> 30 -> 60 fps, 500 us and 1 us neighbours) and both ends. Every settled step compares the picture on stage
// (index, own time, the sink's receipt, the tab's frame), the saved picture and the settings with the reference.
//
// Replay one generated trace: VPE_ORACLE_SEED=<seed> VPE_ORACLE_PATH=<path> npm run test:vitest -- model-oracle
import fc from 'fast-check';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { stepAdjacencyOf } from '../../media/playback/decoder-port';
import { type Op, type Pic, ReferencePlayer, type RefClip, resampled, ROUTE_STEPS } from '../lib/reference-player';
import { type Observed, SETTLE_MS, SimSession } from './sim-session';

const at30 = (i: number): Pic => ({ i, t: i / 30 });
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, n) => from + n);

/** Frame numbers 6-8 and 15 have no picture. */
const GAPS: RefClip = {
  id: 'gaps',
  fps: 30,
  frames: 24,
  pics: range(0, 23)
    .filter((i) => !(i >= 6 && i <= 8) && i !== 15)
    .map(at30),
};
/** Numbers 4, 5 and 6 have two pictures each, the second three quarters of a frame after the first. */
const REPEATS: RefClip = {
  id: 'repeats',
  fps: 30,
  frames: 12,
  pics: range(0, 11).flatMap((i) => (i >= 4 && i <= 6 ? [at30(i), { i, t: (i + 0.75) / 30 }] : [at30(i)])),
};
/** 15 fps, then 30 fps, then 60 fps, numbered on a 30 fps grid (in 60ths: 0 4 8 12, 16 18 .. 26, 28 29 .. 35). */
const VFR: RefClip = {
  id: 'vfr',
  fps: 30,
  frames: 18,
  pics: [0, 4, 8, 12, 16, 18, 20, 22, 24, 26, 28, 29, 30, 31, 32, 33, 34, 35].map((n) => ({
    i: Math.floor(n / 2),
    t: n / 60,
  })),
};
/** A second picture 500 us after frame 4's and 1 us after frame 8's. */
const SUB_MS: RefClip = {
  id: 'subms',
  fps: 30,
  frames: 12,
  pics: range(0, 11).flatMap((i) => [
    at30(i),
    ...(i === 4 ? [{ i, t: 4 / 30 + 0.0005 }] : i === 8 ? [{ i, t: 8 / 30 + 1e-6 }] : []),
  ]),
};
const SINGLE: RefClip = { id: 'single', fps: 30, frames: 1, pics: [at30(0)] };
/** VFR as a constant-rate route (native ffmpeg, Live) delivers it: a 30 fps grid. */
const VFR_RESAMPLED = resampled(VFR, 30);

const FIXTURES: readonly RefClip[] = [GAPS, REPEATS, VFR, SUB_MS, SINGLE, VFR_RESAMPLED];

/** Seek targets per clip: before the start, the start, every gap or repeated number, the end, past the end. */
function targets(c: RefClip): number[] {
  const nums = c.pics.map((p) => p.i);
  const odd = range(0, c.frames - 1).filter((f) => nums.filter((i) => i === f).length !== 1);
  return [...new Set([-3, 0, ...odd, Math.floor(c.frames / 2), c.frames - 1, c.frames + 3])];
}
const missing = (c: RefClip, f: number) => f >= 0 && f < c.frames && !c.pics.some((p) => p.i === f);

/** The second clip a replacement brings in: another shape, so a kept position would show. */
const altOf = (c: RefClip): RefClip => (c === GAPS ? REPEATS : GAPS);

interface Run {
  readonly clip: RefClip;
  readonly ops: readonly Op[];
  readonly rapid: boolean;
  readonly seed: number;
}

/** Why the observed state differs from the reference, or null. */
function mismatch(ref: ReferencePlayer, o: Observed): string | null {
  const pic = ref.picture;
  const s = ref.settings;
  const want = {
    k: ref.index,
    pts: pic?.t ?? null,
    tabFrame: pic?.i ?? 0,
    receipt: pic ? { pts: pic.t, frame: pic.i, quality: 'full' } : null,
    settings: s,
    decoderRate: s.rate,
    decoderLoop: s.onEnd === 'loop' && s.abA === null,
  };
  const got = {
    k: o.k,
    pts: o.pts,
    tabFrame: o.tabFrame,
    receipt: o.receipt ? { pts: o.receipt.pts, frame: o.receipt.frame, quality: o.receipt.quality } : null,
    settings: o.settings,
    decoderRate: o.decoderRate,
    decoderLoop: o.decoderLoop,
  };
  const a = JSON.stringify(want);
  const b = JSON.stringify(got);
  return a === b ? null : `expected ${a}\n     got ${b}`;
}

/**
 * Current production defects this suite found, each pinned by its own failing test below; a generated trace that
 * breaks only by one of them is counted, not failed (docs/TESTING.md "Known issues (quarantined)"). Remove an entry
 * when its pinned test starts passing.
 */
const KNOWN = {
  playOnLastNumber:
    'Play on a picture that shares the last frame number with a later picture starts over at 0 (player-model.ts atEnd compares frame numbers)',
  replaceAfterPlay:
    'a same-clip decoder replaced after Play and Pause resumes by frame number and shows the sibling picture (tile-playback.ts confirmed is history once Play)',
} as const;
type KnownId = keyof typeof KNOWN;
class KnownIssue extends Error {
  constructor(
    readonly id: KnownId,
    detail: string,
  ) {
    super(`known issue ${id}: ${KNOWN[id]}
${detail}`);
  }
}

/**
 * Runs one trace on a fresh page and returns how many settled states it compared with the reference; throws with the
 * operation, the reference and the page's trace on a difference.
 */
async function runTrace(r: Run): Promise<number> {
  const alt = altOf(r.clip);
  const ref = new ReferencePlayer(r.clip, undefined, alt);
  const sim = new SimSession({ first: r.clip, alt }, r.seed);
  let disposed = false;
  let compared = 0;
  try {
    const check = (label: string) => {
      compared++;
      const o = sim.observe();
      const diff = mismatch(ref, o);
      if (!diff) return;
      if (label.includes('replaceDecoder') && ref.playedOnto && ref.hasSibling() && o.tabFrame === ref.picture?.i)
        throw new KnownIssue('replaceAfterPlay', `${label}: ${diff}`);
      throw new Error(`${label}: ${diff}`);
    };
    check('open');
    let pending = false;
    for (const [n, op] of r.ops.entries()) {
      const label = `op ${n} ${JSON.stringify(op)}`;
      const nav = op.k === 'seek' || op.k === 'step';
      // A rapid seek into a gap lands by the way from the request before it: the reference knows only settled frames.
      const rapid = r.rapid && nav && !(op.k === 'seek' && missing(ref.clip(), op.frame));
      // Disposal comes mid-interaction: a rapid trace's moves are still on their way.
      if (op.k === 'dispose') {
        const left = sim.dispose();
        disposed = true;
        if (
          left.leaks.timers ||
          left.leaks.frames ||
          left.leaks.global.length ||
          left.listeners.length ||
          left.heardAfter
        )
          throw new Error(`${label}: left behind ${JSON.stringify(left)}`);
        return compared;
      }
      if (pending && !rapid) {
        sim.settle();
        ref.settle();
        pending = false;
        check(`${label} (settled before)`);
      }
      if (op.k === 'play') {
        const pic = ref.picture;
        const known = (why: string) =>
          pic && pic.i === ref.clip().frames - 1 && !ref.atLastPicture()
            ? new KnownIssue('playOnLastNumber', why)
            : new Error(why);
        const window = ref.playWindow(op.ms);
        const { seen } = sim.play(op.ms, 50);
        // Starting over shows the first picture once the start lands: the samples after it only go forward.
        const runOn = ref.atLastPicture() ? seen.slice(seen.findIndex((t) => t < (seen[0] ?? 0)) + 1) : seen;
        const back = runOn.findIndex((t, j) => j > 0 && t < (runOn[j - 1] ?? 0) - 1e-9);
        if (back >= 0 && !ref.wraps()) throw known(`${label}: playback went back without a loop: ${seen.join(' ')}`);
        const o = sim.observe();
        if (o.k < 0 || o.pts !== (ref.clip().pics[o.k]?.t ?? null))
          throw new Error(`${label}: rests on no picture of the clip: ${JSON.stringify(o)}`);
        if (window && (o.k < window.lo || o.k > window.hi))
          throw known(`${label}: rests on ${o.k}, outside ${JSON.stringify(window)} (seen ${seen.join(' ')})`);
        ref.adopt(o.k);
        check(label);
        continue;
      }
      ref.apply(op, rapid);
      const { settled, saved } = await sim.issue(op, rapid, ref.clip());
      if (op.k === 'capture' && saved !== ref.index)
        throw new Error(`${label}: saved picture ${saved}, expected ${ref.index}`);
      pending = !settled;
      if (settled) {
        ref.settle();
        check(label);
      }
    }
    if (pending) sim.settle();
    ref.settle();
    check('end');
    expect(sim.doubleAcks).toEqual([]);
    expect(sim.directMoves()).toEqual([]);
    return compared;
  } catch (e) {
    if (e instanceof KnownIssue) throw e;
    const err = e instanceof Error ? e : new Error(String(e));
    err.message = `${r.clip.id} ${r.rapid ? 'rapid' : 'settled'} seed ${r.seed} ops ${JSON.stringify(r.ops)}\n${err.message}\n${disposed ? '' : sim.page.traceText(30)}`;
    throw err;
  } finally {
    if (!disposed) sim.close();
  }
}

afterEach(() => {
  // A failed trace leaves nothing on the global clock either: page.dispose restores the globals.
  expect(typeof globalThis.setTimeout).toBe('function');
});

describe('routes', () => {
  it('a frame step reaches every source picture on the exact routes and a constant-rate grid on the resampled ones', () => {
    for (const kind of ['webcodecs', 'wasm', 'native', 'remote'] as const) {
      expect([kind, stepAdjacencyOf(kind, { seekable: true, video: true })]).toEqual([kind, ROUTE_STEPS[kind]]);
    }
    expect(stepAdjacencyOf('wasm', { seekable: false, video: true })).toBe('unavailable');
    expect(stepAdjacencyOf('webcodecs', { seekable: true, video: false })).toBe('unavailable');
    // The resampled VFR clip drops the 60 fps stretch's in-between pictures and repeats none: 18 slots, 18 pictures.
    expect(VFR_RESAMPLED.pics.map((p) => p.t * 60)).toEqual(range(0, 17).map((n) => n * 2));
    expect(VFR.pics.length).toBe(18);
  });
});

/** Two operations, every pair, settled after each: every fixture, every target kind, both ways at both ends. */
describe('exhaustive pairs', () => {
  for (const clip of FIXTURES) {
    const alphabet: Op[] = [
      ...targets(clip).map((frame): Op => ({ k: 'seek', frame })),
      { k: 'step', n: 1 },
      { k: 'step', n: -1 },
      { k: 'step', n: 5 },
      { k: 'step', n: -5 },
      { k: 'replaceDecoder' },
      { k: 'capture' },
    ];
    it(`${clip.id}: ${alphabet.length}^2 pairs`, async () => {
      let seed = 1;
      let compared = 0;
      for (const a of alphabet)
        for (const b of alphabet) compared += await runTrace({ clip, ops: [a, b], rapid: false, seed: seed++ });
      expect(compared).toBeGreaterThanOrEqual(alphabet.length ** 2 * 3);
    });
  }
});

/** Steps and reversals across the whole clip, one picture at a time, and back. */
describe('walks', () => {
  for (const clip of FIXTURES) {
    for (const rapid of [false, true]) {
      it(`${clip.id}: Next to the end and Back to the start, ${rapid ? 'rapid' : 'settled'}`, async () => {
        const n = clip.pics.length + 1;
        const ops: Op[] = [
          ...Array.from({ length: n }, (): Op => ({ k: 'step', n: 1 })),
          ...Array.from({ length: n }, (): Op => ({ k: 'step', n: -1 })),
        ];
        expect(await runTrace({ clip, ops, rapid, seed: 7 })).toBeGreaterThanOrEqual(rapid ? 2 : ops.length + 2);
      });
    }
  }
});

const SEED = Number(process.env.VPE_ORACLE_SEED) || 20261221;
const PATH = process.env.VPE_ORACLE_PATH;
const RUNS = Number(process.env.VPE_ORACLE_RUNS) || 100;
const MAX_LEN = 8;

function opArb(clip: RefClip): fc.Arbitrary<Op> {
  return fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(...targets(clip)).map((frame): Op => ({ k: 'seek', frame })) },
    { weight: 6, arbitrary: fc.constantFrom(1, -1, 1, -1, 5, -5).map((n): Op => ({ k: 'step', n })) },
    { weight: 2, arbitrary: fc.constantFrom(120, 700).map((ms): Op => ({ k: 'play', ms })) },
    {
      weight: 3,
      arbitrary: fc.constantFrom<Op>(
        { k: 'rate', rate: 0.5 },
        { k: 'rate', rate: 2 },
        { k: 'volume', volume: 0.4 },
        { k: 'volume', volume: 0 },
        { k: 'mute' },
        { k: 'loop' },
        { k: 'markA', frame: 2 },
        { k: 'clearAb' },
      ),
    },
    {
      weight: 3,
      arbitrary: fc.constantFrom<Op>(
        { k: 'replaceDecoder' },
        { k: 'replaceClip' },
        { k: 'slow', ms: 900 },
        { k: 'slow', ms: 40 },
        { k: 'lose' },
        { k: 'capture' },
      ),
    },
  );
}

/** Seeded generated traces, shrunk to the smallest failing one; disposal ends some of them mid-interaction. */
describe('generated traces', () => {
  const known = new Map<KnownId, number>();
  afterAll(() => {
    if (known.size)
      console.log(`model oracle: traces stopped by known issues: ${JSON.stringify(Object.fromEntries(known))}`);
  });
  for (const clip of FIXTURES.filter((c) => c !== SINGLE)) {
    it(`${clip.id}: ${RUNS} traces of up to ${MAX_LEN} operations (seed ${SEED})`, async () => {
      const trace = fc.record({
        ops: fc.array(opArb(clip), { minLength: 1, maxLength: MAX_LEN }),
        rapid: fc.boolean(),
        dispose: fc.boolean(),
        seed: fc.integer({ min: 1, max: 1e6 }),
      });
      await fc.assert(
        fc.asyncProperty(trace, async (t) => {
          try {
            await runTrace({
              clip,
              ops: t.dispose ? [...t.ops, { k: 'dispose' }] : t.ops,
              rapid: t.rapid,
              seed: t.seed,
            });
          } catch (e) {
            if (!(e instanceof KnownIssue)) throw e;
            known.set(e.id, (known.get(e.id) ?? 0) + 1);
          }
        }),
        { seed: SEED, numRuns: RUNS, ...(PATH ? { path: PATH } : {}), endOnFailure: false },
      );
    }, 120_000);
  }
});

/** The known issues, each on its smallest trace: these pass while the defect is there, then the entry goes. */
describe('known issues', () => {
  it(`playOnLastNumber: ${KNOWN.playOnLastNumber}`, async () => {
    // VFR: frame 16's picture, then Next onto 34/60 s, the first of the two pictures numbered 17 (the last number).
    const ops: Op[] = [
      { k: 'seek', frame: 16 },
      { k: 'step', n: 1 },
      { k: 'play', ms: 120 },
    ];
    await expect(runTrace({ clip: VFR, ops, rapid: false, seed: 1 })).rejects.toMatchObject({ id: 'playOnLastNumber' });
  });
  it(`replaceAfterPlay: ${KNOWN.replaceAfterPlay}`, async () => {
    // Repeats: Play twice from 0 rests on 6.75/30 s, the second picture numbered 6; the new decoder shows 6/30 s.
    const ops: Op[] = [
      { k: 'play', ms: 120 },
      { k: 'replaceDecoder' },
      { k: 'play', ms: 120 },
      { k: 'replaceDecoder' },
    ];
    await expect(runTrace({ clip: REPEATS, ops, rapid: false, seed: 1 })).rejects.toMatchObject({
      id: 'replaceAfterPlay',
    });
  });
});

describe('bounds', () => {
  it('disposed while a slow seek, a step and a replacement are on their way: no timer, frame, listener or move left', async () => {
    const ops: Op[] = [{ k: 'slow', ms: 900 }, { k: 'seek', frame: 20 }, { k: 'step', n: -1 }, { k: 'dispose' }];
    expect(await runTrace({ clip: GAPS, ops, rapid: true, seed: 5 })).toBeGreaterThanOrEqual(1);
    const replaced: Op[] = [{ k: 'slow', ms: 900 }, { k: 'replaceDecoder' }, { k: 'step', n: 5 }, { k: 'dispose' }];
    expect(await runTrace({ clip: VFR, ops: replaced, rapid: true, seed: 5 })).toBeGreaterThanOrEqual(1);
  });
  it('a seek whose reply is lost still lands within the settle bound', async () => {
    const ops: Op[] = [{ k: 'lose' }, { k: 'seek', frame: 20 }, { k: 'step', n: -1 }];
    expect(await runTrace({ clip: GAPS, ops, rapid: false, seed: 3 })).toBe(ops.length + 2);
    expect(SETTLE_MS).toBeLessThanOrEqual(6000);
  });
});
