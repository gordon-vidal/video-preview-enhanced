'use strict';
// The DecoderPort contract (media/playback/decoder-port.ts; docs/notes/playback-core-plan.md 3.4), written once and run
// against every decoder the core drives: FakeDecoderPort and FramePlayer in layer 1 (test/unit/decoder_port_test.js),
// the real engine on WebAssembly in layer 2 (test/engine/decoder_port.js). A fake that passes here is a verified fake.
//
//   await runDecoderPortContract('engine', async () => ({ port, until(cond, what, ms), wait(ms), close() }));
//
// until(cond, what, ms) moves the decoder's time (virtual or real) until cond() is truthy and throws after ms.
const assert = require('assert');

const FACT_TYPES = {
  gen: 'number', ready: 'boolean', reportsPictures: 'boolean', presented: 'boolean', shown: 'number|null',
  shownCount: 'number', frame: 'number', frames: 'number', playing: 'boolean|null', phase: 'string|null',
  pendingSeek: 'boolean', stale: 'boolean', owesFrame: 'boolean', busy: 'boolean', waitingPicture: 'boolean',
  loop: 'boolean|null',
};
const INFO_TYPES = {
  kind: 'string', startT: 'number', duration: 'number|null', fps: 'number', frames: 'number', width: 'number',
  height: 'number', hasAudio: 'boolean', lossy: 'boolean',
};
const COSTS = ['cached', 'packets', 'decode', 'restart'];

const typeOf = (v) => (v === null ? 'null' : typeof v);
function shape(obj, types, what) {
  assert.deepStrictEqual(Object.keys(obj).sort(), Object.keys(types).sort(), `${what}: its fields`);
  for (const [k, t] of Object.entries(types)) assert.ok(t.split('|').includes(typeOf(obj[k])), `${what}.${k} is ${t}, got ${typeOf(obj[k])}`);
}

/**
 * @param {string} label
 * @param {() => Promise<{ port: any, until: (cond: () => any, what: string, ms?: number) => Promise<any>,
 *   wait: (ms: number) => Promise<void>, close?: () => void }>} makePort
 */
async function runDecoderPortContract(label, makePort) {
  const at = (what) => `${label}: ${what}`;
  const h = await makePort();
  const { port } = h;
  const facts = () => port.portFacts();
  const events = { picture: [], seeked: [], end: [], error: [] };
  const stamps = [];
  for (const k of Object.keys(events)) {
    port.onPort(k, (e) => {
      events[k].push(e);
      // Every event carries the generation the decoder is in when it fires: an older one's reply never shows.
      const gen = facts().gen;
      if (e.gen !== gen) stamps.push(`${k} gen ${e.gen} while at ${gen}`);
    });
  }
  const settledOn = (k) => () => {
    const f = facts();
    return !f.pendingSeek && !f.stale && f.shown === k && f.frame === k && !f.busy;
  };
  const land = async (k, what) => {
    await h.until(settledOn(k), at(`${what}: lands on ${k} (${JSON.stringify(facts())})`), 10000);
    const last = events.picture[events.picture.length - 1];
    assert.ok(last && last.frame === k, at(`${what}: the last picture is frame ${k}, got ${last && last.frame}`));
  };

  try {
    // ---- open: the file's numbers, then the first picture ----
    await h.until(() => port.portInfo() && facts().presented, at('first picture'), 20000);
    const info = port.portInfo();
    shape(info, INFO_TYPES, at('portInfo()'));
    assert.ok(info.fps > 0 && info.frames > 1 && info.width > 0 && info.height > 0, at(`portInfo() numbers: ${JSON.stringify(info)}`));
    assert.ok(info.duration === null || info.duration > 0, at('portInfo().duration'));
    shape(facts(), FACT_TYPES, at('portFacts()'));
    assert.strictEqual(facts().reportsPictures, true, at('counts its pictures'));
    assert.ok(facts().shownCount > 0, at('counts the first picture'));
    const frames = info.frames;

    // ---- seek and step: land exactly, generations never go back ----
    const k = Math.floor(frames / 2);
    let gen = facts().gen;
    port.seekFrame(k);
    assert.ok(facts().gen >= gen, at('seek: the generation does not go back'));
    await land(k, 'seek');
    const pic = events.picture[events.picture.length - 1];
    assert.ok(['quick', 'sharp', 'full'].includes(pic.quality) && pic.width > 0 && pic.height > 0
      && Number.isFinite(pic.pts), at(`picture descriptor ${JSON.stringify(pic)}`));
    gen = facts().gen;
    port.seekFrame(k + 1, false, 1);
    await land(k + 1, 'step forward');
    port.seekFrame(k, false, -1);
    await land(k, 'step back');
    assert.ok(facts().gen >= gen, at('steps: the generation does not go back'));
    const seeked = events.seeked[events.seeked.length - 1];
    if (seeked) assert.ok(Number.isFinite(seeked.pts) && Number.isFinite(seeked.frame), at('seeked event'));

    // ---- canServe: the shown picture is at hand, any frame has a cost ----
    assert.strictEqual(port.canServe({ frame: k }).cost, 'cached', at('canServe(shown frame)'));
    for (const target of [{ frame: 0 }, { frame: frames - 1 }, { pts: info.startT }]) {
      const r = port.canServe(target);
      assert.ok(COSTS.includes(r.cost), at(`canServe(${JSON.stringify(target)}) cost ${r.cost}`));
      assert.ok(r.ms === undefined || r.ms >= 0, at('canServe ms'));
    }
    assert.strictEqual(typeof port.setOutputSize(640, 360, { when: 'next-seek' }), 'boolean', at('setOutputSize'));

    // ---- hidden: rests, and shows the same frame when shown again ----
    port.setHidden(true);
    port.setHidden(true);
    await h.until(() => !facts().busy, at('hidden: rests'), 5000);
    port.setHidden(false);
    await land(k, 'shown again');

    // ---- play and pause ----
    port.setLoop(false);
    port.play();
    assert.strictEqual(facts().playing, true, at('play: playing'));
    await h.until(() => facts().frame > k + 2, at('play: frames advance'), 10000);
    port.pause();
    assert.strictEqual(facts().playing, false, at('pause: paused'));
    await h.until(() => !facts().busy, at('pause: settles'), 10000);
    const paused = facts().frame;
    await h.wait(200);
    assert.ok(Math.abs(facts().frame - paused) <= 1, at(`pause: holds (${paused} -> ${facts().frame})`));

    // ---- end: loop off stops at the last picture with one natural end ----
    const near = Math.max(0, frames - 10);
    port.seekFrame(near);
    await land(near, 'seek near the end');
    const ends = events.end.length;
    port.play();
    await h.until(() => events.end.length > ends, at('end: an end event'), 10000);
    const end = events.end[events.end.length - 1];
    assert.strictEqual(end.reason, 'natural', at('end: natural'));
    assert.ok(Number.isFinite(end.lastPts) && typeof end.terminal === 'boolean', at(`end event ${JSON.stringify(end)}`));
    assert.strictEqual(facts().playing, false, at('end: paused'));
    assert.ok(facts().frame >= frames - 2, at(`end: on the last pictures (${facts().frame} of ${frames})`));

    // ---- loop: wraps to the start, no end ----
    port.setLoop(true);
    port.seekFrame(near);
    await land(near, 'seek near the end, loop on');
    const loopEnds = events.end.length;
    port.play();
    let late = false;
    await h.until(() => {
      const f = facts().frame;
      if (f >= frames - 3) late = true;
      return late && f < near;
    }, at('loop: wraps to the start'), 10000);
    port.pause();
    assert.strictEqual(events.end.length, loopEnds, at('loop: no end event'));
    port.setLoop(false);

    assert.deepStrictEqual(stamps, [], at('events carry the current generation'));
    assert.deepStrictEqual(events.error, [], at('no decode errors'));

    // ---- close: idempotent, nothing after it ----
    port.close();
    port.close();
    const after = Object.values(events).reduce((n, list) => n + list.length, 0);
    port.tick(1e9);
    facts();
    await h.wait(100);
    assert.strictEqual(Object.values(events).reduce((n, list) => n + list.length, 0), after, at('no events after close'));
  } finally {
    if (h.close) h.close();
  }
}

module.exports = { runDecoderPortContract };
