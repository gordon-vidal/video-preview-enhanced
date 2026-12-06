'use strict';
// Scripted cases on today's page for the "from S2" fixes (docs/adr/0007-player-owned-playback.md).
const assert = require('assert');
const { createVirtualClock, createFakeTimeSource, mulberry32 } = require('../lib/virtual-clock');
const { buildTiming, frameAtOf, landingOf } = require('./fake-decoder');
const { withPage, ownerOf, S } = require('./page');
const { tileFrame, playbackFrame } = require('./oracle');
const { createRunner } = require('./runner');

/** The expected behaviour failed; `evidence` is what a KNOWN entry checks to be sure it is that bug. */
const expectOr = (ok, message, evidence) => { if (!ok) throw Object.assign(new Error(message), { evidence }); };

/** Current-code bugs (docs/TESTING.md "Known issues"); each matcher checks the bug's own evidence. */
const KNOWN = {};
const { test, done } = createRunner('page_sim', KNOWN);

const clip = (id, fps, frames, extra = {}) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720, ...extra });
const A30 = clip('A', 30, 90);

/** The oracle's frame for tile `id` at the tab's shared frame, from the clips' fixture numbers (test/sim/oracle.js). */
const oracle = (page, clips, id, t = page.tab()) => {
  const by = Object.fromEntries(clips.map((c) => [c.id, c]));
  return tileFrame(t.frame, by[id], by[page.clockId()], S.getOffset(t, id));
};
const edgeOf = (p, op) => p.edge.filter((e) => e.op === op);
const seeksOf = (p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime');
/** Every frame from now on, until stopped: fn() must hold. */
const always = (page, fn) => { let on = true; page.onFrame(() => { if (on) fn(); }); return () => { on = false; }; };

// ---- the clock, the time source and the timing model on their own ----

test('virtual clock: frames on the vsync grid, timers first on a tie, frames asked for in a frame run in the next', () => {
  const c = createVirtualClock();
  const seen = [];
  c.requestFrame((now) => { seen.push(['f1', now]); c.requestFrame((n2) => seen.push(['f2', n2])); });
  c.setTimeout(() => seen.push(['t', c.now()]), 1000 / 60);
  c.advance(40);
  assert.deepStrictEqual(seen.map((s) => s[0]), ['t', 'f1', 'f2']);
  assert.ok(Math.abs(seen[1][1] - 1000 / 60) < 1e-9 && Math.abs(seen[2][1] - 2000 / 60) < 1e-9, JSON.stringify(seen));
  assert.strictEqual(c.pendingFrames(), 0);
  const id = c.requestFrame(() => assert.fail('cancelled'));
  c.cancelFrame(id);
  c.advance(100);
  assert.strictEqual(c.frames(), 2);
  // Backward compatible: advance / runAll / pending as src/link-sim.js uses them.
  let n = 0;
  c.setTimeout(() => n++, 5000);
  c.runAll();
  assert.strictEqual(n, 1);
  assert.strictEqual(c.pending(), 0);
});

test('virtual clock: a callback cancelled by another in the same frame does not run; bad options throw', () => {
  const c = createVirtualClock();
  const ran = [];
  let idB = 0;
  c.requestFrame(() => { ran.push('A'); c.cancelFrame(idB); });
  idB = c.requestFrame(() => ran.push('B'));
  c.requestFrame(() => ran.push('C'));
  c.advance(20);
  assert.deepStrictEqual(ran, ['A', 'C']);
  assert.throws(() => createVirtualClock(0, { dropRate: 1 }), RangeError);
  assert.throws(() => createVirtualClock(0, { dropRate: -0.1 }), RangeError);
  assert.throws(() => createVirtualClock(0, { dropRate: NaN }), RangeError);
  assert.throws(() => createVirtualClock(0, { vsyncMs: NaN }), RangeError);
  assert.throws(() => c.runUntil(() => false, 100, 0), RangeError);
  assert.throws(() => c.runUntil(() => false, 100, { stepMs: -5 }), RangeError);
});

test('timer owner: the first stack frame outside the harness, also in a checkout path with spaces', () => {
  const path = require('path');
  const root = path.join(__dirname, '..', '..');
  const at = (f) => path.join(root, ...f.split('/'));
  const stack = [
    'Error',
    `    at G.setTimeout (${at('test/sim/page.js')}:226:40)`,
    `    at ${at('test/lib/virtual-clock.js')}:80:5`,
    `    at toast (${at('media/folder-rail.js')}:32:15)`,
  ].join('\n');
  assert.strictEqual(ownerOf(stack), 'media/folder-rail.js');
  const spaced = 'Error\n    at toast (/home/x/My Projects/vpe/media/folder-rail.js:32:15)\n    at /tmp/a b/c.js:1:2';
  assert.ok(ownerOf(spaced).endsWith('My Projects/vpe/media/folder-rail.js'), ownerOf(spaced));
  assert.ok(ownerOf('Error\n    at /tmp/a b/c.js:1:2').endsWith('a b/c.js'));
});

test('virtual clock: seeded jitter and dropped vsyncs replay exactly; runUntil fails with its context', () => {
  const times = (seed) => {
    const c = createVirtualClock(0, { jitterMs: 4, dropRate: 0.2, rng: mulberry32(seed) });
    const out = [];
    const loop = (now) => { out.push(Math.round(now * 1000) / 1000); if (out.length < 30) c.requestFrame(loop); };
    c.requestFrame(loop);
    c.advance(2000);
    return out;
  };
  assert.deepStrictEqual(times(7), times(7));
  assert.notDeepStrictEqual(times(7), times(8));
  const t = times(7);
  assert.ok(t.some((x, i) => i > 0 && x - t[i - 1] > 30), 'a dropped vsync leaves a gap of two frames');
  const c = createVirtualClock();
  assert.strictEqual(c.runUntil(() => c.now() >= 100, 1000, 10), 100);
  assert.throws(() => c.runUntil(() => false, 50, { context: () => 'TRACE-HERE' }), /not true after 50 virtual ms[^]*TRACE-HERE/);
});

test('fake time source: drift in ppm, and resume takes wakeMs before the audio clock runs', () => {
  const clock = createVirtualClock();
  const ts = createFakeTimeSource({ clock, driftPpm: 1000, wakeMs: 120 });
  assert.strictEqual(ts.mediaTime(), null);
  ts.resume();
  clock.advance(100);
  assert.strictEqual(ts.running(), false, 'still waking');
  clock.advance(20);
  assert.strictEqual(ts.running(), true);
  clock.advance(10000);
  assert.ok(Math.abs(ts.mediaTime() - 10.01) < 1e-9, `10 s at +1000 ppm: ${ts.mediaTime()}`);
  ts.suspend();
  clock.advance(500);
  assert.strictEqual(ts.mediaTime(), null);
  assert.ok(Math.abs(ts.currentTime - 10.01) < 1e-9, 'suspended: holds');
});

test('timing model: NTSC, ms-rounded timestamps, start offset, gaps and VFR number pictures like engine.js frameAt', () => {
  const ntsc = buildTiming({ ntsc: true, frames: 300, startT: 3600, msRound: true });
  assert.ok(Math.abs(ntsc.fps - 29.97002997) < 1e-6);
  ntsc.pics.forEach((p, i) => assert.strictEqual(frameAtOf(ntsc, p.t), i, `NTSC ms-rounded picture ${i} at ${p.t}`));
  const gapped = buildTiming({ fps: 25, frames: 50, gaps: [[20, 21]] });
  assert.strictEqual(gapped.pics.length, 48);
  assert.strictEqual(gapped.pics[landingOf(gapped, (20.5) / 25)].i, 19, 'a paused seek into the gap keeps the picture before');
  assert.strictEqual(gapped.pics[landingOf(gapped, (20.5) / 25, 1)].i, 22, 'a forward step goes to the next picture');
  const vfr = buildTiming({ fps: 30, frames: 60, vfr: [{ from: 30, to: 59, every: 2 }] });
  assert.strictEqual(vfr.pics.length, 45);
  const early = buildTiming({ fps: 30, frames: 90, dataEndsAt: 45, gop: 15 });
  assert.strictEqual(early.pics.length, 45);
  assert.deepStrictEqual(early.pics.filter((p) => p.key).map((p) => p.i), [0, 15, 30]);
});

test('autoplay: blocked sound unlocks from the picture, pill, or M without pausing', () => {
  for (const gesture of ['picture', 'touch', 'pill', 'mute', 'm']) {
    withPage(`audio-blocked-${gesture}`, {
      clips: [{ ...A30, hasAudio: true }], cfg: { prefs: { autoplay: true } }, model: () => ({ audioSuspended: true }),
    }, (page) => {
      page.open().advance(200);
      const pill = page.dom.$('unmutePill');
      const mute = page.dom.$('mute');
      assert.strictEqual(pill.hidden, false);
      assert.strictEqual(mute.classList.contains('muted'), true);
      assert.strictEqual(mute.getAttribute('aria-label'), 'Click to unmute');
      if (gesture === 'm') page.doc.body.fire('keydown', { key: 'm' });
      else {
        const target = ['picture', 'touch'].includes(gesture) ? page.dom.$('cells').querySelector('canvas') : page.dom.$(gesture === 'mute' ? 'mute' : 'unmutePill');
        const pointerType = gesture === 'touch' ? 'touch' : 'mouse';
        target.fire('pointerdown', { pointerType, button: 0 });
        target.fire('pointerup', { pointerType, button: 0 });
        target.fire('click', { detail: 1, button: 0 });
      }
      assert.strictEqual(edgeOf(page.player(), 'unlockAudio').length, 1);
      page.advance(20);
      assert.strictEqual(pill.hidden, true);
      assert.strictEqual(mute.classList.contains('muted'), false);
      assert.strictEqual(page.ui.getPrefs().muted, false);
      assert.strictEqual(page.app.playerSession.chrome.value.toast, null);
      assert.strictEqual(page.tab().playing, true);
    });
  }
});

test('autoplay: Compare labels the blocked tile and lets either sound button unlock audio', () => {
  for (const switchSource of [false, true]) {
    withPage(`compare-audio-${switchSource}`, {
      clips: [{ ...A30, hasAudio: true }, clip('B', 30, 90, { hasAudio: true })], tiles: ['A', 'B'],
      cfg: { prefs: { autoplay: true } }, model: () => ({ audioSuspended: true }),
    }, (page) => {
      page.open().advance(200);
      const btn = (i) => page.dom.$('cells').querySelector(`.mute-mini[data-act="sound"][data-i="${i}"]`);
      assert.strictEqual(btn(0).getAttribute('aria-label'), 'Click to unmute');
      assert.strictEqual(btn(0).getAttribute('title'), 'Click to unmute');
      assert.strictEqual(btn(0).getAttribute('aria-pressed'), 'false');
      assert.strictEqual(btn(1).getAttribute('aria-label'), 'Sound from B');
      assert.strictEqual(btn(0).innerHTML, btn(1).innerHTML, 'the blocked tile shows the muted speaker');
      const target = btn(switchSource ? 1 : 0);
      target.fire('pointerdown', { pointerType: 'mouse', button: 0 });
      target.fire('click', { detail: 1, button: 0 });
      page.advance(20);
      assert.strictEqual(page.tab().soundId, switchSource ? 'B' : 'A');
      assert.strictEqual(btn(switchSource ? 1 : 0).getAttribute('aria-pressed'), 'true');
      assert.strictEqual(btn(switchSource ? 1 : 0).getAttribute('aria-label'), switchSource ? 'Mute B' : 'Mute A');
      assert.strictEqual(page.dom.$('unmutePill').hidden, true);
      assert.strictEqual(page.ui.getPrefs().muted, false);
    });
  }
});

// ---- the "from S2" fixes of section 3.5 ----

test('5b21f95 pause: the bar takes the picture on screen while the paused read-ahead goes on', () => {
  withPage('pause-bar', { clips: [A30], model: () => ({ aheadMs: 2000 }) }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(1000 + 8); // inside a picture's slot
    page.act('playPause');
    page.frames(3);
    const p = page.player();
    assert.ok(p.requesting, 'the read-ahead still decodes');
    assert.strictEqual(page.tab().frame, p.currentFrame(), 'the bar says the frame on screen');
    assert.strictEqual(page.bar().frame, p.currentFrame(), 'and renders it');
    page.settle();
    assert.strictEqual(page.bar().frame, p.currentFrame());
  });
});

test('0fe4393 a seek held back while the opening seek lands: the landing does not move the bar back', () => {
  withPage('held-open', { clips: [A30], model: () => ({ seekBaseMs: 300, openMs: 5 }) }, (page) => {
    page.send({ type: 'open' });
    page.advance(20); // the opening seek is on its way
    page.act('seek', 40);
    const bar = [];
    always(page, () => bar.push(page.tab().frame));
    page.settle(3000);
    assert.ok(bar.length > 10 && bar.every((f) => f === 40), `the bar stays on the seek: ${bar.join(' ')}`);
    assert.strictEqual(page.player().currentFrame(), 40);
  });
});

test('4603d16 paused steps while a seek decodes: one seek on its way, then the newest target', () => {
  withPage('one-seek', { clips: [A30], model: () => ({ seekBaseMs: 80, perFrameMs: 25, gop: 30 }) }, (page) => {
    page.open().settle();
    page.act('seek', 60);
    page.settle();
    const p = page.player();
    const before = seeksOf(p).length;
    for (let i = 0; i < 5; i++) { page.act('prevFrame'); page.advance(30); }
    assert.strictEqual(page.tab().frame, 55, 'the bar counts every step at once');
    page.settle();
    const sent = seeksOf(p).slice(before);
    assert.ok(sent.every((s) => !s.whilePending), `no seek reached a decoder still on its way: ${JSON.stringify(sent)}`);
    assert.ok(sent.length < 5, `fewer seeks than steps: ${sent.length}`);
    assert.strictEqual(sent[sent.length - 1].frame, 55, 'the newest target is the last one sent');
    assert.strictEqual(p.currentFrame(), 55);
  });
});

test('cc26548 play during a pending seek: playback starts at the target, never at the old picture', () => {
  withPage('play-during-seek', { clips: [clip('A', 30, 300)], model: () => ({ seekBaseMs: 250 }) }, (page) => {
    page.open().settle();
    page.act('seek', 200);
    page.advance(20);
    page.act('playPause');
    const bar = [];
    always(page, () => bar.push(page.tab().frame));
    page.runUntil(() => page.player().seekTarget === null, 2000);
    page.advance(300);
    assert.ok(bar.every((f) => f >= 200), `the bar never shows a frame before the target: ${bar.slice(0, 20).join(' ')}`);
    const pics = page.player().edge.filter((e) => e.ev === 'picture').slice(-5);
    assert.ok(pics.every((e) => e.frame >= 200), JSON.stringify(pics));
    assert.ok(page.tab().playing && page.tab().frame > 200);
  });
});

test('cc26548 (steps): play while a step\'s seek still decodes sends the newest target first', () => {
  withPage('play-during-step', { clips: [A30], model: () => ({ seekBaseMs: 200 }) }, (page) => {
    page.open().settle();
    page.act('seek', 50);
    page.settle();
    page.act('prevFrame');
    page.act('prevFrame');
    page.act('playPause');
    const p = page.player();
    const sent = seeksOf(p).slice(-2).map((s) => s.frame);
    assert.deepStrictEqual(sent, [49, 48], 'the held target goes out before play');
    page.runUntil(() => p.seekTarget === null, 2000);
    assert.ok(p.currentFrame() >= 48);
  });
});

test('6f6c1dd a seek to the frame shown settles: the page rests on it and the bar does not move', () => {
  withPage('noop-seek', { clips: [A30] }, (page) => {
    page.open().settle();
    page.act('seek', 30);
    page.settle();
    const n = seeksOf(page.player()).length;
    page.act('seek', 30);
    page.settle(1000);
    assert.strictEqual(page.tab().frame, 30);
    assert.strictEqual(page.player().currentFrame(), 30);
    assert.strictEqual(seeksOf(page.player()).length, n, 'nothing to send: the intent is already realised');
    assert.ok(page.rested());
  });
});

const SHORT_CLOCK = { clips: [clip('A', 30, 60), clip('B', 30, 300)], tiles: ['A', 'B'] };

test('Compare: a video added while playing reaches the shared frame after opening', () => {
  const a = clip('A', 30, 3000);
  const b = clip('B', 30, 30000);
  withPage('cmp-add-playing', { clips: [a], model: (c) => c.id === 'B' ? { openMs: 300 } : {} }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(5000);
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', clip: b, compare: true });
    page.runUntil(() => page.player('B')?.edge.some((e) => e.ev === 'open'), 2000, 'B opens');
    page.advance(1000);
    const decoder = page.player('B');
    const wanted = oracle(page, [a, b], 'B');
    const shown = decoder.portFacts().shown;
    assert.ok(page.tab().playing, 'the group is still playing');
    const opened = decoder.edge.findIndex((e) => e.ev === 'open');
    const seek = (e) => e.op === 'seekFrame' || e.op === 'seekTime';
    expectOr(shown === wanted, `B shows ${shown}, expected ${wanted}`, {
      shown, wanted, before: decoder.edge.slice(0, opened).filter(seek),
      after: decoder.edge.slice(opened + 1).filter(seek),
    });
  });
});

test('Compare: a follower far behind after a stall prerolls ahead and joins, never decoding up to the clock', () => {
  const a = clip('A', 30, 3000);
  const b = clip('B', 30, 3000);
  withPage('cmp-drift', { clips: [a, b], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(2000);
    const decoder = page.player('B');
    const before = seeksOf(decoder).length;
    decoder.stall(4000);
    page.advance(5500);
    const wanted = oracle(page, [a, b], 'B');
    const shown = decoder.portFacts().shown;
    assert.ok(page.tab().playing, 'the group is still playing');
    const ahead = seeksOf(decoder).slice(before).filter((e) => e.tab.playing && e.frame > e.tab.frame);
    expectOr(shown === wanted && decoder.isPlaying() && ahead.length > 0,
      `B shows ${shown}, expected ${wanted}; ${ahead.length} seeks ahead of the clock`, { shown, wanted, ahead });
  });
});

test('Compare join: 24 fps clock + 120 fps follower joins cleanly without reseeking forever', () => {
  const a = clip('A', 24, 2400);
  const b = clip('B', 120, 12000);
  withPage('cmp-join-mixed-fps', { clips: [a], model: (c) => c.id === 'B' ? { openMs: 250, seekBaseMs: 50 } : {} }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(2000);
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', clip: b, compare: true });
    page.runUntil(() => page.player('B')?.edge.some((e) => e.ev === 'open'), 2000, 'B opens');
    const clockBefore = page.tab().frame;
    page.advance(2000);
    const decB = page.player('B');
    const seeks = seeksOf(decB).length;
    const wanted = oracle(page, [a, b], 'B');
    const shown = decB.portFacts().shown;
    assert.ok(page.tab().playing, 'group stays playing');
    assert.ok(decB.isPlaying(), `B joined and is playing (shown ${shown}, wanted ${wanted}, seeks ${seeks})`);
    assert.ok(Math.abs(shown - wanted) <= 2, `B on shared timeline (${shown} vs ${wanted})`);
    assert.ok(seeks <= 4, `B should join in a couple of seeks, not ${seeks}`);
    assert.ok(page.tab().frame - clockBefore >= 44, `clock kept moving (${page.tab().frame - clockBefore} frames in 2 s)`);
  });
});

test('Compare join: short A-B loop wraps preroll target instead of holding forever', () => {
  const a = clip('A', 30, 300);
  const b = clip('B', 30, 300);
  withPage('cmp-join-short-ab', { clips: [a], model: (c) => c.id === 'B' ? { openMs: 120, seekBaseMs: 40 } : {} }, (page) => {
    page.open().settle();
    page.act('setMarkAt', 'a', 0);
    page.act('setMarkAt', 'b', 9);
    page.act('seek', 4);
    page.settle();
    page.act('playPause');
    page.advance(100);
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', clip: b, compare: true });
    page.runUntil(() => page.player('B')?.edge.some((e) => e.ev === 'open'), 2000, 'B opens');
    page.advance(1500);
    const decB = page.player('B');
    const wanted = oracle(page, [a, b], 'B');
    assert.ok(page.tab().playing, 'group stays playing');
    assert.ok(decB.isPlaying(), `B joined inside short A-B loop (shown ${decB.portFacts().shown}, wanted ${wanted})`);
    assert.ok(decB.portFacts().shown <= 9, `B target wrapped into [0, 9], got ${decB.portFacts().shown}`);
  });
});

test('Compare join: shorter follower near its end waits outside its clip without holding the group', () => {
  const a = clip('A', 30, 300);
  const b = clip('B', 30, 60);
  withPage('cmp-join-short-follower', { clips: [a], model: (c) => c.id === 'B' ? { openMs: 50, seekBaseMs: 120 } : {} }, (page) => {
    page.open().settle();
    page.act('seek', 48);
    page.settle();
    page.act('playPause');
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', clip: b, compare: true });
    page.runUntil(() => page.player('B')?.edge.some((e) => e.ev === 'open'), 2000, 'B opens');
    const clockBefore = page.tab().frame;
    let held = false;
    page.onFrame(() => { if (page.app.playback.state().lagging === 'B') held = true; });
    page.advance(1000);
    const decB = page.player('B');
    assert.ok(page.tab().playing, 'group stays playing');
    assert.strictEqual(held, false, 'short follower never holds the group before joining');
    assert.strictEqual(decB.isPlaying(), false, 'short follower stays paused past its clip');
    assert.strictEqual(decB.edge.some((e) => e.op === 'play'), false, 'short follower never started playing before joining');
    assert.ok(page.tab().frame - clockBefore >= 26, `clock never held by short follower (${page.tab().frame - clockBefore} frames in 1 s)`);
    // Seek back into B's clip while playing: B prerolls and joins cleanly.
    page.act('seek', 5);
    page.advance(1200);
    const wanted = oracle(page, [a, b], 'B');
    assert.ok(decB.isPlaying(), `B joined once clock returned to its clip (shown ${decB.portFacts().shown}, wanted ${wanted})`);
    assert.ok(Math.abs(decB.portFacts().shown - wanted) <= 1, `B matches clock (${decB.portFacts().shown} vs ${wanted})`);
  });
});

test('Compare join: intent change between preroll and its ack supersedes stale preroll at once', () => {
  const a = clip('A', 30, 3000);
  const b = clip('B', 30, 3000);
  withPage('cmp-join-supersede', { clips: [a], model: (c) => c.id === 'B' ? { openMs: 80, seekBaseMs: 350 } : {} }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(1500);
    page.send({ type: 'openVideo', clipId: 'B', label: 'b.mp4', clip: b, compare: true });
    page.runUntil(() => page.player('B') && seeksOf(page.player('B')).length >= 1, 2000, 'B starts preroll');
    const decB = page.player('B');
    const firstPreroll = seeksOf(decB)[0].frame;
    // Before B's preroll acks (~350ms), user seeks the playing group far ahead to frame 400.
    page.advance(50);
    assert.strictEqual(decB.portHave().applied.pos, null, 'first preroll not acked yet');
    page.act('seek', 400);
    page.advance(50);
    const secondPreroll = seeksOf(decB).find((e) => e.frame >= 400);
    assert.ok(secondPreroll && secondPreroll.frame > firstPreroll + 200,
      `stale preroll (${firstPreroll}) superseded immediately on intent change; seeks=${JSON.stringify(seeksOf(decB).map((e) => e.frame))}`);
    page.advance(1500);
    const wanted = oracle(page, [a, b], 'B');
    assert.ok(decB.isPlaying(), `B joined after superseding preroll (shown ${decB.portFacts().shown}, wanted ${wanted})`);
    assert.ok(Math.abs(decB.portFacts().shown - wanted) <= 2, `B aligned after supersede (${decB.portFacts().shown} vs ${wanted})`);
  });
});

test('114efe4 Compare: when a shorter clock ends, the longer follower pauses too and stays paused on a seek', () => {
  withPage('cmp-short-clock', SHORT_CLOCK, (page) => {
    page.open().settle();
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 4000, 'the clock ends');
    const [a, b] = ['A', 'B'].map((id) => page.player(id));
    assert.deepStrictEqual([a.isPlaying(), b.isPlaying()], [false, false]);
    assert.ok(a.edge.some((e) => e.ev === 'ended'));
    page.act('seek', 20);
    page.settle();
    assert.deepStrictEqual([a.isPlaying(), b.isPlaying()], [false, false]);
    assert.strictEqual(a.restartsByPlay + b.restartsByPlay, 0);
  });
});

test('5eefe0b Compare: a shorter follower that stopped at its end is not restarted from 0 while the timeline goes on', () => {
  withPage('cmp-short-follower', { clips: [clip('A', 30, 300), clip('B', 30, 60)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(3000);
    const b = page.player('B');
    assert.ok(page.tab().playing && page.tab().frame > 70, 'the clock plays on');
    assert.strictEqual(b.isPlaying(), false, 'the short follower rests past its end');
    assert.strictEqual(b.restartsByPlay, 0, 'never started over by play()');
    assert.ok(b.currentFrame() >= 58, `on its last picture: ${b.currentFrame()}`);
    page.act('playPause');
    page.act('seek', 30);
    page.settle();
    page.act('playPause');
    page.advance(500);
    assert.strictEqual(b.isPlaying(), true, 'a seek back into it plays it again');
    assert.strictEqual(b.restartsByPlay, 0);
  });
});

test('12a9c1a resume mid-clip: a fully decoded clip (eof) plays on from the paused frame, not from 0', () => {
  withPage('resume-eof', { clips: [clip('A', 30, 30)], model: () => ({ aheadMs: 50 }) }, (page) => {
    page.open().settle();
    page.act('seek', 10);
    page.settle();
    const p = page.player();
    assert.ok(p.eof, 'the read-ahead reached the end of the data');
    page.act('playPause');
    page.advance(100);
    assert.strictEqual(p.restartsByPlay, 0);
    assert.ok(page.tab().frame >= 10 && page.tab().frame < 20, `plays on from 10: ${page.tab().frame}`);
  });
});

const MIXED = [clip('A', 24, 240), clip('B', 30, 300), clip('C', 25, 250)];

test('08eb884 Compare oracle: paused, every tile shows the frame playback shows there (mixed rates, offsets)', () => {
  withPage('cmp-oracle', { clips: MIXED, tiles: ['A', 'B', 'C'] }, (page) => {
    page.open().settle();
    page.commit((ws) => S.setOffset(ws, 'B', 7), 'offset B 7');
    page.commit((ws) => S.setOffset(ws, 'C', { unit: 'ms', v: -62.5 }), 'offset C -62.5ms');
    for (const g of [0, 1, 11, 24, 47, 100, 177, 239]) {
      page.act('seek', g);
      page.settle();
      const t = page.tab();
      const by = Object.fromEntries(MIXED.map((c) => [c.id, c]));
      for (const id of t.tiles) {
        const want = oracle(page, MIXED, id, t);
        const p = page.player(id);
        // The two formulations of the rule agree: rounded mapping (seek, step) and the playback presentation.
        assert.strictEqual(playbackFrame(t.frame, by[id], by.A, S.getOffset(t, id)), want, `shared ${g}: tile ${id} step = playback`);
        if (want === null) { assert.strictEqual(p.isPlaying(), false); continue; }
        assert.strictEqual(p.currentFrame(), want, `shared ${g}: tile ${id}`);
      }
    }
  });
});

test('254d656 / 706a4b4 Compare reconcile: a paused follower that shows another frame is sought to its target once', () => {
  withPage('cmp-reconcile', { clips: [clip('A', 30, 300), clip('B', 30, 300)], tiles: ['A', 'B'] }, (page) => {
    page.open();
    page.act('seek', 100);
    page.settle();
    const b = page.player('B');
    // B moved on its own (a picture due after a pause): its paused time jumps past the target.
    b.edge.length = 0;
    b.driftTo(110);
    page.settle();
    assert.strictEqual(b.currentFrame(), 100, 'back on its target');
    assert.strictEqual(seeksOf(b).length, 1, 'one seek for it');
    page.frames(30);
    assert.strictEqual(seeksOf(b).length, 1, 'not again on every frame');
  });
});

test('Compare playing: followers present what the clock presents (±1 frame, mixed rates)', () => {
  withPage('cmp-playing', { clips: MIXED, tiles: ['A', 'B', 'C'] }, (page) => {
    page.open().settle();
    page.act('playPause');
    let worst = 0;
    always(page, () => {
      const t = page.tab();
      if (!t.playing) return;
      for (const id of ['B', 'C']) {
        const p = page.player(id);
        if (p.seekTarget !== null) continue;
        const want = oracle(page, MIXED, id, t);
        worst = Math.max(worst, Math.abs(p.currentFrame() - want));
      }
    });
    page.advance(4000);
    assert.ok(worst <= 1, `followers within one frame of the clock: ${worst}`);
  });
});

test('Compare: a clock switch keeps the new clock\'s position; out-of-range tiles never play', () => {
  const clips = [clip('A', 30, 300), clip('B', 30, 300)];
  withPage('cmp-clock-switch', { clips, tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.commit((ws) => S.setOffset(ws, 'B', -60), 'offset B -60');
    page.act('seek', 30);
    page.settle();
    const b = page.player('B');
    let bad = 0;
    always(page, () => {
      const t = page.tab();
      if (oracle(page, clips, 'B', t) === null && b.isPlaying()) bad++;
    });
    page.act('playPause');
    page.advance(1500);
    page.act('playPause');
    page.settle();
    assert.strictEqual(bad, 0, 'B out of its clip never played');
    const bAt = b.currentFrame();
    page.act('setClock', 'B');
    page.settle();
    const t = page.tab();
    assert.strictEqual(page.clockId(), 'B');
    assert.strictEqual(b.currentFrame(), bAt, 'the new clock stays where it was');
    assert.strictEqual(oracle(page, clips, 'B', t), bAt, 'and the bar says its position');
    assert.strictEqual(page.player('A').currentFrame(), oracle(page, clips, 'A', t));
  });
});

test('aeaf107 restore after a decoder restart: the new decoder comes back to the frame and play state', () => {
  withPage('restore', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.act('seek', 50);
    page.settle();
    const old = page.player();
    page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
    const p = page.player();
    assert.notStrictEqual(p, old);
    assert.ok(old.disposed);
    page.settle();
    assert.strictEqual(page.tab().frame, 50);
    assert.strictEqual(p.currentFrame(), 50);
    assert.strictEqual(page.tab().playing, false);
    page.act('playPause');
    page.advance(500);
    page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
    const at = page.tab().frame;
    page.runUntil(() => page.player().firstShown && page.player().isPlaying(), 2000, 'restart while playing');
    page.advance(300);
    assert.ok(page.tab().playing, 'still playing');
    assert.ok(page.tab().frame >= at, `from where it was: ${page.tab().frame} >= ${at}`);
  });
});

test('ca2876a / 07c7b73 loading ring: on after 150 ms of an owed frame, off once it shows though the read-ahead goes on', () => {
  withPage('loading', { clips: [clip('A', 30, 300)], model: () => ({ seekBaseMs: 500, aheadMs: 3000 }) }, (page) => {
    page.open().settle(6000);
    page.act('seek', 150);
    page.advance(100);
    assert.deepStrictEqual([page.bar().loading, page.bar().seeking], [0, false], 'not before 150 ms');
    page.advance(200);
    assert.deepStrictEqual([page.bar().loading, page.bar().seeking], [1, true], 'the frame is owed: ring and pulse');
    page.runUntil(() => page.player().seekTarget === null, 2000);
    page.frames(2);
    assert.ok(page.player().requesting, 'read-ahead still on');
    assert.deepStrictEqual([page.bar().loading, page.bar().seeking], [0, false], 'shown: no ring');
    // A step within the decoded run lands at once: no ring at all.
    page.settle(6000);
    let ring = 0;
    always(page, () => { ring += page.bar().loading; });
    page.act('nextFrame');
    page.settle(6000);
    assert.strictEqual(ring, 0);
  });
});

test('loading ring while playing: a slow decoder that skips shows no ring; paused after skipping it owes the frame', () => {
  withPage('loading-catchup', { clips: [clip('A', 30, 300)], model: () => ({ decodeFps: 12, seekBaseMs: 400 }) }, (page) => {
    page.open().settle();
    page.act('playPause');
    let ring = 0;
    const stop = always(page, () => { ring += page.bar().loading; });
    page.advance(3000);
    stop();
    assert.ok(page.player().catchUp, 'behind: skipping');
    assert.strictEqual(ring, 0, 'no ring while playing behind');
    page.act('playPause');
    page.advance(250);
    assert.strictEqual(page.bar().loading, 1, 'paused after skipping: the exact picture is decoded again');
    page.settle();
    assert.strictEqual(page.bar().loading, 0);
    assert.strictEqual(page.tab().frame, page.player().currentFrame());
  });
});

// ---- end, stop, loop and A-B ----

/** The session's end decisions from now on (TransportView.end): one per end it handled. */
const endsOf = (page) => {
  const session = page.app.playerSession;
  const ends = [];
  let last = session.transport.peek().end;
  session.transport.subscribe((T) => { if (T.end && T.end !== last) { last = T.end; ends.push(T.end.action); } });
  return ends;
};
const playsOf = (p) => edgeOf(p, 'play').length;

test('end matrix: a natural end with Loop off pauses on the last frame, decided once', () => {
  withPage('end-off', { clips: [A30] }, (page) => {
    page.open().settle();
    const ends = endsOf(page);
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 5000, 'end');
    const p = page.player();
    page.settle();
    assert.strictEqual(page.tab().frame, 89);
    assert.strictEqual(page.bar().frame, 89);
    assert.deepStrictEqual(ends, ['stop'], 'one end, a stop (Autoplay off)');
    assert.deepStrictEqual(p.edge.filter((e) => e.ev === 'ended').map((e) => e.natural), [true]);
    assert.ok(page.rested());
  });
});

test('end matrix: Loop wraps once per end, to frame 0, and keeps playing', () => {
  withPage('end-loop', { clips: [A30] }, (page) => {
    page.open().settle();
    page.act('loop');
    page.act('playPause');
    const ends = endsOf(page);
    page.advance(3000 * 2 + 1500);
    const p = page.player();
    // The decoder's own loop (engine.js loop flag, single video) or the page's restart: one wrap per pass.
    const wraps = p.edge.filter((e) => e.ev === 'loop' || e.ev === 'ended').length;
    assert.strictEqual(wraps, 2, `two passes ended, two wraps: ${JSON.stringify(p.edge.filter((e) => e.ev).map((e) => e.ev).slice(-12))}`);
    assert.ok(page.tab().playing);
    assert.ok(page.tab().frame < 89 && page.tab().frame > 20, `mid third pass: ${page.tab().frame}`);
    assert.ok(!ends.includes('stop') && !ends.includes('next'), `Loop never stops or goes next: ${ends}`);
  });
});

test('end matrix: Compare Loop wraps through the clock\'s end, every decoder\'s own loop off', () => {
  withPage('end-loop-cmp', { clips: [clip('A', 30, 60), clip('B', 30, 300)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.act('loop');
    const [a, b] = ['A', 'B'].map((id) => page.player(id));
    assert.deepStrictEqual([a.loop, b.loop], [false, false]);
    page.act('playPause');
    page.advance(3000);
    assert.ok(page.tab().playing, 'still playing after the clock\'s end');
    assert.ok(page.tab().frame < 40, `wrapped: ${page.tab().frame}`);
    assert.strictEqual(a.edge.filter((e) => e.ev === 'ended').length, 1);
    assert.strictEqual(b.restartsByPlay + a.restartsByPlay, 0);
    assert.ok(Math.abs(b.currentFrame() - page.tab().frame) <= 1, 'the follower wrapped with it');
  });
});

test('end matrix: A-B wraps from B to A while playing, never more than one frame outside [A, B]', () => {
  withPage('ab', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.act('setMarkAt', 'a', 40);
    page.act('setMarkAt', 'b', 70);
    page.act('seek', 40);
    page.settle();
    page.act('playPause');
    let outside = 0;
    let worst = 0;
    always(page, () => {
      const f = page.tab().frame;
      if (f < 40 || f > 70) outside++; else outside = 0;
      worst = Math.max(worst, outside);
    });
    page.advance(4000);
    assert.ok(page.tab().playing);
    assert.ok(worst <= 1, `outside [A, B] for ${worst} frames in a row`);
    const seeks = seeksOf(page.player()).filter((s) => s.frame === 40);
    assert.ok(seeks.length >= 3, `wrapped about 4 times: ${seeks.length}`);
  });
});

test('end matrix: data that ends early stops (notice, no Loop, no Autoplay); Retry plays from there', () => {
  withPage('early-eof', { clips: [A30], model: () => ({ dataEndsAt: 45 }) }, (page) => {
    page.open().settle();
    page.act('loop');
    const ends = endsOf(page);
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 5000, 'stopped');
    const p = page.player();
    const n = seeksOf(p).length;
    const plays = playsOf(p);
    page.settle();
    assert.strictEqual(seeksOf(p).length, n, 'no Loop restart');
    assert.strictEqual(playsOf(p), plays, 'nothing plays');
    assert.ok(ends.length > 0 && ends.every((a) => a === 'stopped'), `stopped, no Autoplay: ${ends}`);
    assert.ok(p.edge.some((e) => e.ev === 'stopped'));
    assert.strictEqual(page.tab().frame, 44, 'stays on the last picture');
    assert.strictEqual(page.doc.getElementById('notice').hidden, false);
    page.doc.getElementById('noticeAction').click();
    assert.strictEqual(playsOf(p), plays + 1, 'Retry plays again');
    assert.strictEqual(seeksOf(p).pop().frame, 44, 'from where it stopped');
  });
});

test('end matrix: three decode errors at one spot stop playback there; fewer play through', () => {
  const model = () => ({ errorsAt: [{ frame: 40, tries: 3 }, { frame: 100, tries: 2 }] });
  withPage('decode-errors', { clips: [clip('A', 30, 300)], model }, (page) => {
    page.open().settle();
    page.act('loop');
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 5000, 'stopped at 40');
    const p = page.player();
    assert.deepStrictEqual(p.edge.filter((e) => e.ev === 'error').map((e) => e.n), [1, 2, 3]);
    assert.ok(page.tab().frame < 40 && page.tab().frame >= 38, `on the picture before: ${page.tab().frame}`);
    assert.strictEqual(page.doc.getElementById('notice').hidden, false, 'the stop notice');
    const n = seeksOf(p).length;
    page.settle();
    assert.strictEqual(seeksOf(p).length, n, 'no Loop restart after a stop');
    page.act('seek', 60);
    page.settle();
    page.act('playPause');
    page.advance(2500);
    assert.ok(page.tab().playing && page.tab().frame > 100, `two errors at 100 play through: ${page.tab().frame}`);
  });
});

test('end matrix: Play on the last frame starts over from 0; a natural end reports the final position', () => {
  withPage('play-at-end', { clips: [A30] }, (page) => {
    page.open().settle();
    page.act('seek', 89);
    page.settle();
    page.act('playPause');
    page.advance(200);
    assert.ok(page.tab().playing);
    assert.ok(page.tab().frame < 10, `from the start: ${page.tab().frame}`);
    page.runUntil(() => !page.tab().playing, 5000, 'end');
    const pos = page.posted.filter((m) => m.type === 'pos').pop();
    assert.ok(pos && Math.abs(pos.t - pos.d) < 1e-9, `final position: ${JSON.stringify(pos)}`);
  });
});

test('end matrix: sound longer than the picture plays to the sound\'s end on the last picture, then Play restarts', () => {
  withPage('sound-longer', { clips: [A30], model: () => ({ audioExtraS: 1 }) }, (page) => {
    page.open().settle();
    page.act('seek', 80);
    page.settle();
    page.act('playPause');
    page.advance(800);
    const p = page.player();
    assert.ok(page.tab().playing, 'the sound goes on past the last picture');
    assert.strictEqual(p.currentFrame(), 89);
    page.runUntil(() => !page.tab().playing, 3000, 'sound end');
    page.settle();
    page.act('playPause');
    page.advance(200);
    assert.ok(page.tab().frame < 10, `starts over: ${page.tab().frame}`);
  });
});

// ---- held seeks, resume, goto, hide / show, wheel, rest ----

test('held seeks: a seek that never lands is taken over by the newest target after 8 s', () => {
  withPage('held-8s', { clips: [clip('A', 30, 300)], model: () => ({ seekBaseMs: 50 }) }, (page) => {
    page.open().settle();
    const p = page.player();
    // From now on this decoder's seeks never land (a dropped reply).
    const seekTime = p.seekTime;
    p.seekTime = (...a) => { seekTime(...a); p.loseSeek(); };
    page.act('seek', 100);
    page.act('seek', 120);
    const sent = () => seeksOf(p).map((s) => s.frame);
    assert.ok(!sent().includes(120), 'held while the first is on its way');
    page.advance(7000);
    assert.ok(!sent().includes(120), 'still held before 8 s');
    page.advance(1200);
    assert.strictEqual(sent().pop(), 120, 'sent after DEFER_MAX_MS');
    assert.strictEqual(page.tab().frame, 120, 'the bar kept the target all along');
  });
});

test('resume: a saved position lands once the clock knows its length, with the toast', () => {
  withPage('resume', { clips: [clip('A', 30, 300)], cfg: { savedPos: { t: 4, d: 10 } } }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 120);
    assert.strictEqual(page.player().currentFrame(), 120);
    assert.match(page.doc.getElementById('toast').textContent, /Resumed at/);
  });
});

test('goto: a frame link lands paused on its frame (1-based link, 0-based frame)', () => {
  withPage('goto', { clips: [clip('A', 30, 300)], cfg: { goto: { frame: 31 } } }, (page) => {
    page.open().settle();
    assert.strictEqual(page.tab().frame, 30);
    assert.strictEqual(page.tab().playing, false);
    assert.strictEqual(page.player().currentFrame(), 30);
  });
});

test('hide / show: hidden decoders stop their work; shown again they come back to the same picture', () => {
  withPage('hide-show', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.act('seek', 77);
    page.settle();
    const p = page.player();
    page.send({ type: 'setVisible', visible: false });
    page.settle();
    assert.deepStrictEqual(edgeOf(p, 'setHidden').map((e) => e.hidden), [true]);
    page.send({ type: 'setVisible', visible: true });
    page.settle();
    assert.deepStrictEqual(edgeOf(p, 'setHidden').map((e) => e.hidden), [true, false]);
    assert.strictEqual(p.currentFrame(), 77);
    assert.strictEqual(page.tab().frame, 77);
    page.act('playPause');
    page.advance(300);
    page.send({ type: 'setVisible', visible: false });
    page.advance(300);
    const hiddenAt = page.tab().frame;
    assert.strictEqual(page.tab().playing, false, 'auto-paused while hidden');
    page.send({ type: 'setVisible', visible: true });
    page.advance(300);
    assert.strictEqual(page.tab().playing, true, 'resumed on show');
    assert.ok(page.tab().frame >= hiddenAt);
  });
});

test('wheel-step burst: ten notches 30 ms apart count at once, decode one at a time, land on the newest', () => {
  withPage('wheel', { clips: [clip('A', 30, 300)], model: () => ({ seekBaseMs: 90, perFrameMs: 10, gop: 30 }) }, (page) => {
    page.open().settle();
    page.act('seek', 100);
    page.settle();
    const p = page.player();
    const n = seeksOf(p).length;
    for (let i = 0; i < 10; i++) { page.wheel(100); page.advance(30); }
    assert.strictEqual(page.tab().frame, 110);
    page.settle();
    const sent = seeksOf(p).slice(n);
    assert.ok(sent.every((s) => !s.whilePending), JSON.stringify(sent));
    assert.strictEqual(p.currentFrame(), 110);
    assert.strictEqual(page.bar().frame, 110);
  });
});

test('input once: a wheel notch and a key press each send one seek, also after the page boots again', () => {
  withPage('input-once', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.act('seek', 100);
    page.settle();
    for (const round of ['first boot', 'reboot']) {
      const p = page.player();
      const f = page.tab().frame;
      const n = seeksOf(p).length;
      page.wheel(100);
      page.settle();
      assert.deepStrictEqual([page.tab().frame, seeksOf(p).length - n], [f + 1, 1], `${round}: one notch, one seek`);
      page.doc.body.fire('keydown', { key: '.' });
      page.settle();
      assert.deepStrictEqual([page.tab().frame, seeksOf(p).length - n], [f + 2, 2], `${round}: one key, one seek`);
      if (round === 'first boot') page.reboot().open().settle();
    }
  });
});

test('pointer loss: a tile drag that loses its pointer commits no order and tells the host nothing', () => {
  withPage('pointer-loss', { clips: [clip('A', 30, 90), clip('B', 30, 90)], tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    const stage = page.dom.$('stage');
    const canvasOf = (id) => page.dom.$('cells').querySelector(`.cell[data-clip="${id}"] canvas`);
    const orders = () => page.posted.filter((m) => m.type === 'tileOrder').length;
    for (const loss of ['pointercancel', 'lostpointercapture']) {
      const sent = orders();
      canvasOf('A').fire('pointerdown', { button: 0, pointerId: 3, clientX: 100, clientY: 100 });
      stage.fire('pointermove', { pointerId: 3, clientX: 500, clientY: 100 });
      assert.ok(stage.classList.contains('tile-dragging'), `${loss}: lifted`);
      stage.fire(loss, { pointerId: 3 });
      stage.fire('pointerup', { pointerId: 3, clientX: 500, clientY: 100 });
      page.settle();
      assert.deepStrictEqual([page.tab().tiles, orders()], [['A', 'B'], sent], `${loss}: nothing moved`);
    }
  });
});

test('paused rest: settled, the page asks for no animation frame; the read-ahead keeps it awake until done', () => {
  withPage('rest', { clips: [clip('A', 30, 300)], model: () => ({ aheadMs: 600 }) }, (page) => {
    page.open().settle();
    page.act('seek', 100);
    page.runUntil(() => page.player().seekTarget === null, 1000);
    page.advance(100);
    assert.ok(!page.rested(), 'read-ahead under way: still ticking');
    page.settle();
    const f = page.clock.frames();
    page.advance(10000);
    assert.strictEqual(page.clock.frames(), f, 'no frame in 10 s at rest');
  });
});

test('dispose: no timer and no animation frame left behind', () => {
  let left = null;
  withPage('dispose', { clips: [clip('A', 30, 300)], model: () => ({ aheadMs: 5000, seekBaseMs: 400 }) }, (page) => {
    page.open();
    page.act('playPause');
    page.advance(500);
    page.act('seek', 10);
    page.dispose();
    left = { timers: page.clock.pending(), frames: page.clock.pendingFrames() };
  });
  assert.deepStrictEqual(left, { timers: 0, frames: 0 });
});

test('mount: play, dispose and boot again on the same page; one action per click, nothing left behind', () => {
  withPage('remount', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open();
    const bound = page.listenerDiff();
    assert.ok(bound.length > 50, `the page binds its view (${bound.length})`);
    page.dom.$('play').click();
    page.advance(300);
    assert.strictEqual(page.tab().playing, true, 'Play plays');
    assert.ok(page.player().isPlaying(), 'and the decoder runs');

    const first = page.app;
    page.reboot();
    assert.ok(first.isDisposed());
    assert.doesNotThrow(() => first.view.dispose(), 'the old view is down: its handle ends once');
    page.open();
    assert.deepStrictEqual(page.listenerDiff(), bound, 'the new page binds each listener once');
    const before = page.player().edge.filter((e) => e.op === 'play').length;
    page.dom.$('play').click();
    page.advance(300);
    assert.strictEqual(page.tab().playing, true, 'one click plays after the reboot');
    assert.strictEqual(page.player().edge.filter((e) => e.op === 'play').length, before + 1, 'and starts the decoder once');
    const sent = (type) => page.posted.filter((m) => m.type === type).length;
    const n = sent('neighbour');
    page.dom.$('capPrev').click();
    assert.strictEqual(sent('neighbour'), n + 1, 'one ‹ click, one neighbour');
    page.dom.$('play').click();
    page.settle();
    page.dispose();
    assert.deepStrictEqual(page.listenerDiff(), [], 'dispose gives back every listener of the page');
    assert.deepStrictEqual({ timers: page.clock.pending(), frames: page.clock.pendingFrames() }, { timers: 0, frames: 0 });
  });
});

test('mount: after a reboot the overlay shows the host\'s status again', () => {
  withPage('remount-overlay', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    const overlay = page.dom.$('overlay');
    assert.strictEqual(overlay.hidden, true, 'the video plays: no overlay');
    page.reboot();
    assert.strictEqual(overlay.hidden, false, 'the next page starts from the page markup');
    page.send({ type: 'status', text: 'Connecting…' });
    assert.strictEqual(overlay.hidden, false);
    assert.strictEqual(page.dom.$('message').textContent, 'Connecting…', 'the host\'s status shows');
    page.dispose();
  });
});

// ---- timing models: paused steps land on the named picture and the bar says it ----

const TIMINGS = {
  ntsc: { clip: clip('A', 30000 / 1001, 300), model: { ntsc: true } },
  msRound: { clip: clip('A', 30000 / 1001, 300), model: { ntsc: true, msRound: true } },
  startOffset: { clip: clip('A', 25, 250), model: { startT: 3600 } },
  gaps: { clip: clip('A', 25, 100), model: { gaps: [[20, 21], [50, 55]] } },
  vfr: { clip: clip('A', 30, 120), model: { vfr: [{ from: 30, to: 59, every: 2 }] } },
};
for (const [name, { clip: c, model }] of Object.entries(TIMINGS)) {
  test(`timing ${name}: every paused step shows a real picture and the bar says its frame`, () => {
    withPage(`timing-${name}`, { clips: [c], model: () => model }, (page) => {
      page.open().settle();
      const p = page.player();
      const frames = new Set(p.timing.pics.map((x) => frameAtOf(p.timing, x.t)));
      const keys = [...Array(70).fill('nextFrame'), ...Array(40).fill('prevFrame')];
      let last = page.tab().frame;
      for (const k of keys) {
        page.act(k);
        page.settle();
        const f = page.tab().frame;
        assert.strictEqual(p.currentFrame(), f, `${k}: bar ${f}, shown ${p.currentFrame()}`);
        assert.ok(frames.has(f), `${k}: frame ${f} is a picture`);
        assert.ok(k === 'nextFrame' ? f > last : f < last, `${k}: moved from ${last} to ${f}`);
        last = f;
      }
    });
  });
}

// ---- remote quality and adversary ----

test('remote quality: the quick picture ends the wait (no ring), the sharp one replaces it in place', () => {
  withPage('quality', { clips: [clip('A', 30, 300)], model: () => ({ quality: { quickMs: 60, sharpMs: 900 } }) }, (page) => {
    page.open().settle();
    page.act('seek', 150);
    let ring = 0;
    always(page, () => { ring += page.bar().loading; });
    page.settle();
    const pics = page.player().edge.filter((e) => e.ev === 'picture' && e.frame === 150);
    assert.deepStrictEqual(pics.map((e) => e.quality), ['quick', 'sharp']);
    assert.strictEqual(pics[1].replaces, pics[0].pts);
    assert.strictEqual(ring, 0);
    assert.strictEqual(page.tab().frame, 150);
  });
});

test('adversary: stale and duplicate replies keep the gen of their request and change nothing the page shows', () => {
  const model = () => ({ seekBaseMs: 60, adversary: { stale: 1, duplicate: 1 } });
  withPage('adversary', { clips: [clip('A', 30, 300)], seed: 5, model }, (page) => {
    page.open().settle();
    // Playing, every seek goes out at once (paused ones are held): the older requests' replies arrive late.
    page.act('playPause');
    for (const f of [10, 200, 30, 150]) { page.act('seek', f); page.advance(5); }
    page.act('playPause');
    page.act('seek', 150);
    page.settle();
    const p = page.player();
    const late = p.edge.filter((e) => e.ev === 'reply' && e.kind !== 'reply');
    assert.ok(late.some((e) => e.kind === 'stale') && late.some((e) => e.kind === 'duplicate'), 'the faults happened');
    for (const e of late) {
      assert.strictEqual(e.accepted, false, JSON.stringify(e));
      assert.deepStrictEqual(e.after, e.before, 'a dropped reply changes nothing');
    }
    assert.strictEqual(page.tab().frame, 150);
    assert.strictEqual(p.currentFrame(), 150);
  });
});

test('adversary: a stale reply after a newer request landed leaves the bar, the picture and the rest alone', () => {
  withPage('stale-after-landing', { clips: [clip('A', 30, 300)] }, (page) => {
    page.open().settle();
    page.act('seek', 40);
    page.settle();
    page.act('seek', 200);
    page.settle();
    const p = page.player();
    const before = { bar: page.bar(), tab: page.tab().frame, shown: p.shownT, count: p.shownCount };
    const frames = page.clock.frames();
    p.replayStale();
    page.settle();
    const reply = p.edge.filter((e) => e.ev === 'reply').pop();
    assert.strictEqual(reply.kind, 'stale');
    assert.ok(reply.gen < p.gen && reply.frame === 40, `the reply answers the older request: ${JSON.stringify(reply)}`);
    assert.strictEqual(reply.accepted, false);
    assert.deepStrictEqual({ bar: page.bar(), tab: page.tab().frame, shown: p.shownT, count: p.shownCount }, before);
    assert.ok(page.clock.frames() - frames <= 1, 'one wake, then rest');
  });
});

test('rate: the decoders get the rate, and play at it', () => {
  withPage('rate', { clips: [clip('A', 30, 600)] }, (page) => {
    page.open().settle();
    page.act('rateSet', 2);
    assert.strictEqual(edgeOf(page.player(), 'setRate').pop().rate, 2);
    page.act('playPause');
    page.advance(2000);
    assert.ok(Math.abs(page.tab().frame - 120) <= 3, `2x for 2 s: ${page.tab().frame}`);
  });
});

test('audio clock: Play holds the bar while the sound wakes (no ring), then the bar follows the audio clock\'s drift', () => {
  withPage('audio-clock', { clips: [clip('A', 30, 900)], model: () => ({ audio: { driftPpm: 5000, wakeMs: 250 } }) }, (page) => {
    page.open().settle();
    page.act('seek', 30);
    page.settle();
    page.act('playPause');
    let ring = 0;
    always(page, () => { ring += page.bar().loading; });
    page.advance(200);
    assert.strictEqual(page.player().playbackPhase(), 'waking');
    assert.strictEqual(page.tab().frame, 30, 'the bar holds while the sound wakes');
    page.advance(50 + 10000);
    assert.strictEqual(ring, 0, 'waking is not loading');
    // 10 s of audio at +5000 ppm: 10.05 s of media, 301.5 frames on from 30.
    assert.ok(Math.abs(page.tab().frame - 331) <= 1, `the bar follows the audio clock: ${page.tab().frame}`);
  });
});

// Found by the walks (S2a); fixed in S4: restartAtEnd reads the planner's pending target.
test('play at the end: Play while a seek away from the last frame decodes plays from the target of the seek', () => {
  withPage('play-at-end-pending', { clips: [A30], model: () => ({ seekBaseMs: 300 }) }, (page) => {
    page.open().settle();
    page.act('seek', 89);
    page.settle();
    page.act('seek', 50);
    page.advance(20);
    const p = page.player();
    assert.ok(p.seekTarget !== null, 'the seek to 50 is still on its way');
    const from = p.edge.length;
    page.act('playPause');
    const sent = p.edge.slice(from);
    const restart = sent.find((e) => e.op === 'seekTime' && e.t === 0) || null;
    const playAfter = !!restart && sent.some((e) => e.op === 'play' && e.seq > restart.seq);
    page.advance(400);
    expectOr(page.tab().frame >= 50, `plays from the target: ${page.tab().frame}`, { restart, playAfter });
  });
});

test('play at the end: Play after the seek away decoded but before its picture is drawn sends no seek to 0', () => {
  withPage('play-at-end-undrawn', { clips: [A30], model: () => ({ seekBaseMs: 30, drawLagMs: 300 }) }, (page) => {
    page.open().settle();
    page.act('seek', 89);
    page.settle();
    page.act('seek', 50);
    const p = page.player();
    for (let i = 0; i < 40 && p.seekTarget !== null; i++) page.advance(5);
    assert.ok(p.seekTarget === null && p.shownStale && p.currentFrame() === 89, `decoded, the last picture still shown: ${JSON.stringify([p.seekTarget, p.shownStale, p.currentFrame(), p.shownT])}`);
    const from = p.edge.length;
    page.act('playPause');
    const restart = p.edge.slice(from).find((e) => e.op === 'seekTime' && e.t === 0) || null;
    assert.strictEqual(restart, null, `no restart from 0: ${JSON.stringify(restart)}`);
    page.advance(600);
    assert.ok(page.tab().frame >= 50, `plays from the target: ${page.tab().frame}`);
  });
});

test('Compare: Play where the clock tile is outside its clip (offset) moves the timeline', () => {
  const clips = [clip('A', 30, 120), clip('B', 30, 90)];
  withPage('clock-outside', { clips, tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.commit((ws) => S.setOffset(ws, 'B', -10), 'offset B -10');
    page.act('setClock', 'B');
    page.act('seek', 0);
    page.settle();
    page.act('playPause');
    page.advance(1000);
    assert.ok(page.tab().playing);
    assert.ok(page.tab().frame >= 20, `the timeline moves: ${page.tab().frame}`);
    assert.ok(page.player('B').isPlaying(), 'the clock plays once it is inside its clip');
    assert.strictEqual(page.player('B').currentFrame(), oracle(page, clips, 'B'), 'the clock shows its frame');
  });
});

test('Compare: a Loop wrap to 0 with the clock tile outside its clip plays on', () => {
  const clips = [clip('A', 30, 120), clip('B', 30, 90)];
  withPage('clock-outside-loop', { clips, tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.commit((ws) => S.setOffset(ws, 'B', -10), 'offset B -10');
    page.act('setClock', 'B');
    page.act('loop');
    page.act('seek', 80);
    page.settle();
    page.act('playPause');
    page.runUntil(() => page.tab().frame < 10, 3000, 'wrapped to the start');
    page.runUntil(() => page.tab().frame >= 20, 1500, 'the timeline moves after the wrap');
    assert.ok(page.tab().playing && page.player('B').isPlaying(), 'the clock plays again inside its clip');
    assert.ok(page.player('A').isPlaying(), 'the follower plays');
  });
});

test('Compare: a follower stays on the shared frame between paced frame advances', () => {
  const clips = [clip('A', 30, 120), clip('B', 30, 90)];
  withPage('clock-outside-fractional', { clips, tiles: ['A', 'B'], vsync: { vsyncMs: 25 } }, (page) => {
    page.open().settle();
    page.commit((ws) => S.setOffset(ws, 'B', -10), 'offset B -10');
    page.act('setClock', 'B');
    page.act('seek', 0);
    page.settle();
    page.act('playPause');
    page.advance(50); // First tick anchors the pacer. The second is 0.75 frames later.
    assert.strictEqual(page.tab().frame, 0);
    assert.strictEqual(page.player('A').currentFrame(), 0, 'the follower stays on the published frame');
    page.advance(25);
    assert.strictEqual(page.tab().frame, 1);
    assert.strictEqual(page.player('A').currentFrame(), 1, 'the follower advances with the shared frame');
  });
});

test('Compare: a seek while the clock tile is outside its clip paces on from the new frame', () => {
  const clips = [clip('A', 30, 120), clip('B', 30, 90)];
  withPage('clock-outside-seek', { clips, tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.commit((ws) => S.setOffset(ws, 'B', -40), 'offset B -40');
    page.act('setClock', 'B');
    page.act('seek', 0);
    page.settle();
    page.act('playPause');
    page.advance(300);
    const before = page.tab().frame;
    assert.ok(before >= 6 && before <= 12, `paced at about 30 fps: ${before}`);
    page.act('seek', 2);
    page.advance(1000 / 60);
    assert.ok(page.tab().frame <= 3, `the seek stands: ${page.tab().frame}`);
    page.advance(500);
    assert.ok(page.tab().frame >= 14 && page.tab().frame <= 19, `paced from the seek: ${page.tab().frame}`);
    assert.ok(!page.player('B').isPlaying(), 'the clock stays outside its clip');
    assert.ok(page.player('A').isPlaying(), 'the follower plays');
    const lag = oracle(page, clips, 'A') - page.player('A').currentFrame();
    assert.ok(lag >= 0 && lag <= 1, `the follower shows the paced frame: ${lag}`);
  });
});

// ---- decoder handoffs and visibility ----

test('restore: a step made while a restarted decoder reopens survives the restore', () => {
  withPage('known-restore-step', { clips: [clip('A', 30, 300)], model: () => ({ seekBaseMs: 200 }) }, (page) => {
    page.open().settle();
    page.act('seek', 100);
    page.settle();
    page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
    page.advance(40);
    assert.strictEqual(page.player().firstShown, false, 'the new decoder is still opening');
    page.act('nextFrame');
    page.act('nextFrame');
    const intent = page.tab().frame;
    assert.strictEqual(intent, 102, 'the bar keeps the step');
    page.settle();
    const after = page.tab().frame;
    expectOr(after === 102 && page.player().currentFrame() === 102, `the step stands: bar ${after}`,
      { intent, after, shown: page.player().currentFrame() });
  });
});

test('restore: a pause made while a restarted decoder reopens survives the restore', () => {
  withPage('known-restore-pause', { clips: [clip('A', 30, 300)], model: () => ({ seekBaseMs: 200 }) }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(500);
    page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
    page.advance(40);
    assert.strictEqual(page.player().firstShown, false, 'the new decoder is still opening');
    page.act('playPause');
    const pausedBefore = !page.tab().playing;
    assert.ok(pausedBefore, 'the pause is taken at once');
    page.advance(1000);
    expectOr(!page.tab().playing, 'the pause stands',
      { pausedBefore, playingAfter: page.tab().playing, newDecoderPlays: page.player().isPlaying() });
  });
});

test('resume on show: the last picture of a sound tail does not restart from 0 over the re-seek after show', () => {
  withPage('known-resume-at-end', { clips: [A30], model: () => ({ audioExtraS: 0.5, seekBaseMs: 100 }) }, (page) => {
    page.open().settle();
    page.act('seek', 85);
    page.settle();
    page.act('playPause');
    page.advance(250);
    const p = page.player();
    assert.ok(page.tab().playing && p.currentFrame() === 89, 'playing the sound past the last picture');
    page.send({ type: 'setVisible', visible: false });
    page.advance(100);
    assert.strictEqual(page.tab().playing, false, 'auto-paused while hidden');
    const from = p.edge.length;
    page.send({ type: 'setVisible', visible: true });
    const sent = p.edge.slice(from);
    const reseek = sent.find((e) => e.ev === 'request') || null;
    const restart = sent.find((e) => e.op === 'seekTime' && e.t === 0) || null;
    const playAfter = !!restart && sent.some((e) => e.op === 'play' && e.seq > restart.seq);
    expectOr(!restart || !restart.whilePending, `a second seek over the re-seek after show: ${JSON.stringify(restart)}`,
      { reseek, restart, playAfter });
  });
});

test('dispose: the hide timer of a toast does not outlive the page', () => {
  let leaks = null;
  withPage('known-toast', { clips: [A30] }, (page) => {
    page.open().settle();
    page.act('rateSet', 2);
    page.dispose();
    leaks = page.leaks();
  });
  expectOr(!leaks.timers && !leaks.frames, `left after dispose: ${JSON.stringify(leaks)}`, leaks);
});

test('dispose during a speed drag: the drag ends and the page gives back every listener', () => {
  let left = null;
  let leaks = null;
  withPage('speed-drag-dispose', { clips: [A30] }, (page) => {
    page.open().settle();
    const $ = (id) => page.doc.getElementById(id);
    $('rate').click();
    const slider = $('speedSlider');
    page.dom.setRect(slider, { left: 0, top: 400, width: 375, height: 4 });
    slider.fire('pointerdown', { button: 0, pointerId: 9, clientX: 300, clientY: 402 });
    assert.ok(page.ui.dragState && slider.hasPointerCapture(9), 'the drag started');
    assert.ok(Math.abs(page.ui.getPrefs().rate - 1) > 1e-9, `the drag moved the speed: ${page.ui.getPrefs().rate}`);
    page.dispose();
    left = page.listenerDiff();
    leaks = page.leaks();
  });
  assert.deepStrictEqual(left, [], 'dispose gives back every listener, the drag\'s too');
  expectOr(!leaks.timers && !leaks.frames, `left after dispose: ${JSON.stringify(leaks)}`, leaks);
});

// ---- the clip's length on the bar ----

/** The bar's length facts: the slider's extent, the frame readout, the frame it rests on. */
const lengthOf = (page) => {
  const seek = page.dom.$('seek');
  return { max: seek.getAttribute('max'), dur: page.dom.$('dur').textContent, frame: page.tab().frame, shown: page.bar().frame };
};

/** The readout in frame numbers, as the user picks it: clock, timecode, frame. */
const frameReadout = (page) => { page.act('cycleTime'); page.act('cycleTime'); page.settle(); return page; };

test('a one-frame clip has one frame: the readout says 1, and no step, seek or End passes frame 0', () => {
  withPage('one-frame', { clips: [clip('A', 30, 1)] }, (page) => {
    page.open().settle();
    frameReadout(page);
    assert.deepStrictEqual(lengthOf(page), { max: '0', dur: '/ 1', frame: 0, shown: 0 }, 'opened');
    for (const [name, ...args] of [['nextFrame'], ['seek', 5], ['end'], ['skip', 1], ['seekTenth', 9]]) {
      page.act(name, ...args);
      page.settle();
      assert.deepStrictEqual(lengthOf(page), { max: '0', dur: '/ 1', frame: 0, shown: 0 }, name);
    }
  });
});

test('the length on the bar: a two-frame clip has two, an unknown length keeps the bar usable', () => {
  withPage('two-frames', { clips: [clip('A', 30, 2)] }, (page) => {
    page.open().settle();
    frameReadout(page);
    page.act('end');
    page.settle();
    assert.deepStrictEqual(lengthOf(page), { max: '1', dur: '/ 2', frame: 1, shown: 1 });
  });
  withPage('unknown-length', { clips: [clip('A', 30, 0)] }, (page) => {
    page.open().settle();
    frameReadout(page);
    const known = lengthOf(page);
    assert.ok(Number(known.max) >= 1, `an unknown length is not taken for one frame: ${JSON.stringify(known)}`);
    page.act('seek', 1);
    page.settle();
    assert.strictEqual(page.tab().frame, 1, 'a seek past frame 0 still lands');
  });
});

done();
