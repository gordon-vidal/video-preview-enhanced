'use strict';
// Ordered navigation on the production page (media/page/ over FakeDecoderPort): a seek and the steps after it keep
// their order through every batching boundary, and a rate or loop change on the way never drops or reorders them.
const assert = require('assert');
const fc = require('fast-check');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('navigation_sim');

const clip = (id, fps, frames) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
/** 300 pictures at 30 fps, labelled 0..299, each seek 200 ms (cold) or `cacheMs` (cached). */
const CLIP = clip('A', 30, 300);

/** Where the page rests: the tab's frame and the clock decoder's picture. */
const restsOn = (page) => [page.tab().frame, page.player().currentFrame()];

const CONTROLS = {
  rate: { act: ['rateSet', 2], op: 'setRate', value: (e) => e.rate, want: 2 },
  loop: { act: ['loop'], op: 'setLoop', value: (e) => e.loop, want: true },
};

/**
 * Boots the clip paused on `start` with 200 ms seeks; `model` adds to the fake decoder's timing; `reopen` swaps in a
 * new decoder that is still opening (cold: every move waits for its first picture).
 */
const navPage = (name, fn, { start = 0, model = {}, reopen = false } = {}) =>
  withPage(name, { clips: [CLIP], model: () => ({ seekBaseMs: 200, ...model }) }, (page) => {
    page.open().settle();
    if (start) {
      page.act('seek', start);
      page.settle();
      assert.deepStrictEqual(restsOn(page), [start, start], `rests on ${start} first`);
    }
    if (reopen) {
      page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
      page.advance(40);
      assert.strictEqual(page.player().firstShown, false, 'the new decoder is still opening');
    }
    fn(page);
  });

const step = (frames) => ({ type: 'step', frames });
const seek = (frame) => ({ type: 'seekFrame', frame });
/** How the commands arrive: one at a time at once, each after the last settled, or in one landing of the bridge. */
const ARRIVALS = {
  quick: (page, cmds) => { for (const c of cmds) page.ui.bridge.run([c]); },
  settled: (page, cmds) => { for (const c of cmds) { page.ui.bridge.run([c]); page.settle(); } },
  batched: (page, cmds) => page.ui.bridge.run(cmds),
};
/** Cached: a picture in the decoded run shows at once; slow cache: it still takes 150 ms. */
const MODELS = { cached: {}, 'slow cache': { cacheMs: 150 } };

const CASES = [
  { name: 'at 298, Next, Next, Back', start: 298, cmds: [step(1), step(1), step(-1)], want: 298 },
  { name: 'at 1, Back, Back, Next', start: 1, cmds: [step(-1), step(-1), step(1)], want: 1 },
  { name: 'at 299, Next, Back, Back', start: 299, cmds: [step(1), step(-1), step(-1)], want: 297 },
  { name: 'at 0, Back, Next, Next', start: 0, cmds: [step(-1), step(1), step(1)], want: 2 },
  { name: 'at 299, Next, Back, Seek 299', start: 299, cmds: [step(1), step(-1), seek(299)], want: 299 },
  { name: 'at 0, Back, Next, Seek 0', start: 0, cmds: [step(-1), step(1), seek(0)], want: 0 },
  { name: 'held seeks: seek 200, seek 150, Next', start: 100, cmds: [seek(200), seek(150), step(1)], want: 151 },
  { name: 'rapid absolute replacement: seek 10 .. 50, Back', start: 100, cmds: [10, 20, 30, 40, 50].map(seek).concat(step(-1)), want: 49 },
  { name: 'same-position seek: Next, Next, seek 100', start: 100, cmds: [step(1), step(1), seek(100)], want: 100 },
  { name: 'same-position seek: seek 100 on 100, Next', start: 100, cmds: [seek(100), step(1)], want: 101 },
  { name: 'seek back over a held seek: seek 50, seek 100, seek 50, Back, Next', start: 0, cmds: [seek(50), seek(100), seek(50), step(-1), step(1)], want: 50 },
];

for (const c of CASES) {
  for (const [arrival, run] of Object.entries(ARRIVALS)) {
    for (const [model, timing] of Object.entries(MODELS)) {
      for (const reopen of [false, true]) {
        const label = `${c.name}: rests on ${c.want} (${arrival}, ${model}${reopen ? ', reopening decoder' : ''})`;
        test(label, () => {
          navPage(label, (page) => {
            run(page, c.cmds);
            page.settle();
            assert.deepStrictEqual(restsOn(page), [c.want, c.want]);
          }, { start: c.start, model: timing, reopen });
        });
      }
    }
  }
}

for (const [arrival, run] of Object.entries(ARRIVALS)) {
  test(`Compare: at 298, Next, Next, Back rests on 298 (${arrival})`, () => {
    const clips = [clip('A', 30, 300), clip('B', 30, 300)];
    withPage(`compare-${arrival}`, { clips, tiles: ['A', 'B'], model: () => ({ seekBaseMs: 200 }) }, (page) => {
      page.open().settle();
      page.act('seek', 298);
      page.settle();
      run(page, [step(1), step(1), step(-1)]);
      page.settle();
      assert.deepStrictEqual([page.tab().frame, page.player('A').currentFrame(), page.player('B').currentFrame()], [298, 298, 298]);
    });
  });
}

/** Changes `control` and returns a check that the decoder never hears its old value again. */
const change = (page, control) => {
  const p = page.player();
  const from = p.edge.length;
  page.act(...CONTROLS[control].act);
  return () => {
    const { op, value, want } = CONTROLS[control];
    const heard = p.edge.slice(from).filter((e) => e.op === op).map(value);
    assert.ok(heard.length > 0, `the decoder hears the new ${control}`);
    assert.deepStrictEqual(heard.filter((v) => v !== want), [], `no old ${control} restored: ${heard.join(' ')}`);
  };
};

for (const control of Object.keys(CONTROLS)) {
  test(`seek 50, seek 100, Next twice, then ${control}: rests on 102 with the new ${control}`, () => {
    navPage(`two-seeks-steps-${control}`, (page) => {
      page.act('seek', 50);
      page.act('seek', 100);
      page.act('nextFrame');
      page.act('nextFrame');
      const kept = change(page, control);
      page.settle();
      assert.deepStrictEqual(restsOn(page), [102, 102]);
      kept();
    });
  });

  test(`seek 50, seek 100, then ${control}: rests on 100 with the new ${control}`, () => {
    navPage(`two-seeks-${control}`, (page) => {
      page.act('seek', 50);
      page.act('seek', 100);
      const kept = change(page, control);
      page.settle();
      assert.deepStrictEqual(restsOn(page), [100, 100]);
      kept();
    });
  });
}

// ---- Play asked for behind steps while the tab hides, shows or changes speed ----

const HIDDEN = {
  'Next, hide, Play, show': (page) => { page.act('nextFrame'); hide(page, false); page.act('playPause'); hide(page, true); },
  'hide, Next, Play, show': (page) => { hide(page, false); page.act('nextFrame'); page.act('playPause'); hide(page, true); },
  'Next, Play, speed 2': (page) => { page.act('nextFrame'); page.act('playPause'); page.act('rateSet', 2); },
};
const hide = (page, visible) => page.send({ type: 'setVisible', visible });

for (const [name, run] of Object.entries(HIDDEN)) {
  test(`at 50, ${name}: the step lands, then it plays`, () => {
    navPage(`owed-play-${name}`, (page) => {
      const p = page.player();
      const from = p.edge.length;
      run(page);
      page.advance(1000);
      const edge = p.edge.slice(from);
      const hidden = edge.filter((e) => e.op === 'setHidden').map((e) => e.hidden);
      assert.notStrictEqual(hidden.at(-1), true, `the decoder is shown again: ${hidden.join(' ')}`);
      const stepAt = edge.findIndex((e) => e.op === 'stepFrame');
      const playAt = edge.findIndex((e) => e.op === 'play');
      assert.ok(stepAt >= 0, 'the step is sent');
      assert.ok(edge.some((e) => e.ev === 'picture' && e.frame === 51), 'the step lands on 51');
      assert.ok(playAt > stepAt, 'play goes after the step');
      assert.deepStrictEqual([page.tab().playing, p.playing], [true, true], 'and it plays');
      assert.ok(page.tab().frame > 51, `it moves on from 51: ${page.tab().frame}`);
    }, { start: 50 });
  });
}

// ---- a hide while a seek is on its way suspends it: shown again, it lands first and the steps count from it ----

/** Where the decoder `p` played from after edge index `from`: the last picture before its first Play there. */
const playedFrom = (p, from) => {
  const edge = p.edge.slice(from);
  const playAt = edge.findIndex((e) => e.op === 'play');
  return playAt < 0 ? null : edge.slice(0, playAt).filter((e) => e.ev === 'picture').at(-1)?.frame ?? null;
};

const HIDDEN_SEEK = {
  'hide, show': () => {},
  'hide, speed 2, show': (page) => page.act('rateSet', 2),
  'hide, speed 2, Play, show': (page) => { page.act('rateSet', 2); page.act('playPause'); },
};
for (const [name, between] of Object.entries(HIDDEN_SEEK)) {
  test(`at 20, seek 100, Next twice, ${name}: the seek lands first, then +2 from 100`, () => {
    navPage(`hidden-seek-${name}`, (page) => {
      const p = page.player();
      const from = p.edge.length;
      page.act('seek', 100);
      page.act('nextFrame');
      page.act('nextFrame');
      hide(page, false);
      between(page);
      page.advance(500);
      hide(page, true);
      if (page.tab().playing) {
        page.runUntil(() => p.playing, 3000, 'plays');
        assert.strictEqual(playedFrom(p, from), 102, `plays from 102, not ${playedFrom(p, from)}`);
      } else {
        page.settle();
        assert.deepStrictEqual(restsOn(page), [102, 102]);
      }
      const over = p.edge.slice(from).filter((e) => (e.op === 'seekFrame' || e.op === 'seekTime') && e.whilePending);
      assert.deepStrictEqual(over, [], 'no seek over the one the decoder makes when shown');
    }, { start: 20 });
  });
}

test('at 20, a slow seek 100, hide, Play, show: plays from 100, never from 20', () => {
  navPage('hidden-seek-play', (page) => {
    const p = page.player();
    const from = p.edge.length;
    page.act('seek', 100);
    hide(page, false);
    page.act('playPause');
    page.advance(100);
    hide(page, true);
    page.runUntil(() => p.playing, 4000, 'plays');
    assert.strictEqual(playedFrom(p, from), 100, `plays from 100, not ${playedFrom(p, from)}`);
  }, { start: 20, model: { seekBaseMs: 1000 } });
});

// ---- previews and obsolete landings ----

test('a quick preview or an obsolete reply never consumes a move: seek 50, seek 100, Next, Next, Back, rate rests on 101', () => {
  const model = () => ({ seekBaseMs: 200, quality: { quickMs: 20, sharpMs: 300 }, adversary: { stale: 1, duplicate: 1 } });
  withPage('preview-obsolete', { clips: [CLIP], seed: 5, model }, (page) => {
    page.open().settle();
    const p = page.player();
    const from = p.edge.length;
    for (const c of [seek(50), seek(100), step(1), step(1), step(-1), { type: 'setRate', rate: 2 }]) page.ui.bridge.run([c]);
    page.settle();
    assert.deepStrictEqual(restsOn(page), [101, 101]);
    const edge = p.edge.slice(from);
    const firstStep = edge.find((e) => e.op === 'stepFrame');
    const quick100 = edge.find((e) => e.ev === 'picture' && e.frame === 100 && e.quality === 'quick');
    const sharp100 = edge.find((e) => e.ev === 'picture' && e.frame === 100 && e.quality !== 'quick');
    assert.ok(quick100 && sharp100 && firstStep, 'a quick preview of 100, its sharp picture and a step');
    assert.ok(quick100.seq < sharp100.seq && sharp100.seq < firstStep.seq, 'the steps wait for the sharp picture, not the preview');
    assert.ok(edge.some((e) => e.ev === 'reply' && (e.kind === 'stale' || e.kind === 'duplicate')), 'obsolete replies arrived');
    assert.deepStrictEqual(edge.filter((e) => e.op === 'stepFrame').map((e) => e.steps), [2, -1], 'the moves, in order');
  });
});

// ---- notches quicker than the decoder: they join the step on its way (a keyframe every 12 pictures: 96, 108) ----

/** What the page asked of the decoder since edge index `from`, and the pictures it showed. */
const heard = (p, from) => {
  const edge = p.edge.slice(from);
  return { requests: edge.filter((e) => e.ev === 'request').length, pictures: edge.filter((e) => e.ev === 'picture').map((e) => e.frame) };
};
/** Forgets the pictures decoded around the one shown, as a hidden tab does: the next step back has to decode. */
const forget = (page) => { hide(page, false); hide(page, true); page.settle(); };
const notch = (page, by, everyMs) => { for (const d of by) { page.ui.bridge.run([step(d)]); page.advance(everyMs); } };

test('at 106, five notches back 10 ms apart on a 200 ms decode: one seek, and 101 is the only picture shown', () => {
  navPage('quick-notches-miss', (page) => {
    forget(page);
    const p = page.player();
    const from = p.edge.length;
    notch(page, [-1, -1, -1, -1, -1], 10);
    assert.strictEqual(page.tab().playing, false);
    page.settle();
    assert.deepStrictEqual(restsOn(page), [101, 101]);
    assert.deepStrictEqual(heard(p, from), { requests: 1, pictures: [101] });
  }, { start: 106 });
});

test('at 100, five notches forward in one frame from memory: one frame later 105 is shown and committed', () => {
  navPage('quick-notches-hit', (page) => {
    page.advance(1000);
    const p = page.player();
    const from = p.edge.length;
    for (let i = 0; i < 5; i++) page.ui.bridge.run([step(1)]);
    page.advance(35);
    assert.deepStrictEqual(restsOn(page), [105, 105]);
    assert.deepStrictEqual(heard(p, from), { requests: 0, pictures: [105] });
  }, { start: 100 });
});

test('at 100, five notches back over the keyframe at 96: rests on 95', () => {
  navPage('quick-notches-keyframe', (page) => {
    forget(page);
    notch(page, [-1, -1, -1, -1, -1], 10);
    page.settle();
    assert.deepStrictEqual(restsOn(page), [95, 95]);
  }, { start: 100 });
});

test('at 106, Back three times then Next during the decode: 104, the turn from memory', () => {
  navPage('quick-notches-turn', (page) => {
    forget(page);
    const p = page.player();
    const from = p.edge.length;
    notch(page, [-1, -1, -1, 1], 10);
    page.settle();
    assert.deepStrictEqual(restsOn(page), [104, 104]);
    assert.deepStrictEqual(p.edge.slice(from).filter((e) => e.op === 'stepFrame').map((e) => e.steps), [-1, -1, -1, 1]);
    assert.deepStrictEqual(heard(p, from).pictures, [103, 104]);
  }, { start: 106 });
});

test('at 100, five notches back then Play during the decode: plays from 95', () => {
  navPage('quick-notches-play', (page) => {
    forget(page);
    const p = page.player();
    const from = p.edge.length;
    notch(page, [-1, -1, -1, -1, -1], 10);
    page.act('playPause');
    page.runUntil(() => p.playing, 3000, 'plays');
    assert.strictEqual(playedFrom(p, from), 95);
  }, { start: 100 });
});

test('at 100, five notches back then seek 200 during the decode: rests on 200 and no step follows', () => {
  navPage('quick-notches-seek', (page) => {
    forget(page);
    notch(page, [-1, -1, -1, -1, -1], 10);
    page.act('seek', 200);
    page.settle();
    assert.deepStrictEqual(restsOn(page), [200, 200]);
  }, { start: 100 });
});

test('Previous held down for two seconds on a slow decoder keeps showing pictures, and rests on the sum', () => {
  navPage('held-back', (page) => {
    forget(page);
    const p = page.player();
    const from = p.edge.length;
    notch(page, Array(60).fill(-1), 33);
    const during = heard(p, from).pictures;
    assert.ok(during.length >= 3, `pictures on the way: ${during.join(' ')}`);
    page.settle();
    assert.deepStrictEqual(restsOn(page), [140, 140]);
  }, { start: 200 });
});

// ---- an independent oracle: the clip's pictures in a list, each command clamped on its own ----

const LAST = CLIP.frames - 1;
/** The commands of a trace, as the session hears them; `rate` and `loop` only change the controls. */
const OPS = {
  next: () => step(1),
  back: () => step(-1),
  seekLo: () => seek(2),
  seekHi: () => seek(LAST - 2),
  seekFirst: () => seek(0),
  seekLast: () => seek(LAST),
  rate: (o) => ({ type: 'setRate', rate: o.rate === 1 ? 2 : 1 }),
  loop: () => ({ type: 'toggleLoop' }),
};
/** The labels of the clip's pictures in presentation order, known without the player. */
const PICTURES = Array.from({ length: CLIP.frames }, (_, i) => i);

/** Where a trace must rest and with which controls: one command at a time, each clamped to the first or last picture. */
function oracle(start, ops) {
  const o = { at: PICTURES.indexOf(start), rate: 1, loop: false };
  for (const op of ops) {
    if (op === 'next') o.at = Math.min(PICTURES.length - 1, o.at + 1);
    else if (op === 'back') o.at = Math.max(0, o.at - 1);
    else if (op === 'seekLo') o.at = PICTURES.indexOf(2);
    else if (op === 'seekHi') o.at = PICTURES.indexOf(LAST - 2);
    else if (op === 'seekFirst') o.at = 0;
    else if (op === 'seekLast') o.at = PICTURES.length - 1;
    else if (op === 'rate') o.rate = o.rate === 1 ? 2 : 1;
    else if (op === 'loop') o.loop = !o.loop;
  }
  return { picture: PICTURES[o.at], rate: o.rate, loop: o.loop };
}

/** Runs a trace on the page: `waits[i]` settles after command i; `batched` sends it all in one landing. */
function replay(page, ops, { waits = [], batched = false } = {}) {
  const o = { rate: 1 };
  const cmds = ops.map((op) => {
    const c = OPS[op](o);
    if (op === 'rate') o.rate = c.rate;
    return c;
  });
  if (batched) page.ui.bridge.run(cmds);
  else cmds.forEach((c, i) => { page.ui.bridge.run([c]); if (waits[i]) page.settle(); });
  page.settle();
  const p = page.player();
  const T = page.app.playerSession.transport.peek();
  return { picture: restsOn(page), rate: [T.rate, p.rate], loop: [T.onEnd === 'loop', p.loop] };
}

const expectOracle = (start, ops, got) => {
  const want = oracle(start, ops);
  assert.deepStrictEqual(got, { picture: [want.picture, want.picture], rate: [want.rate, want.rate], loop: [want.loop, want.loop] },
    `from ${start}: ${ops.join(' ')}`);
};

/** Every trace of up to three commands: opposite directions, seeks and control changes, quick and in one landing. */
const traces = (n) => (n === 0 ? [[]] : traces(n - 1).flatMap((t) => Object.keys(OPS).map((op) => [...t, op])));
const SHORT = [1, 2, 3].flatMap(traces);
for (const batched of [false, true]) {
  test(`oracle: all ${SHORT.length} traces of up to 3 commands from 0, 1, ${LAST - 1} and ${LAST} (${batched ? 'one landing' : 'quick'})`, () => {
    for (const start of [0, 1, LAST - 1, LAST]) {
      navPage(`oracle-${start}-${batched}`, (page) => {
        for (const ops of SHORT) {
          const got = replay(page, ops, { batched });
          expectOracle(start, ops, got);
          // Back to the start with the controls of a fresh page for the next trace.
          page.ui.bridge.run([seek(start), { type: 'setRate', rate: 1 }, ...(got.loop[0] ? [{ type: 'toggleLoop' }] : [])]);
          page.settle();
        }
      }, { start });
    }
  });
}

test('oracle: 150 random traces of up to 10 commands, some settled between, match the list (seed 58)', () => {
  const op = fc.constantFrom(...Object.keys(OPS));
  fc.assert(
    fc.property(
      fc.constantFrom(0, 1, 150, LAST - 1, LAST),
      fc.array(fc.tuple(op, fc.boolean()), { minLength: 1, maxLength: 10 }),
      (start, run) => {
        const ops = run.map(([o]) => o);
        navPage(`oracle-random-${start}`, (page) => {
          expectOracle(start, ops, replay(page, ops, { waits: run.map(([, w]) => w) }));
        }, { start });
      },
    ),
    { seed: 58, numRuns: 150 },
  );
});

done();
