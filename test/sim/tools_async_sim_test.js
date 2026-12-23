'use strict';
// Late answers on today's page: a keyframe index or an export grab that answers after its clip was replaced or the
// page ended must change nothing and send nothing for the wrong picture.
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { finish } = require('../lib/finish');
const { createPage } = require('./page');
const { pngCanvas } = require('../lib/stub-port');

after(() => finish('tools async sim: all tests ran'));

const clip = (id, fps, frames) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const A = clip('A', 30, 300);
const B = clip('B', 30, 300);
const C = clip('C', 30, 300);
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];

/** Keyframes every 2 s for each clip, as media/xray.js reports them, and a PNG whose last byte names the clip. */
const tools = (env) => ({
  ...env,
  createPlayer: (spec, host, hooks) => {
    const p = env.createPlayer(spec, host, hooks);
    p.onWorkerRead = () => {};
    p.snapshotSource = () => pngCanvas(spec, [...PNG, spec.id.charCodeAt(0)]);
    return p;
  },
  widgets: {
    ...env.widgets,
    createXray: (o) => ({
      isShown: () => false, toggle() {}, chapterTicks() {}, dispose() {},
      _state: () => ({ n: 4, key: [1, 1, 1, 1], pts: [0, 2, 4, 6], p: o.getPlayer(), base: 0 }),
    }),
  },
});
/** The Svelte bar's X-ray strip adopts the page's strip while X-ray is on; the keyframe index is read from it. */
const showXray = (page) => page.app.tools.xrayHost.adopt({});

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const press = (page, key, init = {}) => page.doc.body.fire('keydown', { key, bubbles: true, cancelable: true, ...init });
const seeksTo = (p, frame) => p.edge.filter((e) => (e.op === 'seekFrame' || e.op === 'seekTime') && e.frame === frame).length;
const replies = (page, id) => page.posted.filter((m) => m.type === 'exportFrame' && m.id === id);

async function withPage(o, fn) {
  const page = createPage({ ...o, bootEnv: tools });
  try { await fn(page); } finally { page.dispose(); }
}

test('{ } step to the previous / next keyframe with X-ray off: the index is built without the strip', async () => {
  const asked = [];
  const indexing = (env) => {
    const base = tools(env);
    return {
      ...base,
      widgets: {
        ...base.widgets,
        createXray: (o) => {
          const x = base.widgets.createXray(o);
          return { ...x, indexKeys: (dir) => { asked.push(dir); return Promise.resolve(true); } };
        },
      },
    };
  };
  const page = createPage({ clips: [A], tiles: ['A'], bootEnv: indexing });
  try {
    page.open().settle();
    press(page, '}');
    await flush();
    page.settle();
    assert.equal(page.tab().frame, 60, 'the next keyframe, 2 s in');
    press(page, '}');
    await flush();
    page.settle();
    assert.equal(page.tab().frame, 120);
    press(page, '{');
    await flush();
    page.settle();
    assert.equal(page.tab().frame, 60, 'back to the previous keyframe');
    assert.deepEqual(asked, [1, 1, -1], 'each step indexes its direction first');
  } finally { page.dispose(); }
});

test('a keyframe index that answers after its clip was replaced seeks nothing; the new clip asks for its own', async () => {
  await withPage({ clips: [A, C], tiles: ['A'] }, async (page) => {
    page.open().settle();
    showXray(page);
    press(page, '}');
    page.send({ type: 'replaceTile', oldId: 'A', newId: 'C', clip: C });
    await flush();
    page.runUntil(() => !!page.player('C') && page.player('C').firstShown, 2000, 'C opens');
    page.settle();
    const c = page.player('C');
    assert.equal(seeksTo(c, 60), 0, 'no seek from the old clip\'s index');
    assert.notEqual(page.tab().frame, 60);
    press(page, '}');
    await flush();
    page.settle();
    assert.equal(page.tab().frame, 60, 'the new clip steps to its own next keyframe');
  });
});

test('a keyframe index that answers after the page ended seeks nothing', async () => {
  await withPage({ clips: [A], tiles: ['A'] }, async (page) => {
    page.open().settle();
    showXray(page);
    press(page, '}');
    page.reboot();
    await flush();
    page.open().settle();
    assert.equal(page.tab().frame, 0);
    assert.equal(seeksTo(page.player('A'), 60), 0);
  });
});

test('an export grab whose clip was replaced while it waited answers with an error, never a picture', async () => {
  await withPage({ clips: [A, C], tiles: ['A'] }, async (page) => {
    page.open().settle();
    page.send({ type: 'exportGrab', id: 1, frame: 30 });
    await flush();
    page.send({ type: 'replaceTile', oldId: 'A', newId: 'C', clip: C });
    page.advance(3000);
    await flush();
    page.advance(3000);
    await flush();
    const got = replies(page, 1);
    assert.equal(got.length, 1, `one answer: ${JSON.stringify(got)}`);
    assert.equal(got[0].data, undefined, 'no picture');
    assert.equal(typeof got[0].error, 'string');
  });
});

test('an export grab still queued when its clip is replaced answers with an error, never the new clip\'s picture', async () => {
  await withPage({ clips: [A, C], tiles: ['A'] }, async (page) => {
    page.open().settle();
    page.send({ type: 'exportGrab', id: 5, frame: 30 });
    page.send({ type: 'exportGrab', id: 6, frame: 60 });
    page.send({ type: 'replaceTile', oldId: 'A', newId: 'C', clip: C });
    for (let i = 0; i < 10 && replies(page, 6).length === 0; i++) { await flush(); page.advance(500); }
    for (const id of [5, 6]) {
      const got = replies(page, id);
      assert.equal(got.length, 1, `one answer for ${id}: ${JSON.stringify(got)}`);
      assert.equal(got[0].data, undefined, `no picture of C for ${id}`);
      assert.equal(typeof got[0].error, 'string');
    }
  });
});

test('an export grab that waits when the page ends sends nothing', async () => {
  await withPage({ clips: [A], tiles: ['A'] }, async (page) => {
    page.open().settle();
    page.send({ type: 'exportGrab', id: 2, frame: 30 });
    await flush();
    page.reboot();
    page.advance(3000);
    await flush();
    assert.deepEqual(replies(page, 2), []);
  });
});

test('an export grab names its clip: in Compare it grabs that tile, not the clock tile', async () => {
  await withPage({ clips: [A, B], tiles: ['A', 'B'] }, async (page) => {
    page.open().settle();
    page.send({ type: 'exportGrab', id: 3, frame: 30, clipId: 'B' });
    // Short steps let the answer run between animation frames, as on a real page: the group puts B back on the tab's
    // frame a frame after the export landed it, and a snapshot taken after that is refused.
    for (let i = 0; i < 400 && !replies(page, 3).length; i++) { await flush(); page.advance(5); }
    const [got] = replies(page, 3);
    assert.ok(got && got.data, `a picture: ${JSON.stringify(got)}`);
    assert.equal(got.data[got.data.length - 1], 'B'.charCodeAt(0), 'from B');
  });
});

test('an export grab for a clip the page no longer shows answers with an error', async () => {
  await withPage({ clips: [A, B], tiles: ['A'] }, async (page) => {
    page.open().settle();
    page.send({ type: 'exportGrab', id: 4, frame: 30, clipId: 'B' });
    for (let i = 0; i < 10 && !replies(page, 4).length; i++) { await flush(); page.advance(200); }
    const [got] = replies(page, 4);
    assert.ok(got, 'an answer');
    assert.equal(got.data, undefined, 'no picture of another clip');
    assert.equal(typeof got.error, 'string');
  });
});

/** media/xray.js itself on this page's document; its worker never starts (no decoder files in Node). */
function realXray(page) {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../../media/xray.js'), 'utf8');
  const globals = {
    document: page.doc, window: page.dom.win, getComputedStyle: (el) => page.dom.win.getComputedStyle(el),
    MutationObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 0, performance: { now: () => 0 },
    VpeModes: undefined, VpePlayback: require('../../media/dist/playback-core'),
  };
  // eslint-disable-next-line no-new-func
  return new Function(...Object.keys(globals), `${src}\nreturn createXray;`)(...Object.values(globals));
}

test('X-ray: each mount gives back the strip the Svelte bar lent it', async () => {
  let page = null;
  const bootEnv = (env) => {
    const t = tools(env);
    return { ...t, widgets: { ...t.widgets, createXray: (o) => realXray(page)(o) } };
  };
  page = createPage({ clips: [A], tiles: ['A'], bootEnv });
  const hovers = (el) => (el._listeners.get('mousemove')?.length ?? 0) + (el._listeners.get('pointermove')?.length ?? 0);
  try {
    page.open().settle();
    const strips = [];
    for (let mount = 0; mount < 3; mount++) {
      if (mount) page.reboot().open().settle();
      const strip = page.doc.createElement('div');
      strips.push(strip);
      const parts = { canvas: page.doc.createElement('canvas'), legend: page.doc.createElement('div'), tip: page.doc.createElement('div'), hoverTarget: strip };
      page.app.tools.xrayHost.adopt(parts);
      page.app.tools.xrayHost.show();
      await flush();
      assert.ok(hovers(strip) > 0, `mount ${mount + 1}: it hovers the lent strip`);
      assert.deepStrictEqual(strips.slice(0, -1).map(hovers), strips.slice(0, -1).map(() => 0), `mount ${mount + 1}: the earlier strips are let go`);
    }
    page.dispose();
    assert.equal(hovers(strips[2]), 0, 'the end lets the last strip go');
    assert.equal(page.doc.querySelectorAll('#xray, #xrayChapters').length, 0, 'no strip of its own');
  } finally { page.dispose(); }
});

test('X-ray in parts: it draws into the lent strip, adds nothing to the page and hears no keys', async () => {
  const page = createPage({ clips: [A], tiles: ['A'], bootEnv: tools });
  try {
    page.open().settle();
    const strip = page.doc.createElement('div');
    const parts = { canvas: page.doc.createElement('canvas'), legend: page.doc.createElement('div'), tip: page.doc.createElement('div'), hoverTarget: strip };
    const keysBefore = page.doc._listeners?.get('keydown')?.length ?? 0;
    const chapters = [];
    const xr = realXray(page)({
      parts, getPlayer: () => null, fmtTime: String, toast: () => {}, log: () => {}, onChapters: (l) => chapters.push(l),
    });
    xr.toggle(true);
    await flush();
    assert.equal(page.doc.querySelectorAll('#xray, #xrayChapters').length, 0, 'no strip or chapter row of its own');
    assert.ok(!page.doc.body.classList.contains('xray'), 'no body class: the Svelte bar lays the strip out');
    assert.equal(page.doc._listeners?.get('keydown')?.length ?? 0, keysBefore, 'no keydown listener');
    assert.ok((strip._listeners.get('mousemove')?.length ?? 0) + (strip._listeners.get('pointermove')?.length ?? 0) > 0, 'it hovers the lent strip');
    xr.dispose();
    assert.equal((strip._listeners.get('mousemove')?.length ?? 0) + (strip._listeners.get('pointermove')?.length ?? 0), 0, 'dispose ends its listeners');
  } finally { page.dispose(); }
});
