'use strict';
// Seeded random walks over today's page (test/sim/page.js), extending the Compare transport fuzzer of
// test/host/player_unified_test.js: intent changes interleaved with virtual time, invariants 1-9 of
// docs/notes/playback-core-plan.md 3.3 checked on every animation frame and at every paused rest.
// Replay one walk: VPE_SIM_SEED=<seed> node test/run.js unit --grep walk_sim (VPE_SIM_WALKS=<n>: more walks).
const assert = require('assert');
const { mulberry32 } = require('../lib/virtual-clock');
const { frameAtOf } = require('./fake-decoder');
const { withPage, S } = require('./page');
const { createRunner } = require('./runner');

const { test, done } = createRunner('walk_sim');
/**
 * Current-code invariant violations the walks found, quarantined per seed by the first failure's message
 * (docs/TESTING.md "Known issues"). A seed whose failure matches is reported KNOWN; any other failure fails.
 * Each has an exact scripted reproduction in page_sim_test.js.
 */
const KNOWN_WALK = [
  { id: 'restore-over-intent', reason: 'restore after a decoder restart re-applies the old frame and play state over an intent made while it reopened',
    matches: (m) => /^inv \d/.test(m) && m.includes('[intent during reopen]') },
  { id: 'clock-outside-clip', reason: 'Compare: Play where the clock tile is outside its clip (its offset) holds the clock, the timeline freezes',
    matches: (m) => m.startsWith('inv 6 (clock): ') },
  { id: 'play-at-end-pending', reason: 'Play on the last picture restarts from 0 although a seek is still on its way (restartAtEnd)',
    matches: (m) => /^inv 4: second seek \{[^}]*"op":"seekTime","t":0,/.test(m) },
  { id: 'toast-timer', reason: 'the hide timer of a toast (media/controls.js, global setTimeout) outlives dispose',
    matches: (m) => { const x = /^inv 8: left after dispose (\{.*\})$/.exec(m); if (!x) return false; const l = JSON.parse(x[1]); return !l.frames && l.timers === l.global; } },
];

const clip = (id, fps, frames) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const NL = '\n';
const DEFER_MAX_MS = 8000; // media/player-unified.js: a held target goes out after this even if the seek never landed

/** The walk's world, picked by the seed: one video or Compare, timing and latency knobs. */
const CONFIGS = {
  single: (r) => ({
    clips: [clip('A', 30, 150)],
    model: () => ({
      seekBaseMs: 20 + r() * 200, perFrameMs: r() * 8, jitterMs: r() * 40, aheadMs: 100 + r() * 500, gop: 6 + Math.floor(r() * 30),
      ...(r() < 0.3 ? { gaps: [[40, 42], [90, 90]] } : {}), ...(r() < 0.2 ? { startT: 3600 } : {}),
      ...(r() < 0.2 ? { audioExtraS: 0.5 } : {}), adversary: { stale: 0.3, duplicate: 0.3 },
    }),
  }),
  compare: (r) => ({
    clips: [clip('A', 30, 120), clip('B', 24, 150), clip('C', 25, 60)].slice(0, r() < 0.5 ? 2 : 3),
    model: () => ({ seekBaseMs: 20 + r() * 150, perFrameMs: r() * 6, jitterMs: r() * 30, aheadMs: 100 + r() * 400, gop: 12 }),
  }),
};

/**
 * One walk. Returns nothing; throws on the first broken invariant, with the trace written to test/out.
 * @param {string} kind @param {number} seed @param {number} steps
 */
function walk(kind, seed, steps) {
  const r = mulberry32(seed * 7919 + 13);
  const conf = CONFIGS[kind](r);
  const tiles = conf.clips.length > 1 ? conf.clips.map((c) => c.id) : undefined;
  withPage(`walk-${kind}`, { clips: conf.clips, tiles, model: conf.model, seed, vsync: { jitterMs: 3, dropRate: 0.05 } }, (page) => {
    page.open();
    const tab = () => page.tab();
    const dec = (id) => page.player(id);
    const clockDec = () => dec(page.clockId());
    const multi = () => tab().tiles.length >= 2;
    const mapped = (id, t = tab()) => page.app.engine.shownFrame(id, t.frame, S.getOffset(t, id), t.fps).frame;
    let op = 'open';
    let step = 0;
    /** Set once an intent came while a restarted decoder was still opening (KNOWN: the restore wins over it). */
    let tag = '';
    let reopening = /** @type {any} */ (null);
    const at = () => `step ${step} (${op}) at ${page.clock.now().toFixed(1)} ms${tag}: ${JSON.stringify(page.snapshot())}`;
    /** The target a user seek or step set, while it is on its way (invariant 3). */
    let target = /** @type {number | null} */ (null);
    /** Decoders that stopped (not ended) since the last intent: nothing may play them (invariant 5). */
    const stoppedSince = new Map();
    let abOutside = 0;
    let clockOutside = 0;
    let abEntered = false;
    const pendingSince = new Map();
    const intent = (name) => {
      op = name;
      target = null;
      abEntered = false;
      stoppedSince.clear();
      if (reopening && name !== 'wait' && name !== 'restart') tag = ' [intent during reopen]';
    };

    // ---- every animation frame ----
    page.onFrame(() => {
      const t = tab();
      const c = clockDec();
      if (reopening && reopening.firstShown) reopening = reopening.seen ? null : Object.assign(reopening, { seen: true });
      // 3: while the clock decoder's seek is on its way, the bar stays on the target (never the old picture).
      if (target !== null && c && c.seekTarget === null && (t.playing || c.currentFrame() === t.frame)) target = null; // landed
      if (target !== null && c && c.seekTarget !== null && !multi()) {
        assert.strictEqual(t.frame, target, `inv 3: bar left the pending target ${target}; ${at()}`);
      }
      for (const id of t.tiles) {
        const p = dec(id);
        if (!p) continue;
        // 6: a tile outside its clip never plays.
        if (multi() && mapped(id, t) === null) assert.strictEqual(p.isPlaying(), false, `inv 6: ${id} out of range plays; ${at()}`);
        // 5: a stopped decoder is not played again (no Loop, no Autoplay) until the user asks.
        if (stoppedSince.has(p)) {
          assert.strictEqual(p.edge.filter((e) => e.op === 'play').length, stoppedSince.get(p), `inv 5: ${id} played after it stopped; ${at()}`);
        }
      }
      // 6: the clock tile outside its clip while the tab plays leaves nothing to move the timeline.
      clockOutside = t.playing && multi() && mapped(page.clockId(), t) === null ? clockOutside + 1 : 0;
      assert.ok(clockOutside < 60, `inv 6 (clock): ${page.clockId()} outside its clip for 1 s while playing; ${at()}`);
      // 7: once playback is inside [A, B], it never shows a picture outside for more than one frame.
      const ab = page.ui.ab;
      if (t.playing && ab.isSet() && !multi()) {
        const [a, b] = abFrames;
        const outside = t.frame < a || t.frame > b;
        if (!outside) abEntered = true;
        abOutside = outside && abEntered ? abOutside + 1 : 0;
        assert.ok(abOutside <= 1, `inv 7: outside A-B [${a}, ${b}] for ${abOutside} frames; ${at()}`);
      } else abOutside = 0;
    });
    let abFrames = [0, 0];
    let playedAt = -1;
    const seenEdge = new Map();
    const checkEdge = () => {
      for (const [id, p] of page.app.players) {
        const from = seenEdge.get(p) || 0;
        let lastGen = -1;
        for (const e of p.edge.slice(from)) {
          // 4: no seek reaches a paused decoder whose seek is still on its way (unless held for DEFER_MAX_MS, or Play
          // sends the held target first: cc26548).
          if ((e.op === 'seekFrame' || e.op === 'seekTime') && e.whilePending && e.at !== playedAt) {
            const since = pendingSince.get(p);
            assert.ok(since !== undefined && e.at - since >= DEFER_MAX_MS - 50, `inv 4: second seek ${JSON.stringify(e)} to ${id} while one is on its way; ${at()}`);
          }
          if (e.ev === 'request') pendingSince.set(p, e.at);
          // 9: pictures come only from the newest request (a stale reply shows nothing).
          if (e.ev === 'picture') { assert.ok(e.gen >= lastGen, `inv 9: picture of an older request ${JSON.stringify(e)}; ${at()}`); lastGen = e.gen; }
          if (e.ev === 'stopped') stoppedSince.set(p, p.edge.filter((x) => x.op === 'play').length);
          // 6: when the clock ends, the followers pause with it.
          if (e.ev === 'ended' && multi() && id === page.clockId() && page.ui.getPrefs().onEnd !== 'loop') {
            for (const fid of tab().tiles) if (fid !== id) assert.strictEqual(dec(fid).isPlaying(), false, `inv 6: follower ${fid} plays after the clock ended; ${at()}`);
          }
        }
        seenEdge.set(p, p.edge.length);
      }
    };
    page.onFrame(checkEdge);

    // ---- at a paused rest ----
    const restCheck = () => {
      if (tab().playing) {
        page.act('playPause');
        if (reopening) tag = ' [intent during reopen]';
      }
      op += ' +rest';
      target = null;
      try { page.settle(DEFER_MAX_MS + 4000); } catch (e) { throw new Error(`inv 8: no rest: ${at()}
${e.message}`); }
      checkEdge();
      const t = tab();
      const c = clockDec();
      // 1: the bar says the frame of the picture on screen.
      assert.strictEqual(page.bar().frame, t.frame, `inv 1: rendered bar ${page.bar().frame} vs tab ${t.frame}; ${at()}`);
      if (!multi()) {
        assert.strictEqual(t.frame, c.currentFrame(), `inv 1: bar ${t.frame}, picture on screen ${c.currentFrame()}; ${at()}`);
        // 2: the picture shown is a real one whose frame frameAt names.
        assert.strictEqual(frameAtOf(c.timing, c.shownT), t.frame, `inv 2: ${at()}`);
      } else {
        for (const id of t.tiles) {
          const want = mapped(id, t);
          if (want === null) continue;
          assert.strictEqual(dec(id).currentFrame(), want, `inv 6: paused tile ${id} shows ${dec(id).currentFrame()}, wants ${want}; ${at()}`);
        }
      }
      // 8: at rest the page asks for no animation frame.
      const f = page.clock.frames();
      page.advance(1000);
      assert.strictEqual(page.clock.frames(), f, `inv 8: frames at rest; ${at()}`);
      assert.strictEqual(page.bar().loading, 0, `rest: no loading ring; ${at()}`);
    };

    const pick = (n) => Math.floor(r() * n);
    const OPS = multi()
      ? ['playPause', 'playPause', 'seek', 'steps', 'wheel', 'offset', 'setClock', 'loop', 'hide', 'restart', 'wait']
      : ['playPause', 'playPause', 'seek', 'steps', 'wheel', 'rate', 'loop', 'ab', 'hide', 'restart', 'wait'];
    for (step = 0; step < steps; step++) {
      const name = OPS[pick(OPS.length)];
      const t = tab();
      const max = Math.max(1, t.maxFrame);
      intent(name);
      if (name === 'playPause') {
        page.act('playPause');
        if (tab().playing) playedAt = page.clock.now();
      }
      else if (name === 'seek') { page.act('seek', pick(max + 1)); target = tab().frame; } else if (name === 'steps') {
        const n = 1 + pick(6);
        const key = r() < 0.5 ? 'nextFrame' : 'prevFrame';
        for (let i = 0; i < n; i++) { page.act(key); page.advance(pick(40)); }
        target = tab().playing ? null : tab().frame;
      } else if (name === 'wheel') {
        const d = r() < 0.5 ? 100 : -100;
        for (let i = 0, n = 1 + pick(8); i < n; i++) { page.wheel(d); page.advance(30); }
        target = tab().playing ? null : tab().frame;
      } else if (name === 'rate') page.act('rateSet', [0.5, 1, 2][pick(3)]);
      else if (name === 'loop') page.act('loop');
      else if (name === 'ab') {
        if (page.ui.ab.isSet()) page.ui.ab.clear();
        else {
          const a = pick(max - 20);
          const b = a + 10 + pick(20);
          abFrames = [a, b];
          page.ui.ab.set('a', a / t.fps, a);
          page.ui.ab.set('b', b / t.fps, b);
        }
      } else if (name === 'offset') page.commit((ws) => S.nudgeOffset(ws, t.tiles[1 + pick(t.tiles.length - 1)], pick(41) - 20), 'offset');
      else if (name === 'setClock') page.act('setClock', t.tiles[pick(t.tiles.length)]);
      else if (name === 'hide') {
        page.send({ type: 'setVisible', visible: false });
        page.advance(pick(500));
        page.send({ type: 'setVisible', visible: true });
      } else if (name === 'restart') {
        const id = t.tiles[pick(t.tiles.length)];
        page.send({ type: 'libav', clipId: id, meta: { native: false } });
        if (id === page.clockId()) reopening = dec(id);
      }
      page.advance(pick(900));
      checkEdge();
      if (r() < 0.2 || step === steps - 1) restCheck();
    }
    page.dispose();
    const leaks = page.leaks();
    assert.ok(!leaks.timers && !leaks.frames, `inv 8: left after dispose ${JSON.stringify(leaks)}`);
  });
}

const one = process.env.VPE_SIM_SEED !== undefined && process.env.VPE_SIM_SEED !== '' ? Number(process.env.VPE_SIM_SEED) : null;
const count = Number(process.env.VPE_SIM_WALKS) || 50;
const seeds = one !== null ? [one] : Array.from({ length: count }, (_, i) => i + 1);
for (const kind of Object.keys(CONFIGS)) {
  test(`walks ${kind}: ${seeds.length} seeded walks keep invariants 1-9`, () => {
    const bad = [];
    const known = new Map();
    for (const seed of seeds) {
      try { walk(kind, seed, 30); } catch (e) {
        const first = String(e.message).replace(/^walk-\w+ \(seed \d+\): /, '').split(NL)[0];
        const k = KNOWN_WALK.find((x) => x.matches(first));
        if (k) { known.set(k.id, [...(known.get(k.id) || []), seed]); continue; }
        bad.push(seed);
        if (bad.length === 1) {
          console.log(`walk ${kind} seed ${seed}: ${e.message.split(NL).slice(0, 3).join(`${NL}  `)}`);
          console.log(`  replay: VPE_SIM_SEED=${seed} node test/run.js unit --grep walk_sim`);
        }
      }
    }
    for (const [id, list] of known) console.log(`KNOWN walks ${kind}: ${KNOWN_WALK.find((x) => x.id === id).reason} (seeds ${list.join(' ')})`);
    assert.deepStrictEqual(bad, [], `failing seeds (${kind})`);
  });
}

done();
