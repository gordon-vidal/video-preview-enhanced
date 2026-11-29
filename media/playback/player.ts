import type { Clock } from './clock';
import { applyLoop, factsOf, type Decoder, type DecoderFacts, type DecoderPhase as Phase, type Want } from './decoder-port';
import type { Landed } from './seek-planner';
import * as syncApi from './sync';
import { JoinTimings, TilePlayback } from './tile-playback';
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
  loopRangeOf?(tab: TabIntent): timeline.TimelineLoop | null;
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
  let wantGen = 0;
  const tiles = new Map<string, TilePlayback>();
  const timings = new JoinTimings();
  const drift = new syncApi.DriftPolicy();
  const portOf = (id: string) => tiles.get(id)?.port ?? undefined;
  const failedTile = (id: string) => tiles.get(id)?.failed === true;
  const waitingTile = (id: string) => tiles.get(id)?.waiting === true;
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
      const p = portOf(id);
      return p ? [[id, p] as const] : [];
    });
  }
  function waitingTiles(t: TabIntent) {
    return visiblePlayers(t).filter(([id, p]) => {
      const tile = tiles.get(id);
      if (tile?.loading) return true;
      if (tile?.lifecycle.kind === 'waiting-range') return false;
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
  function seekTo(tile: TilePlayback, target: number, now = false, land = 0) {
    const p = tile.port;
    if (!p) return;
    const failed = tile.end?.reason === 'error';
    tile.clearEnd();
    tile.sought = target;
    // A paused decoder still decoding toward its last target takes only the newest one, sent when that lands
    // (sendDeferred): each restart drops the frames decoded so far (engine seekAbs) and, native, starts another ffmpeg.
    send(tile.id, p, tile.planner.seek(target, viewOf(p), { land, now: now || failed }));
  }
  function send(id: string, p: Decoder, s: { target: number; land: number } | null) {
    if (!s) return;
    emit('discontinuity', { id, target: s.target });
    if (typeof p.seekFrame === 'function') p.seekFrame(s.target, false, s.land);
    else if (typeof p.seekTime === 'function' && typeof p.frameSeekTime === 'function') p.seekTime(p.frameSeekTime(s.target), false, false, s.land);
  }
  const heldOf = (id: string) => {
    const tile = tiles.get(id);
    return tile?.hasPlanner ? tile.planner.held() : null;
  };
  const viewOf = (p: Decoder) => {
    const f = factsOf(p);
    return { pending: f.pendingSeek, playing: f.playing, presented: !f.pendingSeek && !f.stale };
  };
  function sendDeferred() {
    for (const tile of [...tiles.values()]) {
      const p = tile.port;
      if (!p || !tile.hasPlanner || tile.waiting) continue;
      const s = tile.planner.poll(viewOf(p));
      if (!s) continue;
      tile.clearEnd();
      tile.sought = s.target;
      send(tile.id, p, s);
    }
  }

  const offsetSecOf = (t: TabIntent, id: string, fps: number) => timeline.offsetSeconds(offsetOf(t, id), fps);
  function sampleClock() {
    const t = tab;
    if (!t) return null;
    if (t.tiles.length < 2) return null;
    const cid = clockIdOf(t);
    const c = portOf(cid);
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
      const c = portOf(clockIdOf(t));
      if (!c || c === p) return st.pauseT;
      const v = syncCore.followerTimeOf({ startT: st.startT, tileOffset: offsetSecOf(t, id, st.fps), fps: st.fps }, sampleClock);
      return v === null ? st.pauseT : v;
    };
  }
  function holdLagging(t: TabIntent, playing: boolean, now?: number) {
    const cid = clockIdOf(t);
    const c = portOf(cid);
    if (!playing || t.tiles.length < 2 || !c || typeof c.syncState !== 'function' || typeof c.holdAt !== 'function'
      || typeof c.rel !== 'function' || playingOf(c) !== true) { lagging = syncCore.lockstep(null).lagging; return; }
    const cs = c.syncState();
    const s = syncCore.sample();
    if (!s || s.virtual) { lagging = syncCore.lockstep(null).lagging; return; }
    const followers: syncApi.FollowerView[] = [];
    for (const id of t.tiles) {
      const p = portOf(id);
      if (!p || id === cid) continue;
      // A joining tile never holds the group: it prerolls on its own.
      if (typeof p.syncState !== 'function' || playingOf(p) !== true || targetOf(t, id) === null || waitingTile(id)) {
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
    const sp = sid && sid !== cid ? portOf(sid) : null;
    if (sp && playingOf(sp) === true && typeof sp.holdAt === 'function' && typeof sp.now === 'function') sp.holdAt(sp.now());
  }
  function syncFollowers(t: TabIntent) {
    for (const id of t.tiles) {
      const p = portOf(id);
      if (!p || typeof p !== 'object' || typeof p.setFollowerMode !== 'function' || typeof p.syncState !== 'function') continue;
      const want = syncApi.leaderOf(t.tiles, t.clockId, id);
      if (!syncCore.follow(p, want)) continue;
      try { p.setFollowerMode(want ? followerClock(id, p) : null); } catch (err) { log(`decoder ${id} follow: ${String(err)}`); }
    }
  }
  function beginSync(t: TabIntent, now: number) {
    const cid = clockIdOf(t);
    const c = portOf(cid);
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
    const playing = !failedTile(clockId) && (o.playing ?? t.playing);
    if (!o.tick) syncFollowers(t);
    for (const id of o.ids || t.tiles) {
      const tile = tiles.get(id);
      const p = tile?.port;
      // Opening and joining tiles are positioned by positionTile.
      if (!tile || !p || tile.waiting) continue;
      try {
        const target = decoderTarget(t, id, frame);
        const before = tile.sought;
        let movedNow = false;
        if (o.record) tile.sought = target;
        else if (o.force || o.seek) {
          // A single video's paused step lands on the next / previous actual picture; Compare keeps frame numbers.
          const land = t.tiles.length < 2 && !playing && typeof before === 'number' && target !== null ? Math.sign(target - before) : 0;
          if (target !== null && (o.force || before !== target)) { seekTo(tile, target, false, land); movedNow = true; }
          else tile.sought = target; // outside its clip: noted, so coming back in seeks it
        }
        const is = playingOf(p);
        const failed = tile.end?.reason === 'error';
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
            seekTo(tile, target);
          }
          continue;
        }
        syncCore.release(id);
        const held = tile.planner.play();
        if (held) { tile.sought = held.target; tile.clearEnd(); send(id, p, held); movedNow = true; } // play from the newest target
        if (is === true || (is === null && o.tick) || typeof p.play !== 'function') continue;
        if (!failed && !movedNow && !seekPending(p)) {
          // Where it stopped itself, or its last frame: play() there would start it over from 0.
          const ended = tile.end?.frame ?? (atEnd(p) ? frameOf(p) : null);
          if (ended !== null && target >= ended) continue; // still at or past its own end: stays on its last picture
          // It stopped on its own (its end, outside its clip until now, or while the tab played): back to the
          // timeline's frame first.
          if (ended !== null || before === null || o.tick) seekTo(tile, target);
        }
        p.play();
        if (failed) tile.clearEnd();
      } catch (err) { log(`decoder ${id}: ${String(err)}`); }
    }
    if (o.tick) {
      try { holdLagging(t, playing, o.now); } catch (err) { log(`lockstep: ${String(err)}`); }
    } else scheduleTick();
  }

  function setup(t: TabIntent) {
    const changed = syncCore.setup(t.tiles, clockIdOf(t));
    if (!changed) return;
    for (const tile of tiles.values()) {
      if (t.tiles.includes(tile.id)) continue;
      tile.sought = undefined;
      tile.clearEnd();
    }
  }


  function restartAtEnd(t: TabIntent) {
    const cid = clockIdOf(t);
    const tile = tiles.get(cid);
    const p = tile?.port;
    if (!tile || !p || tile.waiting) return false;
    if (t.tiles.length >= 2 && t.frame < t.maxFrame && targetOf(t, cid) === null) return false;
    const pending = seekPending(p) || (tile.hasPlanner && tile.planner.outstanding(viewOf(p)) !== null);
    const end = tile.end;
    if (end?.reason === 'error') return false; // The decoder retries its failed target on Play.
    const restart = transport.playFrom({
      playing: playingOf(p) === true, pending, atEnd: atEnd(p), start: 0, reason: end?.reason, stop: end?.frame,
    });
    if (restart === null) return false;
    tile.clearEnd();
    emit('discontinuity', { id: cid, target: restart });
    if (restart === 0 && typeof p.seekTime === 'function') p.seekTime(0);
    else if (typeof p.seekFrame === 'function') p.seekFrame(restart);
    const start = Math.max(0, sharedFrameOf(t, cid, restart));
    reconcile(t, { force: true, frame: start, playing: true, ids: t.tiles.filter((id) => id !== cid) });
    p.play?.();
    // The controller still shows the end until the clock's first frame comes back (pump): its state change that
    // follows this command must not read as a seek back there.
    for (const id of t.tiles) {
      const other = tiles.get(id);
      if (other) other.sought = targetOf(t, id);
    }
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
        applySettings(p, tab);
        if (tiles.get(id)?.opening && readyWithoutPictureCounter(p)) restoreTile(id);
      }
    }
    if (kind === 'play' && tab.playing && restartAtEnd(tab)) { scheduleTick(); return; }
    reconcile(tab, { record: kind === 'presentation', seek: kind !== 'presentation', force: kind === 'restart' });
  }

  function newTile(id: string, port: Decoder | null, restart = false) {
    const tile = new TilePlayback(id, port, { clock, onLanded: ({ gen }: Landed) => emit('landed', { id, gen }) }, restart);
    tiles.set(id, tile);
    return tile;
  }

  function addTile(spec: { id: string }, port: Decoder) {
    newTile(spec.id, port);
    if (readyWithoutPictureCounter(port)) restoreTile(spec.id);
    scheduleTick();
  }

  function removeTile(id: string) {
    tiles.delete(id);
    syncCore.release(id);
  }

  function restartTile(id: string, port: Decoder) {
    removeTile(id);
    newTile(id, port, true);
    if (tab?.tiles.includes(id)) applySettings(port, tab);
    syncCore.invalidate();
    if (readyWithoutPictureCounter(port)) restoreTile(id);
    scheduleTick();
  }

  function readyWithoutPictureCounter(p: Decoder) {
    const f = factsOf(p);
    return f.ready && !f.reportsPictures;
  }

  /** The group's commands take the tile over: sought to its target, playing with the tab. */
  function restoreTile(id: string) {
    const tile = tiles.get(id);
    const p = tile?.port;
    if (!tab || !tile || !p || !tile.waiting || !tab.tiles.includes(id)) return;
    const fresh = tile.opening && !tile.restarting && tile.sought === undefined;
    const joining = tile.joining;
    tile.lifecycle = { kind: 'running' };
    // The port drops its preroll position: it would re-apply it over the group's commands.
    if (joining) {
      try { sendWant(tile, wantOf(tab, id, factsOf(p).playing === true, null)); } catch (err) { log(`decoder ${id}: ${String(err)}`); }
    }
    const target = decoderTarget(tab, id, tab.frame);
    const f = factsOf(p);
    // A new decoder whose first picture is its target already needs no second seek there.
    const onTarget = fresh && target !== null && f.shown === target && !f.pendingSeek && !f.stale;
    if (onTarget) tile.sought = target;
    reconcile(tab, { force: !onTarget, ids: [id] });
    options.onRestored?.(id, tab);
  }

  // ---- joining a playing group (ADR 0007): preroll ahead of the clock, hold, then follow ----

  const clockFpsOf = (t: TabIntent) => (Number(t.fps) > 0 ? Number(t.fps) : 30);
  const clockSecOf = (t: TabIntent) => timeline.clockFrameToSec(timeline.clockFrame(t.frame), clockFpsOf(t));
  const durationSecOf = (t: TabIntent) => timeline.timelineSec(t.maxFrame > 0 ? t.maxFrame / clockFpsOf(t) : 0);
  const loopOf = (t: TabIntent): timeline.TimelineLoop | null => {
    if (options.loopRangeOf) return options.loopRangeOf(t);
    return effectiveLoop(t) && t.maxFrame > 0 ? { start: timeline.timelineSec(0), end: durationSecOf(t) } : null;
  };
  function tileFpsOf(t: TabIntent, p: Decoder): number {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    if (info && info.fps > 0) return info.fps;
    const st = typeof p.syncState === 'function' ? p.syncState() : null;
    if (st && st.fps > 0) return st.fps;
    return clockFpsOf(t);
  }
  function predictForTile(t: TabIntent, id: string, p: Decoder, deltaSec: timeline.TimelineSec) {
    const info = typeof p.portInfo === 'function' ? p.portInfo() : null;
    const tileRange = info && info.fps > 0
      ? { timing: { fps: info.fps, frames: info.frames > 0 ? info.frames : null }, offset: offsetOf(t, id) }
      : undefined;
    const pred = timeline.predictTimeline(clockSecOf(t), deltaSec, {
      durationSec: durationSecOf(t),
      loop: loopOf(t),
      tile: tileRange,
    });
    if (tileRange) return pred;
    const f = decoderTarget(t, id, timeline.secToClockFrame(pred.sec, clockFpsOf(t)));
    return { ...pred, tileFrame: f === null ? null : timeline.tileFrame(f) };
  }

  function canJoinGroup(t: TabIntent, tile: TilePlayback) {
    const p = tile.port;
    if (!p || typeof p.setWant !== 'function' || typeof p.portHave !== 'function'
      || typeof p.syncState !== 'function' || typeof p.setFollowerMode !== 'function') return false;
    if (!t.playing || !t.tiles.includes(tile.id)) return false;
    const leader = syncApi.leaderOf(t.tiles, t.clockId, tile.id);
    const lt = leader === null ? undefined : tiles.get(leader);
    return !!lt?.port && !lt.waiting && !lt.failed && !lt.end;
  }

  function wantOf(t: TabIntent, id: string, playing: boolean, frame: number | null): Want {
    const gen = ++wantGen;
    return { gen, pos: frame === null ? null : { frame, gen }, playing, rate: rateNow(), loop: effectiveLoop(t),
      follow: syncApi.leaderOf(t.tiles, t.clockId, id), hidden: false };
  }

  function sendWant(tile: TilePlayback, want: Want) {
    const p = tile.port!;
    p.setWant!(want, followerClock(tile.id, p));
    syncCore.follow(p, want.follow);
  }

  function waitOutOfRange(t: TabIntent, tile: TilePlayback) {
    const p = tile.port!;
    tile.dropPlanner();
    tile.sought = null;
    tile.lifecycle = { kind: 'waiting-range' };
    try { sendWant(tile, wantOf(t, tile.id, false, null)); } catch (err) { log(`decoder ${tile.id} wait-range: ${String(err)}`); }
    if (playingOf(p) === true) p.pause?.();
  }

  function preroll(t: TabIntent, tile: TilePlayback, now: number) {
    const p = tile.port!;
    const leadSec = timings.of(tile.id).leadSec(rateNow());
    const pred = predictForTile(t, tile.id, p, leadSec);
    if (pred.tileFrame === null) { waitOutOfRange(t, tile); return; }
    const frame = pred.tileFrame;
    try {
      const want = wantOf(t, tile.id, false, frame);
      sendWant(tile, want);
      tile.dropPlanner();
      tile.sought = frame;
      tile.lifecycle = { kind: 'prerolling', frame, targetSec: pred.sec, gen: want.gen, sentAt: now };
    } catch (err) {
      log(`decoder ${tile.id} preroll: ${String(err)}`);
      restoreTile(tile.id);
    }
  }

  function joinGroup(t: TabIntent, tile: TilePlayback) {
    timings.of(tile.id).joined();
    tile.lifecycle = { kind: 'running' };
    tile.sought = decoderTarget(t, tile.id, t.frame);
    try {
      sendWant(tile, wantOf(t, tile.id, true, null));
    } catch (err) {
      log(`decoder ${tile.id} join: ${String(err)}`);
      reconcile(t, { force: true, ids: [tile.id] });
    }
  }

  /** Opening and joining tiles, each tick: nothing counts as positioned until its decoder acknowledged it. */
  function positionTile(t: TabIntent, tile: TilePlayback, now: number) {
    const p = tile.port;
    if (!p) return;
    const lc = tile.lifecycle;
    if (lc.kind === 'opening') {
      applySettings(p, t);
      // After its first picture: the decoder's own opening seek is never superseded mid-flight.
      if (canJoinGroup(t, tile)) { if (presented(p) && !factsOf(p).pendingSeek) preroll(t, tile, now); }
      else if (presented(p) || readyWithoutPictureCounter(p)) restoreTile(tile.id);
      return;
    }
    if (lc.kind === 'waiting-range') {
      if (!canJoinGroup(t, tile)) { restoreTile(tile.id); return; }
      const leadSec = timings.of(tile.id).leadSec(rateNow());
      if (predictForTile(t, tile.id, p, leadSec).tileFrame !== null) preroll(t, tile, now);
      return;
    }
    if (lc.kind !== 'prerolling' && lc.kind !== 'holding') return;
    if (!canJoinGroup(t, tile)) { restoreTile(tile.id); return; }
    const dueSec = clockSecOf(t);
    const timing = timings.of(tile.id);
    const rate = rateNow();
    const leadSec = timing.leadSec(rate);
    const loop = loopOf(t);
    const tileFps = tileFpsOf(t, p);
    const tickSec = Math.max(1 / clockFpsOf(t), 1 / tileFps) * rate;
    let targetSec: timeline.TimelineSec;
    let frame: timeline.TileFrame;
    let step: syncApi.JoinStep;
    if (lc.kind === 'prerolling') {
      if (p.portHave!().applied.pos !== lc.gen) return;
      timing.landed(now - lc.sentAt);
      frame = timeline.tileFrame(factsOf(p).shown ?? lc.frame);
      targetSec = timeline.tileFrameToSec(frame, tileFps, offsetOf(t, tile.id));
      step = syncApi.joinStep(targetSec, dueSec, leadSec, true, { tickSec, loop });
      if (step !== 'retry') tile.lifecycle = { kind: 'holding', frame, targetSec };
    } else {
      frame = lc.frame;
      targetSec = lc.targetSec;
      step = syncApi.joinStep(targetSec, dueSec, leadSec, false, { tickSec, loop });
    }
    if (step === 'join') joinGroup(t, tile);
    else if (step === 'retry') {
      if (dueSec > targetSec) timing.missed();
      log(`decoder ${tile.id}: prerolled ${frame} (${targetSec.toFixed(3)}s) but clock is at ${dueSec.toFixed(3)}s, prerolling again`);
      preroll(t, tile, now);
    }
  }

  /** A joined follower later than the drift policy allows prerolls again instead of decoding up to the clock. */
  function correctDrift(t: TabIntent, now: number) {
    if (!t.playing || t.tiles.length < 2) return;
    const dueSec = clockSecOf(t);
    for (const id of t.tiles) {
      const tile = tiles.get(id);
      const p = tile?.port;
      if (!tile || !p || tile.lifecycle.kind !== 'running' || !canJoinGroup(t, tile)) continue;
      const f = factsOf(p);
      if (f.playing !== true || f.pendingSeek || f.stale || f.phase !== 'playing') continue;
      if (decoderTarget(t, id, t.frame) === null) continue;
      const shownSec = f.shown === null ? null : timeline.tileFrameToSec(timeline.tileFrame(f.shown), tileFpsOf(t, p), offsetOf(t, id));
      if (!drift.late({ shownSec, dueSec })) continue;
      log(`decoder ${id}: ${f.shown} (${shownSec?.toFixed(3)}s) is late for ${dueSec.toFixed(3)}s, prerolling again`);
      preroll(t, tile, now);
    }
  }

  function reset() {
    syncCore.reset();
    for (const tile of tiles.values()) {
      tile.sought = undefined;
      tile.dropPlanner();
      tile.clearEnd();
    }
    applyIntent();
  }

  function onFrame(id: string, frame: number) {
    if (!tab || id !== clockIdOf(tab) || failedTile(id) || waitingTile(id) || !Number.isFinite(frame)) return;
    if (tab.tiles.length >= 2 && targetOf(tab, id) === null) return;
    const max = tab.maxFrame > 0 ? tab.maxFrame : Infinity;
    const f = Math.max(0, Math.min(max, sharedFrameOf(tab, id, Math.round(frame))));
    if (f !== tab.frame) emit('intent', { id, frame: f });
  }

  function onEnded(id: string, info?: EndInfo) {
    const tile = tiles.get(id);
    if (!tile || tile.failed) return;
    const reason = transport.reportedReason(info);
    // Not yet put on the tile's position (a restarted or joining decoder): its natural end is not the tile's.
    if ((tile.restarting || tile.joining) && reason === 'natural') return;
    const p = tile.port;
    const at = p ? frameOf(p) : NaN;
    if (Number.isFinite(at)) tile.ended(at, reason);
    else if (tile.waiting) tile.lifecycle = { kind: 'running' };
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
    const p = portOf(id);
    if (!p || waitingTile(id) || heldOf(id) !== null) return;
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
    const leader = portOf(clockId);
    const endReason = failedTile(clockId) ? 'error' : tiles.get(clockId)?.end?.reason;
    const phase = waitingTile(clockId) ? 'loading' : endReason === 'natural' ? 'ended' : endReason
      ?? (loading.includes(clockId) && !presented(leader) ? 'loading'
        : leader && seekPending(leader) ? 'seeking' : (leader && factsOf(leader).phase)
        ?? (leader ? playingOf(leader) ? 'playing' : 'paused' : 'idle'));
    let working = tab.playing && !failedTile(clockId);
    let settled = true;
    for (const id of tab.tiles) {
      const tile = tiles.get(id);
      const p = tile?.port ?? undefined;
      const want = decoderTarget(tab, id, tab.frame);
      outOfRange[id] = want === null;
      const planner = tile?.hasPlanner ? tile.planner : null;
      target[id] = p && planner ? planner.outstanding(viewOf(p)) ?? want : want;
      const f = factsOf(p);
      shown[id] = f.shown;
      landedGen[id] = planner?.state().landedGen || null;
      const pending = waitingTile(id) || (p ? f.busy : false);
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
    for (const [id] of visible) {
      const tile = tiles.get(id);
      if (tile && tab) positionTile(tab, tile, now);
    }

    const tickTile = ([id, p]: readonly [string, Decoder]) => {
      if (portOf(id) !== p) return;
      try {
        p.tick?.(now);
      } catch (error) {
        if (portOf(id) === p) {
          removeTile(id);
          newTile(id, null).lifecycle = { kind: 'failed' };
          try { p.pause?.(); } catch { /* Keep the original tick error. */ }
        }
        emit('error', { id, error });
        return;
      }
      const tile = tiles.get(id);
      if (portOf(id) !== p || !tab || !tile) return;
      const shown = presented(p);
      if (shown && tile.opening && !canJoinGroup(tab, tile)) restoreTile(id);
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
      if (tab) correctDrift(tab, now);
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
