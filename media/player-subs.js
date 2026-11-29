// @ts-check
'use strict';

(function (root) {
  // checkJs: start
  /** @param {any} env */
  function create(env) {
    const {
      S, W, doc, win, players, syncApi, toast, log,
      getUi, getAdapter, isDisposed, pictureClientRect,
    } = env;

    // ---- sound and subtitle tracks (media/engine.js tracks, selectAudio, selectSub, onSubCue) ----
    // The shared subtitle controller (VpePlayerUiTools.createSubtitleController) lists tracks, toggles them and asks
    // engine.cueAt for the text to show; this page answers for the host's files (parsed here) and the decoders'
    // embedded streams (their cues kept here), switches the decoders' streams and draws picture subtitles.
    const SubsApi = () => /** @type {any} */ (W('Subtitles') || null);
    /** The cues read per clip: track id -> CueIndex (text) or BitmapCueIndex (PGS, DVB, DVD). @type {Map<string, Map<string, any>>} */
    const cueStore = new Map();
    /**
     * What each track of the subtitle controller (in its order) is: a file the host sent (its cues parsed here), an
     * embedded stream of a clip, or nothing this page can show.
     * @type {Array<{ kind: 'file', index: any } | { kind: 'embedded', clipId: string, id: any, bitmap: boolean } | { kind: 'none' }>}
     */
    const subEntries = [];
    /** Clips whose embedded subtitle streams the controller lists already (a restarted decoder is not listed again). */
    const announced = new Set();
    /** The audio stream the user picked per clip: a restarted decoder plays it again. @type {Map<string, any>} */
    const audioPrefs = new Map();
    const subsCtl = () => /** @type {any} */ ((getUi() && /** @type {any} */ (getUi()).parts && /** @type {any} */ (getUi()).parts.subs) || null);
    /** A decoder's tracks() (media/engine.js), or null. @param {any} p */
    const tracksOf = (p) => { try { return p && typeof p.tracks === 'function' ? p.tracks() || null : null; } catch { return null; } };
    const trackErr = (/** @type {string} */ what) => (/** @type {any} */ err) => {
      if (!err || !err.disposed) log(`${what} failed: ${err && err.message || err}`);
    };

    /** ISO 639-2 bibliographic codes Intl.DisplayNames does not know (media/tracks-menu.js has the full list). */
    const ISO3 = /** @type {Record<string, string>} */ ({
      ger: 'de', fre: 'fr', dut: 'nl', chi: 'zh', cze: 'cs', gre: 'el', per: 'fa', rum: 'ro', slo: 'sk', ice: 'is',
      baq: 'eu', may: 'ms', arm: 'hy', geo: 'ka', alb: 'sq', wel: 'cy', bur: 'my', tib: 'bo', mac: 'mk', mao: 'mi',
    });
    /** @type {any} */
    let langNames;
    /** A language code in words in the UI language ('' for none or 'und'). @param {any} code */
    function langName(code) {
      if (!code || code === 'und') return '';
      const c = ISO3[String(code).toLowerCase()] || String(code);
      if (langNames === undefined) {
        try {
          const nav = win && win.navigator;
          langNames = new Intl.DisplayNames([(nav && nav.language) || 'en'], { type: 'language' });
        } catch { langNames = null; }
      }
      try {
        const n = langNames && langNames.of(c);
        return n && n !== c ? n[0].toUpperCase() + n.slice(1) : String(code);
      } catch { return String(code); }
    }
    const CHANNELS = /** @type {Record<number, string>} */ ({ 1: 'mono', 2: 'stereo', 6: '5.1', 8: '7.1' });
    /** A stream's label as media/tracks-menu.js trackLabel: its title, else its language, plus the details. @param {any} t @param {number} n */
    function trackLabel(t, n) {
      const main = t.title || langName(t.lang) || `Track ${n + 1}`;
      const sub = [t.title && langName(t.lang), t.channels ? CHANNELS[t.channels] || `${t.channels} ch` : '', t.codec]
        .filter(Boolean).join(' · ');
      return { main, sub };
    }
    /** One line for the subtitle list, which shows a name only (the codec tells PGS, DVD and DVB apart). @param {any} t @param {number} n */
    const trackName = (t, n) => { const l = trackLabel(t, n); return l.sub ? `${l.main} · ${l.sub}` : l.main; };

    /** The host's subtitle files (sidecars, loaded, HLS renditions), in the controller's order. @param {any} m */
    function noteSubFiles(m) {
      if (!subsCtl()) return;
      const SA = SubsApi();
      for (const f of Array.isArray(m.tracks) ? m.tracks : []) {
        /** @type {any} */
        let entry = { kind: 'none' };
        if (SA && f && f.data !== undefined && f.data !== null) {
          try {
            const parsed = SA.parse(f.data, String(f.name || ''));
            entry = { kind: 'file', index: new SA.CueIndex(parsed.cues) };
            log(`subtitles: ${f.name} (${parsed.format}, ${parsed.cues.length} cues)`);
          } catch (err) { log(`subtitles ${f && f.name}: ${err && /** @type {any} */ (err).message || err}`); }
        }
        subEntries.push(entry);
      }
    }

    /**
     * The clip's embedded subtitle streams join the controller's list once it is the shown clip. The stream flagged
     * default is chosen (text first, as media/tracks-menu.js), unless subtitles are on already; without a default
     * they stay off. True when listed now.
     * @param {string} id @param {any} [pl] the decoder (else the clip's)
     */
    function announceTracks(id, pl) {
      const ctl = subsCtl();
      if (!ctl || !getUi() || isDisposed() || announced.has(id) || S.getTab(getUi().getState()).tiles[0] !== id) return false;
      const tr = tracksOf(pl || players.get(id));
      const subs = tr && Array.isArray(tr.sub) ? tr.sub : [];
      if (!subs.length) return false;
      announced.add(id);
      const before = ctl.getState();
      const wasOn = before.track >= 0;
      const first = before.tracks.length;
      for (const t of subs) subEntries.push({ kind: 'embedded', clipId: id, id: t.id, bitmap: t.kind === 'bitmap' });
      // Off first: the controller would otherwise turn on the first new track by itself.
      if (!wasOn) ctl.select(-1);
      getUi().onHostMessage(/** @type {any} */ ({ type: 'subs', tracks: subs.map((t, i) => ({ name: trackName(t, i), lang: t.lang || '' })) }));
      if (!wasOn) {
        let def = subs.findIndex((t) => t.default && t.kind !== 'bitmap');
        if (def < 0) def = subs.findIndex((t) => t.default);
        // Quietly, as media/tracks-menu.js autoChoose: the CC button shows it.
        if (def >= 0) ctl.select(first + def);
      }
      return true;
    }
    /**
     * The controller's subtitle track `track` (-1: off) on the decoders: the stream it names is demuxed by its clip's
     * decoder, every other decoder demuxes none. media/player-ui-tools.js calls it as engine.selectSubtitle.
     * @param {any} _id @param {number} track
     */
    function selectSubtitle(_id, track) {
      const e = subEntries[track];
      for (const [cid, p] of players) {
        if (!p || typeof p.selectSub !== 'function') continue;
        const tr = tracksOf(p);
        if (!tr) continue;
        const want = e && e.kind === 'embedded' && e.clipId === cid ? e.id : null;
        if ((tr.subId === undefined ? null : tr.subId) === want) continue;
        try { Promise.resolve(p.selectSub(want)).catch(trackErr('selectSub')); } catch (err) { trackErr('selectSub')(err); }
      }
      bitmapSubs.update();
    }
    /** The controller's track again (a restarted decoder demuxes nothing yet). */
    const syncSubSelection = () => { const ctl = subsCtl(); if (ctl) selectSubtitle(null, ctl.getState().track); };
    /**
     * The text of the controller's track `track` at `t` (s, the controller's time less the delay), or null: a file's
     * cues, or the embedded cues read so far. Picture subtitles are drawn by bitmapSubs instead.
     * @param {any} _id @param {number} t @param {number} track
     */
    function cueAt(_id, t, track) {
      const e = subEntries[track];
      const SA = SubsApi();
      if (!e || !SA || !Number.isFinite(t)) return null;
      const idx = e.kind === 'file' ? e.index
        : e.kind === 'embedded' && !e.bitmap ? (cueStore.get(e.clipId) || new Map()).get(String(e.id)) : null;
      if (!idx || typeof idx.at !== 'function' || (SA.BitmapCueIndex && idx instanceof SA.BitmapCueIndex)) return null;
      const cues = idx.at(t);
      return cues.length ? cues.map((/** @type {any} */ c) => SA.cueText(c)).join('\n') : null;
    }
    /** A decoder's cue (text, or a picture with its span and gen) into the clip's index. @param {string} id @param {any} c */
    function onSubCue(id, c) {
      const SA = SubsApi();
      if (isDisposed() || !SA || !c || c.track === undefined || c.track === null) return;
      const key = String(c.track);
      let byTrack = cueStore.get(id);
      if (!byTrack) cueStore.set(id, (byTrack = new Map()));
      let idx = byTrack.get(key);
      if (c.span !== undefined) {
        if (!(idx instanceof SA.BitmapCueIndex)) byTrack.set(key, (idx = new SA.BitmapCueIndex()));
        idx.add(c);
      } else {
        const cue = SA.embeddedCue(c);
        if (!cue) return;
        if (!idx || idx instanceof SA.BitmapCueIndex) byTrack.set(key, (idx = new SA.CueIndex()));
        if (!idx.add(cue)) return;
      }
      scheduleSubsRender();
    }
    let subsRenderQueued = false;
    /** A cue arrived after its frame (the demuxer reads ahead or catches up after a seek): draw the overlay again, once. */
    function scheduleSubsRender() {
      if (subsRenderQueued) return;
      subsRenderQueued = true;
      Promise.resolve().then(() => {
        subsRenderQueued = false;
        if (isDisposed() || !getUi()) return;
        getUi().render();
        bitmapSubs.update();
      });
    }
    /** media/engine.js's onTracks: the streams are known or a selection changed. @param {string} id @param {any} pl */
    function onPlayerTracks(id, pl) {
      if (isDisposed()) return;
      if (!announceTracks(id, pl)) syncSubSelection();
      const want = audioPrefs.get(id);
      const tr = tracksOf(pl);
      if (want !== undefined && tr && tr.audioId !== want && (tr.audio || []).some((/** @type {any} */ a) => a.id === want)
        && typeof pl.selectAudio === 'function') {
        try { Promise.resolve(pl.selectAudio(want)).catch(trackErr('selectAudio')); } catch (err) { trackErr('selectAudio')(err); }
      }
      if (controlsInst && typeof controlsInst.refresh === 'function') controlsInst.refresh();
    }

    /**
     * Picture subtitles (PGS, DVB, DVD) of the selected track: .subs-pic clips to the visible picture, .subs-frame
     * covers the whole picture (also zoomed past the view), media/subtitles.js BitmapRenderer draws the rects in it.
     */
    const bitmapSubs = (() => {
      /** @type {any} */ let box = null;
      /** @type {any} */ let frameEl = null;
      /** @type {any} */ let renderer = null;
      let placed = '';
      const ensure = () => {
        if (box) return true;
        const SA = SubsApi();
        const stage = doc.getElementById('stage');
        if (!SA || typeof SA.BitmapRenderer !== 'function' || !stage) return false;
        box = doc.createElement('div');
        box.className = 'subs-pic';
        box.hidden = true;
        frameEl = doc.createElement('div');
        frameEl.className = 'subs-frame';
        box.appendChild(frameEl);
        const subsEl = doc.getElementById('subs');
        if (subsEl && subsEl.parentNode === stage) stage.insertBefore(box, subsEl);
        else stage.appendChild(box);
        renderer = new SA.BitmapRenderer(frameEl);
        return true;
      };
      const hide = () => {
        if (box && !box.hidden) { box.hidden = true; placed = ''; }
        if (renderer) renderer.clear();
      };
      /** At the decoder's time: nothing between a seek and the first picture read after it (its worker's gen). */
      function update() {
        if (isDisposed() || !getUi()) return;
        const ctl = subsCtl();
        const st = ctl ? ctl.getState() : null;
        const e = st ? subEntries[st.track] : null;
        const t = S.getTab(getUi().getState());
        if (!e || e.kind !== 'embedded' || !e.bitmap || t.tiles.length !== 1 || t.tiles[0] !== e.clipId) { hide(); return; }
        const p = players.get(e.clipId);
        const idx = (cueStore.get(e.clipId) || new Map()).get(String(e.id));
        if (!p || !idx || typeof idx.at !== 'function' || typeof idx.prune !== 'function') { hide(); return; }
        let now = NaN;
        try { now = Number(p.currentTime()) - (Number(st.delayMs) || 0) / 1000; } catch { now = NaN; }
        if (!Number.isFinite(now)) { hide(); return; }
        idx.prune(now);
        const cues = typeof p.gen === 'number' && idx.gen < p.gen ? [] : idx.at(now);
        const r = cues.length ? pictureClientRect() : null;
        const stage = doc.getElementById('stage');
        if (!r || !stage) { hide(); return; }
        const sr = stage.getBoundingClientRect();
        const left = Math.max(r.left, sr.left);
        const right = Math.min(r.left + r.width, sr.left + sr.width);
        const top = Math.max(r.top, sr.top);
        const bottom = Math.min(r.top + r.height, sr.top + sr.height);
        if (right - left < 4 || bottom - top < 4 || !ensure()) { hide(); return; }
        const key = [left, top, right, bottom, r.left, r.top, r.width, r.height].map((n) => n.toFixed(1)).join(',');
        if (key !== placed) {
          placed = key;
          Object.assign(box.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
          Object.assign(frameEl.style, {
            left: `${r.left - left}px`, top: `${r.top - top}px`, width: `${r.width}px`, height: `${r.height}px`,
          });
        }
        box.hidden = false;
        renderer.render(cues);
      }
      return {
        update: () => { try { update(); } catch (err) { log(`picture subtitles: ${err && /** @type {any} */ (err).message || err}`); } },
        dispose: () => { hide(); if (box && box.parentNode) box.parentNode.removeChild(box); box = null; },
      };
    })();

    // ---- the Audio track page of the settings panel: the clock decoder's sound streams ----
    /** The settings panel (VpeControls.create) the controller made, for a refresh when the streams change. @type {any} */
    let controlsInst = null;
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
      switching.then(() => {
        toast(`Audio: ${name}`);
        if (controlsInst && typeof controlsInst.refresh === 'function') controlsInst.refresh();
      }, failed);
      return true;
    }
    /**
     * VpeControls with the real Audio track page: the controller's panel data gets the decoder's streams and its
     * selectAudio switches them (media/player-ui.js has a demo list for the mockup only).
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

    // ---- the pixel inspector (X): read-out, loupe, YUV, and the pixel grid at high zoom ----

    let activeSubClip = null;
    /** @param {any} t */
    function onChange(t) {
      const shownId = t.tiles[0] || null;
      if (shownId !== activeSubClip) {
        const prevSubClip = activeSubClip;
        activeSubClip = shownId;
        if (prevSubClip !== null) {
          subEntries.length = 0;
          announced.clear();
          const ctl = subsCtl();
          if (ctl && typeof ctl.reset === 'function') ctl.reset();
        }
      }
      if (getUi() && shownId && players.has(shownId) && !announced.has(shownId)) {
        Promise.resolve().then(() => { if (!isDisposed()) announceTracks(shownId); });
      }
    }
    const forget = (/** @type {string} */ id) => cueStore.delete(id);

    return { onChange, forget, soundIdNow, refreshControls: () => controlsInst?.refresh?.(), bitmapSubs, cueAt, noteSubFiles, onPlayerTracks, onSubCue, selectSubtitle, wrapControls };
  }

  // checkJs: end
  if (typeof module === 'object' && module.exports) module.exports = { create };
  else root.VpePlayerSubs = { create };
})(/** @type {any} */ (globalThis));
