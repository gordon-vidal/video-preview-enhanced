'use strict';
// Back lead for native ffmpeg: media/engine/back-lead.ts plans how many pictures a paused step back asks for before
// its target; src/ts/back-lead.ts starts the decode there and keeps the target's label on the target's picture.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { BackLeadPlanner, DEFAULT_BACK_LEAD_POLICY } = require('../../media/dist/engine-core');
const { leadStart, backFrames, slotTime, LeadResampler } = require('../../src/back-lead');
const { Resampler } = require('../../src/nativepts');

let n = 0;
function test(name, fn) { fn(); n++; console.log(`ok - ${name}`); }

const FPS = 25;
const step = (planner, shownFrame, steps = 1, extra = {}) => planner.plan({
  target: (shownFrame - steps + 0.5) / FPS, shown: shownFrame / FPS, fps: FPS, eligible: true,
  budgetBytes: 1e9, frameBytes: 1e6, ...extra,
});

test('planner: a small lead on the first backward miss, doubling on each consecutive one, capped', () => {
  const p = new BackLeadPlanner();
  const first = DEFAULT_BACK_LEAD_POLICY.first;
  assert.equal(step(p, 100), first);
  assert.equal(p.streak, 0);
  assert.equal(step(p, 90), first * 2);
  assert.equal(step(p, 70), first * 4);
  assert.equal(step(p, 40), first * 8);
  assert.equal(step(p, 10), DEFAULT_BACK_LEAD_POLICY.max, 'never more than the policy maximum');
  assert.equal(step(p, 5, 1, { budgetBytes: 5.5e6 }), 5, "and never more than the frame store's behind budget holds");
});

test('planner: at least one more than the steps of the miss, so the next burst of as many steps hits memory', () => {
  const p = new BackLeadPlanner({ first: 2 });
  assert.equal(step(p, 100, 10), 11);
});

test('planner: no lead (and the streak ends) for forward, far, playing, scrubbing or budget-less seeks', () => {
  const p = new BackLeadPlanner();
  const check = (extra, why) => {
    assert.ok(step(p, 200) > 0);
    assert.equal(p.plan({ target: 199.5 / FPS, shown: 200 / FPS, fps: FPS, eligible: true, budgetBytes: 1e9, frameBytes: 1e6, ...extra }), 0, why);
    assert.equal(p.streak, -1, `${why}: streak reset`);
    assert.equal(step(p, 200), DEFAULT_BACK_LEAD_POLICY.first, `${why}: the next miss starts small again`);
    p.reset();
  };
  check({ target: 201 / FPS }, 'forward');
  check({ target: 10 / FPS }, 'a jump far back (scrub, click)');
  check({ eligible: false }, 'playing or scrubbing');
  check({ shown: null }, 'nothing shown yet');
  check({ budgetBytes: 0 }, 'no memory for steps back');
  check({ fps: 0 }, 'unknown rate');
  assert.ok(step(p, 50) > 0);
  p.reset();
  assert.equal(p.streak, -1, 'reset (play, clip change)');
});

test('planner: a miss after the target moved forward starts a new streak', () => {
  const p = new BackLeadPlanner();
  step(p, 100);
  step(p, 90);
  assert.equal(p.streak, 1);
  assert.equal(step(p, 120), DEFAULT_BACK_LEAD_POLICY.first);
  assert.equal(p.streak, 0);
});

test('leadStart: frame-aligned, clamped at 0', () => {
  assert.deepEqual(leadStart(100, 8, 25), { index: 92, t: 92 / 25 });
  assert.deepEqual(leadStart(5, 8, 25), { index: 0, t: 0 });
  assert.deepEqual(leadStart(5, 0, 25), { index: 5, t: 5 / 25 });
  assert.deepEqual(leadStart(5, NaN, 25), { index: 5, t: 5 / 25 });
  assert.equal(leadStart(30, 3, 30000 / 1001).t, 27 * 1001 / 30000);
  assert.equal(backFrames(8.7), 8);
  assert.equal(backFrames(-1), 0);
  assert.equal(backFrames('8'), 0);
  assert.equal(backFrames(1e9), 256);
});

test('slotTime: (startIdx + i) / fps on the grid, base + i / fps off it', () => {
  const fps = 30000 / 1001;
  for (let i = 0; i < 50; i++) assert.equal(slotTime(92 / fps, i, fps), (92 + i) / fps);
  assert.equal(slotTime(0.0123, 2, 25), 0.0123 + 2 / 25);
});

/** Places pictures (source seconds; origin 0) and returns the label slot of each, with holds as repeats. */
function labels(r, srcs) {
  const out = [];
  for (const s of srcs) {
    const slot = r instanceof LeadResampler ? r.place(s, s) : r.place(s);
    if (!slot) continue;
    // A hold repeats the previous picture; on the first picture of a run, that picture itself (src/native.js pair).
    const held = out.length ? out[out.length - 1] : s;
    for (let k = 0; k < slot.hold; k++) out.push(held);
    out.push(s);
  }
  return out;
}

test('LeadResampler: CFR lead pictures fill the slots before the target, then slots follow the target exactly', () => {
  const srcs = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => (from + i) / 25);
  const got = labels(new LeadResampler(25, 4, 50 / 25), srcs(46, 60));
  assert.deepEqual(got, srcs(46, 60), 'slot i is picture 46 + i');
});

test('LeadResampler: the target label shows the same picture as a run started at the target (VFR gaps)', () => {
  // 25 fps with pictures 25 and 26 missing (1.00 s, 1.04 s), and 30 (1.20 s).
  const all = Array.from({ length: 50 }, (_, i) => i).filter((i) => ![25, 26, 30].includes(i)).map((i) => i / 25);
  for (let target = 20; target <= 40; target++) {
    for (const lead of [1, 2, 3, 5, 8]) {
      const t = target / 25;
      const exact = labels(new Resampler(25), all.filter((s) => s >= t - 0.0005));
      const start = leadStart(target, lead, 25);
      const led = labels(new LeadResampler(25, target - start.index, t), all.filter((s) => s >= start.t - 0.0005));
      const tail = led.slice(target - start.index);
      assert.deepEqual(tail.slice(0, exact.length), exact, `target ${target} with ${lead} of lead: from the target on, the same pictures`);
      const before = led.slice(0, target - start.index);
      assert.equal(before.length, target - start.index, 'one label per lead slot');
      assert.ok(before.every((s, i) => !i || s >= before[i - 1]), 'lead pictures in order');
      assert.ok(before.every((s) => s <= exact[0]), 'no lead picture after the target picture');
    }
  }
});

test('LeadResampler: without source times it counts from the first picture, as Resampler does', () => {
  const r = new LeadResampler(25, 4, NaN);
  const plain = new Resampler(25);
  for (const s of [10, 10.04, 10.12, 10.16]) assert.deepEqual(r.place(s, NaN), plain.place(s));
});

finish(`back lead: ok (${n} tests)`);
