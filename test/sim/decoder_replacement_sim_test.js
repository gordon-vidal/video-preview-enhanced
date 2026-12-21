'use strict';
// A decoder replaced for the same clip (media/page/ over FakeDecoderPort, the host's 'libav' message): the movement
// asked for and not landed resumes on the new decoder exactly once, from the picture already confirmed, under the
// controls asked last. A new clip in the slot starts over, and the retired decoder's late callbacks change nothing.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('decoder_replacement_sim');

/** 300 pictures at 30 fps, labelled 0..299, each cold seek 200 ms. */
const CLIP = { id: 'A', name: 'a.mp4', fps: 30, frames: 300, width: 1280, height: 720 };
const seek = (frame) => ({ type: 'seekFrame', frame });
const step = (frames) => ({ type: 'step', frames });
const run = (page, ...cmds) => { for (const c of cmds) page.ui.bridge.run([c]); };
const replace = (page) => page.send({ type: 'libav', clipId: 'A', meta: { native: false } });

/** The clip's pictures, from a model: gaps, dense runs (two pictures, one label) and all. */
const CLIPS = {
  'CFR': {},
  'a gap around 100': { gaps: [[99, 99], [101, 101]] },
  'dense VFR around 100': { dense: [[99, 102]] },
};

/** Boots the page on `clips` with a hook on every decoder made: `made` lists them, newest last, with their hooks. */
function replacementPage(name, o, fn) {
  const made = [];
  const bootEnv = (env) => ({
    ...env,
    createPlayer: (spec, host, hooks) => {
      const p = env.createPlayer(spec, host, hooks);
      made.push({ p, hooks });
      return p;
    },
  });
  withPage(name, { clips: [CLIP], model: () => ({ seekBaseMs: 200 }), ...o, bootEnv }, (page) => fn(page, made));
}

/**
 * Where a decoder resumed: the picture on stage when Play reached it (its time and label), and whether any picture
 * past it was shown first. Null when it never played.
 */
function resumed(p) {
  const playAt = p.edge.findIndex((e) => e.op === 'play');
  if (playAt < 0) return null;
  const before = p.edge.slice(0, playAt).filter((e) => e.ev === 'picture');
  const last = before.at(-1);
  return last ? { pts: last.pts, frame: last.frame, overshot: before.some((e) => e.pts > last.pts + 1e-9) } : null;
}

/** The moves a decoder heard: seeks and the pictures its steps asked for in all. */
const movesOf = (p) => ({
  seeks: p.edge.filter((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping)).length,
  steps: p.edge.filter((e) => e.op === 'stepFrame').reduce((n, e) => n + e.steps, 0),
});

/** The picture `k` places after `from` in the clip's own list: an oracle that knows no player. */
const oracle = (p, from, k) => {
  const pics = p.timing.pics;
  const i = pics.findIndex((x) => x.i === from);
  return pics[Math.min(pics.length - 1, i + k)].t - p.timing.startT;
};

/** When, between Seek 100, Next, Next, Play and the landings, the decoder is replaced (null: never). */
const WHEN = {
  'at once': (page) => replace(page),
  'while an earlier replacement still opens': (page) => replace(page),
  'behind a held seek': (page) => replace(page),
  'once 100 landed, +2 on its way': (page, made) => {
    page.runUntil(() => made.at(-1).p.edge.some((e) => e.ev === 'picture' && e.frame === 100), 2000, '100 lands');
    replace(page);
  },
  'once 100 and +1 landed, +1 on its way': (page) => replace(page),
};

/** Seek 100, Next, Next, Play with the decoder replaced `when`; returns the decoder that played and where it resumed. */
function seekStepsPlay(page, made, when, { cached = false } = {}) {
  if (when === 'while an earlier replacement still opens') replace(page);
  if (when === 'behind a held seek') run(page, seek(50));
  /** Until the picture `k` after 100 is on stage. */
  const lands = (k) => {
    const p = made.at(-1).p;
    const t = oracle(p, 100, k) + p.timing.startT;
    page.runUntil(() => p.edge.some((e) => e.ev === 'picture' && Math.abs(e.pts - t) < 1e-9) && page.rested(), 2000, `+${k} lands`);
  };
  if (when === 'once 100 and +1 landed, +1 on its way') {
    run(page, seek(100));
    lands(0);
    run(page, step(1));
    lands(1);
    run(page, step(1));
  } else run(page, seek(100), step(1), step(1));
  page.act('playPause');
  const replacedFrom = made.length;
  if (when) WHEN[when](page, made);
  if (when && !cached) assert.strictEqual(made.length, replacedFrom + 1, 'replaced');
  const p = made.at(-1).p;
  page.runUntil(() => p.playing && page.tab().frame > 106, 4000, 'plays on');
  return { p, at: resumed(p) };
}

for (const [clipName, model] of Object.entries(CLIPS)) {
  const o = { model: () => ({ seekBaseMs: 200, ...model }) };
  let plain = null;
  test(`${clipName}: Seek 100, Next, Next, Play without a replacement resumes on the picture two after 100`, () => {
    replacementPage(`plain-${clipName}`, o, (page, made) => {
      page.open().settle();
      const { p, at } = seekStepsPlay(page, made, null);
      assert.ok(at && !at.overshot, 'plays from where the steps landed');
      assert.ok(Math.abs(at.pts - oracle(p, 100, 2)) < 1e-9, `on the clip's own picture two after 100: ${at.pts}`);
      plain = at;
    });
  });
  for (const when of Object.keys(WHEN)) {
    // The fake shows the next picture within a quarter frame of the one a lone +1 asks for: a dense pair's second
    // picture is reached by the real decoders only (test/engine/frames_pts_step.js).
    if (model.dense && when.startsWith('once 100 and +1')) continue;
    test(`${clipName}: Seek 100, Next, Next, Play, replaced ${when}: the new decoder resumes on the same picture, once`, () => {
      replacementPage(`replace-${clipName}-${when}`, o, (page, made) => {
        page.open().settle();
        const { p, at } = seekStepsPlay(page, made, when);
        assert.ok(at, 'the new decoder plays');
        assert.ok(!at.overshot, `nothing past the resumed picture first: ${p.edge.filter((e) => e.ev === 'picture').map((e) => e.frame).join(' ')}`);
        assert.ok(Math.abs(at.pts - oracle(p, 100, 2)) < 1e-9, `on the clip's own picture two after 100 (${at.frame} at ${at.pts})`);
        assert.ok(plain && Math.abs(at.pts - plain.pts) < 1e-9, 'the picture the uninterrupted run played from');
        const owed = when.startsWith('once 100 and +1') ? 1 : 2;
        assert.deepStrictEqual(movesOf(p), { seeks: 1, steps: owed }, `one seek to the base, the steps owed once: ${JSON.stringify(p.edge.filter((e) => e.op).map((e) => [e.op, e.frame ?? e.t ?? e.steps]))}`);
      });
    });
  }
}

// ---- a cache hit: the moves land from the old decoder's memory, slowly ----

for (const when of ['at once', 'once 100 landed, +2 on its way']) {
  test(`cache hit: at 98, Seek 100, Next, Next, Play, replaced ${when}: resumes on 102`, () => {
    replacementPage(`cached-${when}`, { model: () => ({ seekBaseMs: 200, cacheMs: 150 }) }, (page, made) => {
      page.open().settle();
      run(page, seek(98));
      page.settle();
      const old = made.at(-1).p;
      const from = old.edge.length;
      const { p, at } = seekStepsPlay(page, made, when);
      const served = old.edge.slice(from);
      assert.ok(!served.some((e) => e.ev === 'request'), 'the old decoder had it all in memory, decoding nothing');
      if (when !== 'at once') assert.ok(served.some((e) => e.ev === 'picture' && e.frame === 100), 'and showed 100');
      assert.deepStrictEqual([at.frame, at.overshot], [102, false]);
      assert.deepStrictEqual(movesOf(p), { seeks: 1, steps: 2 });
    });
  });
}

// ---- the latest controls, not the ones at the replacement ----

test('Seek 100, Next, Next, Play, replaced, then Pause while it opens: rests on 102, paused', () => {
  replacementPage('replace-then-pause', {}, (page, made) => {
    page.open().settle();
    run(page, seek(100), step(1), step(1));
    page.act('playPause');
    replace(page);
    page.act('playPause');
    page.settle();
    const p = made.at(-1).p;
    assert.deepStrictEqual([page.tab().frame, p.currentFrame(), p.playing], [102, 102, false]);
    assert.deepStrictEqual(movesOf(p), { seeks: 1, steps: 2 });
  });
});

// ---- the same slot, a new clip: the old request goes with the old clip ----

test('a new clip in the slot while Seek 100, Next, Next, Play is owed: the new clip opens on its own, nothing replayed', () => {
  replacementPage('new-clip', {}, (page, made) => {
    page.open().settle();
    run(page, seek(100), step(1), step(1));
    page.act('playPause');
    replace(page);
    const retired = made.at(-1);
    page.send({ type: 'replaceTile', oldId: 'A', clip: { id: 'B', name: 'b.mp4', fps: 30, frames: 300, width: 1280, height: 720 } });
    page.runUntil(() => page.tab().tiles[0] === 'B' && page.player('B')?.firstShown, 2000, 'B opens');
    page.advance(1000);
    const b = page.player('B');
    assert.ok(b && made.at(-1).p === b, 'a decoder for the new clip');
    assert.strictEqual(movesOf(b).steps, 0, 'the old clip\'s steps never reach the new one');
    assert.ok(!b.edge.some((e) => e.op === 'seekTime' && Math.abs(e.t - 100 / 30) < 1e-6), 'nor its seek to 100');
    assert.ok(retired.p.disposed, 'the old clip\'s decoder is gone');
  });
});

// ---- the retired decoder's late callbacks ----

test('a retired decoder\'s late pictures, end, failure and sound callbacks, delayed, repeated and reordered, change nothing', () => {
  replacementPage('retired-callbacks', {}, (page, made) => {
    page.open().settle();
    run(page, seek(100), step(1), step(1));
    page.act('playPause');
    const retired = made.at(-1);
    replace(page);
    const fresh = made.at(-1).p;
    const before = { tab: page.tab().frame, edge: fresh.edge.length, ops: retired.p.edge.length, toasts: page.toasts.length };
    const late = [
      () => retired.hooks.onEnded({ natural: true }),
      () => retired.hooks.onFrame(250),
      () => retired.hooks.onAudioBlocked(true),
      () => retired.hooks.onFrame(40),
      () => retired.hooks.onEnded({ natural: false, stopped: true }),
      () => retired.hooks.onFrame(250),
      () => retired.hooks.onEnded({ error: true }),
      () => retired.hooks.onAudioBlocked(true),
    ];
    for (const cb of late) { cb(); page.advance(5); }
    assert.strictEqual(page.tab().frame, before.tab, 'no position change');
    assert.strictEqual(page.tab().playing, true, 'no completion: still playing');
    assert.deepStrictEqual(fresh.edge.slice(before.edge).filter((e) => e.op === 'pause'), [], 'the new decoder is not paused by them');
    page.runUntil(() => fresh.playing && page.tab().frame > 106, 4000, 'plays on');
    assert.deepStrictEqual([resumed(fresh).frame, movesOf(fresh)], [102, { seeks: 1, steps: 2 }]);
    assert.deepStrictEqual(retired.p.edge.slice(before.ops).filter((e) => e.op || e.ev === 'picture'), [],
      'the retired decoder hears nothing and draws nothing');
    assert.strictEqual(page.app.playerSession.transport.peek().audioBlocked, false, 'no sound blocked by it');
  });
});

// ---- disposal mid-operation ----

test('the page disposed while the new decoder opens with moves owed: no timer, frame or listener left, nothing heard after', () => {
  replacementPage('dispose-mid', {}, (page, made) => {
    page.open().settle();
    run(page, seek(100), step(1), step(1));
    page.act('playPause');
    replace(page);
    page.advance(30);
    const fresh = made.at(-1).p;
    page.dispose();
    const heard = fresh.edge.length;
    page.advance(2000);
    assert.deepStrictEqual(page.leaks(), { timers: 0, frames: 0, global: [] });
    assert.deepStrictEqual(page.listenerDiff(), []);
    assert.strictEqual(fresh.edge.slice(heard).filter((e) => e.op && e.op !== 'dispose').length, 0);
  });
});

// ---- a hide while a seek is on its way: the replacement still owes that seek, then the steps ----

const visible = (page, v) => page.send({ type: 'setVisible', visible: v });
for (const [name, order] of [['hide, replace, show', ['hide', 'replace', 'show']], ['hide, show, replace', ['hide', 'show', 'replace']]]) {
  test(`at 20, seek 100, Next, Next, ${name}: rests on 102`, () => {
    replacementPage(`hidden-replace-${name}`, {}, (page, made) => {
      page.open().settle();
      run(page, seek(20));
      page.settle();
      run(page, seek(100), step(1), step(1));
      for (const o of order) {
        if (o === 'replace') replace(page);
        else visible(page, o === 'show');
        page.advance(20);
      }
      page.settle();
      const p = made.at(-1).p;
      assert.deepStrictEqual([page.tab().frame, p.currentFrame()], [102, 102]);
      assert.deepStrictEqual(movesOf(p), { seeks: 1, steps: 2 });
    });
  });
}

// Play while hidden waits for the seek on its way: a gap at 101, so seek 101 forward lands on 102 on any decoder.
for (const order of [['hide', 'play', 'replace', 'show'], ['hide', 'play', 'show', 'replace']]) {
  test(`at 20, a slow seek 101 over a gap, ${order.join(', ')}: plays from 102, never from 20`, () => {
    replacementPage(`hidden-play-${order.join('-')}`, { model: () => ({ seekBaseMs: 1000, gaps: [[101, 101]] }) }, (page, made) => {
      page.open().settle();
      run(page, seek(20));
      page.settle();
      run(page, seek(101));
      for (const o of order) {
        if (o === 'replace') replace(page);
        else if (o === 'play') page.act('playPause');
        else visible(page, o === 'show');
        page.advance(20);
      }
      const p = made.at(-1).p;
      page.runUntil(() => p.playing && page.tab().frame > 104, 4000, 'plays on');
      // A replacement plays with its seek (a playing seek): it plays from the first picture after that seek.
      const seekAt = p.edge.findLastIndex((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping));
      const first = p.edge.slice(seekAt + 1).find((e) => e.ev === 'picture');
      assert.ok(seekAt >= 0 && p.edge.slice(seekAt).some((e) => e.op === 'play'), 'seeks, then plays');
      assert.strictEqual(first?.frame, 102, `plays from 102, not ${first?.frame}`);
    });
  });
}

/** The first picture a decoder showed after its last seek, once it played: where Play started. */
const playedFrom = (p) => {
  const seekAt = p.edge.findLastIndex((e) => e.op === 'seekFrame' || (e.op === 'seekTime' && !e.stepping));
  assert.ok(seekAt >= 0 && p.edge.slice(seekAt).some((e) => e.op === 'play'), 'seeks, then plays');
  return p.edge.slice(seekAt + 1).find((e) => e.ev === 'picture')?.frame;
};

// A seek held behind another keeps the way it lands when Play sends it at once: a gap at 101, forward lands on 102.
for (const replaced of [false, true]) {
  test(`at 20, seek 50, seek 101 held over a gap, Play${replaced ? ', replaced' : ''}: plays from 102`, () => {
    replacementPage(`held-play-${replaced}`, { model: () => ({ seekBaseMs: 1000, gaps: [[101, 101]] }) }, (page, made) => {
      page.open().settle();
      run(page, seek(20));
      page.settle();
      run(page, seek(50), seek(101));
      page.act('playPause');
      if (replaced) replace(page);
      page.advance(20);
      const p = made.at(-1).p;
      page.runUntil(() => p.playing && page.tab().frame > 104, 4000, 'plays on');
      assert.strictEqual(playedFrom(p), 102);
    });
  });
}

// A speed change keeps a replacement's playing seek on its way: the next replacement still owes it.
for (const change of [['rateSet', 2], ['loop']]) {
  test(`at 20, a slow seek 101 over a gap, Play, replaced, ${change[0]}, replaced: plays from 102`, () => {
    replacementPage(`playing-seek-${change[0]}`, { model: () => ({ seekBaseMs: 1000, gaps: [[101, 101]] }) }, (page, made) => {
      page.open().settle();
      run(page, seek(20));
      page.settle();
      run(page, seek(101));
      page.act('playPause');
      replace(page);
      const first = made.at(-1).p;
      page.runUntil(() => first.edge.some((e) => e.op === 'play'), 2000, 'the replacement plays with its seek');
      assert.ok(!first.edge.some((e) => e.ev === 'picture' && e.frame > 20), 'that seek is still on its way');
      page.act(...change);
      page.advance(20);
      replace(page);
      page.advance(20);
      const p = made.at(-1).p;
      page.runUntil(() => p.playing && page.tab().frame > 104, 4000, 'plays on');
      assert.strictEqual(playedFrom(p), 102);
    });
  });
}

// ---- metadata retimes while a replacement opens ----

/** The decoder learns a rate: what media/engine.js reports while it measures the stream, and the page hears. */
const learnRate = (d, fps) => { d.p.fps = fps; d.p.meta = { ...d.p.meta, fps }; d.hooks.onMeta(); };

test('a same-clip restart retimed 35 -> 18.158 -> 30 fps while it opens keeps the steps owed: 102, Next, Next rests on 104', () => {
  replacementPage('retime-restart', { model: () => ({ seekBaseMs: 200, openMs: 300 }) }, (page, made) => {
    page.open().settle();
    run(page, seek(102));
    page.settle();
    run(page, step(1), step(1));
    replace(page);
    const d = made.at(-1);
    for (const fps of [35, 18.158, 30]) { learnRate(d, fps); page.advance(20); }
    page.settle();
    assert.deepStrictEqual([page.tab().frame, d.p.currentFrame(), page.tab().fps], [104, 104, 30]);
  });
});

test('a cold open measured 35 -> 60 -> 30 fps before its first picture: Seek 60, Next, Next rests two after the tab\'s request', () => {
  const clip = { ...CLIP, fps: 35, frames: 350 };
  replacementPage('provisional-cold', { clips: [clip], model: () => ({ seekBaseMs: 200, openMs: 400, fps: 30, frames: 300 }) }, (page, made) => {
    page.send({ type: 'open' });
    page.advance(30);
    const d = made.at(-1);
    assert.strictEqual(d.p.firstShown, false, 'no picture yet');
    run(page, seek(60), step(1), step(1));
    learnRate(d, 60);
    page.advance(20);
    learnRate(d, 30);
    const asked = page.tab().frame;
    page.settle();
    assert.deepStrictEqual([page.tab().fps, page.tab().frame, d.p.currentFrame()], [30, asked + 2, asked + 2]);
  });
});

// ---- a seek to a label without a picture keeps the way it lands across a replacement ----

// Steps count pictures: two after 102 is 104, two after 100 (101 has none) is 103.
for (const [name, start, want] of [['forward from 20 lands on 102', 20, 104], ['back from 200 lands on 100', 200, 103]]) {
  for (const retime of [false, true]) {
    test(`a gap at 101: seek 101 ${name}, Next, Next, replaced at once${retime ? ', retimed 35 -> 30 fps while it opens' : ''}: rests on ${want}`, () => {
      replacementPage(`gap-land-${start}-${retime}`, { model: () => ({ seekBaseMs: 200, openMs: 300, gaps: [[101, 101]] }) }, (page, made) => {
        page.open().settle();
        run(page, seek(start));
        page.settle();
        run(page, seek(101), step(1), step(1));
        replace(page);
        const d = made.at(-1);
        if (retime) for (const fps of [35, 30]) { learnRate(d, fps); page.advance(20); }
        page.settle();
        assert.deepStrictEqual([page.tab().frame, d.p.currentFrame()], [want, want]);
        assert.deepStrictEqual(movesOf(d.p), { seeks: 1, steps: 2 });
      });
    });
  }
}

// ---- a seek asked while the replacement still opens lands the way it was asked ----

// The new decoder has landed nothing: the way comes from the request before it (50 or 150), not from the decoder.
for (const [name, start, mid, want] of [['forward from 50 lands on 102', 20, 50, 102], ['back from 150 lands on 100', 200, 150, 100]]) {
  for (const then of ['paused', 'Play', 'retimed 35 -> 30 fps']) {
    test(`a gap at 101: seek ${mid}, replaced, seek 101 ${name} while it opens, ${then}`, () => {
      replacementPage(`opening-seek-${start}-${then}`, { model: () => ({ seekBaseMs: 500, openMs: 400, gaps: [[101, 101]] }) }, (page, made) => {
        page.open().settle();
        run(page, seek(start));
        page.settle();
        run(page, seek(mid));
        replace(page);
        page.advance(20);
        const d = made.at(-1);
        assert.strictEqual(d.p.firstShown, false, 'still opening');
        run(page, seek(101));
        if (then === 'Play') {
          page.act('playPause');
          page.runUntil(() => d.p.playing && Math.abs(page.tab().frame - want) > 2, 6000, 'plays on');
          assert.strictEqual(playedFrom(d.p), want);
          return;
        }
        if (then !== 'paused') for (const fps of [35, 30]) { learnRate(d, fps); page.advance(20); }
        page.settle();
        assert.deepStrictEqual([page.tab().frame, d.p.currentFrame()], [want, want]);
      });
    });
  }
}

test('a gap at 101: seek 50, replaced, seek 101 while it opens, Next, Next: rests two pictures after 102', () => {
  replacementPage('opening-seek-steps', { model: () => ({ seekBaseMs: 500, openMs: 400, gaps: [[101, 101]] }) }, (page, made) => {
    page.open().settle();
    run(page, seek(20));
    page.settle();
    run(page, seek(50));
    replace(page);
    page.advance(20);
    const d = made.at(-1);
    run(page, seek(101), step(1), step(1));
    page.settle();
    assert.deepStrictEqual([page.tab().frame, d.p.currentFrame()], [104, 104]);
    assert.deepStrictEqual(movesOf(d.p), { seeks: 1, steps: 2 });
  });
});

done();
