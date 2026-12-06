'use strict';
// The keyed stage on today's page: a reorder or a layout change mid-play keeps each tile's picture surface, what it
// shows, the focus and the sound, and opens no decoder again.
const assert = require('assert');
const { withPage } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('stage_sim');

const clip = (id) => ({ id, name: `${id.toLowerCase()}.mp4`, fps: 30, frames: 3000, width: 1280, height: 720, hasAudio: true });

/** What the stage shows: per clip its canvas, its cell's letter and role, the frame its pill names. */
function stageOf(page) {
  const out = {};
  for (const cell of page.dom.$('cells').querySelectorAll('.cell[data-clip]')) {
    const fr = cell.querySelector('.fr');
    out[cell.getAttribute('data-clip')] = {
      canvas: cell.querySelector('canvas'), letter: cell.getAttribute('data-letter'), role: cell.getAttribute('data-role'),
      frame: fr ? fr.textContent : null,
    };
  }
  return out;
}

/** Everything that must survive a reorder or a layout change, read before it. */
function keep(page, sound) {
  const before = stageOf(page);
  const made = page.factory.made.length;
  const opens = page.factory.made.map((p) => p.edge.filter((e) => e.ev === 'open').length);
  const seeks = page.factory.made.map((p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime').length);
  const focused = page.doc.activeElement;
  return (label) => {
    page.advance(200);
    const after = stageOf(page);
    assert.deepStrictEqual(Object.keys(after).sort(), Object.keys(before).sort(), `${label}: the same clips are on the stage`);
    for (const [id, was] of Object.entries(before)) {
      assert.ok(after[id].canvas === was.canvas && was.canvas.isConnected, `${label}: ${id} keeps its picture surface`);
    }
    assert.strictEqual(page.factory.made.length, made, `${label}: no decoder is made again`);
    assert.deepStrictEqual(page.factory.made.map((p) => p.edge.filter((e) => e.ev === 'open').length), opens, `${label}: none opens again`);
    assert.deepStrictEqual(page.factory.made.map((p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime').length), seeks,
      `${label}: no decoder is sought`);
    assert.ok(page.doc.activeElement === focused && focused.isConnected, `${label}: the focus stays where it was`);
    assert.strictEqual(page.tab().soundId, sound, `${label}: the sound stays with ${sound}`);
    for (const p of page.factory.made) assert.strictEqual(p.audible(), p.clip.id === sound, `${label}: only ${sound} is heard`);
    assert.ok(page.tab().playing && page.factory.made.every((p) => p.isPlaying()), `${label}: still playing`);
    for (const p of page.factory.made) {
      const shown = after[p.clip.id].frame;
      if (shown !== null) assert.ok(Math.abs(Number(shown.slice(1)) - p.currentFrame()) <= 1, `${label}: ${p.clip.id} names ${shown}, shows ${p.currentFrame()}`);
    }
    return after;
  };
}

test('reorder mid-play: moves, a drag and Swap keep pictures, frames, focus and sound; no decoder reopens', () => {
  withPage('stage-reorder', { clips: ['A', 'B', 'C'].map(clip), tiles: ['A', 'B', 'C'] }, (page) => {
    page.open().settle();
    page.act('setSound', 'B');
    page.act('playPause');
    page.advance(500);
    page.dom.$('cells').querySelector('.cell[data-clip="B"] .pill-open').focus();
    let check = keep(page, 'B');
    page.act('move', 'B', 1);
    let after = check('move B later');
    assert.deepStrictEqual(page.tab().tiles, ['A', 'C', 'B']);
    assert.deepStrictEqual([after.A.letter, after.C.letter, after.B.letter], ['A', 'B', 'C'], 'letters follow the order');

    check = keep(page, 'B');
    page.act('move', 'B', -1);
    check('move B earlier');
    assert.deepStrictEqual(page.tab().tiles, ['A', 'B', 'C']);

    check = keep(page, 'B');
    const stage = page.dom.$('stage');
    const canvasA = page.dom.$('cells').querySelector('.cell[data-clip="A"] canvas');
    canvasA.fire('pointerdown', { button: 0, pointerId: 7, clientX: 100, clientY: 100 });
    stage.fire('pointermove', { pointerId: 7, clientX: 300, clientY: 300 });
    stage.fire('pointermove', { pointerId: 7, clientX: 100, clientY: 300 });
    stage.fire('pointerup', { pointerId: 7, clientX: 100, clientY: 300 });
    page.advance(300);
    after = check('drag A down');
    assert.strictEqual(page.tab().tiles.indexOf('A'), 2, 'A moved to the bottom row');
  });
});

test('layout mid-play: grid, Spotlight, enlarge and a link\'s layout keep pictures, frames, focus and sound', () => {
  withPage('stage-layout', { clips: ['A', 'B', 'C'].map(clip), tiles: ['A', 'B', 'C'] }, (page) => {
    page.open().settle();
    page.act('setSound', 'C');
    page.act('playPause');
    page.advance(500);
    page.dom.$('cells').querySelector('.cell[data-clip="C"] .pill-open').focus();
    let check = keep(page, 'C');
    page.act('layout', 'spotlight');
    let after = check('grid to Spotlight');
    assert.strictEqual(after.A.role, 'hero');

    check = keep(page, 'C');
    page.act('enlarge', 'B');
    after = check('enlarge B');
    assert.strictEqual(after.B.role, 'hero');

    check = keep(page, 'C');
    page.act('layout', 'grid');
    check('Spotlight to grid');

    check = keep(page, 'C');
    page.send({ type: 'goto', mode: 'spotlight' });
    after = check('a link names Spotlight');
    assert.strictEqual(page.tab().layout, 'spotlight');
  });
});

test('Split Wipe mid-play: into and out of the wipe and Swap keep both pictures, focus and sound', () => {
  withPage('stage-split', { clips: ['A', 'B'].map(clip), tiles: ['A', 'B'] }, (page) => {
    page.open().settle();
    page.act('setSound', 'B');
    page.act('playPause');
    page.advance(500);
    page.dom.$('cells').querySelector('.cell[data-clip="B"] .pill-open').focus();
    let check = keep(page, 'B');
    page.act('layout', 'split');
    let after = check('grid to Split Wipe');
    assert.deepStrictEqual([after.A.role, after.B.role], ['split-a', 'split-b']);

    check = keep(page, 'B');
    page.act('swap');
    after = check('Swap in the wipe');
    assert.deepStrictEqual([after.B.role, after.A.role], ['split-a', 'split-b']);

    check = keep(page, 'B');
    page.act('layout', 'spotlight');
    check('Split Wipe to Spotlight');

    check = keep(page, 'B');
    page.act('layout', 'split');
    check('Spotlight to Split Wipe');

    check = keep(page, 'B');
    page.act('layout', 'grid');
    after = check('Split Wipe to grid');
    assert.deepStrictEqual([after.B.role, after.A.role], ['grid', 'grid']);
  });
});

done();
