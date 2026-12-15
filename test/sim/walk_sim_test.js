'use strict';
// Seeded walks over today's page checking invariants 1-10 (ADR 0007; replay: docs/TESTING.md).
const assert = require('assert');
const { mulberry32 } = require('../lib/virtual-clock');
const { withPage, S } = require('./page');
const { createRunner } = require('./runner');
const { tileFrame, landingPicture } = require('./oracle');

const { test, done } = createRunner('walk_sim');

/** A broken invariant with the evidence a KNOWN entry matches on. */
class Violation extends Error {
  constructor(inv, message, evidence = {}) { super(`inv ${inv}: ${message}`); this.inv = inv; this.evidence = evidence; }
}
const check = (ok, inv, message, evidence) => { if (!ok) throw new Violation(inv, message, evidence); };

/**
 * Current-code bugs the walks found (docs/TESTING.md "Known issues"); each has a scripted reproduction in
 * page_sim_test.js. A seed is KNOWN only when its first violation carries that bug's own evidence.
 */
/** @type {{ id: string, reason: string, matches: (e: any) => boolean }[]} */
const KNOWN_WALK = [];

const clip = (id, fps, frames) => ({ id, name: `${id.toLowerCase()}.mp4`, fps, frames, width: 1280, height: 720 });
const DEFER_MAX_MS = 8000; // media/page/: a held target goes out after this even if the seek never landed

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
    model: () => ({ seekBaseMs: 20 + r() * 150, perFrameMs: r() * 6, jitterMs: r() * 30, aheadMs: 100 + r() * 400, gop: 12,
      adversary: { stale: 0.3, duplicate: 0.3 } }),
  }),
};

function walk(kind, seed, steps) {
  const r = mulberry32(seed * 7919 + 13);
  const conf = CONFIGS[kind](r);
  const spec = Object.fromEntries(conf.clips.map((c) => [c.id, c]));
  const tiles = conf.clips.length > 1 ? conf.clips.map((c) => c.id) : undefined;
  withPage(`walk-${kind}`, { clips: conf.clips, tiles, model: conf.model, seed, vsync: { jitterMs: 3, dropRate: 0.05 } }, (page) => {
    page.open();
    const tab = () => page.tab();
    const dec = (id) => page.player(id);
    const clockDec = () => dec(page.clockId());
    const multi = () => tab().tiles.length >= 2;
    /** The oracle's frame for tile `id` at the tab's shared frame (fixture rates and lengths, committed offsets). */
    const want = (id, t = tab()) => (t.tiles.length < 2 ? t.frame
      : tileFrame(t.frame, spec[id], spec[page.clockId()], S.getOffset(t, id)));
    let op = 'open';
    let step = 0;
    const at = () => `step ${step} (${op}) at ${page.clock.now().toFixed(1)} ms: ${JSON.stringify(page.snapshot())}`;
    /** The newest seek / step target and its direction, kept through landing (invariants 2 and 3). */
    let target = /** @type {{ frame: number, dir: number, pic?: any, landed?: boolean } | null} */ (null);
    /** The clock decoder currently reopening and the latest action during the reopen. */
    let reopen = /** @type {any} */ (null);
    const intents = [];
    /** A user intent gets its own seq: decoder events after it compare later. `play`: Play from paused. */
    const noteIntent = (name, play = false) => { op = name; intents.push({ seq: page.nextSeq(), name, play, wasPlaying: tab().playing }); };
    /** After each user action: what it asked for, while a restarted clock decoder is still opening. */
    const did = () => { if (reopen && !reopen.dec.firstShown) reopen.intent = { frame: tab().frame, playing: tab().playing }; };
    let abFrames = [0, 0];
    let abOutside = 0;
    let abEntered = false;
    let clockStill = 0;
    let lastFrame = -1;
    /** Play's flush of the held target (cc26548): per decoder, the frame it may be sent at that moment. */
    let flush = /** @type {{ at: number, frames: Map<any, number | null> } | null} */ (null);

    // ---- the decoder edge, in event order ----
    const edgeState = new Map(); // decoder -> { from, newestGen, pendingSince, stoppedSeq, reqFrames }
    /** The request `gen` is the decoder's own re-seek right after setHidden(false) (media/engine.js setHidden). */
    const reseekAfterShow = (p, gen) => {
      const k = p.edge.findIndex((x) => x.ev === 'request' && x.gen === gen);
      return k > 0 && p.edge[k - 1].op === 'setHidden' && p.edge[k - 1].hidden === false;
    };
    /** The request `gen` is pause()'s own exact re-decode after catching up, and this seek replaces it at once. */
    const pauseReseekReplaced = (p, gen, at) => {
      const k = p.edge.findIndex((x) => x.ev === 'request' && x.gen === gen);
      return k > 0 && p.edge[k - 1].op === 'pause' && p.edge[k].at === at;
    };
    const checkEdge = () => {
      for (const [id, p] of page.app.players) {
        const st = edgeState.get(p) || { from: 0, newestGen: -1, pendingSince: undefined, stoppedSeq: null, reqFrames: new Map() };
        edgeState.set(p, st);
        const events = p.edge.slice(st.from);
        st.from = p.edge.length;
        events.forEach((e, n) => {
          if (e.op === 'seekFrame' || e.op === 'seekTime') {
            const next = events[n + 1];
            const play = events.find((x) => x.op === 'play' && x.at === e.at && x.seq > e.seq);
            if (e.op === 'seekTime' && e.t === 0 && e.atEnd && e.whilePending && play) {
              const last = intents.filter((i) => i.seq < e.seq).pop();
              throw new Violation('4 (play at end)', `restart from 0 over a seek on its way ${JSON.stringify(e)}; ${at()}`,
                { seek: e, play, userPlay: last && last.play ? last : null, lastIntent: last || null,
                  pendingFrame: st.reqFrames.get(e.pendingGen), reseekAfterShow: reseekAfterShow(p, e.pendingGen) });
            }
            if (e.whilePending) {
              // Playing (or Play pressed), reconcile sends the held newest target at once (cc26548).
              const newest = e.tab && e.tab.playing && e.op === 'seekFrame' && e.frame === want(id, { ...tab(), frame: e.tab.frame });
              const flushed = newest || (flush && flush.at === e.at && e.op === 'seekFrame' && flush.frames.get(p) === e.frame);
              const held = st.pendingSince !== undefined && e.at - st.pendingSince >= DEFER_MAX_MS - 50;
              // A late playing Compare follower prerolls ahead (ADR 0007): paused, then sought ahead in the same instant.
              const curWant = e.tab ? want(id, { ...tab(), frame: e.tab.frame }) : null;
              const preroll = multi() && id !== page.clockId() && !!e.tab?.playing && e.op === 'seekFrame'
                && curWant !== null && e.frame > curWant && pauseReseekReplaced(p, e.pendingGen, e.at);
              check(flushed || held || preroll, 4, `second seek ${JSON.stringify(e)} to ${id} while one is on its way; ${at()}`, { seek: e, next });
            }
          }
          if (e.ev === 'request') { st.newestGen = e.gen; st.pendingSince = e.at; st.reqFrames.set(e.gen, e.frame); }
          // 9: only the newest request's pictures show; an older reply is dropped and changes nothing.
          if (e.ev === 'picture') check(e.gen === st.newestGen, 9, `picture of request ${e.gen}, newest ${st.newestGen}; ${at()}`, { e });
          if (e.ev === 'reply' && e.gen < st.newestGen) {
            check(!e.accepted && JSON.stringify(e.before) === JSON.stringify(e.after), 9, `stale reply changed state ${JSON.stringify(e)}; ${at()}`, { e });
          }
          // 5: a stopped decoder is not played again until the user asks.
          if (e.ev === 'stopped') st.stoppedSeq = e.seq;
          if (e.op === 'play' && st.stoppedSeq !== null) {
            check(intents.some((i) => i.seq > st.stoppedSeq && i.seq < e.seq), 5, `${id} played after it stopped, no intent between; ${at()}`, { e });
            st.stoppedSeq = null;
          }
          // 6: when the clock ends, the followers pause with it.
          if (e.ev === 'ended' && multi() && id === page.clockId() && page.ui.getPrefs().onEnd !== 'loop') {
            for (const fid of tab().tiles) if (fid !== id) check(!dec(fid).isPlaying(), 6, `follower ${fid} plays after the clock ended; ${at()}`);
          }
        });
      }
    };
    page.onFrame(checkEdge);

    // ---- every animation frame ----
    page.onFrame(() => {
      const t = tab();
      const c = clockDec();
      if (reopen && reopen.dec.firstShown) {
        // The replacement has shown its first picture. The latest intent must stand.
        const now = { frame: t.frame, playing: t.playing };
        if (reopen.intent && (now.frame !== reopen.intent.frame || now.playing !== reopen.intent.playing)) {
          throw new Violation('3 (restore)', `restore ${JSON.stringify(reopen.restore)} over ${JSON.stringify(reopen.intent)}; ${at()}`,
            { restore: reopen.restore, intent: reopen.intent, restored: now });
        }
        reopen = null;
      }
      // 3: while the clock decoder's seek is on its way, the bar stays on the target (playing: never before it).
      if (target && c && !multi()) {
        if (c.seekTarget === null) {
          // Landed: paused it stays for invariant 2; playing on, playback owns the bar.
          if (t.playing) target = null; else target.landed = true;
        } else if (!target.landed) {
          check(t.playing ? t.frame >= target.frame : t.frame === target.frame, 3, `bar ${t.frame} left the pending target ${target.frame}; ${at()}`);
        }
      }
      for (const id of t.tiles) {
        const p = dec(id);
        if (p && multi() && want(id, t) === null) check(!p.isPlaying(), 6, `${id} out of range plays; ${at()}`);
      }
      // 6: with the clock tile outside its clip, nothing moves the timeline while the tab plays.
      const cid = page.clockId();
      clockStill = t.playing && multi() && want(cid, t) === null && t.frame === lastFrame ? clockStill + 1 : 0;
      lastFrame = t.frame;
      check(clockStill < 60, '6 (clock)', `${cid} outside its clip, timeline still for 1 s; ${at()}`,
        { target: want(cid, t), clockPlaying: c.isPlaying(), framesStill: clockStill });
      // 7: once playback is inside [A, B], it never shows a picture outside for more than one frame.
      if (t.playing && page.ui.getPrefs().abSet && !multi()) {
        const [a, b] = abFrames;
        const outside = t.frame < a || t.frame > b;
        if (!outside) abEntered = true;
        abOutside = outside && abEntered ? abOutside + 1 : 0;
        check(abOutside <= 1, 7, `outside A-B [${a}, ${b}] for ${abOutside} frames; ${at()}`);
      } else abOutside = 0;
    });

    // ---- at a paused rest ----
    const restCheck = () => {
      if (tab().playing) { noteIntent(`${op} +pause`); page.act('playPause'); did(); }
      op += ' +rest';
      try { page.settle(DEFER_MAX_MS + 4000); } catch (e) {
        if (e instanceof Violation) throw e;
        throw new Violation(8, `no rest: ${at()}`, { cause: e.message });
      }
      checkEdge();
      const t = tab();
      const c = clockDec();
      // 1: the bar renders the frame of the picture on screen.
      check(page.bar().frame === t.frame, 1, `rendered bar ${page.bar().frame} vs tab ${t.frame}; ${at()}`);
      const wc = want(page.clockId(), t);
      if (wc !== null) check(c.currentFrame() === wc, 1, `bar ${t.frame}: clock picture ${c.currentFrame()}, oracle ${wc}; ${at()}`);
      // 2: a settled paused seek or step shows the fixture's picture for its target.
      if (!multi() && target) {
        const pic = target.pic ?? landingPicture(c.timing.pics, target.frame, target.dir);
        check(c.shownT === pic.t && t.frame === pic.i, 2, `target ${target.frame} (dir ${target.dir}) wants picture ${pic.i} at ${pic.t}, shown ${c.shownT}; ${at()}`);
      }
      // 6: paused, every tile in its clip shows the oracle's frame.
      if (multi()) {
        for (const id of t.tiles) {
          const w = want(id, t);
          if (w !== null) check(dec(id).currentFrame() === w, 6, `paused tile ${id} shows ${dec(id).currentFrame()}, wants ${w}; ${at()}`);
        }
      }
      // 8: at rest the page asks for no animation frame.
      const f = page.clock.frames();
      page.advance(1000);
      check(page.clock.frames() === f, 8, `frames at rest; ${at()}`);
      check(page.bar().loading === 0, 8, `loading ring at rest; ${at()}`);
    };

    const pick = (n) => Math.floor(r() * n);
    /** A seek or step: the new target, its direction from the frame before. */
    const aim = (before) => { const f = tab().frame; target = { frame: f, dir: Math.sign(f - before) }; };
    /** Before a step: the picture it counts from, the newest target's, else the settled one on screen. */
    const stepBase = () => {
      const c = clockDec();
      const pics = c.timing.pics;
      if (target) return target.pic ?? landingPicture(pics, target.frame, target.dir);
      if (c.seekTarget === null && !c.isPlaying() && !c.shownStale) return pics.find((x) => x.t === c.shownT);
      return undefined;
    };
    /** A paused step lands `d` pictures on from its base, never by frame number. */
    const stepAim = (before, base, d) => {
      const pics = clockDec().timing.pics;
      const f = tab().frame;
      if (f === before) return;
      if (!base) { aim(before); return; }
      target = { frame: f, dir: Math.sign(d), pic: pics[Math.max(0, Math.min(pics.length - 1, pics.indexOf(base) + d))] };
    };
    const OPS = multi()
      ? ['playPause', 'playPause', 'seek', 'steps', 'wheel', 'offset', 'setClock', 'loop', 'hide', 'restart', 'wait']
      : ['playPause', 'playPause', 'seek', 'steps', 'wheel', 'rate', 'loop', 'ab', 'hide', 'restart', 'wait'];
    for (step = 0; step < steps; step++) {
      const name = OPS[pick(OPS.length)];
      const t = tab();
      const max = Math.max(1, t.maxFrame);
      const before = t.frame;
      if (name !== 'wait') noteIntent(name, name === 'playPause' && !t.playing); else op = name;
      abEntered = false;
      if (name === 'playPause') {
        const frames = new Map(t.tiles.map((id) => [dec(id), want(id, t)]));
        page.act('playPause');
        if (tab().playing) flush = { at: page.clock.now(), frames };
        // Play from a landed target (at the end: from 0) moves on; Pause before the restart lands is not its picture.
        if (tab().playing && target?.landed) target = null;
        did();
      } else if (name === 'seek') { page.act('seek', pick(max + 1)); did(); aim(before); } else if (name === 'steps') {
        const key = r() < 0.5 ? 'nextFrame' : 'prevFrame';
        for (let i = 0, n = 1 + pick(6); i < n; i++) {
          const f0 = tab().frame;
          const playing = tab().playing;
          const base = stepBase();
          page.act(key);
          did();
          if (!tab().playing) {
            if (playing) aim(f0);
            else stepAim(f0, base, key === 'nextFrame' ? 1 : -1);
          }
          page.advance(pick(40));
        }
      } else if (name === 'wheel') {
        const d = r() < 0.5 ? 100 : -100;
        for (let i = 0, n = 1 + pick(8); i < n; i++) {
          const f0 = tab().frame;
          const playing = tab().playing;
          const base = stepBase();
          page.wheel(d);
          did();
          if (!tab().playing) {
            if (playing) aim(f0);
            else stepAim(f0, base, Math.sign(tab().frame - f0));
          }
          page.advance(30);
        }
      } else if (name === 'rate') page.act('rateSet', [0.5, 1, 2][pick(3)]);
      else if (name === 'loop') page.act('loop');
      else if (name === 'ab') {
        if (page.ui.getPrefs().abSet) page.act('clearAB');
        else {
          const a = pick(max - 20);
          const b = a + 10 + pick(20);
          abFrames = [a, b];
          page.act('setMarkAt', 'a', a);
          page.act('setMarkAt', 'b', b);
        }
      } else if (name === 'offset') {
        const id = t.tiles[1 + pick(t.tiles.length - 1)];
        page.act('setOffset', id, S.getOffset(t, id).v + pick(41) - 20);
        target = null;
      } else if (name === 'setClock') { page.act('setClock', t.tiles[pick(t.tiles.length)]); target = null; } else if (name === 'hide') {
        page.send({ type: 'setVisible', visible: false });
        page.advance(pick(500));
        page.send({ type: 'setVisible', visible: true });
      } else if (name === 'restart') {
        const id = t.tiles[pick(t.tiles.length)];
        const isClock = id === page.clockId();
        page.send({ type: 'libav', clipId: id, meta: { native: false } });
        target = null;
        if (isClock) reopen = { dec: dec(id), restore: t.frame > 0 || t.playing ? { frame: t.frame, playing: t.playing } : null, intent: null };
      }
      page.advance(pick(900));
      checkEdge();
      if (r() < 0.2 || step === steps - 1) restCheck();
    }
    page.dispose();
    const leaks = page.leaks();
    check(!leaks.timers && !leaks.frames, '8 (dispose)', `left after dispose ${JSON.stringify(leaks)}`, leaks);
  });
}

function walkJoin(action, seed, rates = [30, 30], seekBaseMs = null) {
  const r = mulberry32(seed);
  const [clockFps, followFps] = rates;
  const a = clip('A', clockFps, Math.round(clockFps * 100));
  const b = clip('B', followFps, Math.round(followFps * 1000));
  const c = clip('C', followFps, Math.round(followFps * 1000));
  const clips = [a, b, c];
  const id = action === 'replace' ? 'C' : 'B';
  const tiles = action === 'add' ? ['A'] : ['A', 'B'];
  const baseSeek = seekBaseMs ?? (40 + r() * 40);
  const joinBudgetMs = seekBaseMs ? Math.max(6000, seekBaseMs * 5) : 1200;
  const runMs = seekBaseMs ? Math.max(7000, seekBaseMs * 6) : 1600;
  withPage(`walk-join-${action}`, {
    clips, tiles, seed, model: (clip) => clip.id === id ? { openMs: 250 + r() * 100, seekBaseMs: baseSeek } : {},
  }, (page) => {
    page.open().settle();
    page.act('playPause');
    page.advance(4000 + r() * 2000);
    const old = page.player(id);
    if (action === 'add') page.send({ type: 'openVideo', clipId: id, clip: b, compare: true });
    else if (action === 'replace') page.send({ type: 'replaceTile', oldId: 'B', newId: id, clip: c });
    else page.send({ type: 'libav', clipId: id, meta: { native: false } });
    page.runUntil(() => {
      const p = page.player(id);
      return p && old !== p && p.edge.some((e) => e.ev === 'open');
    }, 2000, `${action}: ${id} opens`);
    const p = page.player(id);
    const open = p.edge.find((e) => e.ev === 'open');
    const deadline = open.at + joinBudgetMs;
    const tol = Math.max(1, Math.ceil(followFps / clockFps));
    let joined = false;
    page.onFrame(() => {
      const tab = page.tab();
      const want = tileFrame(tab.frame, clips.find((clip) => clip.id === id), a, S.getOffset(tab, id));
      const shown = p.portFacts().shown;
      const matches = shown !== null && Math.abs(shown - want) <= tol && p.isPlaying();
      if (joined || page.clock.now() >= deadline) {
        const seeks = p.edge.filter((e) => e.op === 'seekFrame' || e.op === 'seekTime');
        check(matches, '10 (join)', `${action} seed ${seed} (${clockFps}+${followFps}, seek ${Math.round(baseSeek)}ms): ${id} shows ${shown}, expected ${want}`,
          { joined, shown, want, oldSeek: seeks.find((e) => e.seq < open.seq && e.frame >= 100),
            newSeek: seeks.find((e) => e.seq > open.seq) });
      }
      joined ||= matches;
    });
    const from = page.tab().frame;
    page.advance(runMs);
    assert.ok(page.tab().playing, 'group continues playing');
    // A joining tile never holds the group: its clock runs on at real time.
    const minMoved = Math.floor(clockFps * (runMs / 1000) * 0.9);
    check(page.tab().frame - from >= minMoved, '10 (join)', `${action} seed ${seed}: the clock moved ${page.tab().frame - from} frames in ${runMs} ms`,
      { from, to: page.tab().frame });
  });
}

for (const action of ['add', 'replace', 'restart']) {
  test(`Compare join walk: ${action} while playing`, () => {
    for (const seed of [17, 53, 131]) walkJoin(action, seed);
  });
}
for (const [label, rates] of [['24+120 fps', [24, 120]], ['NTSC 29.97+25 fps', [30000 / 1001, 25]]]) {
  test(`Compare join walk: mixed rates (${label})`, () => {
    for (const seed of [17, 53]) walkJoin('add', seed, rates);
  });
}
test('Compare join walk: slow seeks (seconds)', () => {
  for (const [seed, ms] of [[17, 1200], [53, 2200]]) walkJoin('add', seed, [30, 30], ms);
});

const one = process.env.VPE_SIM_SEED !== undefined && process.env.VPE_SIM_SEED !== '' ? Number(process.env.VPE_SIM_SEED) : null;
const count = Number(process.env.VPE_SIM_WALKS) || 50;
const seeds = one !== null ? [one] : Array.from({ length: count }, (_, i) => i + 1);
for (const kind of Object.keys(CONFIGS)) {
  test(`walks ${kind}: ${seeds.length} seeded walks keep invariants 1-9`, () => {
    const bad = [];
    const known = new Map();
    for (const seed of seeds) {
      try { walk(kind, seed, 30); } catch (e) {
        const k = e instanceof Violation ? KNOWN_WALK.find((x) => x.matches(e)) : null;
        if (k) { known.set(k.id, [...(known.get(k.id) || []), seed]); continue; }
        bad.push(seed);
        if (bad.length === 1) {
          console.log(`walk ${kind} seed ${seed}: ${String(e.message).split('\n').slice(0, 3).join('\n  ')}`);
          console.log(`  replay: VPE_SIM_SEED=${seed} node test/run.js unit --grep walk_sim`);
        }
      }
    }
    for (const [id, list] of known) console.log(`KNOWN walks ${kind}: ${KNOWN_WALK.find((x) => x.id === id).reason} (seeds ${list.join(' ')})`);
    assert.deepStrictEqual(bad, [], `failing seeds (${kind})`);
  });
}

done();
