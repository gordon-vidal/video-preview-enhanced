// @ts-check
'use strict';
// The page's sound streams (media/engine.js tracks().audio, selectAudio): the ⚙ › Audio track page lists the heard
// decoder's streams and switches them, and a restarted decoder plays the one picked again. Subtitles live in
// media/session/subtitles/ (SubtitleSession, reached as the controller's parts.subs).

(function (root) {
  const Sess = typeof module === 'object' && module.exports ? require('./dist/session-core') : root.VpeSession;

  // checkJs: start
  /** @param {any} env */
  function create(env) {
    const { S, win, players, syncApi, toast, log, getUi, getAdapter } = env;

    /** The audio stream the user picked per clip: a restarted decoder plays it again. @type {Map<string, any>} */
    const audioPrefs = new Map();
    /** A decoder's tracks() (media/engine.js), or null. @param {any} p */
    const tracksOf = (p) => { try { return p && typeof p.tracks === 'function' ? p.tracks() || null : null; } catch { return null; } };
    const trackErr = (/** @type {string} */ what) => (/** @type {any} */ err) => {
      if (!err || !err.disposed) log(`${what} failed: ${err && err.message || err}`);
    };
    const uiLocale = (win && win.navigator && win.navigator.language) || 'en';
    /** The panel's { main, sub } of stream `t` (n: its place in the list). @param {any} t @param {number} n */
    const trackLabel = (t, n) => {
      const l = Sess.streamLabel(t, n, uiLocale);
      return { main: l.main, sub: l.detail };
    };

    /** The settings panel (VpeControls.create) the controller made, for a refresh when the streams change. @type {any} */
    let controlsInst = null;
    const refreshControls = () => { if (controlsInst && typeof controlsInst.refresh === 'function') controlsInst.refresh(); };

    /** media/engine.js's onTracks: a restarted decoder plays the stream picked for its clip again. @param {string} id @param {any} pl */
    function onPlayerTracks(id, pl) {
      const want = audioPrefs.get(id);
      const tr = tracksOf(pl);
      if (want !== undefined && tr && tr.audioId !== want && (tr.audio || []).some((/** @type {any} */ a) => a.id === want)
        && typeof pl.selectAudio === 'function') {
        try { Promise.resolve(pl.selectAudio(want)).catch(trackErr('selectAudio')); } catch (err) { trackErr('selectAudio')(err); }
      }
      refreshControls();
    }

    /**
     * The tile that is heard: the adapter's sound source (Compare's sound tile), else the tab's, else the clock's. The
     * Audio track page lists and switches its streams, so picking sound from B shows B's.
     */
    function soundIdNow() {
      if (!getUi()) return null;
      const t = S.getTab(getUi().getState());
      const s = typeof /** @type {any} */ (getAdapter()).sound === 'function' ? /** @type {any} */ (getAdapter()).sound() : null;
      return syncApi.soundIdOf(t.tiles, { source: s && s.soundSource, soundId: t.soundId, clockId: t.clockId });
    }
    /** The panel's data with the heard decoder's sound streams (one stream: none to choose). @param {any} s */
    function audioView(s) {
      if (!s || typeof s !== 'object' || !s.tracks || typeof s.tracks !== 'object') return s;
      const sid = soundIdNow();
      const tr = tracksOf(sid ? players.get(sid) || null : null);
      const list = tr && Array.isArray(tr.audio) ? tr.audio : [];
      const audio = list.length > 1 ? list.map((/** @type {any} */ a, /** @type {number} */ i) => ({
        id: String(a.id), ...trackLabel(a, i), checked: a.id === tr.audioId,
      })) : [];
      const cur = Math.max(0, list.findIndex((/** @type {any} */ a) => a.id === tr.audioId));
      return { ...s, tracks: { ...s.tracks, audio }, audioLabel: list.length ? trackLabel(list[cur], cur).main : 'Default' };
    }
    /** The panel picked sound stream `id` of the heard decoder: true when switched here. @param {any} id */
    function pickAudio(id) {
      const cid = soundIdNow();
      const p = cid ? players.get(cid) : null;
      const tr = tracksOf(p);
      const list = tr && Array.isArray(tr.audio) ? tr.audio : [];
      const i = list.findIndex((/** @type {any} */ a) => String(a.id) === String(id));
      if (!cid || i < 0 || typeof p.selectAudio !== 'function') return false;
      audioPrefs.set(cid, list[i].id);
      const name = trackLabel(list[i], i).main;
      const failed = (/** @type {any} */ err) => {
        if (err && err.disposed) return;
        log(`selectAudio failed: ${err && err.message || err}`);
        toast('Could not switch the audio track');
      };
      let switching;
      try { switching = Promise.resolve(p.selectAudio(list[i].id)); } catch (err) { switching = Promise.reject(err); }
      switching.then(() => { toast(`Audio: ${name}`); refreshControls(); }, failed);
      return true;
    }
    /**
     * VpeControls with the real Audio track page: the controller's panel data gets the decoder's streams and its
     * selectAudio switches them (tools/mockup/render.js has a demo list for the mock-up).
     * @param {any} C
     */
    function wrapControls(C) {
      if (!C || typeof C.create !== 'function') return C;
      return {
        ...C,
        create: (/** @type {any} */ o) => {
          const act = o && o.act ? o.act : {};
          controlsInst = C.create({
            ...o,
            get: () => audioView(o.get()),
            act: { ...act, selectAudio: (/** @type {any} */ id) => { if (!pickAudio(id) && typeof act.selectAudio === 'function') act.selectAudio(id); } },
          });
          return controlsInst;
        },
      };
    }

    return { soundIdNow, refreshControls, onPlayerTracks, wrapControls };
  }

  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else root.VpePlayerSubs = { create };
})(/** @type {any} */ (globalThis));
