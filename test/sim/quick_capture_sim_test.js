'use strict';
// Save and Copy of a Live transcode's quick still on today's page: a seek to frame 300 is on its way, the decoder has
// put a quick still of it on the sink and its shown time still names the picture before the seek. The saved name, the
// time the host is asked for and the pixels all come from that one receipt, with the clip's first picture off zero.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { finish } = require('../lib/finish');
const { createPage } = require('./page');
const { pngCanvas } = require('../lib/stub-port');
const VpeExact = require('../../media/exactframe');

after(() => finish('quick capture sim: all tests ran'));

const A = { id: 'A', name: 'a.mkv', fps: 30, frames: 600, width: 1280, height: 720 };
const START_T = 1 / 60;
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];
const EXACT = Uint8Array.from([...PNG, 69, 88, 65, 67, 84]);
const QUALITIES = ['quick', 'sharp', 'full'];

/** The display pixels' last three bytes name the receipt on the sink when they are read: quality, then frame. */
function liveTranscode(copied) {
  return (env) => {
    env.win.navigator = { clipboard: { write: async (items) => { copied.push(...items); } } };
    env.win.ClipboardItem = class { constructor(parts) { this.parts = parts; } };
    return {
      ...env,
      widgets: { ...env.widgets, VpeExact },
      createPlayer: (spec, host, hooks) => {
        const p = env.createPlayer(spec, host, hooks);
        p.remoteStream = true;
        p.snapshotSource = () => {
          const c = p.committedPicture();
          return pngCanvas(spec, [...PNG, QUALITIES.indexOf(c.quality), c.frame >> 8, c.frame & 255]);
        };
        return p;
      },
    };
  };
}
const display = (data) => ({ quality: QUALITIES[data[data.length - 3]], frame: data[data.length - 2] * 256 + data[data.length - 1] });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const saves = (page) => page.posted.filter((m) => m.type === 'saveFrame');
const asks = (page) => page.posted.filter((m) => m.type === 'grabExactFrame');
const receipt = (page) => page.player('A').committedPicture();

async function withPage(fn) {
  const copied = [];
  const bitmap = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
  globalThis.createImageBitmap = async () => ({ width: 1280, height: 720, close() {} });
  const page = createPage({
    clips: [A], tiles: ['A'], bootEnv: liveTranscode(copied),
    // One keyframe: the first picture opens at once, frame 300 is three seconds of decoding away.
    model: () => ({ startT: START_T, gop: A.frames, seekBaseMs: 30, perFrameMs: 10, preview: { atMs: 60 } }),
  });
  try { await fn(page, copied); } finally {
    page.dispose();
    if (bitmap) Object.defineProperty(globalThis, 'createImageBitmap', bitmap); else delete globalThis.createImageBitmap;
  }
}

async function until(page, pred, ms = 6000) {
  for (let t = 0; t < ms && !pred(); t += 20) { page.advance(20); await flush(); }
  return pred();
}

/** A seek to frame 300 on its way with its quick still on the sink: the decoder's shown time is still the first picture's. */
async function quickStillOf300(page) {
  page.open().settle();
  page.act('seek', 300);
  assert.ok(await until(page, () => receipt(page).quality === 'quick', 400), 'the quick still shows');
  const p = page.player('A');
  assert.deepEqual([receipt(page).frame, p.seekTarget !== null, p.currentFrame()], [300, true, 0],
    'frame 300 is on the sink while the seek is still on its way');
}

/** The one request for the host's exact picture, with the time it names. */
async function oneAsk(page) {
  assert.ok(await until(page, () => asks(page).length > 0, 200), 'the host is asked for the exact picture');
  assert.equal(asks(page).length, 1, `one request: ${JSON.stringify(asks(page))}`);
  const [ask] = asks(page);
  assert.ok(Math.abs(ask.t - 10) < 1e-9, `the host is asked for 10 s of the file (frame 300 of a clip that starts at 1/60 s), not ${ask.t} s`);
  return ask;
}
const answer = (page, ask, body) => page.send({ type: 'exactFrame', clipId: 'A', reqId: ask.reqId, ...body });
const landed = (page) => until(page, () => page.player('A').seekTarget === null && receipt(page).quality === 'full');

test('Save of a quick still: the host\'s exact picture of the still\'s own time, named by its frame', async () => {
  await withPage(async (page) => {
    await quickStillOf300(page);
    page.act('saveFrame');
    const ask = await oneAsk(page);
    answer(page, ask, { png: EXACT, w: 1280, h: 720 });
    assert.ok(await until(page, () => saves(page).length > 0, 200), 'saved');
    assert.equal(saves(page).length, 1);
    assert.deepEqual([saves(page)[0].frame, [...saves(page)[0].data]], [300, [...EXACT]]);
  });
});

test('Copy of a quick still: the same exact picture on the clipboard', async () => {
  await withPage(async (page, copied) => {
    await quickStillOf300(page);
    page.act('copyFrame');
    const ask = await oneAsk(page);
    answer(page, ask, { png: EXACT, w: 1280, h: 720 });
    assert.ok(await until(page, () => copied.length > 0, 200), 'copied');
    assert.deepEqual([...new Uint8Array(await copied[0].parts['image/png'].arrayBuffer())], [...EXACT]);
    assert.equal(saves(page).length, 0, 'nothing saved');
  });
});

test('the exact picture arrives after the seek landed: still frame 300\'s own', async () => {
  await withPage(async (page) => {
    await quickStillOf300(page);
    page.act('saveFrame');
    const ask = await oneAsk(page);
    assert.ok(await landed(page), 'the seek lands');
    assert.equal(saves(page).length, 0, 'nothing is saved before the host answers');
    answer(page, ask, { png: EXACT, w: 1280, h: 720 });
    assert.ok(await until(page, () => saves(page).length > 0, 200), 'saved');
    assert.deepEqual([saves(page)[0].frame, [...saves(page)[0].data]], [300, [...EXACT]]);
    assert.equal(asks(page).length, 1, 'no second request');
  });
});

test('the host cannot give the exact picture once the seek landed: the full picture on screen, named 300', async () => {
  await withPage(async (page) => {
    await quickStillOf300(page);
    page.act('saveFrame');
    const ask = await oneAsk(page);
    assert.ok(await landed(page), 'the seek lands');
    answer(page, ask, { error: 'ffmpeg failed' });
    assert.ok(await until(page, () => saves(page).length > 0, 200), 'saved');
    assert.equal(saves(page)[0].frame, 300);
    assert.deepEqual(display(saves(page)[0].data), { quality: 'full', frame: 300 });
  });
});

test('the host cannot give the exact picture while only the quick still shows: nothing is saved, and the page says so', async () => {
  await withPage(async (page) => {
    await quickStillOf300(page);
    page.act('saveFrame');
    const ask = await oneAsk(page);
    answer(page, ask, { error: 'ffmpeg failed' });
    await until(page, () => saves(page).length > 0, 200);
    assert.deepEqual(saves(page), [], 'a quick still\'s own pixels are never saved as the frame');
    assert.ok(page.toasts.includes('Save cancelled: the frame is still loading'), `toasts: ${JSON.stringify(page.toasts)}`);
  });
});

test('the decoder is replaced while the host is asked: nothing is saved', async () => {
  await withPage(async (page) => {
    await quickStillOf300(page);
    page.act('saveFrame');
    const ask = await oneAsk(page);
    page.send({ type: 'libav', clipId: 'A', meta: { native: false } });
    await flush();
    answer(page, ask, { png: EXACT, w: 1280, h: 720 });
    await until(page, () => saves(page).length > 0, 400);
    assert.deepEqual(saves(page), [], 'the old decoder\'s picture is not saved under the new one');
  });
});
