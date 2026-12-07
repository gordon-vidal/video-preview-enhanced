// @ts-check
'use strict';

(function (root) {
  const Sess = typeof module === 'object' && module.exports
    ? /** @type {typeof import('./session/index')} */ (require('./dist/session-core')) : root.VpeSession;

  // checkJs: start
  /** @param {any} env */
  function create(env) {
    const { S, win, players, syncApi, toast, log, getUi, getAdapter } = env;

    /** @type {Map<string, any>} */
    const audioPrefs = new Map();
    /** @param {any} p */
    const tracksOf = (p) => { try { return p && typeof p.tracks === 'function' ? p.tracks() || null : null; } catch { return null; } };
    const trackErr = (/** @type {string} */ what) => (/** @type {any} */ err) => {
      if (!err || !err.disposed) log(`${what} failed: ${err && err.message || err}`);
    };
    const uiLocale = (win && win.navigator && win.navigator.language) || 'en';
    /** @param {any} t @param {number} n */
    const trackLabel = (t, n) => {
      const l = Sess.streamLabel(t, n, uiLocale);
      return { main: l.main, sub: l.detail };
    };

    /** @type {any} */
    let panelsInst = null;
    /** @type {Set<() => void>} */
    const audioListeners = new Set();
    const refreshPanels = () => {
      if (panelsInst && typeof panelsInst.refresh === 'function') panelsInst.refresh();
      for (const fn of [...audioListeners]) fn();
    };
    /** @param {() => void} fn */
    const onAudioChange = (fn) => { audioListeners.add(fn); return () => { audioListeners.delete(fn); }; };

    /** @param {string} id @param {any} pl */
    function onPlayerTracks(id, pl) {
      const want = audioPrefs.get(id);
      const tr = tracksOf(pl);
      if (want !== undefined && tr && tr.audioId !== want && (tr.audio || []).some((/** @type {any} */ a) => a.id === want)
        && typeof pl.selectAudio === 'function') {
        try { Promise.resolve(pl.selectAudio(want)).catch(trackErr('selectAudio')); } catch (err) { trackErr('selectAudio')(err); }
      }
      refreshPanels();
    }

    function soundIdNow() {
      if (!getUi()) return null;
      const t = S.getTab(getUi().getState());
      const s = typeof /** @type {any} */ (getAdapter()).sound === 'function' ? /** @type {any} */ (getAdapter()).sound() : null;
      return syncApi.soundIdOf(t.tiles, { source: s && s.soundSource, soundId: t.soundId, clockId: t.clockId });
    }
    /** @param {any} s */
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
    /** The sound tile's audio tracks for the Svelte player: empty unless there is a choice. */
    function audioTracks() {
      const sid = soundIdNow();
      const tr = tracksOf(sid ? players.get(sid) || null : null);
      const list = tr && Array.isArray(tr.audio) && tr.audio.length > 1 ? tr.audio : [];
      return {
        list: list.map((/** @type {any} */ a, /** @type {number} */ i) => {
          const l = trackLabel(a, i);
          const short = Sess.languageBadge(a.lang);
          return { id: String(a.id), label: l.main, ...(short ? { short } : {}), ...(l.sub ? { detail: l.sub } : {}) };
        }),
        activeId: list.length && tr.audioId !== undefined && tr.audioId !== null ? String(tr.audioId) : null,
      };
    }
    /** @param {any} id */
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
      switching.then(() => { toast(`Audio: ${name}`); refreshPanels(); }, failed);
      return true;
    }
    /** @param {any} C */
    function wrapPanels(C) {
      if (!C || typeof C.create !== 'function') return C;
      return {
        ...C,
        create: (/** @type {any} */ o) => {
          const act = o && o.act ? o.act : {};
          panelsInst = C.create({
            ...o,
            get: () => audioView(o.get()),
            act: { ...act, selectAudio: (/** @type {any} */ id) => { if (!pickAudio(id) && typeof act.selectAudio === 'function') act.selectAudio(id); } },
          });
          return panelsInst;
        },
      };
    }

    return { soundIdNow, refreshPanels, onPlayerTracks, wrapPanels, pickAudio, audioTracks, onAudioChange };
  }

  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else root.VpePlayerSubs = { create };
})(/** @type {any} */ (globalThis));
