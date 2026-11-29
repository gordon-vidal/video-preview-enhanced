import type { Clock } from './clock';
import { applyLoop, factsOf, type Decoder, type DecoderFacts, type DecoderPhase as Phase } from './decoder-port';
import { createSeekPlanner } from './seek-planner';
import * as syncApi from './sync';
import * as timeline from './timeline';
import * as transport from './transport';

export interface TabIntent {
  readonly tiles: readonly string[];
  readonly clockId?: string | null;
  readonly frame: number;
  readonly maxFrame: number;
  readonly playing: boolean;
  readonly fps: number;
}

export type CommitKind = 'change' | 'presentation' | 'play' | 'restart' | 'prefs';
type Reconcile = { frame?: number; playing?: boolean; tick?: boolean; now?: number;
  record?: boolean; force?: boolean; seek?: boolean; ids?: readonly string[] };

interface Options {
  clock: Clock;
  targetOf(tab: TabIntent, id: string, frame?: number): number | null;
  sharedFrameOf(tab: TabIntent, id: string, frame: number): number;
  offsetOf(tab: TabIntent, id: string): Parameters<typeof timeline.offsetSeconds>[0];
  rateNow(): number;
  effectiveLoop(tab: TabIntent): boolean;
  soundIdNow(): string | null;
  scheduleTick(): void;
  log(message: string): void;
  afterTileTick?(id: string, port: Decoder, shown: boolean): void;
  onRestored?(id: string, tab: TabIntent): void;
}

export interface PlayerState {
  shown: Record<string, number | null>;
  phase: Phase;
  endReason?: transport.EndReason;
  landedGen: Record<string, number | null>;
  target: Record<string, number | null>;
  loading: string[];
  outOfRange: Record<string, boolean>;
  lagging: string | null;
  settled: boolean;
  busy: boolean;
  owesFrame: boolean;
}

type EndInfo = { natural?: boolean; stopped?: boolean; reason?: transport.EndReason };
interface Events {
  state: PlayerState;
  discontinuity: { id: string; target: number };
  ended: { id: string; info?: EndInfo };
  landed: { id: string; gen: number };
  intent: { frame: number; id: string };
  error: { id: string; error: unknown };
}

export const presented = (p: Decoder | undefined) => factsOf(p).presented;
const seekPending = (p: Decoder) => factsOf(p).pendingSeek;
const decoderBusy = (p: Decoder) => factsOf(p).busy;


export function createPlayer(options: Options) {
  const { clock, targetOf, sharedFrameOf, offsetOf, rateNow, effectiveLoop, soundIdNow, scheduleTick, log } = options;
  let tab: TabIntent | undefined;
  let committed = -1;
  let lagging: string | null = null;
  const players = new Map<string, Decoder>();
  const reopening = new Set<string>();
  const failed = new Set<string>();
  const unpositioned = new Set<string>();
  const sought = new Map<string, number | null>();
  const endedAt = new Map<string, { frame: number; reason: transport.EndReason }>();
  const syncCore = syncApi.createSync({ clock });
  const clockIdOf = (t: TabIntent) => syncApi.clockIdOf(t.tiles, t.clockId) ?? '';
  const listeners: { [K in keyof Events]: Set<(event: Events[K]) => void> } = {
    state: new Set(), discontinuity: new Set(), ended: new Set(), landed: new Set(), intent: new Set(), error: new Set(),
  };
  function on<K extends keyof Events>(event: K, cb: (event: Events[K]) => void) {
    const group = listeners[event];
    group.add(cb);
    return () => { group.delete(cb); };
  }
  function emit<K extends keyof Events>(event: K, data: Events[K]) {
    for (const cb of listeners[event]) cb(data);
  }
  function visiblePlayers(t: TabIntent) {
    return t.tiles.flatMap((id) => {
      const p = players.get(id);
      return p ? [[id, p] as const] : [];
    });
  }
  function waitingTiles(t: TabIntent) {
    return visiblePlayers(t).filter(([id, p]) => {
      if (reopening.has(id)) return true;
      if (targetOf(t, id) === null) return false;
      const f = factsOf(p);
      if (f.phase !== null) {
        if (f.phase === 'loading' || f.phase === 'seeking') return true;
        // Playing with no picture to show (a remote stream buffering): the clock holds at the frozen frame.
        if (f.phase === 'playing') return f.waitingPicture;
        if (f.phase !== 'paused') return false;
      } else if (f.playing) return false;
      return f.owesFrame;
    }).map((e) => e[0]);
  }

  function decoderTarget(t: TabIntent, id: string, frame: number) {
    const target = targetOf(t, id, frame);
    return target === null && t.tiles.length < 2 ? Math.max(0, Math.round(Number(frame) || 0)) : target;
  }
  const playingOf = (p: Decoder) => factsOf(p).playing;
  const frameOf = (p: Decoder) => factsOf(p).frame;
  const atEndOf = (f: DecoderFacts) => f.frames > 1 && f.frame >= f.frames - 1;
  const atEnd = (p: Decoder) => atEndOf(factsOf(p));
  function seekTo(id: string, p: Decoder, target: number, now = false, land = 0) {
    const failed = endedAt.get(id)?.reason === 'error';
    endedAt.delete(id);
    sought.set(id, target);
    // A paused decoder still decoding toward its last target takes only the newest one, sent when that lands
    // (sendDeferred): each restart drops the frames decoded so far (engine seekAbs) and, native, starts another ffmpeg.
    send(id, p, plannerOf(id, p).seek(target, viewOf(p), { land, now: now || failed }));
  }
  function send(id: string, p: Decoder, s: { target: number; land: number } | null) {
    if (!s) return;
    emit('discontinuity', { id, target: s.target });
    if (typeof p.seekFrame === 'function') p.seekFrame(s.target, false, s.land);
    else if (typeof p.seekTime === 'function' && typeof p.frameSeekTime === 'function') p.seekTime(p.frameSeekTime(s.target), false, false, s.land);
  }
  const planners = new Map<string, { p: Decoder; planner: ReturnType<typeof createSeekPlanner> }>();
  function plannerOf(id: string, p: Decoder) {
    const e = planners.get(id);
    if (e && e.p === p) return e.planner;
    const planner = createSeekPlanner({ clock, onLanded: ({ gen }) => emit('landed', { id, gen }) });
    planners.set(id, { p, planner });
    return planner;
  }
  const heldOf = (id: string) => {
    const e = planners.get(id);
    return e && e.p === players.get(id) ? e.planner.held() : null;
  };
  const viewOf = (p: Decoder) => {
    const f = factsOf(p);
    return { pending: f.pendingSeek, playing: f.playing, presented: !f.pendingSeek && !f.stale };
  };
  function sendDeferred() {
    for (const [id, e] of [...planners]) {
      if (players.get(id) !== e.p) { planners.delete(id); continue; }
      const s = e.planner.poll(viewOf(e.p));
      if (!s) continue;
      endedAt.delete(id);
      sought.set(id, s.target);
      send(id, e.p, s);
    }
  }

  const offsetSecOf = (t: TabIntent, id: string, fps: number) => timeline.offsetSeconds(offsetOf(t, id), fps);
  function sampleClock() {
    const t = tab;
    if (!t) return null;
    if (t.tiles.length < 2) return null;
    const cid = clockIdOf(t);
    const c = players.get(cid);
    const paced = syncCore.pacedSec(t.frame, Number(t.fps));
    if (paced !== null) return { clockRel: paced, clockOffset: 0, virtual: true };
    if (!c || typeof c.syncState !== 'function') return null;
    const cs = c.syncState();
    if (cs.startT === null) return null;
    return { clockRel: syncApi.clockPosition(cs, () => c.now?.() ?? cs.pauseT), clockOffset: offsetSecOf(t, cid, cs.fps), virtual: false };
  }
  function followerClock(id: string, p: Decoder) {
    return () => {
      const st = p.syncState!();
      const t = tab;
      if (!t || st.startT === null) return st.pauseT;
      const c = players.get(clockIdOf(t));
      if (!c || c === p) return st.pauseT;
      const v = syncCore.followerTimeOf({ startT: st.startT, tileOffset: offsetSecOf(t, id, st.fps), fps: st.fps }, sampleClock);
      return v === null ? st.pauseT : v;
    };
  }
  function holdLagging(t: TabIntent, playing: boolean, now?: number) {
    const cid = clockIdOf(t);
    const c = players.get(cid);
    if (!playing || t.tiles.length < 2 || !c || typeof c.syncState !== 'function' || typeof c.holdAt !== 'function'
      || typeof c.rel !== 'function' || playingOf(c) !== true) { lagging = syncCore.lockstep(null).lagging; return; }
    const cs = c.syncState();
    const s = syncCore.sample();
    if (!s || s.virtual) { lagging = syncCore.lockstep(null).lagging; return; }
    /** @type {import('./playback/sync').FollowerView[]} */
    const followers: syncApi.FollowerView[] = [];
    for (const id of t.tiles) {
      const p = players.get(id);
      if (!p || id === cid) continue;
      if (typeof p.syncState !== 'function' || playingOf(p) !== true || targetOf(t, id) === null) {
        followers.push({ key: p, id, st: null, tileOffset: 0 });
        continue;
      }
      const st = p.syncState();
      followers.push({ key: p, id, st, tileOffset: offsetSecOf(t, id, st.fps) });
    }
    const at = now ?? clock.now();
    const r = syncCore.lockstep({ clockKey: c, cs, clockRel: s.clockRel, clockOffset: s.clockOffset, followers, now: at });
    lagging = r.lagging;
    if (r.holdAt === null) return;
    c.holdAt(r.holdAt);
    const sid = soundIdNow();
    const sp = sid && sid !== cid ? players.get(sid) : null;
    if (sp && playingOf(sp) === true && typeof sp.holdAt === 'function' && typeof sp.now === 'function') sp.holdAt(sp.now());
  }
  function syncFollowers(t: TabIntent) {
    for (const id of t.tiles) {
      const p = players.get(id);
      if (!p || typeof p !== 'object' || typeof p.setFollowerMode !== 'function' || typeof p.syncState !== 'function') continue;
      const want = syncApi.leaderOf(t.tiles, t.clockId, id);
      if (!syncCore.follow(p, want)) continue;
      try { p.setFollowerMode(want ? followerClock(id, p) : null); } catch (err) { log(`decoder ${id} follow: ${String(err)}`); }
    }
  }
  function beginSync(t: TabIntent, now: number) {
    const cid = clockIdOf(t);
    const c = players.get(cid);
    const outside = t.tiles.length >= 2 && !!t.playing && !!c && targetOf(t, cid) === null && playingOf(c) !== true;
    const fps = Number(t.fps) || 0;
    const r = syncCore.pace({ active: outside, frame: t.frame, fps, rate: rateNow(), now });
    const max = Number(t.maxFrame) > 0 ? Number(t.maxFrame) : Infinity;
    paced = r && { frame: Math.max(0, Math.min(max, r.frame)), from: t.frame, max };
    syncCore.begin(paced ? { clockRel: paced.frame / fps, clockOffset: 0, virtual: true } : sampleClock());
  }
  let paced: { frame: number; from: number; max: number } | null = null;

  function reconcile(t: TabIntent, o: Reconcile = {}) {
    const frame = o.frame === undefined ? t.frame : o.frame;
    const clockId = clockIdOf(t);
    const playing = !failed.has(clockId) && (o.playing ?? t.playing);
    if (!o.tick) syncFollowers(t);
    for (const id of o.ids || t.tiles) {
      const p = players.get(id);
      // A replacement is positioned once its first picture shows.
      if (!p || reopening.has(id)) continue;
      try {
        const target = decoderTarget(t, id, frame);
        const before = sought.has(id) ? sought.get(id) : undefined;
        let movedNow = false;
        if (o.record) sought.set(id, target);
        else if (o.force || o.seek) {
          // A single video's paused step lands on the next / previous actual picture; Compare keeps frame numbers.
          const land = t.tiles.length < 2 && !playing && typeof before === 'number' && target !== null ? Math.sign(target - before) : 0;
          if (target !== null && (o.force || before !== target)) { seekTo(id, p, target, false, land); movedNow = true; }
          else sought.set(id, target); // outside its clip: noted, so coming back in seeks it
        }
        const is = playingOf(p);
        const failed = endedAt.get(id)?.reason === 'error';
        if (failed && id !== clockId) continue;
        if (!playing || target === null) {
          // Paused tab, or outside its clip: it must not play (nor be heard from 0 behind "No frame").
          if (is === true || (is === null && !o.tick)) { if (typeof p.pause === 'function') p.pause(); }
          else if (o.tick && !failed && target !== null && !movedNow && t.tiles.length >= 2 && !decoderBusy(p)
            && syncCore.correct(id, target, frameOf(p))) {
            // Compare, paused and settled on another frame than its target (a follower that ran on its own clock,
            // one whose last seek landed elsewhere, a clock that played past the timeline's end): sought there, once
            // per target so a decoder that cannot reach it never seeks on every frame. A single video's frame is
            // the timeline itself (pump).
            seekTo(id, p, target);
          }
          continue;
        }
        syncCore.release(id);
        const held = plannerOf(id, p).play();
        if (held) { sought.set(id, held.target); endedAt.delete(id); send(id, p, held); movedNow = true; } // play from the newest target
        if (is === true || (is === null && o.tick) || typeof p.play !== 'function') continue;
        if (!failed && !movedNow && !seekPending(p)) {
          // Where it stopped itself, or its last frame: play() there would start it over from 0.
          const ended = endedAt.get(id)?.frame ?? (atEnd(p) ? frameOf(p) : null);
          if (ended !== null && target >= ended) continue; // still at or past its own end: stays on its last picture
          // It stopped on its own (its end, outside its clip until now, or while the tab played): back to the
          // timeline's frame first.
          if (ended !== null || before === null || o.tick) seekTo(id, p, target);
        }
        p.play();
        if (failed) endedAt.delete(id);
      } catch (err) { log(`decoder ${id}: ${String(err)}`); }
    }
    if (o.tick) {
      try { holdLagging(t, playing, o.now); } catch (err) { log(`lockstep: ${String(err)}`); }
    } else scheduleTick();
  }

  function setup(t: TabIntent) {
    const changed = syncCore.setup(t.tiles, clockIdOf(t));
    if (!changed) return;
    for (const m of [sought, endedAt]) for (const id of [...m.keys()]) if (!t.tiles.includes(id)) m.delete(id);
  }


  function restartAtEnd(t: TabIntent) {
    const cid = clockIdOf(t);
    const p = players.get(cid);
    if (!p || reopening.has(cid)) return false;
    if (t.tiles.length >= 2 && t.frame < t.maxFrame && targetOf(t, cid) === null) return false;
    const e = planners.get(cid);
    const pending = seekPending(p) || (e?.p === p && e.planner.outstanding(viewOf(p)) !== null);
    const end = endedAt.get(cid);
    if (end?.reason === 'error') return false; // The decoder retries its failed target on Play.
    const restart = transport.playFrom({
      playing: playingOf(p) === true, pending, atEnd: atEnd(p), start: 0, reason: end?.reason, stop: end?.frame,
    });
    if (restart === null) return false;
    endedAt.delete(cid);
    emit('discontinuity', { id: cid, target: restart });
    if (restart === 0 && typeof p.seekTime === 'function') p.seekTime(0);
    else if (typeof p.seekFrame === 'function') p.seekFrame(restart);
    const start = Math.max(0, sharedFrameOf(t, cid, restart));
    reconcile(t, { force: true, frame: start, playing: true, ids: t.tiles.filter((/** @type {string} */ id) => id !== cid) });
    p.play?.();
    // The controller still shows the end until the clock's first frame comes back (pump): its state change that
    // follows this command must not read as a seek back there.
    for (const id of t.tiles) sought.set(id, targetOf(t, id));
    return true;
  }



  const applied = new WeakMap<Decoder, { rate?: number; loop?: boolean }>();

  function applySettings(p: Decoder, t: TabIntent) {
    try {
      const settings = applied.get(p) ?? {};
      applied.set(p, settings);
      const rate = rateNow();
      if (settings.rate !== rate) {
        p.setRate?.(rate);
        settings.rate = rate;
      }
      const loop = effectiveLoop(t);
      const now = factsOf(p).loop;
      if (settings.loop !== loop || (now !== null && now !== loop)) {
        applyLoop(p, loop);
        settings.loop = loop;
      }
    } catch (error) { log(String(error)); }
  }

  function setIntent(t: TabIntent, commit: number, kind: CommitKind = 'change') {
    if (commit <= committed) return;
    committed = commit;
    tab = t;
    applyIntent(kind);
  }

  function applyIntent(kind: CommitKind = 'change') {
    if (!tab) return;
    setup(tab);
    if (kind !== 'presentation') {
      for (const [id, p] of visiblePlayers(tab)) {
        unpositioned.delete(id);
        applySettings(p, tab);
      }
    }
    if (kind === 'play' && tab.playing && restartAtEnd(tab)) { scheduleTick(); return; }
    reconcile(tab, { record: kind === 'presentation', seek: kind !== 'presentation', force: kind === 'restart' });
  }

  function addTile(spec: { id: string }, port: Decoder) {
    failed.delete(spec.id);
    players.set(spec.id, port);
    unpositioned.add(spec.id);
    scheduleTick();
  }

  function removeTile(id: string) {
    players.delete(id);
    failed.delete(id);
    reopening.delete(id);
    unpositioned.delete(id);
    sought.delete(id);
    endedAt.delete(id);
    planners.delete(id);
    syncCore.release(id);
  }

  function restartTile(id: string, port: Decoder) {
    removeTile(id);
    addTile({ id }, port);
    if (tab?.tiles.includes(id)) {
      applySettings(port, tab);
      unpositioned.delete(id);
      reopening.add(id);
    }
    syncCore.invalidate();
    if (readyWithoutPictureCounter(port)) restoreTile(id);
  }

  function readyWithoutPictureCounter(p: Decoder) {
    const f = factsOf(p);
    return f.ready && !f.reportsPictures;
  }

  function restoreTile(id: string) {
    if (!tab || !reopening.delete(id)) return;
    reconcile(tab, { force: true, ids: [id] });
    options.onRestored?.(id, tab);
  }

  function reset() {
    syncCore.reset();
    sought.clear();
    planners.clear();
    endedAt.clear();
    applyIntent();
  }

  function onFrame(id: string, frame: number) {
    if (!tab || id !== clockIdOf(tab) || failed.has(id) || reopening.has(id) || !Number.isFinite(frame)) return;
    if (tab.tiles.length >= 2 && targetOf(tab, id) === null) return;
    const max = tab.maxFrame > 0 ? tab.maxFrame : Infinity;
    const f = Math.max(0, Math.min(max, sharedFrameOf(tab, id, Math.round(frame))));
    if (f !== tab.frame) emit('intent', { id, frame: f });
  }

  function onEnded(id: string, info?: EndInfo) {
    if (failed.has(id)) return;
    const reason = transport.reportedReason(info);
    if (reopening.has(id)) {
      if (reason === 'natural') return;
      reopening.delete(id);
    }
    const p = players.get(id);
    const at = p ? frameOf(p) : NaN;
    if (Number.isFinite(at)) endedAt.set(id, { frame: at, reason });
    if (!tab || id !== clockIdOf(tab)) return;
    for (const [other, port] of visiblePlayers(tab)) {
      if (other !== id) {
        try { port.pause?.(); } catch (error) { emit('error', { id: other, error }); }
      }
    }
    emit('ended', { id, info });
  }

  function pump() {
    if (!tab) return;
    const id = clockIdOf(tab);
    if (paced) {
      const { frame, from, max } = paced;
      if (tab.frame !== from || !tab.playing) return;
      syncCore.paced(frame);
      if (frame !== from) emit('intent', { id, frame });
      if (frame >= max && tab.playing && tab.frame === frame) onEnded(id, { natural: true });
      return;
    }
    const p = players.get(id);
    if (!p || reopening.has(id) || heldOf(id) !== null) return;
    const f = factsOf(p);
    if ((!tab.playing && f.owesFrame) || f.pendingSeek) return;
    onFrame(id, f.frame);
  }

  function state(): PlayerState {
    const shown: PlayerState['shown'] = Object.create(null);
    const landedGen: PlayerState['landedGen'] = Object.create(null);
    const target: PlayerState['target'] = Object.create(null);
    const outOfRange: PlayerState['outOfRange'] = Object.create(null);
    if (!tab) return { shown, phase: 'idle', landedGen, target, outOfRange, loading: [], lagging: null,
      settled: true, busy: false, owesFrame: false };

    const loading = waitingTiles(tab);
    const clockId = clockIdOf(tab);
    const leader = players.get(clockId);
    const endReason = failed.has(clockId) ? 'error' : endedAt.get(clockId)?.reason;
    const phase = reopening.has(clockId) ? 'loading' : endReason === 'natural' ? 'ended' : endReason
      ?? (loading.includes(clockId) && !presented(leader) ? 'loading'
        : leader && seekPending(leader) ? 'seeking' : (leader && factsOf(leader).phase)
        ?? (leader ? playingOf(leader) ? 'playing' : 'paused' : 'idle'));
    let working = tab.playing && !failed.has(clockId);
    let settled = true;
    for (const id of tab.tiles) {
      const p = players.get(id);
      const want = decoderTarget(tab, id, tab.frame);
      outOfRange[id] = want === null;
      target[id] = p ? planners.get(id)?.planner.outstanding(viewOf(p)) ?? want : want;
      const f = factsOf(p);
      shown[id] = f.shown;
      landedGen[id] = planners.get(id)?.planner.state().landedGen || null;
      const pending = reopening.has(id) || (p ? f.busy : false);
      working ||= pending;
      settled &&= !!p && (want === null || (!pending && (!Number.isFinite(f.frame) || f.frame === want)));
    }
    return { shown, phase, endReason, landedGen, target, loading, outOfRange, lagging, settled,
      busy: working, owesFrame: loading.length > 0 };
  }

  function tick(now: number) {
    if (!tab) return { busy: false };
    const clockId = clockIdOf(tab);
    const visible = visiblePlayers(tab);
    for (const [id, p] of visible) {
      if (!unpositioned.delete(id)) continue;
      applySettings(p, tab);
      reopening.add(id);
      if (presented(p) || readyWithoutPictureCounter(p)) restoreTile(id);
    }

    const tickTile = ([id, p]: readonly [string, Decoder]) => {
      if (players.get(id) !== p) return;
      try {
        p.tick?.(now);
      } catch (error) {
        if (players.get(id) === p) {
          removeTile(id);
          failed.add(id);
          try { p.pause?.(); } catch { /* Keep the original tick error. */ }
        }
        emit('error', { id, error });
        return;
      }
      if (players.get(id) !== p || !tab) return;
      const shown = presented(p);
      if (shown) restoreTile(id);
      options.afterTileTick?.(id, p, shown);
    };
    try {
      // Followers share the clock tile's picture from this tick.
      const leader = visible.find(([id]) => id === clockId);
      if (leader) tickTile(leader);
      beginSync(tab, now);
      for (const tile of visible) if (tile[0] !== clockId) tickTile(tile);
      pump();
      sendDeferred();
      reconcile(tab, { tick: true, now });
    } finally {
      paced = null;
      syncCore.end();
    }
    const realised = state();
    emit('state', realised);
    return { busy: realised.busy };
  }

  return { setIntent, addTile, removeTile, restartTile, state, on, tick, onFrame, onEnded, pump, reset, applyIntent, reconcile };
}

export type Player = ReturnType<typeof createPlayer>;
