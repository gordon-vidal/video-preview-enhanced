'use strict';
// media/engine/epoch.ts: the player's presentation gen, backend request epoch and decoder instance kept apart.

const { finish } = require('../lib/finish');
const assert = require('node:assert/strict');
const { EpochTracker } = require('../../media/dist/engine-core');

/** A TimerClock whose timers run only on run(): what is still pending after dispose leaked. */
function fakeClock() {
  const pending = new Map();
  let next = 1;
  return {
    pending,
    setTimer: (fn) => { const id = next++; pending.set(id, fn); return id; },
    clearTimer: (id) => { pending.delete(id); },
    run() { const due = [...pending.values()]; pending.clear(); for (const fn of due) fn(); },
  };
}

let n = 0;
async function test(name, fn) { await fn(); n++; console.log(`ok - ${name}`); }

(async () => {
  await test('a request bumps the presentation and ends the previous request; a loop wrap keeps the request', () => {
    const e = new EpochTracker({ clock: fakeClock() });
    const first = e.beginRequest();
    assert.equal(e.presentation, 1);
    assert.equal(first.gen, 1);
    assert.ok(first.current);
    e.nextPresentation();
    assert.equal(e.request, first, 'the wrap starts no request');
    assert.ok(!first.lifetime.ended, 'the idle worker\'s request lives on');
    assert.ok(!first.current, 'but its gen is no longer shown');
    const second = e.beginRequest();
    assert.ok(first.lifetime.ended && second.current && second.id === first.id + 1);
  });

  await test('a decoder made in place retires the older one of its kind only', () => {
    const e = new EpochTracker({ clock: fakeClock() });
    const video = e.nextDecoder('video');
    const audio = e.nextDecoder('audio');
    const video2 = e.nextDecoder('video');
    assert.ok(!e.decoderLive(video) && e.decoderLive(video2) && e.decoderLive(audio));
    e.nextPresentation();
    assert.ok(!e.decoderLive(video2), 'a new presentation retires every decoder of the old one');
  });

  await test('marks lapse with the presentation', () => {
    const e = new EpochTracker({ clock: fakeClock() });
    e.mark('local');
    assert.ok(e.marked('local'));
    e.beginRequest();
    assert.ok(!e.marked('local'));
    e.mark('landing');
    e.unmark('landing');
    assert.ok(!e.marked('landing'));
  });

  await test('sequences count per channel', () => {
    const e = new EpochTracker({ clock: fakeClock() });
    assert.deepEqual([e.sequence('fill'), e.sequence('fill'), e.sequence('sharp')], [1, 2, 1]);
  });

  await test('a timer slot keeps one timer; it clears itself when it fires', () => {
    const clock = fakeClock();
    const e = new EpochTracker({ clock });
    const fired = [];
    const slot = e.timer('sharp');
    slot.start(() => fired.push(1), 150);
    slot.start(() => fired.push(2), 150);
    assert.equal(clock.pending.size, 1);
    assert.ok(slot.pending);
    clock.run();
    assert.deepEqual(fired, [2]);
    assert.ok(!slot.pending);
    assert.equal(e.timer('sharp'), slot, 'one slot per name');
  });

  await test('dispose ends every timer and request and moves the presentation on', () => {
    const clock = fakeClock();
    const e = new EpochTracker({ clock });
    const request = e.beginRequest();
    const video = e.nextDecoder('video');
    const fired = [];
    e.timer('fill').start(() => fired.push('fill'), 250);
    e.timeout(() => fired.push('once'), 3000);
    request.lifetime.timeout(() => fired.push('request'), 10);
    const gen = e.presentation;
    e.dispose();
    e.dispose();
    assert.equal(clock.pending.size, 0, 'no timer outlives dispose');
    assert.equal(e.presentation, gen + 1, 'bumped once');
    assert.ok(e.disposed && request.lifetime.ended && !request.current && !e.decoderLive(video));
    assert.ok(!e.timer('fill').pending);
    e.timer('fill').start(() => fired.push('late'), 1);
    assert.equal(clock.pending.size, 0, 'nothing starts after dispose');
    assert.ok(!e.timer('fill').pending);
    assert.deepEqual(fired, []);
  });

  await test('unknown keys throw at runtime (guards untyped engine.js typos)', () => {
    const e = new EpochTracker({ clock: fakeClock() });
    assert.throws(() => e.nextDecoder('subtitle'), RangeError);
    assert.throws(() => e.mark('Local'), RangeError);
    assert.throws(() => e.marked('Local'), RangeError);
    assert.throws(() => e.unmark('Local'), RangeError);
    assert.throws(() => e.sequence('fil'), RangeError);
    assert.throws(() => e.timer('fil'), RangeError);
  });

  await test('TimerSlot.start tolerates a scheduler that fires synchronously', () => {
    const syncClock = {
      setTimer: (fn) => { fn(); return 1; },
      clearTimer: () => {},
    };
    const e = new EpochTracker({ clock: syncClock });
    let ran = 0;
    const slot = e.timer('sharp');
    slot.start(() => { ran++; }, 0);
    assert.equal(ran, 1);
    assert.ok(!slot.pending);
  });

  await test('setting presentation re-stamps the active request so request.current stays true', () => {
    const e = new EpochTracker({ clock: fakeClock() });
    const oldReq = e.request;
    e.presentation = 5;
    assert.equal(e.presentation, 5);
    assert.ok(oldReq.lifetime.ended && !oldReq.current);
    assert.ok(e.request.current && e.request.gen === 5);
  });

  finish(`${n} epoch tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
