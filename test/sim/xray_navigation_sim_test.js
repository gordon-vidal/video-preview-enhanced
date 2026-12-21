'use strict';
// A click on the mounted Codec X-ray strip, with media/xray.js itself on today's page: it is a session move (pause and
// seek), so the bar's Play / Pause follows it and the decoder moves through its Want alone.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const { finish } = require('../lib/finish');
const { createPage } = require('./page');

after(() => finish('xray navigation sim: all tests ran'));

const A = { id: 'A', name: 'a.mp4', fps: 30, frames: 300, width: 1280, height: 720 };
const SRC = fs.readFileSync(path.join(__dirname, '../../media/xray.js'), 'utf8');
const WIDTH = 300;

/** media/xray.js itself on this page's document; its index worker never starts (no decoder files in Node). */
function realXray(page) {
  const globals = {
    document: page.doc, window: page.dom.win, getComputedStyle: (el) => page.dom.win.getComputedStyle(el),
    MutationObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    performance: { now: () => 0 }, fetch: () => Promise.reject(new Error('no decoder files')),
    VpePlayback: require('../../media/dist/playback-core'),
  };
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${SRC}\nreturn createXray;`)(...Object.values(globals));
}

/** The page with X-ray on and its strip mounted as the Svelte bar lends it, 300 px wide over the 10 s clip. */
async function withStrip(fn) {
  let page = null;
  const bootEnv = (env) => ({
    ...env,
    createPlayer: (spec, host, hooks) => Object.assign(env.createPlayer(spec, host, hooks), { onWorkerRead() {} }),
    widgets: { ...env.widgets, createXray: (o) => realXray(page)(o) },
  });
  page = createPage({ clips: [A], tiles: ['A'], bootEnv, model: () => ({ seekBaseMs: 120, perFrameMs: 2 }) });
  try {
    page.open().settle();
    const strip = page.doc.createElement('div');
    page.dom.setRect(strip, { width: WIDTH, height: 28 });
    const el = (tag) => page.doc.createElement(tag);
    const release = page.app.tools.xrayHost.adopt({ canvas: el('canvas'), legend: el('div'), tip: el('div'), hoverTarget: strip });
    page.app.tools.xrayHost.show();
    const click = (seconds) => strip.fire('click', { button: 0, clientX: (seconds / 10) * WIDTH, clientY: 10 });
    await fn(page, click);
    release();
  } finally { page.dispose(); }
}

const transport = (page) => page.app.playerSession.transport.peek();
/** Every move the page asked of a decoder outside its Want (media/playback/decoder-port.ts Decoder). */
const direct = (page) => page.factory.made.flatMap((p) => p.direct.map((op) => `${p.clip.id}.${op}`));

function landsPausedOn(page, frame) {
  assert.equal(transport(page).playing, false, 'the session is paused: the bar shows Play');
  page.settle();
  assert.deepEqual([transport(page).frame, page.player('A').shownK, page.player('A').isPlaying()], [frame, frame, false]);
  assert.deepEqual(direct(page), [], 'the decoder moved through its Want alone');
}

test('X-ray strip click while playing: the session pauses and seeks there', async () => {
  await withStrip(async (page, click) => {
    page.act('playPause');
    page.runUntil(() => page.player('A').isPlaying() && page.tab().frame > 10, 4000, 'plays');
    assert.equal(transport(page).playing, true);
    click(5);
    landsPausedOn(page, 150);
  });
});

test('X-ray strip click while paused: the session seeks there', async () => {
  await withStrip(async (page, click) => {
    click(2);
    assert.equal(transport(page).frame, 60, 'the clock is there at once, as after any seek');
    landsPausedOn(page, 60);
  });
});

test('X-ray strip click while a seek is on its way: the click is the newer move', async () => {
  await withStrip(async (page, click) => {
    page.act('seek', 250);
    page.advance(20);
    assert.equal(page.player('A').portFacts().pendingSeek, true, 'the seek to 250 has not landed');
    click(5);
    landsPausedOn(page, 150);
  });
});

test('a strip let go hears no click', async () => {
  await withStrip(async (page, click) => {
    page.app.tools.xrayHost.dispose();
    click(5);
    page.settle();
    assert.equal(transport(page).frame, 0);
  });
});
