'use strict';
// The host's export frame on today's page, with a delayed decoder: the page answers the picture its own request put on
// stage, read by the real snapshot path, or a typed error when a user seek or step replaced it first. It never answers
// with the user's picture, and Save of the displayed picture never seeks.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { finish } = require('../lib/finish');
const { createPage } = require('./page');
const { SUPERSEDED_GRAB } = require('../../media/dist/webview-ui');

after(() => finish('export binding sim: all tests ran'));

const A = { id: 'A', name: 'a.mp4', fps: 30, frames: 300, width: 1280, height: 720 };
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];

/** The snapshot's last two bytes name the frame the decoder has on stage when it is called. */
const tools = (env) => ({
  ...env,
  createPlayer: (spec, host, hooks) => {
    const p = env.createPlayer(spec, host, hooks);
    p.snapshot = () => Uint8Array.from([...PNG, p.shownK >> 8, p.shownK & 255]);
    return p;
  },
});
const shownIn = (data) => data[data.length - 2] * 256 + data[data.length - 1];
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const replies = (page) => page.posted.filter((m) => m.type === 'exportFrame');
const seeks = (p) => p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime').length;

async function withPage(fn) {
  const page = createPage({ clips: [A], tiles: ['A'], bootEnv: tools, model: () => ({ seekBaseMs: 120, perFrameMs: 2 }) });
  try { await fn(page); } finally { page.dispose(); }
}

async function until(page, pred, ms = 4000) {
  for (let t = 0; t < ms && !pred(); t += 20) { page.advance(20); await flush(); }
}

/** One answer for `id`: the picture of `frame` (by its own bytes), or the superseded error. */
function oneAnswer(page, id, frame) {
  const got = replies(page).filter((m) => m.id === id);
  assert.equal(got.length, 1, `one answer: ${JSON.stringify(got)}`);
  const [m] = got;
  if (m.data) return { frame: m.frame, shown: shownIn(m.data) };
  assert.equal(m.error, SUPERSEDED_GRAB, `a typed interruption, not ${m.error}`);
  assert.equal(m.frame, frame);
  return { error: m.error };
}

test('an export frame nobody interrupts answers the picture of that frame', async () => {
  await withPage(async (page) => {
    page.open().settle();
    page.send({ type: 'exportGrab', id: 1, frame: 40 });
    await until(page, () => replies(page).length > 0);
    assert.deepEqual(oneAnswer(page, 1, 40), { frame: 40, shown: 40 });
  });
});

for (const [name, user, theirs] of [
  ['a user seek to 100', (page) => page.act('seek', 100), 100],
  ['Next', (page) => page.act('nextFrame'), 41],
]) {
  test(`export 40, then ${name} while it is on its way: its own landing and pixels, never ${theirs}`, async () => {
    await withPage(async (page) => {
      page.open().settle();
      page.send({ type: 'exportGrab', id: 2, frame: 40 });
      await flush();
      user(page);
      await until(page, () => replies(page).length > 0);
      // Nothing shows between the export's own landing and its snapshot: it is not interrupted, so it succeeds.
      assert.deepEqual(oneAnswer(page, 2, 40), { frame: 40, shown: 40 }, 'the bytes are frame 40\'s own');
      page.settle();
      assert.equal(page.player('A').shownK, theirs, 'the user\'s move still lands');
    });
  });
}

test('export 40 held behind a user seek, replaced by a second seek: superseded, never 100', async () => {
  await withPage(async (page) => {
    page.open().settle();
    page.act('seek', 200);
    await flush();
    page.send({ type: 'exportGrab', id: 3, frame: 40 });
    await flush();
    page.act('seek', 100);
    await until(page, () => replies(page).length > 0);
    assert.deepEqual(oneAnswer(page, 3, 40), { error: SUPERSEDED_GRAB });
    page.settle();
    assert.equal(page.player('A').shownK, 100);
  });
});

test('Save of the displayed picture never seeks', async () => {
  await withPage(async (page) => {
    page.open().settle();
    page.act('seek', 70);
    page.settle();
    const p = page.player('A');
    const before = seeks(p);
    page.act('saveFrame');
    await until(page, () => page.posted.some((m) => m.type === 'saveFrame'), 1000);
    const saved = page.posted.filter((m) => m.type === 'saveFrame');
    assert.equal(saved.length, 1, 'one save');
    assert.deepEqual([saved[0].frame, shownIn(saved[0].data)], [70, 70]);
    assert.equal(seeks(p), before, 'no seek');
  });
});
