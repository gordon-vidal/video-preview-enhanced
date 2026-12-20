'use strict';
// Play's start on the production page (media/page/ over FakeDecoderPort): PlaybackCore alone decides whether Play
// resumes, waits for the movement on its way or starts over, from the picture that movement resolves to.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('play_start_sim');

/** 300 pictures at 30 fps, labelled 0..299, each seek 200 ms. */
const CLIP = { id: 'A', name: 'a.mp4', fps: 30, frames: 300, width: 1280, height: 720 };
const LAST = 299;

const step = (frames) => ({ type: 'step', frames });
const seek = (frame) => ({ type: 'seekFrame', frame });

/** Boots the clip paused on `start`; `fn(page, watch)` with `watch.bar` every frame the bar showed and the decoder edge since. */
const onPage = (name, start, fn, model = {}) =>
  withPage(name, { clips: [CLIP], model: () => ({ seekBaseMs: 200, ...model }) }, (page) => {
    page.open().settle();
    if (start) {
      page.act('seek', start);
      page.settle();
    }
    assert.deepStrictEqual([page.tab().frame, page.player().currentFrame()], [start, start], `rests on ${start} first`);
    const bar = [];
    page.onFrame(() => bar.push(page.bar().frame));
    const from = page.player().edge.length;
    fn(page, { bar, edge: () => page.player().edge.slice(from) });
  });

const seeksTo = (edge, frame) => edge.filter((e) => (e.op === 'seekFrame' && e.frame === frame) || (e.op === 'seekTime' && Math.abs(e.t * 30 - frame) < 0.5));

test('at the last picture, Back then Play before it lands plays on from 298, the bar never shows 0', () => {
  onPage('back-play-early', LAST, (page, w) => {
    page.ui.bridge.run([step(-1)]);
    page.advance(20);
    assert.deepStrictEqual([page.bar().frame, page.player().currentFrame()], [LAST, LAST], 'Back is still on its way');
    page.act('playPause');
    page.advance(150);
    page.act('playPause');
    page.settle();
    assert.deepStrictEqual(seeksTo(w.edge(), 0), [], 'no seek to 0');
    assert.ok(!w.bar.includes(0), `the bar never showed 0: ${JSON.stringify([...new Set(w.bar)])}`);
    assert.ok(page.tab().frame >= 298 && page.tab().frame < LAST, `played on from 298: ${page.tab().frame}`);
  }, { cacheMs: 150 });
});

test('at the last picture, Back then Play after it landed plays on from 298, the bar never shows 0', () => {
  onPage('back-play-landed', LAST, (page, w) => {
    page.ui.bridge.run([step(-1)]);
    page.settle();
    assert.deepStrictEqual([page.tab().frame, page.player().currentFrame()], [298, 298]);
    page.act('playPause');
    page.advance(20);
    page.act('playPause');
    page.settle();
    assert.deepStrictEqual(seeksTo(w.edge(), 0), [], 'no seek to 0');
    assert.ok(!w.bar.includes(0), `the bar never showed 0: ${JSON.stringify([...new Set(w.bar)])}`);
    assert.ok(page.tab().frame >= 298, `played on from 298: ${page.tab().frame}`);
  });
});

test('natural end, then Play with nothing in between, starts over at 0 once', () => {
  onPage('end-play', 280, (page, w) => {
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 3000, 'plays to its end');
    page.settle();
    assert.strictEqual(page.tab().frame, LAST, 'stopped on the last picture');
    const from = w.edge().length;
    page.act('playPause');
    page.advance(400);
    const after = w.edge().slice(from);
    assert.strictEqual(seeksTo(after, 0).length, 1, `one seek to 0: ${JSON.stringify(after.filter((e) => /seek/.test(e.op)))}`);
    assert.strictEqual(page.player().playsAtEnd, 0, 'never asked to play at its end');
    assert.ok(page.tab().playing && page.tab().frame > 0 && page.tab().frame < 30, `plays from the start: ${page.tab().frame}`);
  });
});

test('seek 100, Next twice, Play, Pause before the last landing: paused on 102, never played', () => {
  onPage('seek-steps-play-pause', 0, (page, w) => {
    page.ui.bridge.run([seek(100), step(1), step(1)]);
    page.advance(20);
    page.act('playPause');
    page.advance(20);
    page.act('playPause');
    page.settle();
    assert.deepStrictEqual([page.tab().frame, page.player().currentFrame()], [102, 102]);
    assert.deepStrictEqual(w.edge().filter((e) => e.op === 'play'), [], 'never played');
  });
});

test('A-B range: Pause on B, then Play, wraps to A and stays within [A, B]; nothing goes to 0', () => {
  onPage('ab-pause-play', 0, (page, w) => {
    page.act('setMarkAt', 'a', 100);
    page.act('setMarkAt', 'b', 130);
    page.act('seek', 130);
    page.settle();
    const from = w.bar.length;
    page.act('playPause');
    page.advance(2500);
    const shown = w.bar.slice(from);
    assert.ok(page.tab().playing, 'plays on');
    assert.deepStrictEqual(shown.filter((f) => f < 100 || f > 130), [], 'frames outside [A, B]');
    assert.ok(shown.includes(100), `wrapped to A: ${[...new Set(shown)].slice(0, 6)}`);
    assert.deepStrictEqual(seeksTo(w.edge(), 0), [], 'no seek to 0');
  });
});

test('Compare: a natural end, then Play, starts both videos over at 0 once', () => {
  const clips = [CLIP, { ...CLIP, id: 'B', name: 'b.mp4' }];
  withPage('compare-end-play', { clips, tiles: ['A', 'B'], model: () => ({ seekBaseMs: 200 }) }, (page) => {
    page.open().settle();
    page.act('seek', 280);
    page.settle();
    page.act('playPause');
    page.runUntil(() => !page.tab().playing, 3000, 'plays to its end');
    page.settle();
    assert.strictEqual(page.tab().frame, LAST);
    const [a, b] = ['A', 'B'].map((id) => page.player(id));
    const from = [a.edge.length, b.edge.length];
    page.act('playPause');
    page.advance(600);
    assert.ok(page.tab().playing && page.tab().frame > 0 && page.tab().frame < 30, `plays from the start: ${page.tab().frame}`);
    assert.deepStrictEqual([a, b].map((p, i) => seeksTo(p.edge.slice(from[i]), 0).length), [1, 1], 'one seek to 0 each');
  });
});

done();
