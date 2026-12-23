'use strict';
// A synchronous DecoderPort for tests above the decoder (the playback core, the page). The stub gives its own moves
// (seekFrame, play, pause ...) and its state as portFacts(); the production EnginePortAdapter, the one media/engine.js
// and the frame player put in front of themselves, turns each want into those moves and acknowledges it on the picture
// it then shows: a stub has no sink, so each new picture its facts report counts as one full presented receipt. Contract
// methods the stub leaves out do nothing. Real decoders are held to the whole contract in test/lib/decoder_port_contract.js.
const { EnginePortAdapter, decoderPort } = require('../../media/dist/playback-core');
const { NullVideoSink } = require('../../media/dist/engine-core');

const noop = () => {};
const FILL = {
  play: noop, pause: noop, seekFrame: noop, seekTime: noop, setRate: noop, setLoop: noop, setHidden: noop,
  setFollowerMode: noop, holdAt: noop, tick: noop, close: noop,
  portInfo: () => null,
  canServe: () => ({ cost: 'decode' }),
  setOutputSize: () => false,
  frameSeekTime: (frame) => frame / 30,
  now: () => 0,
  rel: (pts) => pts,
  syncState: () => ({
    startT: null, shownT: null, pauseT: 0, seekTarget: null, nextQueuedT: null, eof: false, gen: 0, fps: 30,
    shownCount: 0, current: false,
  }),
};

/** Facts for a stub on `frame` that shows a picture once `ready`, busy while loading or playing; `over` replaces any field. */
function stubFacts(frame, ready = true, over = {}) {
  const playing = !!over.playing;
  return {
    gen: 0, ready, presented: ready, shown: ready ? frame : null, shownCount: ready ? 1 : 0, frame, frames: 0,
    playing, phase: !ready ? 'loading' : playing ? 'playing' : 'paused', pendingSeek: false, stale: false,
    owesFrame: !ready, busy: !ready || playing, waitingPicture: false, previewReady: false, laterPicture: false, amendable: false, loop: null,
    ...over,
  };
}

function wrap(p, name, around) {
  let outer = around(p[name]);
  Object.defineProperty(p, name, {
    configurable: true,
    enumerable: true,
    get: () => outer,
    set: (inner) => { outer = around(inner); },
  });
}

/**
 * The facts of a stub written with the engine's own fields (firstShown, seekTarget, shownStale, n, currentFrame() ...),
 * read the way media/engine.js portFacts() reads them. A stub without a picture counter shows its picture once `ready`.
 */
function fieldFacts(p) {
  const has = (k) => p[k] !== undefined;
  const frame = typeof p.currentFrame === 'function' ? Number(p.currentFrame()) : NaN;
  const playing = typeof p.isPlaying === 'function' ? !!p.isPlaying() : typeof p.playing === 'boolean' ? p.playing : null;
  const pendingSeek = p.seekTarget !== null && p.seekTarget !== undefined;
  const counts = has('firstShown') || has('shown') || has('shownCount');
  const presented = counts
    ? p.firstShown === true || (typeof p.shown === 'number' && p.shown >= 0) || Number(p.shownCount) > 0
    : !!p.ready;
  let busy;
  if (typeof p.settled === 'function') busy = !p.settled();
  else if (playing) busy = true;
  // A frame player draws its target once the picture has arrived and decoded: until then each tick looks again.
  else if (typeof p.shown === 'number' && p.bitmaps && Number.isFinite(frame) && p.shown !== frame) busy = true;
  else busy = pendingSeek || !!p.shownStale;
  const owesFrame = !('seekTarget' in p)
    ? busy
    : pendingSeek || !!p.shownStale || !!p.catchUp || !!p.skipping || (p.firstShown === false && !p.eof);
  const shown = presented ? (p.bitmaps ? p.shown : frame) : null;
  return {
    gen: Number(p.gen) || 0,
    ready: !!p.ready,
    presented,
    shown: typeof shown === 'number' && Number.isFinite(shown) ? shown : null,
    shownCount: Number(p.shownCount) || 0,
    frame,
    frames: Number(p.n) || 0,
    playing,
    phase: typeof p.playbackPhase === 'function' ? p.playbackPhase() : null,
    pendingSeek,
    stale: p.shownStale === true && p.vmode !== 'none',
    owesFrame,
    busy,
    waitingPicture: !!p.waitPic,
    previewReady: false,
    laterPicture: false,
    amendable: false,
    loop: typeof p.loop === 'boolean' ? p.loop : null,
  };
}

/**
 * Completes `stub` into a DecoderPort in place and returns it; without portFacts() it reports fieldFacts(). Wants are applied at once
 * and again on each tick, as the real decoders do from their own tick.
 * @template T
 * @param {T} stub
 * @returns {T & Record<string, any>}
 */
function asPort(stub) {
  const p = /** @type {any} */ (stub);
  if (typeof p.portFacts !== 'function') p.portFacts = () => fieldFacts(p);
  for (const [k, fn] of Object.entries(FILL)) if (typeof p[k] !== 'function') p[k] = fn;
  // One picture per frame: a stub without its own stepFrame seeks `steps` frames from the one it is on.
  if (typeof p.stepFrame !== 'function') p.stepFrame = (steps) => {
    const from = p.portFacts().frame;
    const to = Math.max(0, Math.min(Math.max(0, (Number(p.clip?.frames) || Infinity) - 1), from + steps));
    if (to !== from) p.seekFrame(to);
    return to !== from;
  };
  const events = decoderPort.createPortEvents();
  const sink = new NullVideoSink((e) => { throw e; });
  let seen = null;
  /** The stub's facts, with a receipt (at its shownPts() if it has one) for each picture the sink has not had yet. */
  const facts = () => {
    const f = p.portFacts();
    if (f.shown !== null && (!seen || seen.shown !== f.shown || seen.shownCount !== f.shownCount)) {
      seen = f;
      const pts = typeof p.shownPts === 'function' ? p.shownPts() : f.shown / 30;
      sink.presentYuv(null, { pts, srcPts: null, sourceTime: pts, frame: f.shown, width: 0, height: 0, sourceWidth: 0,
        sourceHeight: 0, rotation: 0, quality: 'full', gen: f.gen });
    }
    return f;
  };
  const moves = Object.fromEntries(['portInfo', 'play', 'pause', 'setRate', 'setLoop', 'setHidden', 'seekFrame', 'seekTime', 'stepFrame', 'setFollowerMode']
    .map((k) => [k, (...args) => p[k](...args)]));
  const adapter = new EnginePortAdapter({ ...moves, portFacts: facts, onPresented: (fn) => sink.onPresented(fn) },
    (ack) => events.emit('ack', ack));
  p.setWant = (want, clock) => { adapter.setWant(want, clock); adapter.reconcile(true); };
  p.portHave = () => adapter.have();
  if (typeof p.committedPicture !== 'function') p.committedPicture = () => { facts(); return sink.committed(); };
  p.onPort = (event, cb) => events.on(event, cb);
  // A stub that sets its own tick() or close() later still gets the port's part around it.
  wrap(p, 'tick', (inner) => function (now) { inner.call(this, now); adapter.reconcile(true); });
  wrap(p, 'close', (inner) => function () { adapter.dispose(); sink.dispose(); events.clear(); inner.call(this); });
  p.emitPort = (event, data) => events.emit(event, data);
  return p;
}

/** A stub decoder's canvas at its clip's own size, whose PNG is `bytes`. */
function pngCanvas({ width = 1920, height = 1080 }, bytes) {
  return { width, height, toDataURL: () => `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` };
}

module.exports = { asPort, stubFacts, fieldFacts, pngCanvas };
