'use strict';
// Compare's stage on today's page: a reorder or a layout change mid-play keeps every decoder (none is made, opened or
// sought again), the sound and playback. The tiles' own surfaces (Stage.svelte) are the Svelte player's: ui/test/.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('stage_sim');

const clip = (id) => ({ id, name: `${id.toLowerCase()}.mp4`, fps: 30, frames: 3000, width: 1280, height: 720, hasAudio: true });

/** Everything that must survive a reorder or a layout change, read before it. */
function keep(page, sound) {
  const made = page.factory.made.length;
  const opens = page.factory.made.map((p) => p.edge.filter((e) => e.ev === 'open').length);
  const seeks = page.factory.made.map((p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime').length);
  const clips = [...page.tab().tiles].sort();
  return (label) => {
    page.advance(200);
    assert.deepStrictEqual([...page.tab().tiles].sort(), clips, `${label}: the same clips are on the stage`);
    assert.strictEqual(page.factory.made.length, made, `${label}: no decoder is made again`);
    assert.deepStrictEqual(page.factory.made.map((p) => p.edge.filter((e) => e.ev === 'open').length), opens, `${label}: none opens again`);
    assert.deepStrictEqual(page.factory.made.map((p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime').length), seeks,
      `${label}: no decoder is sought`);
    assert.strictEqual(page.tab().soundId, sound, `${label}: the sound stays with ${sound}`);
    for (const p of page.factory.made) assert.strictEqual(p.audible(), p.clip.id === sound, `${label}: only ${sound} is heard`);
    assert.ok(page.tab().playing && page.factory.made.every((p) => p.isPlaying()), `${label}: still playing`);
  };
}

test('reorder mid-play: moves keep decoders, frames and sound; no decoder reopens', () => {
  withPage('stage-reorder', { clips: ['A', 'B', 'C'].map(clip), tiles: ['A', 'B', 'C'] }, (page) => {
    page.open().settle();
    page.act('setSound', 'B');
    page.act('playPause');
    page.advance(500);
    let check = keep(page, 'B');
    page.act('move', 'B', 1);
    check('move B later');
    assert.deepStrictEqual(page.tab().tiles, ['A', 'C', 'B']);
    check = keep(page, 'B');
    page.act('move', 'B', -1);
    check('move B earlier');
    assert.deepStrictEqual(page.tab().tiles, ['A', 'B', 'C']);
  });
});

test('layout mid-play: grid, Spotlight, enlarge and a link\'s layout keep decoders and sound', () => {
  withPage('stage-layout', { clips: ['A', 'B', 'C'].map(clip), tiles: ['A', 'B', 'C'] }, (page) => {
    page.open().settle();
    page.act('setSound', 'C');
    page.act('playPause');
    page.advance(500);
    let check = keep(page, 'C');
    page.act('layout', 'spotlight');
    check('grid to Spotlight');
    assert.strictEqual(page.tab().layout, 'spotlight');
    check = keep(page, 'C');
    page.act('enlarge', 'B');
    check('enlarge B');
    assert.strictEqual(page.tab().spotlightId, 'B');
    check = keep(page, 'C');
    page.act('layout', 'grid');
    check('Spotlight to grid');
    check = keep(page, 'C');
    page.send({ type: 'goto', mode: 'spotlight' });
    check('a link names Spotlight');
    assert.strictEqual(page.tab().layout, 'spotlight');
  });
});

test('Split Wipe mid-play: into and out of the wipe and Swap keep both decoders and the sound', () => {
  withPage('stage-split', { clips: ['A', 'B'].map(clip), tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.act('setSound', 'B');
    page.act('playPause');
    page.advance(500);
    let check = keep(page, 'B');
    page.act('layout', 'split');
    check('grid to Split Wipe');
    assert.strictEqual(page.tab().layout, 'split');
    check = keep(page, 'B');
    page.act('swap');
    check('Swap in the wipe');
    assert.deepStrictEqual(page.tab().tiles, ['B', 'A']);
    for (const [to, label] of [['spotlight', 'Split Wipe to Spotlight'], ['split', 'Spotlight to Split Wipe'], ['grid', 'Split Wipe to grid']]) {
      check = keep(page, 'B');
      page.act('layout', to);
      check(label);
      assert.strictEqual(page.tab().layout, to);
    }
  });
});

done();
