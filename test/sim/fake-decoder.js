'use strict';
// FakeDecoderPort for the page simulator (docs/adr/0007-player-owned-playback.md): a DecoderPort
// (media/playback/decoder-port.ts; test/lib/decoder_port_contract.js) plus the engine surface the page itself still
// reads (syncState(), setFollowerMode, holdAt, currentFrame() ...), on a virtual clock, from a timing model.
// Its rules copy media/engine.js where the page can see them (frameAt, frameSeekTime, play in place, pause, the
// end / stopped split, follower clock); its latency, read-ahead and faults are knobs. Every call into it and every
// picture it shows is recorded (`edge`): the decoder side of the characterization boundary.

const { createFakeTimeSource } = require('../lib/virtual-clock');
const { decoderPort, EnginePortAdapter, sync: syncPolicy, transport } = require('../../media/dist/playback-core');
const { NullVideoSink } = require('../../media/dist/engine-core');

const PAUSED_AHEAD_S = 1; // media/engine.js keeps decoding about a second ahead of a paused picture
const DECODE_TRIES = 3; // media/engine.js decodeError: stop after three failures at one spot
const PLAY_AHEAD = 8; // pictures decoded ahead while playing (the engine's queue)
/** media/playback/decoder-port.ts DecoderPort: the moves a Want turns into. */
const MOVES = new Set(['play', 'pause', 'seekFrame', 'seekTime', 'stepFrame', 'setRate', 'setLoop', 'setHidden', 'setFollowerMode']);

/**
 * The pictures of a clip. Frame numbers are the nominal rate's (media/engine.js frameAt), pictures may be missing
 * (gaps, a slower VFR segment) or end early (dataEndsAt).
 * @param {any} m { fps, ntsc, frames, startT, msRound, gaps: [[from, to]], vfr: [{ from, to, every }], gop, audioExtraS,
 *   dataEndsAt, noAudio, dense: [[from, to]] (a second picture `denseAt` (default 3/4) of a frame after each: two pictures,
 *   one number; at 1/2 the second covers the number's midpoint, where a seek by the number lands),
 *   pictures: [{ i, t }] (the whole list as given, t from startT: sub-millisecond neighbours, repeated numbers) }
 */
function buildTiming(m) {
  const fps = m.ntsc ? (m.ntsc === true ? 30 : m.ntsc) * 1000 / 1001 : m.fps || 30;
  const frames = m.frames || 120;
  const startT = m.startT || 0;
  const gop = m.gop || 12;
  const gaps = m.gaps || [];
  const vfr = m.vfr || [];
  const dense = m.dense || [];
  const denseAt = m.denseAt ?? 0.75;
  const dataEnd = Number.isFinite(m.dataEndsAt) ? m.dataEndsAt : frames;
  /** @type {{ t: number, i: number, key: boolean }[]} */
  const pics = [];
  if (m.pictures) {
    for (const [n, x] of m.pictures.entries()) pics.push({ t: startT + x.t, i: x.i, key: n % gop === 0 });
  }
  for (let i = 0; !m.pictures && i < Math.min(frames, dataEnd); i++) {
    if (gaps.some(([a, b]) => i >= a && i <= b)) continue;
    const seg = vfr.find((s) => i >= s.from && i <= s.to);
    if (seg && (i - seg.from) % seg.every !== 0) continue;
    let t = startT + i / fps;
    if (m.msRound) t = Math.round(t * 1000) / 1000;
    pics.push({ t, i, key: i % gop === 0 || !pics.length });
    if (dense.some(([a, b]) => i >= a && i <= b)) pics.push({ t: t + denseAt / fps, i, key: false });
  }
  const duration = frames / fps;
  // Data that ends early ends the sound there too.
  const audioEnd = m.noAudio ? 0 : Math.min(duration + (m.audioExtraS || 0), dataEnd < frames ? dataEnd / fps : Infinity);
  return { fps, frames, startT, pics, duration, audioEnd };
}

/** media/engine.js frameAt: the nominal rate's frame of absolute time t (ms slack for rounded timestamps). */
function frameAtOf(tm, t) {
  const f = Math.max(0, Math.floor((t - tm.startT) * tm.fps + Math.min(tm.fps * 1e-3, 0.125) + 1e-6));
  return Math.min(tm.frames - 1, f);
}

/**
 * The picture a paused seek to absolute time t shows (media/engine.js seekTime and addFrame): the one at t, else the
 * newest one at or before t when its frame is t's (two pictures of one frame: the one covering the frame's middle),
 * else the first one of t's frame, else across a gap the one before it, or with land > 0 the next one.
 */
function landingOf(tm, t, land = 0) {
  const want = frameAtOf(tm, t);
  const pics = tm.pics;
  const exact = pics.findIndex((p) => Math.abs(p.t - t) < 1e-9);
  if (exact >= 0) return exact;
  let covering = -1;
  pics.forEach((p, n) => { if (p.t <= t + 1e-9) covering = n; });
  if (covering >= 0 && frameAtOf(tm, pics[covering].t) === want) return covering;
  let k = pics.findIndex((p) => frameAtOf(tm, p.t) >= want);
  if (k < 0) return pics.length - 1;
  if (frameAtOf(tm, pics[k].t) === want || land > 0) return k;
  return k > 0 ? k - 1 : k;
}

/**
 * A factory for the page root's createPlayer (media/page/): (clip, host, hooks) => player.
 * @param {{ clock: any, rng: () => number, model?: (clip: any) => any, onEvent?: (e: any) => void }} o
 */
function createFakeDecoderFactory(o) {
  const made = [];
  const factory = (clip, host, hooks) => {
    const p = createFakeDecoder({ ...(o.model ? o.model(clip) : {}), clip }, o.rng, o.clock, hooks, o.onEvent);
    made.push(p);
    return p;
  };
  factory.made = made;
  return factory;
}

/**
 * @param {any} model timing (buildTiming) plus { openMs, seekBaseMs, perFrameMs, jitterMs, cacheMs, aheadMs, drawLagMs,
 *   decodeFps, errorsAt: [{ frame, tries }], quality: { quickMs, sharpMs }, preview: { atMs } (a quick still during a
 *   seek, as the Live transcode shows one: the shown time does not move), adversary: { stale, duplicate, stall,
 *   stallMs, dropSeeked } }
 */
function createFakeDecoder(model, rng, clock, hooks, onEvent) {
  const clip = model.clip || {};
  const tm = buildTiming({ fps: clip.fps, frames: clip.frames, ...model });
  const adv = model.adversary || {};
  const knob = (k, d) => (Number.isFinite(model[k]) ? model[k] : d);
  const pics = tm.pics;
  const lastPic = pics.length - 1;
  const edge = [];
  /** Moves asked from outside the decoder's own setWant() or tick(), where its EnginePortAdapter makes them. */
  const direct = [];
  let adapting = 0;
  const adapt = (fn) => { adapting++; try { fn(); } finally { adapting--; } };
  const note = (e) => {
    const x = { at: clock.now(), id: clip.id, ...e };
    if (!adapting && MOVES.has(e.op)) direct.push(e.op);
    edge.push(x);
    if (onEvent) onEvent(x);
  };
  /** Decoded pictures around the shown one (indices into pics): the engine's queue and step-back cache. */
  let run = { lo: -1, hi: -1 };
  /** The seek on its way: { gen, k, readyAt, playAfter, quality } */
  let pending = /** @type {any} */ (null);
  /**
   * The step not drawn yet (media/engine.js stepTo): the picture it goes to, which way, whether it decodes (`cold`)
   * and whether that decode is its first.
   */
  let stepping = /** @type {{ gen: number, shown: number, k: number, dir: number, cold: boolean, first: boolean } | null} */ (null);
  const pendingStep = () => (stepping && !p.playing && stepping.gen === p.gen
    && (p.seekTarget !== null || p.shownCount === stepping.shown) ? stepping : null);
  let aheadTimer = /** @type {any} */ (null);
  let sharpTimer = /** @type {any} */ (null);
  let anchorMedia = tm.startT;
  let anchorAt = clock.now();
  let errSpot = /** @type {{ spot: string, n: number } | null} */ (null);
  let hiAt = clock.now();
  let stallUntil = -Infinity;
  /** Sound drives the clock (model.audio: { driftPpm, wakeMs }): an AudioContext that wakes on play. */
  const ts = model.audio ? createFakeTimeSource({ clock, ...model.audio }) : null;
  let anchorAc = 0;
  let waking = false;
  const events = decoderPort.createPortEvents();
  const sink = new NullVideoSink((e) => { throw e; });
  let audioSuspended = model.audioSuspended === true;
  const p = {
    clip, edge, direct, timing: tm,
    meta: /** @type {any} */ (model.lengthLateMs ? { size: 1e6 } : { duration: tm.duration, size: 1e6 }),
    fps: 0, n: 0, info: { video: { codec: 'h264', width: 1280, height: 720 } },
    vmode: /** @type {string | undefined} */ (undefined),
    startT: /** @type {number | null} */ (null),
    shownT: /** @type {number | null} */ (null), shownK: -1, shownCount: 0, firstShown: false,
    seekTarget: /** @type {number | null} */ (null), shownStale: true,
    pauseT: tm.startT, playing: false, eof: false, requesting: false, catchUp: false, skipping: false, waitPic: false,
    gen: 0, op: 0, loop: false, rate: 1, hidden: false, disposed: false, followerClock: /** @type {any} */ (null),
    runFromT: NaN, playsAtEnd: 0, quality: /** @type {string | null} */ (null),
    /** The own time of the picture a step or an exact seek landed on (media/engine.js exactT and stepTo). */
    exactT: NaN,
    // ---- numbering (media/engine.js) ----
    rel: (t) => t - (p.startT || 0),
    frameAt: (t) => frameAtOf(tm, t),
    frameSeekTime: (i) => (Math.max(0, i) + 0.5) / tm.fps,
    currentFrame: () => frameAtOf(tm, p.shownT !== null ? p.shownT : p.now()),
    currentTime: () => p.rel(p.shownT !== null && !p.playing ? p.shownT : p.now()),
    isPlaying: () => p.playing,
    audible: () => !hooks.getMuted(),
    endT: () => Math.max(pics.length ? pics[lastPic].t + 1 / tm.fps : tm.startT, tm.startT + tm.audioEnd),
    playbackPhase() {
      if (!p.playing) return 'paused';
      if (p.followerClock) return 'playing';
      if (p.shownT === null) return 'loading';
      if (p.seekTarget !== null) return 'seeking';
      if (ts && !ts.running()) return 'waking';
      return 'playing';
    },
    now() {
      const phase = p.playbackPhase();
      if (phase === 'paused') return p.pauseT;
      if (p.followerClock) return p.followerClock();
      if (phase !== 'playing') return p.pauseT;
      if (ts) return anchorMedia + (ts.currentTime - anchorAc) * p.rate;
      return anchorMedia + ((clock.now() - anchorAt) / 1000) * p.rate;
    },
    anchor(t) { anchorMedia = t; anchorAt = clock.now(); anchorAc = ts ? ts.currentTime : 0; },
    settled() {
      if (p.disposed || p.hidden) return true;
      if (p.vmode === undefined || p.playing || p.seekTarget !== null || p.requesting || p.catchUp || p.skipping) return false;
      if (!p.firstShown && !p.eof) return false;
      const next = nextDecoded();
      return !(next && next.t <= pausedHorizon());
    },
    syncState() {
      const next = nextDecoded();
      return Object.freeze({
        startT: p.startT, shownT: p.shownT, pauseT: p.pauseT, seekTarget: p.seekTarget, nextQueuedT: next ? next.t : null,
        eof: p.eof, gen: p.gen, fps: tm.fps, shownCount: p.shownCount, current: p.shownT !== null && !p.shownStale,
        filling: false,
      });
    },
    // ---- DecoderPort ----
    portFacts() {
      const presented = p.firstShown === true || p.shownCount > 0;
      const frame = p.currentFrame();
      const pendingSeek = p.seekTarget !== null;
      return {
        gen: p.gen, ready: p.vmode !== undefined && !p.disposed, presented, shown: presented ? frame : null,
        shownCount: p.shownCount, op: p.op, frame, frames: p.n, playing: p.playing, phase: p.playbackPhase(), pendingSeek,
        stale: p.shownStale && p.vmode !== 'none',
        owesFrame: pendingSeek || p.shownStale || p.catchUp || p.skipping || (p.firstShown === false && !p.eof),
        busy: !p.settled(), waitingPicture: p.waitPic, previewReady: p.quality === 'quick' && !p.playing,
        laterPicture: p.shownK >= 0 && run.hi > p.shownK, amendable: stepOpen(), loop: p.loop,
      };
    },
    portInfo() {
      if (p.vmode === undefined) return null;
      return { kind: 'fake', startT: tm.startT, duration: tm.duration, fps: tm.fps, frames: tm.frames, width: 1280,
        height: 720, hasAudio: !model.noAudio, lossy: !!model.quality, stepAdjacency: 'exact' };
    },
    setWant(want, followerClock) { adapt(() => wantPort.setWant(want, followerClock)); hooks.wake(); },
    portHave() { return wantPort.have(); },
    onPort: events.on,
    onPresented: (listener) => sink.onPresented(listener),
    committedPicture: () => sink.committed(),
    canServe(target) {
      const t = 'pts' in target ? target.pts : tm.startT + p.frameSeekTime(target.frame);
      const k = landingOf(tm, t);
      if (k === p.shownK || (run.lo >= 0 && k >= run.lo && k <= run.hi)) return { cost: 'cached', ms: knob('cacheMs', 0) };
      return { cost: 'decode' };
    },
    setOutputSize() { return false; },
    close() { p.dispose(); },
    unlockAudio() {
      if (!audioSuspended) return;
      note({ op: 'unlockAudio' });
      later(() => {
        audioSuspended = false;
        hooks.onAudioBlocked(false);
      }, 0);
    },
    // ---- transport ----
    seekFrame(i, force = false, land = 0) {
      note({ op: 'seekFrame', frame: i, land, ...callState() });
      p.seekTime(Math.min(p.frameSeekTime(i), tm.duration - 0.5 / tm.fps), false, force, land, true);
    },
    seekTime(rel, stepping = false, force = false, land = 0, viaFrame = false) {
      if (!viaFrame) note({ op: 'seekTime', t: rel, stepping: !!stepping, land, ...callState() });
      if (p.vmode === undefined || p.disposed) return;
      if (!stepping) p.op++;
      const r = Math.max(0, Math.min(rel, tm.duration));
      const t = tm.startT + r;
      // Playing, the decoder runs on from the keyframe: a target in a gap shows the next picture.
      const k = landingOf(tm, t, p.playing ? 1 : land);
      if (k < 0) return;
      p.exactT = (stepping || !viaFrame) && Math.abs(pics[k].t - t) < 1e-9 ? pics[k].t : NaN;
      // Forward within the decoded run (media/engine.js seekTime): no seek, the picture shows on the next tick.
      if (!force && !p.playing && p.shownT !== null && p.seekTarget === null && k > p.shownK && k <= run.hi) {
        p.pauseT = pics[k].t;
        p.shownStale = true;
        hooks.wake();
        return;
      }
      seekAbs(t, k, false);
    },
    stepFrame(d) {
      note({ op: 'stepFrame', steps: d, ...callState() });
      p.op++;
      p.pause();
      const st = pendingStep();
      const from = st ? st.k : p.seekTarget !== null && pending ? pending.k : p.shownK;
      const k = Math.max(0, Math.min(lastPic, from + d));
      if (k === from) { if (!st) p.exactT = pics[k].t; return false; }
      const first = !st?.cold;
      if (!(st?.cold && growSeek(k, Math.sign(d) === st.dir))) p.seekTime(pics[k].t - tm.startT, true, false, 0, true);
      p.exactT = pics[k].t;
      const inPlace = !!st?.cold && st.gen === p.gen;
      stepping = { gen: p.gen, shown: p.shownCount, k, dir: Math.sign(d), cold: p.seekTarget !== null, first: inPlace ? st.first : first };
      return true;
    },
    play() {
      note({ op: 'play', ...callState() });
      hooks.wake();
      if (p.playing || p.disposed) return;
      p.playing = true;
      if (audioSuspended && !hooks.getMuted()) hooks.onAudioBlocked(true);
      p.catchUp = false;
      if (ts) ts.resume();
      stopAhead();
      // media/engine.js play() never moves: at its end it plays nothing and ends again; where to start is PlaybackCore's.
      if (p.eof && p.seekTarget === null && p.pauseT >= p.endT() - 1e-6) p.playsAtEnd++;
      p.runFromT = p.pauseT;
      p.anchor(p.pauseT);
    },
    pause() {
      note({ op: 'pause' });
      hooks.wake();
      if (!p.playing) return;
      p.pauseT = p.now();
      p.playing = false;
      if (ts) ts.suspend();
      if (p.catchUp) {
        // media/engine.js pause() after skipping: decode the shown picture again, exactly.
        p.catchUp = false;
        if (p.shownT !== null) { seekAbs(p.shownT, p.shownK, false, true); return; }
      }
      startAhead();
    },
    setRate(r) { note({ op: 'setRate', rate: r }); if (p.playing) p.anchor(p.now()); p.rate = r; },
    setLoop(l) { note({ op: 'setLoop', loop: !!l }); p.loop = !!l; },
    setHidden(h) {
      note({ op: 'setHidden', hidden: !!h });
      hooks.wake();
      if (h === p.hidden || p.vmode === undefined) return;
      p.hidden = h;
      if (h) { stopAhead(); run = { lo: p.shownK, hi: p.shownK }; return; }
      // Shown again: media/engine.js re-seeks to the picture it showed (or the one it still owed).
      const due = !p.playing && (p.seekTarget !== null || p.shownStale);
      const op = p.op;
      p.seekTime(p.rel(due || p.shownT === null ? p.pauseT : p.shownT), due, false, 0, true);
      p.op = op;
    },
    setFollowerMode(fn) {
      if (fn === p.followerClock) return;
      note({ op: 'setFollowerMode', on: !!fn });
      const time = p.playing ? p.now() : p.pauseT;
      p.followerClock = fn;
      if (p.playing) p.anchor(fn ? fn() : time);
    },
    holdAt(t) { note({ op: 'holdAt', t }); p.anchor(t); },
    /** Test knob: the reply to the request before the newest one arrives now (it must change nothing). */
    replayStale() { const r = replies[replies.length - 2]; if (r) deliver(r, 'stale'); },
    /** Test knob: the seek on its way never lands (a dropped reply). */
    loseSeek() { if (pending) { pending.readyAt = Infinity; pending.lost = true; } },
    /** Test knob: playback decodes nothing for `ms` (a stuck decoder), then decodes on from where it was. */
    stall(ms) { stallUntil = clock.now() + ms; },
    /** Test knob: the paused decoder moves on by itself to picture k (a picture due after a pause), and wakes. */
    driftTo(k) { run.hi = Math.max(run.hi, k); p.pauseT = pics[k].t; p.shownStale = true; hooks.wake(); },
    setVolume() {}, onStream() {}, thumbnail() { return false; }, thumbnailLeave() {},
    bufferedRanges: () => [],
    dispose() {
      if (p.disposed) return;
      wantPort.dispose();
      events.clear();
      sink.dispose();
      note({ op: 'dispose' });
      p.disposed = true;
      for (const id of timers) clock.clearTimeout(id);
      timers.clear();
      aheadTimer = sharpTimer = null;
      p.requesting = false;
    },
    tick(now, range) {
      adapt(() => wantPort.reconcile(p.vmode !== undefined));
      if (p.disposed || p.vmode === undefined) return;
      void now;
      // media/engine.js tick: the A–B range in the clip's own seconds; B shows for its whole frame, then A.
      const next = nextDecoded();
      const { limit, wrap } = transport.decoderRange({
        range, origin: tm.startT, playing: p.playing,
        follower: !!p.followerClock, pending: p.seekTarget !== null, now: p.now(), next: next ? next.t : undefined,
        eof: !!p.eof, lastPicture: pics[lastPic]?.t, fps: tm.fps,
      });
      if (wrap !== null) { seekAbs(wrap, landingOf(tm, wrap, 1), true); return; }
      rangeLimit = limit;
      if (pending && clock.now() >= pending.readyAt) deliver(pending.reply, 'reply');
      if (p.seekTarget !== null || drawing) return;
      if (p.hidden) return;
      if (!p.playing) {
        // The last picture due at the paused time (pause() stopped the clock inside the next picture's slot, a forward
        // step within the decoded run) shows now; step-history.ts passTo keeps the ones it passes without drawing them.
        let k = p.shownK;
        while (k < Math.min(run.hi, lastPic) && pics[k + 1].t <= pausedHorizon()) k++;
        if (k !== p.shownK) show(k, 'full');
        if (p.shownStale && p.shownK >= 0) { p.shownStale = false; hooks.wake(); }
        return;
      }
      // The audio clock started running (media/engine.js onAudioRunning): playback starts from the held time.
      if (ts && waking && ts.running()) { waking = false; p.anchor(p.pauseT); }
      if (ts && !ts.running()) { waking = true; return; }
      playTick();
    },
  };

  /** media/engine.js stepOpen. */
  function stepOpen() {
    const st = pendingStep();
    if (!st) return false;
    return p.seekTarget === null ? !st.cold : !!pending && st.cold && st.first;
  }
  /** media/engine.js growStep: the step's decode lands on picture k instead (one before its keyframe: land()). */
  function growSeek(k, sameWay) {
    if (!pending || pending.gen !== p.gen || !sameWay) return false;
    const more = Math.max(0, k - pending.k) * knob('perFrameMs', 4);
    pending.k = pending.reply.k = k;
    pending.readyAt += more;
    if (Number.isFinite(pending.readyAt)) later(() => hooks.wake(), pending.readyAt - clock.now());
    p.seekTarget = p.pauseT = pics[k].t;
    note({ ev: 'grown', gen: p.gen, pts: pics[k].t, frame: frameAtOf(tm, pics[k].t) });
    return true;
  }
  const wantPort = new EnginePortAdapter(p, (ack) => events.emit('ack', ack));
  const pacer = new syncPolicy.FollowerPacer();
  let rangeLimit = Infinity;
  const timers = new Set();
  function later(fn, ms) {
    const id = clock.setTimeout(() => { timers.delete(id); fn(); }, Math.max(0, ms));
    timers.add(id);
    return id;
  }
  /** What the page sees of a call's moment: a seek still on its way (paused), the last picture shown. */
  function callState() {
    return { whilePending: p.seekTarget !== null && !p.playing, pendingGen: pending ? pending.gen : null,
      atEnd: p.shownK >= 0 && p.shownK === lastPic };
  }
  const realised = () => ({ shownT: p.shownT, shownCount: p.shownCount, seekTarget: p.seekTarget, pauseT: p.pauseT });
  /** The requests' replies, oldest first (replayStale, the adversary's stale and duplicate replies). */
  const replies = [];
  /**
   * A reply reaches the decoder: shown only when it answers the request on its way (media/engine.js and
   * decoder-worker.js drop older gens). Every reply keeps the gen of the request it answers.
   */
  function deliver(r, kind) {
    const before = realised();
    const accepted = !!pending && pending.gen === r.gen;
    // media/engine.js extendStep: too few pictures since the keyframe, so it decodes again from the one before.
    const short = accepted && stepping?.gen === r.gen && r.k < run.lo;
    if (accepted && !short) land();
    note({ ev: 'reply', gen: r.gen, kind, accepted, frame: frameAtOf(tm, pics[r.k].t), before, after: realised() });
    if (short) {
      seekAbs(pics[r.k].t, r.k, false);
      stepping = { ...stepping, gen: p.gen, first: false };
    }
    hooks.wake();
    return accepted;
  }
  /**
   * The latest picture time a paused decoder draws (media/playback/timeline.ts presentationHorizon): a step or an exact
   * seek rests on its picture's own time, anything else draws a quarter frame early.
   */
  function pausedHorizon() {
    const exact = !p.playing && p.seekTarget === null && p.exactT === p.pauseT;
    return exact ? p.pauseT : p.pauseT + 0.25 / tm.fps;
  }
  function nextDecoded() {
    const k = p.shownK + 1;
    return k <= run.hi && k <= lastPic ? pics[k] : null;
  }
  function stopAhead() {
    if (aheadTimer !== null) { clock.clearTimeout(aheadTimer); timers.delete(aheadTimer); aheadTimer = null; }
    p.requesting = false;
  }
  /** Paused: decode about a second ahead; busy (requesting) while the shown picture is already final (5b21f95). */
  function startAhead() {
    stopAhead();
    if (p.hidden || p.shownK < 0) return;
    const goal = pics.findIndex((x) => x.t > pics[p.shownK].t + PAUSED_AHEAD_S);
    const hi = goal < 0 ? lastPic : goal;
    if (hi <= run.hi) { if (hi >= lastPic) p.eof = true; return; }
    p.requesting = true;
    const gen = p.gen;
    aheadTimer = later(() => {
      aheadTimer = null;
      p.requesting = false;
      if (gen !== p.gen || p.disposed) return;
      run.hi = Math.max(run.hi, hi);
      if (run.hi >= lastPic) p.eof = true;
      hooks.wake();
    }, knob('aheadMs', 400));
  }
  function seekAbs(t, k, playAfter, fresh = false) {
    stopAhead();
    pacer.reset();
    if (sharpTimer !== null) { clock.clearTimeout(sharpTimer); timers.delete(sharpTimer); sharpTimer = null; }
    const old = pending;
    drawing = false;
    p.gen++;
    errSpot = null;
    p.seekTarget = t;
    p.pauseT = t;
    p.shownStale = true;
    p.eof = false;
    p.waitPic = false;
    const cached = !fresh && k >= run.lo && k <= run.hi && run.lo >= 0;
    let key = k;
    while (key > 0 && !pics[key].key) key--;
    let ms = cached ? knob('cacheMs', 0)
      : knob('seekBaseMs', 30) + knob('perFrameMs', 4) * (k - key) + knob('jitterMs', 0) * rng();
    if (adv.stall && rng() < adv.stall) ms += knob('stallMs', 2000);
    const quick = model.quality && !cached ? model.quality : null;
    if (quick) ms = quick.quickMs;
    pending = { gen: p.gen, k, readyAt: clock.now() + ms, playAfter, quality: quick ? 'quick' : 'full', lost: !!(adv.dropSeeked && rng() < adv.dropSeeked) };
    pending.reply = { gen: p.gen, k, quality: pending.quality };
    replies.push(pending.reply);
    if (replies.length > 8) replies.shift();
    if (pending.lost) pending.readyAt = Infinity;
    if (!cached) run = { lo: key, hi: -1 };
    note({ ev: 'request', gen: p.gen, pts: pics[k].t, frame: frameAtOf(tm, pics[k].t), cached, ms: Math.round(ms) });
    // An older request's reply that still arrives (adversary): it carries the old gen and must change nothing.
    if (old && adv.stale && rng() < adv.stale) later(() => deliver(old.reply, 'stale'), knob('seekBaseMs', 30) / 2);
    if (!pending.lost) later(() => hooks.wake(), ms);
    if (model.preview && !cached && !playAfter) { const gen = p.gen; later(() => preview(gen), model.preview.atMs); }
    hooks.wake();
  }
  /** media/engine.js showQuick: a still of the seek's picture on the sink while the seek is still on its way. */
  function preview(gen) {
    const s = pending;
    if (!s || s.gen !== gen || p.gen !== gen || p.playing || p.hidden || p.disposed) return;
    const pts = pics[s.k].t;
    commit(pts, 'quick', gen);
    note({ ev: 'picture', gen, pts, frame: frameAtOf(tm, pts), quality: 'quick', preview: true });
    events.emit('picture', { pts, frame: frameAtOf(tm, pts), gen, quality: 'quick', width: 1280, height: 720 });
    hooks.wake();
  }
  let drawing = false;
  function land() {
    const s = pending;
    pending = null;
    p.seekTarget = null;
    run.lo = Math.min(run.lo < 0 ? s.k : run.lo, s.k);
    run.hi = Math.max(run.hi, s.k);
    hiAt = clock.now();
    // engine.js: addFrame clears seekTarget when the picture is decoded; tick draws it later.
    const lag = knob('drawLagMs', 0);
    if (lag > 0) {
      drawing = true;
      later(() => { if (s.gen === p.gen && !p.disposed) present(s); }, lag);
      hooks.wake();
      return;
    }
    present(s);
  }
  function present(s) {
    drawing = false;
    show(s.k, s.quality, s.gen);
    events.emit('seeked', { gen: s.gen, pts: pics[s.k].t, frame: frameAtOf(tm, pics[s.k].t) });
    p.pauseT = pics[s.k].t;
    if (s.quality === 'quick') {
      const gen = p.gen;
      const shownPts = pics[s.k].t;
      p.requesting = true;
      sharpTimer = later(() => {
        sharpTimer = null;
        p.requesting = false;
        if (gen !== p.gen || p.disposed) return;
        p.shownCount++;
        p.quality = 'sharp';
        commit(shownPts, 'sharp', gen);
        note({ ev: 'picture', gen, pts: shownPts, frame: frameAtOf(tm, shownPts), quality: 'sharp', replaces: shownPts });
        events.emit('picture', { pts: shownPts, frame: frameAtOf(tm, shownPts), gen, quality: 'sharp', replaces: shownPts,
          width: 1280, height: 720 });
        hooks.wake();
        if (!p.playing) startAhead();
      }, model.quality.sharpMs);
    }
    if (adv.duplicate && rng() < adv.duplicate) later(() => deliver(s.reply, 'duplicate'), 0);
    if (p.playing) { p.anchor(pics[s.k].t); p.runFromT = pics[s.k].t; } else if (s.quality !== 'quick') startAhead();
    hooks.wake();
  }
  function show(k, quality, gen = p.gen) {
    p.shownK = k;
    p.shownT = pics[k].t;
    p.shownStale = false;
    p.shownCount++;
    p.quality = quality;
    commit(pics[k].t, quality, gen);
    note({ ev: 'picture', gen, pts: pics[k].t, frame: frameAtOf(tm, pics[k].t), quality });
    events.emit('picture', { pts: pics[k].t, frame: frameAtOf(tm, pics[k].t), gen, quality, width: 1280, height: 720 });
    if (!p.firstShown) {
      p.firstShown = true;
      if (hooks.onReady) hooks.onReady();
    }
  }
  /** The picture as the sink receives it: the port acknowledges positions by these receipts. */
  function commit(pts, quality, gen) {
    sink.presentYuv(null, { pts, srcPts: null, sourceTime: pts - tm.startT, frame: frameAtOf(tm, pts), width: 1280, height: 720, sourceWidth: 1280,
      sourceHeight: 720, rotation: 0, quality, gen });
  }
  function playTick() {
    if (clock.now() < stallUntil) { hiAt = clock.now(); return; }
    let mt = p.now();
    const due = mt + 0.25 / tm.fps;
    let k = p.shownK;
    while (k + 1 <= lastPic && pics[k + 1].t <= due) k++;
    // A follower far outside its decoded window must decode the intervening pictures.
    const farBehind = p.followerClock && k > run.hi + Math.ceil(tm.fps / 2);
    const dfps = knob('decodeFps', farBehind ? tm.fps : Infinity);
    if (dfps === Infinity) {
      run.hi = Math.min(lastPic, Math.max(run.hi, k + PLAY_AHEAD));
      hiAt = clock.now();
    } else {
      const grow = Math.floor(((clock.now() - hiAt) / 1000) * dfps + 1e-8);
      if (grow > 0) {
        run.hi = Math.min(lastPic, run.hi + grow);
        hiAt += grow * 1000 / dfps;
      }
    }
    const err = (model.errorsAt || []).find((e) => e.frame > frameAtOf(tm, p.shownT ?? tm.startT) && e.frame <= frameAtOf(tm, pics[k].t));
    if (err) {
      // `tries` failures at this spot before it decodes; three in a row stop playback there (9f79ff9).
      const spot = `${p.gen}:${err.frame}`;
      errSpot = errSpot && errSpot.spot === spot ? { spot, n: errSpot.n + 1 } : { spot, n: 1 };
      if (errSpot.n <= (err.tries ?? DECODE_TRIES)) {
        note({ ev: 'error', frame: err.frame, n: errSpot.n });
        events.emit('error', { gen: p.gen, where: 'decode', message: 'damaged picture', fatal: errSpot.n >= DECODE_TRIES,
          spot: err.frame });
        if (errSpot.n >= DECODE_TRIES) stopped(p.shownT ?? mt, 'decode errors', 'error');
        return;
      }
    }
    if (k > run.hi) { k = run.hi; p.catchUp = true; } else p.catchUp = false;
    // media/engine.js followerWindow: a follower never shows a picture from a gap, and catches up at a bounded rate.
    const lim = pacer.limit({ active: !!p.followerClock, clockT: mt, shownT: p.shownT, ms: clock.now(), rate: p.rate, fps: tm.fps });
    while (k > p.shownK && pics[k].t > Math.min(lim, rangeLimit)) k--;
    if (k > p.shownK) show(k, 'full');
    if (pics.length && run.hi >= lastPic && p.shownK === lastPic) p.eof = true;
    mt = p.now();
    if (p.eof && mt >= p.endT() && p.seekTarget === null) {
      if (tm.duration > 0 && p.endT() < tm.startT + tm.duration - Math.max(2 / tm.fps, 0.5)) stopped(p.endT(), 'data ends early');
      else if (p.loop) { note({ ev: 'loop' }); seekAbs(tm.startT, 0, true); } else ended(p.endT());
    }
  }
  function ended(at) {
    const ran = Number.isFinite(p.runFromT) ? at - p.runFromT : Infinity;
    p.pauseT = at;
    p.playing = false;
    if (ts) ts.suspend();
    const natural = !p.hidden && ran >= 0.25;
    note({ ev: 'ended', natural, ran: Math.round(ran * 1000) / 1000 });
    events.emit('end', { gen: p.gen, reason: 'natural', terminal: true, lastPts: at });
    hooks.onEnded({ natural, ran, terminal: true });
  }
  /** media/engine.js finishPlayback: 'stopped' short of the end, 'error' after DECODE_TRIES failures at one spot. */
  function stopped(at, why, reason = 'stopped') {
    p.pauseT = at;
    p.playing = false;
    if (ts) ts.suspend();
    const t = Math.max(0, at - tm.startT);
    note({ ev: 'stopped', t, why, reason });
    events.emit('end', { gen: p.gen, reason, terminal: false, lastPts: at });
    hooks.onEnded({ reason, natural: false, stopped: true, terminal: false, t });
  }

  const learnLength = () => {
    p.n = tm.frames;
    p.meta = { duration: tm.duration, size: 1e6, fps: tm.fps, frames: tm.frames };
  };
  // Opening: the file's numbers after openMs (the length lengthLateMs later: a stream that says it late, or never at
  // Infinity), then the first picture as a seek to the start.
  later(() => {
    if (p.disposed) return;
    p.vmode = 'av';
    p.startT = tm.startT;
    p.fps = tm.fps;
    if (!model.lengthLateMs) learnLength();
    else p.meta = { size: 1e6, fps: tm.fps };
    note({ ev: 'open', fps: tm.fps, frames: p.n });
    if (hooks.onMeta) hooks.onMeta();
    if (p.seekTarget === null && p.shownT === null) seekAbs(tm.startT, 0, false);
    if (Number.isFinite(model.lengthLateMs) && model.lengthLateMs > 0) {
      later(() => {
        if (p.disposed) return;
        learnLength();
        note({ ev: 'length', frames: tm.frames });
        if (hooks.onMeta) hooks.onMeta();
      }, model.lengthLateMs);
    }
  }, knob('openMs', 20));
  return p;
}

module.exports = { createFakeDecoderFactory, createFakeDecoder, buildTiming, frameAtOf, landingOf, PAUSED_AHEAD_S };
