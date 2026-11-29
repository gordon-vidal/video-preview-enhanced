// @ts-check
// Shared webview UI controller: connects the real DOM (#bar from src/bar.js, VpeControls, VpeFolderRail,
// VpeCtxMenu, the stage cells, keyboard shortcuts) to the pure unified state (media/player-state.js) through two
// swappable adapters, so the real webview and the mockup harness (tools/mockup/render.js) run the same code:
//
//   EngineAdapter  draws a tile's frame and describes a clip (tools/mockup/fake-engine.js; production: the decoders).
//   HostAdapter    `post(msg)` is everything the page asks of the extension host (production: vscode.postMessage;
//                  mockup: tools/mockup/fake-host.js). The host answers through the returned `onHostMessage(msg)`.
//
// Zero VS Code, zero decoder coupling. The widget modules come in through `env.widgets` (default: the page globals)
// so nothing here reaches for a global the caller did not choose. Optional ones switch features on: VpePlayerUiTiles
// + CompareGrid (tile glide, drag / dock, tile menu, details card, ▲ / ▼, hover) and VpePlayerUiInput (seek tip and
// thumbnail, wheel step / zoom / pan, idle bar, Zen Esc Esc, auto-pause, live region, go-to box), VpePlayerUiTools
// (#notice banners, scopes / inspector / stats / X-ray, subtitles, frame save / copy and the A–B export protocol) and
// VpePlayerUiLifecycle (shared playback prefs and saved state, frame links and resume, Autoplay next and rail
// handoffs, the #overlay status / error, tile size, pauseForTest, pagehide). Pure helpers at the top are exported for
// the millisecond Node tests (test/host/player_ui_test.js); `create(env)` is the DOM part.
//
// Host -> page messages: { type: 'rail', op, ... }      the folder rail protocol (src/folder-rail.js)
//                        { type: 'openVideo', clipId, label?, compare?, replace?, forceNewTab? }
//                        { type: 'removeVideo', clipId }  a rail click on a video already in this Compare
//                        { type: 'toast', text }
//                        { type: 'replaceTile', oldId, newId, label? }  the answer to 'replaceVideo'
//                        { type: 'focusMode', active }    Zen Mode on / off (Esc Esc then posts 'focusModeExited')
//                        { type: 'setVisible', visible, active? }  the webview panel shown / hidden (auto-pause)
//                        { type: 'subs', tracks, select? }      subtitle tracks (VpePlayerUiTools)
//                        { type: 'abQuery' | 'exportGrab' | 'exportEnd', ... }  the A–B export protocol
//                        { type: 'hideReducedResNotice' | 'hideSlowPlaybackNotice' | 'hideZenLayoutNotice' }  a notice
//                          turned off (Settings, "Don't show again", or Zen full width chosen in any tab)
//                        { type: 'zenLayoutOffer' }  F fell back to Zen Mode, which centers: offer full width (#notice)
//                        { type: 'slowPlayback', variant, offerSetup?, mb? }  the decoder plays slowly (#notice)
//                        { type: 'playbackPrefs', prefs } | { type: 'prefs', prefs }  shared prefs / live settings
//                        { type: 'goto', mode?, frame?, t? }    a frame link opened on this tab
//                        { type: 'railHandoff' | 'railHandoffCancel', ... }  folder navigation between tabs
//                        { type: 'status', text } | { type: 'error', message, hint?, action? }  the #overlay
//                        { type: 'pauseForTest' }               the GPU test waits for playback to stop
// Page -> host messages: { type: 'rail' | 'neighbour', ... }  posted by VpeFolderRail itself
//                        With the session (media/dist/session-core.js), it sends these five and capture itself:
//                        { type: 'tiles', tiles, current }  after any change of the active tab's videos
//                        { type: 'pickVideo', exclude }            "+ Add video" / "Pick…" / Compare › Add video
//                        { type: 'tileOrder', order, current }    after a drag, ▲ / ▼ or Swap reordered the tiles
//                        { type: 'replaceVideo', oldId, exclude }  tile menu / Compare › video › Replace video…
//                        { type: 'leaveCompare', keepId, t }      Leave compare (keeps the clock tile)
//                        { type: 'copyFrame', clipId? }           a tile's frame (tile menu) or the view
//                        { type: 'copyText', text } and the command requests listed in HOST_COMMANDS
//                        { type: 'saveFrame', frame, data } | { type: 'copyLink', frame, t }  (VpePlayerUiTools)
//                        { type: 'exportRange' | 'clipRange' | 'ffmpegRange', range } | { type: 'exportFrame', ... }
//                        { type: 'playbackPrefs', volume, rate, timeMode, stepSize } | { type: 'tileSize', tile }
//                        { type: 'action', id, ... }              a notice or #overlay button
'use strict';

(() => {
  // checkJs: start
  /**
   * The shared contracts (media/unified-contracts.d.ts). The controller needs `clips`, `getClip` and `draw` of an
   * engine and `post` of a host; every other engine method is used only when the engine has it.
   * @typedef {import('./unified-contracts').EngineAdapter} FullEngineAdapter
   * @typedef {Pick<FullEngineAdapter, 'clips' | 'getClip' | 'draw'> & Partial<FullEngineAdapter>} EngineAdapter
   * @typedef {Pick<import('./unified-contracts').HostAdapter, 'post' | 'storage'>} HostAdapter
   * @typedef {import('./unified-contracts').ClipMeta} ClipMeta
   * @typedef {import('./unified-contracts').UnifiedControllerApi} UnifiedControllerApi
   */
  /**
   * @typedef {object} Prefs
   * @property {string} onEnd       'off' | 'loop' | 'next' ... (media/autoplay.js)
   * @property {number} rate
   * @property {boolean} muted
   * @property {number} volume
   * @property {string | null} stepSize  null: the setting stepButtons decides
   * @property {string} picMode     'fit' | 'fill' | 'stretch' | 'actual'
   * @property {number} picZoom
   * @property {string} transcodeMode
   * @property {number} transcodeMaxBitrate
   * @property {number} transcodeRes
   * @property {number} timeMode    0 = clock, 1 = timecode, 2 = frame number
   */

  /** Bar commands the page cannot carry out itself: posted to the host as { type }. */
  const HOST_COMMANDS = /** @type {const} */ ([
    'saveFrame', 'copyFrame', 'copyLink', 'external', 'openSettings', 'loadSubs', 'openUrl', 'fullscreen',
  ]);
  const PICTURE_MODES = /** @type {const} */ (['fit', 'fill', 'stretch', 'actual']);

  /** @returns {Prefs} */
  function defaultPrefs() {
    return {
      onEnd: 'off', rate: 1, muted: true, volume: 0.85, stepSize: 'frame', picMode: 'fit', picZoom: 1,
      transcodeMode: 'auto', transcodeMaxBitrate: 0, transcodeRes: 0, timeMode: 0,
    };
  }

  /** Pixels of touchpad scroll that make one preset step over the speed button (a mouse notch is 100-120). */
  const WHEEL_NOTCH = 50;

  /**
   * The keyboard shortcuts of the single player (media/player.js), Compare (media/compare.js) and create(), as one
   * table. Each page maps the action names it supports to its own functions (runKey); a name a page lacks, or a
   * handler that returns false, is "not handled" and the key goes on to VS Code. Ctrl / Cmd / Alt keys are not player
   * keys, except with AltGr (Ctrl+Alt on Windows), which types [ ] { } # on many layouts.
   * @param {{ key: string, shiftKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean }} e
   * @param {{ altGr?: boolean }} [o]
   * @returns {{ action: string, arg?: any } | null}
   */
  function keyCommand(e, o = {}) {
    if (e.metaKey || (!o.altGr && (e.ctrlKey || e.altKey))) return null;
    const a = (/** @type {string} */ action, /** @type {any} */ arg) => (arg === undefined ? { action } : { action, arg });
    const shift = !!e.shiftKey;
    switch (e.key) {
      case ' ': case 'k': case 'K': return a('playPause');
      case 'j': case 'J': return a('skip', -10);
      case 'l': case 'L': return a('skip', 10);
      case 'ArrowLeft': return a('jump', { dir: -1, shift });
      case 'ArrowRight': return a('jump', { dir: 1, shift });
      case ',': return a('prevFrame');
      case '.': return a('nextFrame');
      case '<': case '[': return a('rateStep', -1);
      case '>': case ']': return a('rateStep', 1);
      case 'ArrowUp': return a('volumeStep', 0.05);
      case 'ArrowDown': return a('volumeStep', -0.05);
      case 'Home': return a('home');
      case 'End': return a('end');
      case 'm': case 'M': return a('mute');
      case 'r': case 'R': return a('loop');
      case 'f': case 'F': return a('fullscreen');
      case 'N': return shift ? a('nextVideo') : null;
      case 'P': return shift ? a('prevVideo') : null;
      case 'a': case 'A': return a('setA');
      case 'b': case 'B': return a('setB');
      case 'Backspace': return a('clearAB');
      case 't': case 'T': return a('copyTime');
      case 'z': case 'Z': return shift ? null : a('cyclePicture');
      case '+': case '=': return a('plus');
      case '-': case '_': return a('minus');
      case 'i': case 'I': return shift ? null : a('info');
      case 's': case 'S': return a('saveFrame');
      case 'c': case 'C': return shift ? null : a('cc');
      case 'w': case 'W': return shift ? null : a('scopes');
      case 'x': case 'X': return shift ? null : a('swap');
      // Shift+D only: plain D (a quick pick) is gone (maintainer, 2026-11-27); + Add video / Compare › Add video… pick.
      case 'D': return shift ? a('capture') : null;
      case '?': return a('keys');
      case 'Escape': return a('escape');
      default: return /^[0-9]$/.test(e.key) ? a('seekTenth', Number(e.key)) : null;
    }
  }

  /**
   * The action name a key runs (keyCommand without its argument).
   * @param {{ key: string, shiftKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean }} e
   * @returns {string | null}
   */
  function keyAction(e) {
    const c = keyCommand(e);
    return c ? c.action : null;
  }

  /**
   * Run one keydown through keyCommand and a page's action table; a handler gets (arg, event).
   * @param {any} e KeyboardEvent
   * @param {Record<string, (arg: any, e: any) => any>} table
   * @param {{ altGr?: boolean }} [o]
   * @returns {boolean} whether the page used the key (the caller then calls preventDefault)
   */
  function runKey(e, table, o) {
    const c = keyCommand(e, o);
    if (!c || typeof table[c.action] !== 'function') return false;
    return table[c.action](c.arg, e) !== false;
  }

  /**
   * What "pick another video" (+ Add video, Compare › Add video…) asks of the host, per surface:
   *   'player'  production single player: { type: 'comparePick', t } (a quick pick; Compare then takes the tab)
   *   'compare' production Compare: null (plain D has no handler; Compare › Add video posts startAddMode)
   *   'unified' create() proposal, any N: { type: 'pickVideo', exclude } (the host answers with openVideo)
   * @param {'player' | 'compare' | 'unified'} surface
   * @param {{ t?: number, exclude?: string[] }} [ctx]
   * @returns {{ type: string, t?: number, exclude?: string[] } | null}
   */
  function pickVideoMessage(surface, ctx = {}) {
    if (surface === 'player') return { type: 'comparePick', t: ctx.t === undefined ? 0 : ctx.t };
    if (surface === 'unified') return { type: 'pickVideo', exclude: (ctx.exclude || []).slice() };
    return null;
  }

  /** What a click on the bar's time shows next: clock, SMPTE timecode, frame number (the toast says which). */
  const TIME_MODE_NAMES = /** @type {const} */ (['Time', 'Timecode', 'Frame number']);
  const nextTimeMode = (/** @type {number} */ m) => ((Number(m) || 0) + 1) % 3;

  /**
   * The bar's time readout (#now, #dur) in the user's time format; the same in the player, Compare and the mockup.
   * @param {{ f: number, t: number, dur: number, fps: number, nFrames: number, mode: number, live?: boolean,
   *   fmtClock: (s: number) => string, fmtTimecode: (f: number, fps: number) => string }} o
   * @returns {{ now: string, dur: string }}
   */
  function timeReadout(o) {
    if (o.live) return { now: o.fmtClock(o.t), dur: '· LIVE' };
    if (o.mode === 1 && o.fps) return { now: o.fmtTimecode(o.f, o.fps), dur: `/ ${o.fmtTimecode(o.nFrames, o.fps)}` };
    if (o.mode === 2) return { now: `frame ${o.f + 1}`, dur: `/ ${o.nFrames || '?'}` };
    return { now: o.fmtClock(o.t), dur: `/ ${o.fmtClock(o.dur)}` };
  }

  /**
   * One time as text (A–B labels, Copy time): clock (m:ss.ss), SMPTE timecode, or frame number.
   * @param {number} frame
   * @param {number} fps
   * @param {number} mode 0 | 1 | 2
   * @param {((f: number, fps: number) => string) | null} [fmtTimecode] media/timefmt.js fmtTimecode
   */
  function formatTime(frame, fps, mode, fmtTimecode) {
    const r = fps || 24;
    if (mode === 2) return `frame ${frame + 1}`;
    if (mode === 1 && fmtTimecode) return fmtTimecode(frame, r);
    const t = frame / r;
    const m = Math.floor(t / 60);
    return `${m}:${(t % 60).toFixed(2).padStart(5, '0')}`;
  }

  /** m:ss.mmm without media/timefmt.js (milliseconds cut, as its fmtClock). @param {number} sec */
  function clockFallback(sec) {
    const t = Number.isFinite(sec) && sec > 0 ? sec : 0;
    const m = Math.floor(t / 60);
    const s = t - m * 60;
    const whole = Math.floor(s + 1e-6);
    const ms = Math.min(999, Math.floor((s - whole) * 1000 + 1e-6));
    return `${m}:${String(whole).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
  }

  /**
   * Wire bar buttons. Each entry is [element, run, stop]; `stop` keeps the click from reaching the stage or the bar
   * (whose own click handlers play / pause or dismiss panels). The pages use the `onclick` property (a page can swap
   * one handler later, and Node tests call onclick()); create() passes `on` so dispose() can remove its listeners.
   * @param {[any, () => void, boolean?][]} entries
   * @param {(el: any, fn: (e?: any) => void) => void} [on]
   */
  function bindButtons(entries, on) {
    for (const [el, run, stop] of entries) {
      if (!el) continue;
      const fn = stop ? (/** @type {any} */ e) => { if (e && e.stopPropagation) e.stopPropagation(); run(); } : () => run();
      if (on) on(el, fn); else el.onclick = fn;
    }
  }

  /**
   * The buttons beside Play: the size picked with their badge, else one frame or the Ctrl+arrow jump (setting
   * stepButtons). Frames go to `step`, seconds to `skip`.
   * @param {any} VpeControls media/controls.js
   * @param {any} prefs { stepSize, stepButtons, jump }
   * @param {number} dir -1 | 1
   * @param {{ step: (frames: number) => void, skip: (seconds: number) => void }} go
   */
  function stepBy(VpeControls, prefs, dir, go) {
    const a = VpeControls.stepAmount(VpeControls.stepSizeOf(prefs));
    if (a.n) go.step(dir * a.n); else go.skip(dir * a.s);
  }

  /**
   * The badge on a step button opens the size popover above it; the click never reaches the step button or the bar.
   * @param {any[]} badges [#prevSize, #nextSize]
   * @param {(badge: any) => void} open
   * @param {(el: any, type: string, fn: (e: any) => void) => void} [listen]
   */
  function bindStepBadges(badges, open, listen) {
    for (const b of badges) {
      if (!b) continue;
      const fn = (/** @type {any} */ e) => { e.stopPropagation(); open(b); };
      if (listen) listen(b, 'click', fn); else b.addEventListener('click', fn);
    }
  }

  /**
   * Where an A–B pin sits on the seek bar for a snapped frame (percent of the bar).
   * @param {{ f: number, t: number }} snap @param {number} n frames @param {number} dur seconds
   */
  const pinPercent = (snap, n, dur) => (n > 1 ? snap.f / (n - 1) * 100 : dur ? snap.t / dur * 100 : 0);

  /**
   * Dragging an A–B pin on the seek bar moves that end to the nearest frame; the playhead stays. The tip above the
   * bar says which end and where. `src.commit` stores the end (each page's own A–B bookkeeping).
   * @param {any} VpeAbLoop media/abloop.js
   * @param {{ a: any, b: any, seek: any, tip?: any }} els
   * @param {{ ready: () => boolean, n: () => number, fps: () => number, dur: () => number,
   *   tipLabel: (snap: { f: number, t: number }) => string,
   *   commit: (which: 'a' | 'b', snap: { f: number, t: number }) => void, end: () => void }} src
   */
  function bindAbPins(VpeAbLoop, els, src) {
    for (const which of /** @type {('a' | 'b')[]} */ (['a', 'b'])) {
      const pin = els[which];
      if (!pin) continue;
      VpeAbLoop.bindPin(pin, which, {
        rect: () => els.seek.getBoundingClientRect(),
        n: () => (src.ready() ? src.n() : 0),
        fps: () => (src.ready() ? src.fps() : 0),
        dur: () => (src.ready() ? src.dur() : 0),
        move(/** @type {string} */ w, /** @type {{ f: number, t: number }} */ snap, /** @type {number} */ clientX) {
          if (!src.ready()) return;
          const n = src.n();
          pin.style.left = `${pinPercent(snap, n, src.dur())}%`;
          if (!els.tip) return;
          const r = els.seek.getBoundingClientRect();
          els.tip.textContent = `${w.toUpperCase()} ${src.tipLabel(snap)}${n ? ` · #${snap.f + 1}` : ''}`;
          els.tip.style.left = `${Math.max(30, Math.min(r.width - 30, clientX - r.left))}px`;
          els.tip.hidden = false;
        },
        commit(/** @type {'a' | 'b'} */ w, /** @type {{ f: number, t: number }} */ snap) {
          if (src.ready()) src.commit(w, snap);
        },
        end: () => src.end(),
      });
    }
  }

  /**
   * The Picture size button shows the current size and names the next one (VpePicture: media/picture.js).
   * @param {any} btn #picBtn
   * @param {any} VpePicture
   * @param {string} mode
   * @param {string} [scope] e.g. 'all videos' in Compare
   */
  function pictureButton(btn, VpePicture, mode, scope) {
    if (!btn) return;
    const nx = VpePicture.next(mode);
    btn.dataset.mode = mode;
    btn.title = `Picture size: ${VpePicture.name(mode)} (${VpePicture.WORDS[mode]})${scope ? `, ${scope}` : ''}. Click for ${VpePicture.name(nx)}  Z`;
    btn.setAttribute('aria-label', `Picture size: ${VpePicture.name(mode)}. Next: ${VpePicture.name(nx)}`);
  }

  /** ⓘ › Copy details: the facts as plain lines. @param {{ title: string, sub: string, rows: string[][] }} d */
  const copyInfoText = (d) => [d.title, d.sub, ...d.rows.map(([k, v]) => `${k}: ${v}`)].join('\n');

  /**
   * The right-click menu (media/ctxmenu.js): its items run through the page's own named actions.
   * @param {any} VpeCtxMenu
   * @param {{ menu: any, container?: any, getState: () => any, beforeOpen?: () => void, actions: Record<string, () => void> }} o
   */
  function createContextMenu(VpeCtxMenu, o) {
    /** @type {any} */
    const env = { menu: o.menu, getState: o.getState, beforeOpen: o.beforeOpen, run: (/** @type {string} */ a) => { if (o.actions[a]) o.actions[a](); } };
    if (o.container) env.container = o.container;
    return VpeCtxMenu.create(env);
  }

  /**
   * The Folder Rail (media/folder-rail.js) when the page has its markup (#rail) and the script; else null (URLs,
   * image sequences). Its own `rail` / `neighbour` messages go straight to `post`.
   * @param {any} VpeFolderRail
   * @param {any} doc
   * @param {any} opts VpeFolderRail.create options (doc is filled in)
   */
  function createFolderRail(VpeFolderRail, doc, opts) {
    if (!VpeFolderRail || !doc.getElementById('rail')) return null;
    return VpeFolderRail.create({ doc, ...opts });
  }

  /**
   * Shift+N / Shift+P and the folder capsule: the folder's next / previous video (through the rail when there is
   * one, else straight to the host).
   * @param {any} rail @param {(m: any) => void} post @param {number} d
   */
  function goNeighbour(rail, post, d) {
    if (rail) rail.go(d); else post({ type: 'neighbour', d });
  }

  /**
   * Spotlight splitter: the main tile's share for a pointer at (px, py) in a stage of w x h, by the dock edge.
   * @param {string} dock 'top' | 'bottom' | 'left' | 'right'
   * @param {number} px @param {number} py @param {number} w @param {number} h
   */
  function spotlightRatioAt(dock, px, py, w, h) {
    if (dock === 'top') return py / h;
    if (dock === 'bottom') return 1 - py / h;
    if (dock === 'left') return px / w;
    return 1 - px / w;
  }

  /**
   * Spotlight splitter keys: arrows along the dock (Shift: 10 %), Home / End; null for any other key.
   * @param {{ key: string, shiftKey?: boolean }} e @param {string} dock @param {number} ratio
   * @param {number} min @param {number} max
   * @returns {number | null}
   */
  function spotlightKeyRatio(e, dock, ratio, min, max) {
    const delta = e.shiftKey ? 0.10 : 0.05;
    const horiz = dock === 'top' || dock === 'bottom';
    if (horiz && e.key === 'ArrowDown') return ratio + (dock === 'top' ? delta : -delta);
    if (horiz && e.key === 'ArrowUp') return ratio + (dock === 'top' ? -delta : delta);
    if (!horiz && e.key === 'ArrowRight') return ratio + (dock === 'left' ? delta : -delta);
    if (!horiz && e.key === 'ArrowLeft') return ratio + (dock === 'left' ? -delta : delta);
    if (e.key === 'Home') return min;
    if (e.key === 'End') return max;
    return null;
  }

  /**
   * Split Wipe divider keys: arrows 1 % (Shift / PageUp / PageDown 10 %), Home / End; null for any other key.
   * @param {{ key: string, shiftKey?: boolean }} e @param {number} split
   * @returns {number | null}
   */
  function splitKeyRatio(e, split) {
    const big = e.shiftKey || e.key === 'PageUp' || e.key === 'PageDown' ? 0.1 : 0.01;
    switch (e.key) {
      case 'ArrowLeft': case 'ArrowDown': case 'PageDown': return split - big;
      case 'ArrowRight': case 'ArrowUp': case 'PageUp': return split + big;
      case 'Home': return 0;
      case 'End': return 1;
      default: return null;
    }
  }

  /**
   * Split Wipe: the divider's share for a pointer at clientX, over the picture as it is shown. `pic` is the displayed
   * picture rect in stage coordinates (letterboxing, Picture size): the divider tracks the picture, not the stage.
   * @param {number} clientX @param {{ left: number }} stageRect @param {{ x: number, w: number } | null} pic
   * @returns {number | null} 0..1, or null without a picture
   */
  function splitRatioAt(clientX, stageRect, pic) {
    if (!pic || !(pic.w > 0)) return null;
    return Math.max(0, Math.min(1, (clientX - stageRect.left - pic.x) / pic.w));
  }

  /**
   * The Split Wipe divider, end to end: a primary-button drag with pointer capture over the displayed picture
   * (splitRatioAt), the keys (splitKeyRatio: arrows 1 %, Shift / PageUp / PageDown 10 %, Home 0 %, End 100 %), and
   * no click through to the stage (which would play / pause). media/compare.js and create() both bind it here.
   * @param {any} el the divider (role="slider")
   * @param {{ stageRect: () => { left: number }, pictureRect: () => ({ x: number, w: number } | null),
   *   get: () => number, set: (ratio: number) => void, onDragEnd?: (moved: boolean) => void,
   *   listen?: (el: any, type: string, fn: (e: any) => void) => void }} o
   */
  function bindSplitDivider(el, o) {
    if (!el) return;
    const on = o.listen || ((/** @type {any} */ t, /** @type {string} */ type, /** @type {(e: any) => void} */ fn) => t.addEventListener(type, fn));
    /** @type {{ id: number, moved: boolean } | null} */
    let drag = null;
    const at = (/** @type {any} */ e) => { const r = splitRatioAt(e.clientX, o.stageRect(), o.pictureRect()); if (r !== null) o.set(r); };
    on(el, 'pointerdown', (/** @type {any} */ e) => {
      if (e.button !== 0 || drag) return;
      e.preventDefault();
      e.stopPropagation();
      drag = { id: e.pointerId, moved: false };
      try { el.setPointerCapture(e.pointerId); } catch { /* synthetic pointer (test hook) */ }
    });
    on(el, 'pointermove', (/** @type {any} */ e) => {
      if (!drag || e.pointerId !== drag.id) return;
      drag.moved = true;
      at(e);
    });
    const end = (/** @type {any} */ e) => {
      if (!drag || (e && e.pointerId !== undefined && e.pointerId !== drag.id)) return;
      const moved = drag.moved;
      drag = null;
      if (o.onDragEnd) o.onDragEnd(moved);
    };
    on(el, 'pointerup', end);
    on(el, 'pointercancel', end);
    on(el, 'click', (/** @type {any} */ e) => e.stopPropagation());
    on(el, 'keydown', (/** @type {any} */ e) => {
      const next = splitKeyRatio(e, o.get());
      if (next === null) return;
      o.set(Math.max(0, Math.min(1, next)));
      e.preventDefault();
      e.stopPropagation();
    });
  }

  /** @param {any} stateApi @param {any} tab */
  /**
   * The tile moves (from, to) that turn `from` into `to` (the same ids): one move when one tile changed its slot,
   * as a drag does, so the host hears one new order.
   * @param {string[]} from @param {string[]} to @returns {[number, number][]}
   */
  function movesTo(from, to) {
    const same = (/** @type {string[]} */ a) => a.length === to.length && a.every((id, i) => id === to[i]);
    if (same(from)) return [];
    for (let i = 0; i < from.length; i++) {
      for (let j = 0; j < from.length; j++) {
        if (i === j) continue;
        const next = from.slice();
        next.splice(j, 0, ...next.splice(i, 1));
        if (same(next)) return [[i, j]];
      }
    }
    /** @type {[number, number][]} */
    const moves = [];
    const cur = from.slice();
    to.forEach((id, i) => {
      const k = cur.indexOf(id);
      if (k >= 0 && k !== i) { cur.splice(i, 0, ...cur.splice(k, 1)); moves.push([k, i]); }
    });
    return moves;
  }

  function tilesKey(stateApi, tab) { return `${tab.id}|${tab.tiles.join(',')}`; }

  /**
   * Apply one host -> page message to the workspace state (pure: the DOM side lives in `create`).
   * @param {any} S media/player-state.js
   * @param {any} ws WorkspaceState
   * @param {any} msg
   * @param {(id: string) => ClipMeta} getClip
   * @returns {{ state: any, toast: string, handled: boolean }}
   */
  function applyHostMessage(S, ws, msg, getClip) {
    // A rail click on a video that is already in this Compare takes it out again (src/compare.js railAdd).
    if (msg && msg.type === 'removeVideo' && typeof msg.clipId === 'string') {
      const r = S.removeTile(ws, msg.clipId);
      return { state: r.state, toast: r.state === ws ? '' : (r.toast || 'Removed from Compare'), handled: true };
    }
    // The host's answer to 'replaceVideo' (tile menu / panel "Replace…"): the new video takes the old one's slot.
    if (msg && msg.type === 'replaceTile' && typeof msg.oldId === 'string' && typeof msg.newId === 'string') {
      let next = S.replaceTile(ws, msg.oldId, msg.newId);
      // Autoplay "Play next in folder": the one before paused on its last frame; the next one plays from its start
      // (its decoder starts there once ready). A manual Next (no autoPlay) keeps play/pause as it was.
      if (msg.autoPlay === true && next !== ws) {
        next = S.seekFrame(next, 0);
        if (!S.getTab(next).playing) next = S.togglePlay(next);
      }
      const label = msg.label || (getClip(msg.newId) || { name: msg.newId }).name;
      return { state: next, toast: next === ws ? '' : `Replaced with ${label}`, handled: true };
    }
    if (!msg || msg.type !== 'openVideo' || typeof msg.clipId !== 'string') return { state: ws, toast: '', handled: false };
    const label = msg.label || (getClip(msg.clipId) || { name: msg.clipId }).name;
    if (msg.replace) {
      const tab = S.getTab(ws);
      if (tab.tiles.length === 1 && !tab.capture) return { state: S.replaceVideo(ws, msg.clipId), toast: '', handled: true };
    }
    let state = ws;
    const wasCapture = S.getTab(state).capture;
    if (msg.compare && !wasCapture) state = S.toggleCapture(state).state;
    const res = S.openVideo(state, msg.clipId, { label, forceNewTab: !!msg.forceNewTab });
    let next = res.state;
    // Explicit Compare opens (Compare With…, multi-select, Add to Compare) join without turning Explorer Capture on.
    if (msg.compare && !wasCapture && S.getTab(next).capture) next = S.toggleCapture(next).state;
    return { state: next, toast: res.toast, handled: true };
  }

  /**
   * What the Compare page lists (media/compare.js renderCompare, over the unified state): each tile's letter,
   * name, offset ({ unit, v }) and its short text ("0", "+3 f", "−40 ms"), and whether it sets the clock or is heard.
   * @param {any} S @param {any} tab TabState @param {(id: string) => ClipMeta} getClip
   */
  function compareRows(S, tab, getClip) {
    return tab.tiles.map((/** @type {string} */ id, /** @type {number} */ i) => {
      const off = S.getOffset(tab, id);
      const txt = S.formatOffset(off);
      return {
        id, letter: S.TILE_KEYS[i], name: (getClip(id) || { name: id }).name, offset: off,
        offText: txt.short, offLong: txt.long, clock: tab.clockId === id, sound: tab.soundId === id,
      };
    });
  }

  const esc = (/** @type {string} */ s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] || c);
  /** Compare's dense grid: from this many videos the tile chrome shrinks (media/compare-grid.js LARGE). */
  const DENSE_FROM = 5;
  /** Click guard after a splitter drag, as the tile drag's RECENT_DRAG_MS. */
  const DRAG_CLICK_MS = 300;
  /** −/+ in the single player: one zoom step. */
  const ZOOM_STEP = 1.25;

  /**
   * @param {{
   *   doc: Document,
   *   win?: Window & typeof globalThis,
   *   stateApi: any,
   *   engine: EngineAdapter,
   *   host: HostAdapter,
   *   transport?: typeof import('./playback/transport'),
   *   widgets?: { VpeControls?: any, VpeFolderRail?: any, VpeCtxMenu?: any, VpeAbLoop?: any, VpeAutoplay?: any,
   *     VpeTime?: any, VpePicture?: any, VpeModes?: any, VpePlayerUiTiles?: any, VpePlayerUiInput?: any, CompareGrid?: any,
   *     VpePlayerUiTools?: any, VpePlayerUiLifecycle?: any, VpeReducedResNotice?: any, VpeSlowNotice?: any,
   *     VpeRangeDrag?: any },
   *   inspectWidgets?: { scopes?: any, inspector?: any, stats?: any, xray?: any },
   *   storage?: { getState: () => any, setState: (s: any) => void },
   *   goto?: { frame?: number, t?: number, mode?: string } | null,
   *   fragment?: string | null,
   *   railCarry?: any,
   *   page?: any,
   *   initial?: any,
   *   prefs?: Partial<Prefs>,
   *   railCfg?: { layout?: string, width?: number, column?: string, playable?: boolean },
   *   container?: HTMLElement,
   *   keyTarget?: EventTarget,
   *   tickMs?: number,
   *   onChange?: (ws: any, ui: any) => void,
   *   playbackState?: () => import('./playback/player').PlayerState,
   *   onIntent?: import('./playback/player').Player['setIntent'],
   * }} env
   * `tickMs: 0` (the default) hands the clock to a decoder: a page without one (the mock-up) passes a tick, e.g. 42 ms.
   * The page then reports what the user does through `onIntent` and
   * follows the decoder through the controller's `onDecoderFrame` / `onDecoderEnded`.
   */
  function create(env) {
    if (!env || !env.doc) throw new Error('player-ui: env.doc is required');
    const S = env.stateApi;
    if (!S || typeof S.deriveUi !== 'function' || typeof S.getTab !== 'function') throw new Error('player-ui: env.stateApi must be media/player-state.js');
    const engine = env.engine;
    if (!engine || typeof engine.getClip !== 'function' || typeof engine.draw !== 'function') throw new Error('player-ui: env.engine must implement getClip() and draw()');
    const host = env.host;
    if (!host || typeof host.post !== 'function') throw new Error('player-ui: env.host must implement post()');

    const doc = env.doc;
    const win = /** @type {any} */ (env.win || doc.defaultView || globalThis);
    const transport = /** @type {typeof import('./playback/transport')} */ (env.transport ?? win.VpePlayback?.transport);
    const GLOBAL_WIDGETS = ['VpeUi', 'VpeControls', 'VpeFolderRail', 'VpeCtxMenu', 'VpeAbLoop', 'VpeAutoplay', 'VpeTime', 'VpePicture',
      'VpeModes', 'VpePlayerUiTiles', 'VpePlayerUiInput', 'CompareGrid', 'VpePlayerUiTools', 'VpePlayerUiLifecycle',
      'VpeReducedResNotice', 'VpeSlowNotice', 'VpeRangeDrag', 'VpeSession'];
    const W = /** @type {any} */ ({ ...Object.fromEntries(GLOBAL_WIDGETS.map((k) => [k, win[k]])), ...(env.widgets || {}) });
    for (const k of ['VpeUi', 'VpeControls', 'VpeFolderRail', 'VpeCtxMenu', 'VpeAbLoop', 'VpeAutoplay']) {
      if (!W[k]) throw new Error(`player-ui: widget ${k} is missing`);
    }
    const UI_PRIM = W.VpeUi;
    const ICONS = UI_PRIM.ICONS;
    /** Optional widgets: without them the tile gestures (Tiles + CompareGrid) or the input extras (Input) stay off. */
    const Tiles = W.VpePlayerUiTiles && W.CompareGrid ? W.VpePlayerUiTiles : null;
    const Grid = W.CompareGrid || null;
    const Input = W.VpePlayerUiInput || null;
    /** Optional too: without them the notices, inspection, subtitles, frame export (Tools) or host sync (Life) stay off. */
    const Tools = W.VpePlayerUiTools || null;
    const Life = W.VpePlayerUiLifecycle || null;
    const $ = (/** @type {string} */ id) => /** @type {any} */ (doc.getElementById(id));
    const need = (/** @type {string} */ id) => { const x = $(id); if (!x) throw new Error(`player-ui: #${id} is missing`); return x; };

    // ---- DOM: the real #bar (src/bar.js) and the stage ----
    const stageEl = need('stage'), barEl = need('bar');
    const cellsEl = $('cells') || stageEl.appendChild(Object.assign(doc.createElement('div'), { id: 'cells' }));
    const splitterEl = $('splitter'), dividerEl = $('divider');
    const seekEl = need('seek'), nowEl = $('now'), durEl = $('dur'), timeEl = $('time'), tipEl = $('tip');
    // Compare: the readout is the clock video's time, so the clock's letter leads it ("A 0:01.000 / 0:03.000", as the
    // seek bar's aria-valuetext); src/bar.js has no place for it, the controller adds it in front of #now.
    const timeLetterEl = $('timeLetter')
      || (timeEl && nowEl && nowEl.parentNode === timeEl ? timeEl.insertBefore(doc.createElement('span'), nowEl) : null);
    if (timeLetterEl) {
      timeLetterEl.setAttribute('id', 'timeLetter');
      timeLetterEl.className = 'who';
      timeLetterEl.setAttribute('aria-hidden', 'true');
    }
    // The Compare button is the Capture toggle (aria-pressed, set when it renders).
    const tracksBtn = $('tracks'), cmpBtn = need('startCompareBtn');
    const playBtn = need('play'), prevBtn = need('prev'), nextBtn = need('next');
    const prevSize = $('prevSize'), nextSize = $('nextSize');
    const muteBtn = $('mute'), volEl = $('volume'), rateBtn = $('rate'), rateReset = $('rateReset');
    const cogBtn = need('cog'), infoBtn = need('infoBtn'), picBtn = $('picBtn'), fullBtn = $('full');
    const setABtn = $('setABtn'), setBBtn = $('setBBtn'), abMarks = $('abMarks'), abA = $('abA'), abB = $('abB');
    /** The tiles' right-click menu (#menu, compare.css); pages without it get one. */
    const tileMenuEl = $('menu') || doc.body.appendChild(Object.assign(doc.createElement('div'), { id: 'menu', hidden: true }));

    // Compare's capsule (#cmpGroup, src/bar.js): the layout, Swap, Sync and panel buttons are declarative markup. A
    // minimal fixture without them gets detached stand-ins so the controller never null-checks.
    const cmpGroupEl = $('cmpGroup');
    const barButton = (/** @type {string} */ id) => {
      let b = $(id);
      if (!b) { b = doc.createElement('button'); b.id = id; b.hidden = true; }
      return b;
    };
    const spotBtn = barButton('spotlightBtn');
    const gridBtn = barButton('gridBtn');
    const splitBtn = barButton('splitBtn');
    const swapBtn = barButton('swapBtn');
    const syncBtn = barButton('syncBtn');
    const cmpPanelBtn = barButton('cmpBtn');

    /** @type {(() => void)[]} */
    const cleanups = [];
    /**
     * The page's empty button placeholders (#overlay's action, the #notice buttons) get their words only when a
     * message needs them; until then a stand-in name keeps every button named in words. Once they hold text, the
     * text is their name again.
     */
    const PLACEHOLDERS = [['action', 'Overlay action'], ['noticeAction', 'Notice action'],
      ['noticeSettings', 'Notice settings'], ['noticeHide', 'Hide this notice']];
    const namePlaceholders = () => {
      for (const [id, name] of PLACEHOLDERS) {
        const b = $(id);
        if (!b) continue;
        const text = String(b.textContent || '').trim();
        if (!text) { if (b.getAttribute('aria-label') !== name) b.setAttribute('aria-label', name); }
        else if (b.getAttribute('aria-label') === name) b.removeAttribute('aria-label');
      }
    };
    const listen = (/** @type {any} */ target, /** @type {string} */ type, /** @type {any} */ fn, /** @type {any} */ opts) => {
      target.addEventListener(type, fn, opts);
      cleanups.push(() => target.removeEventListener(type, fn, opts));
    };
    // One polite live region: emptied first, written 50 ms later, so a repeated text is read again.
    const liveEl = $('live');
    const live = Input && liveEl ? Input.createLiveAnnouncer({ liveEl, win }) : null;
    if (live) cleanups.push(live.dispose);
    const announce = (/** @type {string} */ t) => { if (live) live.announce(t); else if (liveEl) liveEl.textContent = t; };
    namePlaceholders();
    if (typeof win.MutationObserver === 'function') {
      const mo = new win.MutationObserver(() => namePlaceholders());
      for (const [id] of PLACEHOLDERS) {
        const b = $(id);
        if (b) mo.observe(b, { childList: true, characterData: true, subtree: true });
      }
      cleanups.push(() => mo.disconnect());
    }
    const rawToast = $('toast') ? W.VpeControls.createToast($('toast'), announce) : announce;
    const flashPlay = $('playFlash') ? W.VpeControls.createPlayFlash($('playFlash'), stageEl) : () => {};

    // ---- state ----
    let ws = env.initial && Array.isArray(env.initial.tabs) ? env.initial : S.createWorkspaceState(env.initial || {});
    /** The webview's saved state (prefs, position, dismissed notices, subtitle settings), when the page has one. */
    const storage = env.storage || host.storage || null;
    /** @type {any} */
    const saved = (() => {
      try { const s = storage && storage.getState(); return s && typeof s === 'object' ? s : {}; } catch { return {}; }
    })();
    /** @type {Prefs} */
    const prefs = { ...defaultPrefs(), ...(env.prefs || {}), ...(Life ? Life.cleanPlaybackPrefs(saved) : {}) };
    // The tool and lifecycle controllers (media/player-ui-tools.js, media/player-ui-lifecycle.js); null without them.
    /** @type {any} */ let notices = null;
    /** @type {any} */ let callout = null;
    /** @type {any} */ let insp = null;
    /** @type {any} */ let subs = null;
    /** @type {any} */ let frameExport = null;
    /** @type {any} */ let prefsSync = null;
    /** @type {any} */ let gotoResume = null;
    /** @type {any} */ let railCtl = null;
    /** @type {any} */ let overlay = null;
    /** @type {any} */ let bridge = null;
    const liveChipEl = $('remoteLiveBtn');
    /**
     * Every toast goes through here: one that only repeats the open #notice banner or the visible Live chip
     * (#remoteLiveBtn) is dropped (player-ui-tools.js shouldSuppressToast), so the same news never shows twice.
     * @param {string} text
     * @param {number} [ms]
     */
    const showToast = (text, ms) => {
      if (notices && notices.shouldSuppressToast(text, { liveChipVisible: !!(liveChipEl && !liveChipEl.hidden) })) return;
      rawToast(text, ms);
    };
    /** The headless session and its VS Code host (set up below, with the state; null without media/dist/session-core.js). */
    /** @type {any} */
    let session = null;
    /** @type {any} */
    let platform = null;
    /**
     * A toast of the page's own: the session shows it (one toast at a time, whoever asked).
     * @param {string} text
     * @param {number} [ms]
     */
    const toast = (text, ms) => {
      if (session) session.execute({ type: 'showToast', text: String(text || ''), ...(ms ? { ms } : {}) });
      else showToast(text, ms);
    };
    /** The last context the notices were told ('' before the first), so render() calls setContext only on a change. */
    let noticeContextKey = '';
    /**
     * "Use full resolution" (or "Use original video") switched the decoder in place: once no tile reports a reduced
     * picture any more, the offer is moot, so it goes (shown or waiting) and a notice queued behind it shows.
     * An unknown picture (no info yet) keeps it.
     * @param {any} t TabState
     */
    const dropReducedRes = (t) => {
      if (!notices || (notices.kind() !== 'reducedRes' && !notices.pendingKinds().includes('reducedRes'))) return;
      const infos = t.tiles.map((/** @type {string} */ id) => engine.pictureInfo(id));
      if (infos.length && infos.every((/** @type {any} */ i) => i && !i.nativeLossy && !i.transcoded)) notices.hide('reducedRes');
    };
    /**
     * Live transcode / streaming of the active clip (engine.pictureInfo) goes to the notices, which then keep the
     * local decoder's slow-playback advice away: the Live chip owns that state.
     */
    const syncNoticeContext = () => {
      if (!notices || typeof engine.pictureInfo !== 'function') return;
      const t = tab();
      dropReducedRes(t);
      const id = t.clockId || t.tiles[0];
      const info = id ? engine.pictureInfo(id) : null;
      const c = { transcoded: !!(info && info.transcoded), streaming: !!(info && info.streaming) };
      const key = `${c.transcoded}|${c.streaming}`;
      if (key === noticeContextKey) return;
      noticeContextKey = key;
      notices.setContext(c);
    };
    const ab = W.VpeAbLoop.create();
    /**
     * What each tile showed when A or B was set, keyed by that end's pts (media/compare.js `marks`): each Compare
     * tile's clip then starts and ends on its own pictures. Only A's and B's entries are kept.
     * @type {Map<number, Record<string, { rel: number, synthetic: boolean } | null>>}
     */
    const abTileMarks = new Map();
    /** A tile's sync offset in seconds (ms, or frames of that tile). @param {any} t @param {string} id */
    const offsetSecOf = (t, id) => {
      const o = S.getOffset(t, id);
      if (!o) return 0;
      return o.unit === 'ms' ? (Number(o.v) || 0) / 1000 : (Number(o.v) || 0) / clipFps(id);
    };
    /** The tiles' pictures as an A-B mark (VpePlayerUiTools.captureAbMark), or null without engine.markOf. @param {any} t */
    const captureMark = (t) => {
      if (!Tools || typeof Tools.captureAbMark !== 'function' || typeof engine.markOf !== 'function') return null;
      const clockId = t.clockId && t.tiles.includes(t.clockId) ? t.clockId : t.tiles[0];
      if (!clockId) return null;
      return Tools.captureAbMark({
        clockId,
        tiles: t.tiles.map((/** @type {string} */ id) => ({
          clipId: id, offset: offsetSecOf(t, id), fps: clipFps(id), mark: /** @type {any} */ (engine).markOf(id),
        })),
      });
    };
    /** Compare's per-tile clip ranges for the A-B export (VpePlayerUiTools.compareClipRanges); null with one video. */
    const clipRangesNow = () => {
      const t = tab();
      const span = ab.presentationRange();
      if (t.tiles.length < 2 || !span || !Tools || typeof Tools.compareClipRanges !== 'function') return null;
      const atA = abTileMarks.get(/** @type {number} */ (ab.aPts)) || {};
      const atB = abTileMarks.get(/** @type {number} */ (ab.bPts)) || {};
      const lo = /** @type {number} */ (ab.aPts) <= /** @type {number} */ (ab.bPts);
      const clockId = t.clockId && t.tiles.includes(t.clockId) ? t.clockId : t.tiles[0];
      return Tools.compareClipRanges({
        a: span.a, b: span.b, synthetic: !!span.native, clockId,
        tiles: t.tiles.map((/** @type {string} */ id) => {
          const m = typeof (/** @type {any} */ (engine)).markOf === 'function' ? /** @type {any} */ (engine).markOf(id) : null;
          return {
            clipId: id, offset: offsetSecOf(t, id), fps: clipFps(id), synthetic: !!(m && m.synthetic),
            atA: (lo ? atA : atB)[id] || null, atB: (lo ? atB : atA)[id] || null,
          };
        }),
      });
    };
    let lastTilesKey = '';
    /** The seek bar's and the volume slider's drags (media/range-drag.js), when the page has it. */
    /** @type {any} */ let seekDrag = null;
    /** @type {any} */ let volDrag = null;
    let disposed = false;
    const tab = () => S.getTab(ws);
    const fps = () => tab().fps || 24;
    const fmt = (/** @type {number} */ f) => formatTime(f, fps(), prefs.timeMode, W.VpeTime ? W.VpeTime.fmtTimecode : null);
    /** The bar's clock (m:ss.mmm, as media/timefmt.js fmtClock): the readout, the seek slider's words, the tips. */
    const clockText = (/** @type {number} */ sec) => (W.VpeTime && W.VpeTime.fmtClock
      ? W.VpeTime.fmtClock(sec) : clockFallback(sec));
    const single = () => tab().tiles.length === 1;
    /**
     * The arrow keys' and the stage wheel's jump sizes (settings videoPreviewEnhanced.jump.*): seconds, or 'frame'.
     * Live settings update it.
     * @type {{ arrow: number | string, shift: number | string, ctrl: number | string, wheel: number | string, wheelShift: number | string }}
     */
    const JUMP = { arrow: 5, shift: 1, ctrl: 'frame', wheel: 'frame', wheelShift: 1 };
    /** The setting stepButtons: what the buttons beside Play step until a step size is picked. */
    let stepButtons = /** @type {'frame' | 'jump'} */ ('frame');
    const initPrefs = /** @type {any} */ (env.prefs);
    if (initPrefs && initPrefs.jump) {
      for (const k of /** @type {const} */ (['arrow', 'shift', 'ctrl', 'wheel', 'wheelShift'])) {
        const v = initPrefs.jump[k];
        if (v === 'frame') JUMP[k] = 'frame';
        else if (Number(v) > 0) JUMP[k] = Number(v);
      }
    }
    if (initPrefs && (initPrefs.stepButtons === 'frame' || initPrefs.stepButtons === 'jump')) {
      stepButtons = initPrefs.stepButtons;
    }
    const stepPrefs = () => ({ stepSize: prefs.stepSize, stepButtons, jump: JUMP });
    const clipName = (/** @type {string} */ id) => (engine.getClip(id) || { name: id }).name;
    const letterOf = (/** @type {any} */ t, /** @type {string} */ id) => S.TILE_KEYS[Math.max(0, t.tiles.indexOf(id))];
    const hasAudio = (/** @type {string | null} */ id) => !id || typeof engine.hasAudio !== 'function' || !!engine.hasAudio(id);
    const clipFps = (/** @type {string} */ id) => (engine.getClip(id) || {}).fps || fps();

    /** Stable video numbers for the tile modules (they key cells by `data-tile`, as Compare's video indexes). */
    /** @type {Map<string, number>} */
    const vidOf = new Map();
    /** @type {Map<number, string>} */
    const idOfVid = new Map();
    const vid = (/** @type {string} */ id) => {
      let v = vidOf.get(id);
      if (v === undefined) { v = vidOf.size; vidOf.set(id, v); idOfVid.set(v, id); }
      return v;
    };

    // ---- FLIP glide (media/player-ui-tiles.js): cells glide on reorder, swap, dock and layout switches ----
    const glide = Tiles ? Tiles.createGlide({ doc, win }) : null;
    if (glide) cleanups.push(() => glide.cancel());
    /**
     * Run a state change with the cells gliding from where they were; never to or from Split Wipe. `skip`: a clip
     * whose cell must not glide (the lifted tile follows the pointer by its own transform).
     */
    const withGlide = (/** @type {() => void} */ fn, /** @type {string | null} */ skip = null) => {
      const before = tab().layout;
      const els = () => [...cellNodes.entries()].filter(([id]) => id !== skip).map(([, e]) => e.cell);
      if (glide) glide.capture(els());
      fn();
      if (glide && before !== 'split' && tab().layout !== 'split') glide.play(els());
      else if (glide) glide.cancel();
    };

    let commitNumber = 0;
    let committedState = null;
    /** @param {import('./playback/player').CommitKind} kind */
    function notifyIntent(kind = 'change') {
      if (!env.onIntent || disposed || (kind === 'change' && ws === committedState)) return;
      committedState = ws;
      env.onIntent(tab(), ++commitNumber, kind);
    }

    /**
     * The clock moved to another video (or another tab), or (prev null: ui.syncClockMeta()) its decoder learnt the
     * real frame rate / length after boot: the seek bar, readout and stepping follow that video's frame rate and
     * length, at the same moment (S.syncClockMeta). Not a seek: the transport keeps its time. A commit on the same
     * clock leaves the tab's numbers alone (the page's own maxFrame may be what the host knows better).
     */
    const syncClock = (/** @type {any} */ prev) => {
      const t = tab();
      if (!t.clockId) return;
      const c = /** @type {any} */ (engine.getClip(t.clockId) || {});
      /** @type {{ fps?: number, maxFrame?: number }} */
      const meta = {};
      if (Number(c.fps) > 0) meta.fps = Number(c.fps);
      if (Number(c.frames) > 1) meta.maxFrame = Math.floor(Number(c.frames)) - 1;
      if (prev && prev.id === t.id && prev.clockId === t.clockId) return;
      const stale = (meta.fps !== undefined && meta.fps !== t.fps) || (meta.maxFrame !== undefined && meta.maxFrame !== t.maxFrame);
      if (!prev && !stale) return;
      ws = S.syncClockMeta(ws, meta);
    };

    /** One state transition: replace the state, follow a new clock, say the toast, redraw. */
    const commit = (/** @type {any} */ next, toastText = '',
      /** @type {'change' | 'presentation' | 'restart'} */ kind = 'change') => {
      const prev = tab();
      ws = next;
      syncClock(prev);
      if (toastText) toast(toastText);
      render({ kind });
    };
    const postHost = (/** @type {any} */ msg) => { if (!disposed) host.post(msg); };
    /**
     * Compare capture lives in the host's session too (src/unified-session.js 'capture'): whatever turned it on or
     * off here (the button, Shift+D, leaving Compare, a video opened into Compare), the host is told once per change.
     */
    let lastPostedCapture = !!tab().capture;
    const postCapture = () => {
      if (session) return;
      const t = tab();
      const on = !!t.capture;
      if (on === lastPostedCapture) return;
      lastPostedCapture = on;
      postHost({ type: 'capture', tabId: t.id, on });
    };

    // ---- the headless session (ADR 0005): Compare, capture, toasts, transport, A–B, picture and shared prefs ----
    // It owns the active tab's Compare view, play / pause and the position, speed, sound, Autoplay, the A–B marks and
    // the picture size / zoom / pan, and alone tells the host about tiles, order and capture. The page's playback path
    // (media/playback/) still runs the decoders from the page's tab: after every session change its views are copied
    // into the tab, prefs and A–B marks (landSession), and its engine (PageMediaEngineAdapter) hands over at most one
    // playback commit. Decoder frames, ends and waits go back to it as playback events.
    const Session = W.VpeSession && typeof W.VpeSession.SessionController === 'function' ? W.VpeSession : null;
    /** While the session takes the page's tab, its intermediate views are not copied back. */
    let seeding = false;
    /** The Compare fields of the tab the session last showed (or took). */
    let sessionKey = '';
    let lastToastId = 0;
    /** @type {any} the session's engine: media/session/PageMediaEngineAdapter.ts */
    let engineBridge = null;
    /** Nesting of the page's session work: it lands once, when the outermost ends. */
    let sessionDepth = 0;
    /** Until the page is built, session changes are copied in without drawing (see the end of create). */
    let pageReady = false;
    /** The session's transport, A–B and picture views as last copied into the page. */
    let mirroredKey = '';
    /** setLoading's tick time while the session hears a decoder wait (its clock then runs on the page's ticks). */
    /** @type {number | null} */
    let waitNow = null;
    /** The loading spinners follow the session (set up with them, further down). */
    let onLoadingChange = () => {};
    /** pts and kind of the pictures each A–B mark was set on, by its clock frame (the clip export cuts there). */
    /** @type {Map<number, { pts: number, synthetic: boolean }>} */
    const abPts = new Map();
    /** The clock clip's rate, length and size the session last heard. */
    let fedClock = '';
    /** What the session last heard of each tile's clip from the engine, by clip id. @type {Map<string, string>} */
    const fedClips = new Map();
    /** The picture area the session last heard (setViewport). */
    let fedViewport = '';
    const compareKey = (/** @type {any} */ t) => JSON.stringify([t.id, t.tiles, !!t.capture, t.layout, t.spotlightId, t.dock,
      t.heroRatio, t.split, t.tiles.map((/** @type {string} */ id) => S.getOffset(t, id)), t.clockId, t.soundId, t.statsOpen,
      t.removeConfirmId, t.syncMode, t.maxVideos]);
    /** A clip as the session takes it: what the engine knows so far (0 = not known yet). @param {string} id */
    const clipInput = (id) => {
      const c = /** @type {any} */ (engine.getClip(id) || {});
      const n = (/** @type {any} */ v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
      const nat = typeof engine.naturalSize === 'function' ? engine.naturalSize(id) : null;
      return {
        id, name: String(c.name || id), fps: n(c.fps), frames: n(c.frames), duration: n(c.duration),
        width: n(nat && nat.width) || n(c.width), height: n(nat && nat.height) || n(c.height),
        hasAudio: c.hasAudio !== false, codec: typeof c.codec === 'string' ? c.codec : '',
      };
    };
    /**
     * The session's clock clip as the page knows it: the tab's frame rate and length (the page's may be what the host
     * knows better) and the picture's size (the zoom limits and the pan).
     */
    const feedClock = () => {
      const t = tab();
      if (!t.clockId || seeding) return;
      const nat = clipInput(t.clockId);
      const key = `${t.clockId}|${fps()}|${t.maxFrame}|${nat.width}|${nat.height}`;
      if (key === fedClock) return;
      fedClock = key;
      session.handlePlaybackEvent({
        type: 'clipInfo', clip: { id: t.clockId, fps: fps(), frames: t.maxFrame + 1, width: nat.width, height: nat.height },
      });
    };
    /**
     * A video that came in by id alone (a host's openVideo) gets what the engine knows of it, before it can become the
     * clock (its frame rate keeps the moment).
     */
    const feedTiles = () => {
      const tiles = session.layout.peek().tiles;
      // A video that left and comes back is a new clip to the session.
      for (const id of [...fedClips.keys()]) if (!tiles.some((/** @type {any} */ x) => x.clipId === id)) fedClips.delete(id);
      for (const x of tiles) {
        const c = clipInput(x.clipId);
        const key = JSON.stringify(c);
        if (fedClips.get(x.clipId) === key) continue;
        fedClips.set(x.clipId, key);
        if (c.fps || c.frames || c.width) session.handlePlaybackEvent({ type: 'clipInfo', clip: c });
      }
    };
    const cellsNow = () => S.deriveUi(tab(), { width: stageEl.clientWidth || 680, height: stageEl.clientHeight || 370 }).cells;
    /** @param {any} c a cell of S.deriveUi */
    const areaOf = (c) => (c ? { id: /** @type {string} */ (c.clipId), x: c.x, y: c.y, w: c.w, h: c.h } : null);
    /** The clock tile's area: the session measures the shared view there, on the clock's own picture. */
    const pictureArea = () => {
      const cells = cellsNow();
      return areaOf(cells.find((/** @type {any} */ c) => c.clipId === tab().clockId) || cells[0]);
    };
    /** The tile under a client point (stage cells), or null. @param {number} x @param {number} y */
    const areaAt = (x, y) => {
      const r = stageEl.getBoundingClientRect();
      const sx = x - r.left;
      const sy = y - r.top;
      return areaOf(cellsNow().find((/** @type {any} */ c) => sx >= c.x && sx < c.x + c.w && sy >= c.y && sy < c.y + c.h));
    };
    const dprNow = () => (Number(win.devicePixelRatio) > 0 ? Number(win.devicePixelRatio) : 1);
    /**
     * A gesture is measured where it happens: that tile's area and its own picture (setViewport `source`), so the
     * point under the pointer stays put on that tile. The next render measures the clock tile again.
     * @param {{ id: string, w: number, h: number }} a
     */
    const measureAt = (a) => {
      fedViewport = '';
      const n = clipInput(a.id);
      const source = a.id !== tab().clockId && n.width > 0 && n.height > 0 ? { source: { w: n.width, h: n.height } } : {};
      return { type: 'setViewport', size: { w: a.w, h: a.h }, dpr: dprNow(), ...source };
    };
    /** Centred when the picture fits the area on that axis, else the point kept within the picture. */
    const centreOn = (/** @type {number} */ c, /** @type {number} */ size, /** @type {number} */ area) =>
      (size > area ? Math.max(area / (2 * size), Math.min(1 - area / (2 * size), c)) : 0.5);
    // To a millionth of a px: the round trip through 0..1 must not leave 1e-14 crumbs on a whole-px drag.
    const px6 = (/** @type {number} */ v) => Math.round(v * 1e6) / 1e6 + 0;
    /**
     * Tile `id`'s pan in a w×h area: the shared view's point (cx, cy: 0..1 of the picture) at the middle of that tile's
     * own picture, so every tile shows the same part of its own video (Compare lockstep) whatever its shape.
     * Without the session, the tab's pan.
     * @param {string} id @param {number} w @param {number} h @param {string} [mode] @param {number} [zoom]
     */
    const panFor = (id, w, h, mode = tab().picMode, zoom = tab().zoom) => {
      if (!session) return { panX: tab().panX, panY: tab().panY };
      const r = typeof engine.pictureRect === 'function' ? engine.pictureRect(id, w, h, mode, zoom, 0, 0) : null;
      if (!r || !(r.w > 0 && r.h > 0)) return { panX: 0, panY: 0 };
      const P = session.layout.peek().picture;
      return { panX: px6((0.5 - centreOn(P.cx, r.w, w)) * r.w), panY: px6((0.5 - centreOn(P.cy, r.h, h)) * r.h) };
    };
    /** Tile `id`'s picture as drawn in a w×h area (engine.pictureRect with that tile's pan). */
    const picRect = (/** @type {string} */ id, /** @type {number} */ w, /** @type {number} */ h) => {
      const t = tab();
      const p = panFor(id, w, h);
      return engine.pictureRect(id, w, h, t.picMode, t.zoom, p.panX, p.panY);
    };
    /** A tab's view as the session keeps it: its pan on the clock tile's picture as that picture's point. @param {any} t */
    const viewOf = (t) => {
      const a = pictureArea();
      const r = a && typeof engine.pictureRect === 'function' ? engine.pictureRect(a.id, a.w, a.h, t.picMode, t.zoom, 0, 0) : null;
      const ok = r && r.w > 0 && r.h > 0;
      return { mode: t.picMode, zoom: t.zoom, cx: ok ? 0.5 - t.panX / r.w : 0.5, cy: ok ? 0.5 - t.panY / r.h : 0.5 };
    };
    /** The page's A–B marks follow the session's, on the pictures each was set on. @param {any} v AbRangeView */
    function mirrorAb(v) {
      const set = (/** @type {'a' | 'b'} */ end, /** @type {any} */ m) => {
        const p = abPts.get(m.frame);
        ab.reset(end, m.time, m.frame, p ? p.pts : m.time, p ? p.synthetic : false);
      };
      ab.clear();
      if (v.a) set('a', v.a);
      if (v.b) set('b', v.b);
      for (const f of [...abPts.keys()]) if (f !== (v.a && v.a.frame) && f !== (v.b && v.b.frame)) abPts.delete(f);
      for (const k of [...abTileMarks.keys()]) if (k !== ab.aPts && k !== ab.bPts) abTileMarks.delete(k);
    }
    /** The session's transport, A–B, picture and shared prefs, copied into the page. Returns whether anything changed. */
    function mirrorSession() {
      const T = session.transport.peek();
      const P = session.layout.peek().picture;
      const a = pictureArea();
      // The pan in px also follows the tile's size and the display scale (Actual mode's CSS size is video px / DPR).
      const key = JSON.stringify([T.clockId, T.playing, T.frame, T.rate, T.volume, T.muted, T.onEnd, T.ab, P, a && [a.id, a.w, a.h],
        dprNow(), a && clipInput(a.id)]);
      if (key === mirroredKey) return false;
      mirroredKey = key;
      prefs.rate = T.rate;
      prefs.volume = T.volume;
      prefs.muted = T.muted;
      prefs.onEnd = T.onEnd;
      prefs.picMode = P.mode;
      if (T.clockId !== null) {
        if (tab().playing !== T.playing) ws = S.togglePlay(ws);
        if (tab().frame !== T.frame) ws = S.seekFrame(ws, T.frame);
      }
      if (tab().picMode !== P.mode) ws = S.setPicMode(ws, P.mode);
      const { panX, panY } = a ? panFor(a.id, a.w, a.h, P.mode, P.zoom) : { panX: 0, panY: 0 };
      const t = tab();
      if (t.zoom !== P.zoom || t.panX !== panX || t.panY !== panY) ws = S.setZoom(ws, P.zoom, panX, panY);
      mirrorAb(T.ab);
      return true;
    }
    /** The session's view of Compare, copied into the active tab. Returns whether it changed. */
    function adoptCompare() {
      const L = session.layout.peek();
      if (L.mode === 'empty') return false;
      const prev = tab();
      /** @type {Record<string, { unit: string, v: number }>} */
      const offsets = {};
      for (const x of L.tiles) offsets[x.clipId] = { unit: x.offset.unit, v: x.offset.value };
      const confirm = L.tiles.find((/** @type {any} */ x) => x.removeConfirm);
      const next = {
        ...prev, tiles: L.tiles.map((/** @type {any} */ x) => x.clipId), capture: session.chrome.peek().capture,
        layout: L.layout, spotlightId: L.spotlightId, dock: L.dock, heroRatio: L.heroRatio, split: L.split, offsets,
        clockId: L.clockId, soundId: L.soundId, statsOpen: L.tiles.filter((/** @type {any} */ x) => x.statsOpen).map((/** @type {any} */ x) => x.clipId),
        removeConfirmId: confirm ? confirm.clipId : null, syncMode: L.syncMode, maxVideos: L.maxVideos,
      };
      const key = compareKey(next);
      sessionKey = key;
      if (key === compareKey(prev)) return false;
      ws = { ...ws, tabs: ws.tabs.map((/** @type {any} */ x) => (x.id === prev.id ? next : x)) };
      syncClock(prev);
      return true;
    }
    /**
     * Copies the session's views into the page and draws once, with the one playback commit the change needs: the
     * engine's (what the plan changed), else `o.kind` (the decoders must hear a change outside the plan, as an A–B
     * mark), else a presentation (a decoder frame moved the position) or nothing new for the decoders.
     * @param {{ kind?: string, render?: { skipCells?: boolean } }} [o]
     */
    function landSession(o = {}) {
      if (!session || seeding || disposed || !pageReady) return;
      const before = ws;
      let compared = false;
      let mirrored = false;
      sessionDepth++;
      try {
        compared = adoptCompare();
        // A new clock's rate and length (syncClock) may move the position: the session hears them first.
        feedClock();
        mirrored = mirrorSession();
      } finally {
        sessionDepth--;
      }
      const intent = engineBridge.take();
      const kind = intent ? intent.kind : o.kind || (compared ? 'change' : ws !== before ? 'presentation' : undefined);
      if (!kind && !mirrored && !compared) return;
      render({ ...(o.render || {}), kind: /** @type {any} */ (kind) });
    }
    /**
     * Session work of the page (commands, decoder and host events), landed once after the outermost. `as` is the
     * commit the page knows the decoders need (a restart after their end, a presentation of where they already are).
     * @param {() => void} fn @param {{ as?: string, kind?: string, render?: { skipCells?: boolean } }} [o]
     */
    function inSession(fn, o = {}) {
      sessionDepth++;
      try {
        feedClock();
        if (o.as) engineBridge.expect(o.as);
        fn();
        if (sessionDepth === 1) feedTiles();
      } finally {
        sessionDepth--;
      }
      if (sessionDepth === 0) landSession(o);
    }
    /** Session commands, landed once. @param {any[]} cmds @param {Parameters<typeof inSession>[1]} [o] */
    const run = (cmds, o) => inSession(() => { for (const c of cmds) session.execute(c); }, o);
    /** The session measures the shared picture view in the first tile's area (before a render draws the cells). */
    function syncViewport() {
      const a = pictureArea();
      if (!a || seeding) return;
      const key = `${a.w}|${a.h}|${dprNow()}`;
      if (key === fedViewport) return;
      fedViewport = key;
      sessionDepth++;
      try {
        feedClock();
        session.execute({ type: 'setViewport', size: { w: a.w, h: a.h }, dpr: dprNow() });
        mirrorSession();
      } finally {
        sessionDepth--;
      }
    }
    /** The session takes the active tab as it is: at boot, and when the page's state is set from outside. */
    function seedSession() {
      const t = tab();
      // The incoming tab's own zoom and pan, before anything copies the session's view over them.
      const view = viewOf(t);
      const exec = (/** @type {any} */ cmd) => session.execute(cmd);
      const L = () => session.layout.peek();
      seeding = true;
      try {
        session.handleHostEvent({ type: 'sessionState', clips: t.tiles.map(clipInput), order: t.tiles.slice(), capture: !!t.capture, maxVideos: t.maxVideos });
        for (const id of t.tiles) {
          const off = S.getOffset(t, id);
          if (off.unit !== 'frames') exec({ type: 'setOffsetUnit', clipId: id, unit: off.unit });
          if (off.v) exec({ type: 'setOffset', clipId: id, offset: { unit: off.unit, value: off.v } });
          if (t.statsOpen.includes(id)) exec({ type: 'toggleTileStats', clipId: id });
        }
        if (t.clockId && t.clockId !== L().clockId) exec({ type: 'setClock', clipId: t.clockId });
        if (t.soundId && t.soundId !== L().soundId) exec({ type: 'setSound', clipId: t.soundId });
        if (t.layout !== L().layout) exec({ type: 'setLayout', layout: t.layout });
        if (t.spotlightId && t.spotlightId !== L().spotlightId) exec({ type: 'toggleEnlarge', clipId: t.spotlightId });
        if (t.dock !== L().dock) exec({ type: 'setDock', dock: t.dock });
        if (t.heroRatio !== L().heroRatio) exec({ type: 'setHeroRatio', ratio: t.heroRatio });
        if (t.split !== L().split) exec({ type: 'setSplit', ratio: t.split });
        if (!!t.syncMode !== L().syncMode) exec({ type: 'toggleSyncMode' });
        if (t.removeConfirmId) exec({ type: 'setRemoveConfirm', clipId: t.removeConfirmId });
        // The page's shared prefs and position: the session goes on from where the page is.
        session.handleHostEvent({ type: 'prefs', prefs: { rate: prefs.rate, volume: prefs.volume, muted: prefs.muted, onEnd: prefs.onEnd, picture: t.picMode } });
        if (t.clockId) {
          session.handlePlaybackEvent({ type: 'clipInfo', clip: { id: t.clockId, fps: fps(), frames: t.maxFrame + 1 } });
          exec({ type: 'seekFrame', frame: t.frame });
          if (t.playing) exec({ type: 'play' });
        }
        // Taking the tab says nothing: a toast it raised is not news.
        exec({ type: 'dismissToast' });
        const toastNow = session.chrome.peek().toast;
        lastToastId = toastNow ? toastNow.id : lastToastId;
      } finally {
        seeding = false;
      }
      fedClock = '';
      fedViewport = '';
      mirroredKey = '';
      fedClips.clear();
      sessionDepth++;
      try {
        feedTiles();
        adoptCompare();
        feedClock();
        syncViewport();
        session.execute({ type: 'setPictureView', view });
        mirrorSession();
      } finally {
        sessionDepth--;
      }
      // The page commits the state it was given itself.
      engineBridge.take();
    }
    /** A Compare or capture change: the session's when there is one (its view comes back through landSession). */
    const viaSession = (/** @type {any} */ cmd, /** @type {() => void} */ legacy) => { if (session) run([cmd]); else legacy(); };
    if (Session) {
      const perf = win.performance;
      platform = new Session.VsCodeHostAdapter({ port: host, ready: 'page', capabilities: { maxVideos: Session.MAX_VIDEOS_LIMIT } });
      engineBridge = new Session.PageMediaEngineAdapter({
        // The decoders hear one tile (none while muted).
        setAudioRouting: (/** @type {any} */ r) => {
          if (typeof engine.setSoundSource === 'function') engine.setSoundSource(r.muted ? null : r.source);
          if (typeof engine.setVolume === 'function') engine.setVolume(r.volume, r.muted);
        },
        planChanged: () => { if (!sessionDepth && !seeding) landSession(); },
      });
      session = new Session.SessionController({
        engine: engineBridge, host: platform,
        scheduler: {
          now: () => (waitNow !== null ? waitNow : perf ? perf.now() : Date.now()),
          setTimeout: (/** @type {() => void} */ fn, /** @type {number} */ ms) => win.setTimeout(fn, ms),
          clearTimeout: (/** @type {any} */ h) => win.clearTimeout(h),
        },
      });
      const landLater = () => { if (!sessionDepth) landSession(); };
      const offLayout = session.layout.subscribe(landLater);
      const offTransport = session.transport.subscribe(() => { landLater(); onLoadingChange(); });
      const offChrome = session.chrome.subscribe((/** @type {any} */ c) => {
        landLater();
        const t = c.toast;
        if (!t || t.id === lastToastId || seeding) return;
        lastToastId = t.id;
        showToast(t.text, t.ms);
      });
      seedSession();
      cleanups.push(() => { offLayout(); offTransport(); offChrome(); session.dispose(); platform.dispose(); });
    }
    /** Transport through the session; the page's own state path without media/dist/session-core.js. */
    const tp = {
      /** @param {number} f @param {{ pause?: boolean }} [o] */
      seek: (f, o = {}) => {
        if (session) { run([...(o.pause ? [{ type: 'pause' }] : []), { type: 'seekFrame', frame: f }]); return; }
        commit(S.seekFrame(o.pause && tab().playing ? S.togglePlay(ws) : ws, f));
      },
      /** Frame steps pause first. @param {number} n */
      step: (n) => { if (session) run([{ type: 'step', frames: n }]); else commit(S.stepFrame(ws, n)); },
      /** @param {boolean} on */
      setPlaying: (on) => {
        if (tab().playing === on) return;
        if (session) run([{ type: on ? 'play' : 'pause' }]);
        else { ws = S.togglePlay(ws); render(); }
      },
    };

    // ---- the real Folder Rail: its own messages go straight to the host ----
    /** @type {any} */
    let controls = null;
    /** @type {any} */
    let ctxMenu = null;
    /** @type {any} */
    let tileMenu = null;
    const setOnEnd = (/** @type {string} */ m, { silent = false } = {}) => {
      if (session) run([{ type: 'setOnEnd', mode: m }], { kind: 'prefs' });
      else prefs.onEnd = m;
      if (rail) rail.refreshOnEnd();
      if (controls) controls.refresh();
      if (!silent) toast(`Autoplay: ${W.VpeAutoplay.label(m)}`);
      if (!session) notifyIntent('prefs');
    };
    const rail = createFolderRail(W.VpeFolderRail, doc, {
      toast,
      post: (/** @type {any} */ m) => postHost(m),
      cfg: env.railCfg || { layout: 'dock', width: 200, column: 'duration', playable: true },
      getOnEnd: () => prefs.onEnd,
      setOnEnd,
      label: W.VpeAutoplay.label,
      time: () => tab().frame / fps(),
    });
    // URLs and image sequences have no folder (unifiedHtml({ folder: false }) leaves #rail out): no rail then.

    // ---- the real VpeControls: every sub-page, plus the Compare pages over the unified state ----
    const abLabel = () => {
      if (ab.a === null && ab.b === null) return 'Off';
      const a = ab.a !== null ? fmt(Math.round(ab.a * fps())) : '—';
      const b = ab.b !== null ? fmt(Math.round(ab.b * fps())) : '—';
      return `${a} → ${b}`;
    };
    let infoSel = 0;
    const facts = (/** @type {string} */ id) => {
      if (engine.facts) return engine.facts(id);
      const c = /** @type {Partial<ClipMeta> & { name: string }} */ (engine.getClip(id) || { id, name: id });
      const t = tab();
      return {
        title: c.name,
        sub: [c.codec, `${c.fps || 24} fps`].filter(Boolean).join(' · '),
        rows: [
          ['Video', [c.codec, `${c.fps || 24} fps`].filter(Boolean).join(', ')],
          ['Duration', `${fmt(t.maxFrame)} (${t.maxFrame} frames)`],
          ['View', t.tiles.length > 1 ? `Compare (${t.tiles.length} videos)` : 'Single video'],
        ],
      };
    };
    /** The clip as compare-grid tileStatsRows reads it (size, fps, frames, codec). */
    const statsClip = (/** @type {string} */ id) => {
      const f = /** @type {any} */ (facts(id));
      const c = /** @type {any} */ (engine.getClip(id) || {});
      return { w: f.width || c.width || 0, h: f.height || c.height || 0, fps: f.fps || c.fps || 0, frames: f.frames || c.frames || 0, codec: f.codec || c.codec || '' };
    };
    /** The tile the Compare › video page shows (a clip id; falls back to the clock tile). */
    let selId = /** @type {string | null} */ (null);
    const selected = () => { const t = tab(); return selId && t.tiles.includes(selId) ? selId : (t.clockId || t.tiles[0]); };
    const switchRow = UI_PRIM.switchRow;
    const segmentedRow = UI_PRIM.segmentedRow;
    /** The Preact panel components (media/ui/ComparePanels.tsx) once the UI bundle has run; Node's fake-DOM tests have none. */
    const preactPanels = () => {
      const ui = /** @type {any} */ (globalThis).VpeWebviewUi;
      return ui && typeof ui.renderComparePanel === 'function' ? ui : null;
    };
    /**
     * Render a Preact page into a fragment (what VpeControls pages return): the same nodes the imperative pages build,
     * with no wrapper element. The page is re-created on every render, so the nodes may leave their container.
     */
    const mountPanel = (/** @type {(c: Element, p: any) => void} */ renderFn, /** @type {any} */ props) => {
      const host = doc.createElement('div');
      renderFn(host, props);
      const f = doc.createDocumentFragment();
      while (host.firstChild) f.appendChild(host.firstChild);
      return f;
    };
    const cmpViews = {
      cmp: {
        label: 'Compare', button: 'cmp',
        render: (/** @type {any} */ _s, /** @type {any} */ k) => {
          const t = tab();
          const preact = preactPanels();
          if (preact) {
            const multi = t.tiles.length >= 2;
            const ui = multi ? S.deriveUi(t) : null;
            return mountPanel(preact.renderComparePanel, {
              rows: compareRows(S, t, engine.getClip).map((r) => {
                const marks = [r.clock ? 'clock' : '', r.sound ? 'sound' : ''].filter(Boolean);
                return {
                  id: r.id, letter: r.letter, name: r.name,
                  value: `${r.clock ? '⏱ ' : ''}${r.sound && !prefs.muted ? '🔊 ' : ''}${r.offText}`,
                  ariaLabel: `${r.letter}: ${r.name}, offset ${r.offLong}${marks.length ? `, ${marks.map((m) => (m === 'clock' ? 'sets the clock' : 'sound on')).join(', ')}` : ''}`,
                };
              }),
              addValue: t.tiles.length < t.maxVideos ? `${t.tiles.length} of ${t.maxVideos}` : null,
              capture: t.capture,
              multi,
              layoutModes: t.tiles.length === 2 ? [['spotlight', 'Spotlight'], ['grid', 'Grid'], ['split', 'Split']] : [['spotlight', 'Spotlight'], ['grid', 'Equal Grid']],
              layout: ui ? ui.effectiveLayout : '',
              showSwap: t.tiles.length === 2,
              syncMode: t.syncMode,
              keepLetter: letterOf(t, t.clockId || t.tiles[0]),
              onOpenVideo: (/** @type {string} */ id) => { selId = id; k.show('cmpVid'); },
              onAdd: () => { k.close(false); act.pickVideo(); },
              onCapture: () => { act.capture(); k.render(); },
              onLayout: (/** @type {string} */ m) => { act.layout(m); k.render(); },
              onSwap: () => { act.swap(); k.render(); },
              onSync: () => { act.sync(); k.render(); },
              onLeave: () => { k.close(false); act.leaveCompare(); },
            });
          }
          const f = doc.createDocumentFragment();
          f.appendChild(k.heading('Videos'));
          for (const r of compareRows(S, t, engine.getClip)) {
            const marks = [r.clock ? 'clock' : '', r.sound ? 'sound' : ''].filter(Boolean);
            const b = k.btn('row cvid', r.name, () => { selId = r.id; k.show('cmpVid'); }, {
              value: `${r.clock ? '⏱ ' : ''}${r.sound && !prefs.muted ? '🔊 ' : ''}${r.offText}`, chev: true,
              aria: { 'aria-label': `${r.letter}: ${r.name}, offset ${r.offLong}${marks.length ? `, ${marks.map((m) => (m === 'clock' ? 'sets the clock' : 'sound on')).join(', ')}` : ''}` },
            });
            const ltr = k.el('span', 'ltr', r.letter);
            ltr.setAttribute('aria-hidden', 'true');
            b.insertBefore(ltr, b.firstChild);
            f.appendChild(b);
          }
          if (t.tiles.length < t.maxVideos) {
            f.appendChild(k.btn('row', 'Add video…', () => { k.close(false); act.pickVideo(); }, { icon: ICONS.plus, value: `${t.tiles.length} of ${t.maxVideos}` }));
          }
          f.appendChild(switchRow(k, 'Open new videos here', t.capture, () => { act.capture(); k.render(); }, { icon: ICONS.plus, kbd: 'Shift+D' }));
          f.appendChild(k.el('div', 'sep'));
          if (t.tiles.length >= 2) {
            const ui = S.deriveUi(t);
            const modes = t.tiles.length === 2 ? [['spotlight', 'Spotlight'], ['grid', 'Grid'], ['split', 'Split']] : [['spotlight', 'Spotlight'], ['grid', 'Equal Grid']];
            f.appendChild(segmentedRow(k, 'Layout', modes, ui.effectiveLayout, (/** @type {string} */ m) => { act.layout(m); k.render(); }, 'Layout'));
            if (t.tiles.length === 2) f.appendChild(k.btn('row', 'Swap sides', () => { act.swap(); k.render(); }, { icon: ICONS.swap, kbd: 'X' }));
            f.appendChild(switchRow(k, 'Sync offsets on tiles', t.syncMode, () => { act.sync(); k.render(); }));
            f.appendChild(k.el('div', 'sep'));
            const keep = letterOf(t, t.clockId || t.tiles[0]);
            f.appendChild(k.btn('row', 'Leave compare', () => { k.close(false); act.leaveCompare(); }, { icon: ICONS.leave, value: `keep ${keep}`, aria: { 'aria-label': `Leave compare, keep ${keep}` } }));
          }
          return f;
        },
      },
      cmpVid: {
        label: () => { const t = tab(); const id = selected(); return id ? `${letterOf(t, id)}: ${clipName(id)}` : 'Video'; },
        button: 'cmp', parent: 'cmp',
        render: (/** @type {any} */ _s, /** @type {any} */ k) => {
          const t = tab();
          const id = selected();
          const r = compareRows(S, t, engine.getClip).find((x) => x.id === id) || compareRows(S, t, engine.getClip)[0];
          const preact = preactPanels();
          if (preact) {
            return mountPanel(preact.renderCompareVideoPanel, {
              letter: r.letter, name: r.name, offText: r.offText, offLong: r.offLong, unit: r.offset.unit,
              hasOffset: !!r.offset.v, clock: r.clock, sound: r.sound, hasAudio: hasAudio(r.id),
              showSwap: t.tiles.length === 2,
              enlargeLabel: t.layout === 'spotlight' && t.spotlightId === r.id ? 'Back to grid' : 'Enlarge tile',
              onBack: () => k.show('cmp'),
              onNudge: (/** @type {number} */ dir) => { act.nudge(r.id, dir); k.render(); },
              onUnit: (/** @type {string} */ u) => { act.offsetUnit(r.id, u); k.render(); },
              onReset: () => { act.resetOffset(r.id); k.render(); },
              onClock: () => { act.setClock(r.id); k.render(); },
              onSound: () => { act.setSound(r.id); k.render(); },
              onSwap: () => { act.swap(); k.render(); },
              onEnlarge: () => { act.enlarge(r.id); k.render(); },
              onReplace: () => { k.close(false); act.replace(r.id); },
              onRemove: () => { k.show('cmp'); act.removeTile(r.id); },
            });
          }
          const f = doc.createDocumentFragment();
          f.appendChild(k.head(`${r.letter} ${r.name}`, 'cmp'));
          f.appendChild(k.heading('Offset'));
          const top = k.el('div', 'speedTop');
          const minus = k.btn('big', null, () => { act.nudge(r.id, -1); k.render(); }, { aria: { 'aria-label': `${r.letter} earlier` } });
          const plus = k.btn('big', null, () => { act.nudge(r.id, 1); k.render(); }, { aria: { 'aria-label': `${r.letter} later` } });
          minus.textContent = '−';
          plus.textContent = '+';
          const readout = k.el('div', 'readout off', r.offText);
          readout.setAttribute('aria-label', `Offset of ${r.letter}: ${r.offLong}`);
          top.append(minus, readout, plus);
          f.appendChild(top);
          // Frames or ms: the moment the offset stands for is kept (player-state setOffsetUnit).
          const unitRow = k.el('div', 'row static');
          unitRow.appendChild(k.el('span', 'grow', 'Unit'));
          const seg = k.el('div', 'seg');
          seg.setAttribute('role', 'group');
          seg.setAttribute('aria-label', `Offset unit of ${r.letter}`);
          for (const [u, label] of [['frames', 'Frames'], ['ms', 'Time ms']]) {
            seg.appendChild(k.btn('chip', label, () => { act.offsetUnit(r.id, u); k.render(); }, { aria: { 'aria-pressed': String(r.offset.unit === u) } }));
          }
          unitRow.appendChild(seg);
          f.appendChild(unitRow);
          if (r.offset.v) f.appendChild(k.btn('link', 'Reset offset', () => { act.resetOffset(r.id); k.render(); }, { aria: { 'aria-label': `Reset the offset of ${r.letter}` } }));
          f.appendChild(k.el('div', 'sep'));
          f.appendChild(switchRow(k, `${r.letter} sets the clock`, r.clock, () => { act.setClock(r.id); k.render(); }));
          if (hasAudio(r.id)) f.appendChild(switchRow(k, `Sound from ${r.letter}`, r.sound, () => { act.setSound(r.id); k.render(); }));
          else f.appendChild(k.btn('row', `No audio track in ${r.letter}`, () => {}, { aria: { 'aria-disabled': 'true' } }));
          f.appendChild(k.el('div', 'sep'));
          if (t.tiles.length === 2) f.appendChild(k.btn('row', 'Swap sides', () => { act.swap(); k.render(); }, { icon: ICONS.swap, kbd: 'X' }));
          f.appendChild(k.btn('row', t.layout === 'spotlight' && t.spotlightId === r.id ? 'Back to grid' : 'Enlarge tile', () => { act.enlarge(r.id); k.render(); }));
          f.appendChild(k.btn('row', 'Replace video…', () => { k.close(false); act.replace(r.id); }));
          f.appendChild(k.btn('row', 'Remove from compare', () => { k.show('cmp'); act.removeTile(r.id); }, { icon: ICONS.close }));
          return f;
        },
      },
    };

    /** ⚙ › Inspection (media/player.js TOOLS): each tool with its key; the inspector is X only with one video. */
    const inspectTools = (/** @type {boolean} */ isMulti) => {
      const st = insp.getState();
      const tool = (/** @type {string} */ label, /** @type {string} */ title, /** @type {string} */ key, /** @type {boolean} */ on,
        /** @type {() => void} */ run) => ({ label, title, key, group: 'inspect', on, run });
      return [
        tool('Scopes', 'Scopes', 'W', !!st.scopes, () => insp.cycleScopes()),
        ...(isMulti ? [] : [tool('Inspector', 'Pixel inspector', 'X', !!st.inspector, () => insp.cycleInspector())]),
        tool('Stats', 'Stats', 'Shift+I', st.stats, () => insp.toggleStats()),
        tool('Codec X-ray', 'Codec X-ray', 'Shift+X', st.xray, () => insp.toggleXray()),
      ];
    };
    /**
     * ⚙ › Subtitles: the subtitle controller's tracks, delay and size; none without it. The sound streams come from the
     * page that knows the decoder (media/player-unified.js wrapControls fills `audio` and handles selectAudio).
     */
    const subsPanel = () => {
      const audio = /** @type {any[]} */ ([]);
      if (subs) {
        const st = subs.getState();
        return {
          on: st.track >= 0, label: st.label, sel: st.track < 0 ? 'off' : String(st.track),
          subs: st.tracks.map((/** @type {string} */ name, /** @type {number} */ i) => ({
            key: String(i), main: name, sub: (st.subs && st.subs[i]) || undefined, checked: st.track === i,
          })),
          audio, delay: st.delayMs / 1000, size: st.sizePct / 100,
        };
      }
      return { on: false, label: 'Off', sel: 'off', subs: [], audio, delay: 0, size: 1 };
    };

    controls = W.VpeControls.create({
      panel: need('panel'),
      sheet: need('sheet'),
      bar: barEl,
      onShow: () => { if (ctxMenu) ctxMenu.close(false); if (tileMenu) tileMenu.close(); },
      buttons: { cog: cogBtn, info: infoBtn, rate: rateBtn, tracks: tracksBtn, cmp: cmpPanelBtn, stepPrev: prevSize, stepNext: nextSize, remoteLive: liveChipEl },
      views: cmpViews,
      get: () => {
        const t = tab();
        const isMulti = t.tiles.length >= 2;
        const c0 = /** @type {any} */ (engine.getClip(t.tiles[0]) || {});
        const isUrl = !isMulti && (c0.sourceKind === 'url' || c0.kind === 'url');
        const sel = Math.min(infoSel, t.tiles.length - 1);
        return {
          compare: isMulti ? { soundLabel: `from ${letterOf(t, t.soundId || t.tiles[0])}` } : null,
          rate: prefs.rate,
          loop: prefs.onEnd === 'loop',
          autoplay: { mode: prefs.onEnd, label: W.VpeAutoplay.label(prefs.onEnd), next: !isMulti && !isUrl },
          jump: JUMP,
          stepButtons,
          stepSize: prefs.stepSize,
          abLabel: abLabel(),
          picture: { mode: t.picMode, pct: Math.round(t.zoom * 100), zoomed: t.zoom !== 1 },
          quality: !isMulti && typeof /** @type {any} */ (engine).quality === 'function' ? /** @type {any} */ (engine).quality(t.tiles[0]) : null,
          tools: [
            ...(isUrl ? [] : [
              isMulti
                ? { id: 'compare', label: 'Compare', note: `${t.tiles.length} videos`, on: true, keepOpen: true, run: () => controls.show('cmp', cmpPanelBtn) }
                : { id: 'compare', label: t.capture ? 'Pause Compare capture' : 'Start Compare', key: 'Shift+D', on: t.capture, run: () => act.capture() },
            ]),
            ...(rail ? [{ id: 'rail', label: rail.isOpen() ? 'Close Folder Rail' : 'Open Folder Rail', on: rail.isOpen(), run: () => { rail.toggle(); render(); } }] : []),
            // ⚙ › Inspection (media/player.js TOOLS): each tool with its key; the inspector is X only with one video.
            ...(insp ? inspectTools(isMulti) : []),
          ],
          ab: {
            items: [
              { label: 'Set Range Start (A)', key: 'A', run: () => act.setA() },
              { label: 'Set Range End (B)', key: 'B', run: () => act.setB() },
              { label: 'Clear A–B Range', key: 'Backspace', run: () => act.clearAB() },
              // The exports ask the host with the range (media/player.js sendRange): frames, an exact clip, an ffmpeg line.
              ...(frameExport ? [
                { label: 'Export frames A–B…', run: () => frameExport.exportAb('exportRange') },
                ...(isUrl ? [] : [
                  { label: 'Export A–B Clip…', ariaLabel: isMulti ? 'Export A–B video for all Compare tiles' : undefined, run: () => frameExport.exportAb('clipRange') },
                  { label: 'Copy ffmpeg command for A–B', run: () => frameExport.exportAb('ffmpegRange') },
                ]),
              ] : []),
            ],
          },
          subsLabel: subs ? subs.getState().label : 'Off',
          audioLabel: 'Default',
          hasSound: hasAudio(t.soundId),
          tracks: subsPanel(),
          facts: facts(t.tiles[sel]),
          infoTabs: isMulti ? { keys: t.tiles.map((/** @type {string} */ _id, /** @type {number} */ i) => S.TILE_KEYS[i]), sel, pick: (/** @type {number} */ i) => { infoSel = i; } } : null,
          canExternal: !isUrl && (!c0.kind || c0.kind === 'file'),
          // Live transcode (pictureInfo's `transcoded`: the host's spec, or a remote stream feeding the decoder).
          canUseOriginal: !!(typeof engine.pictureInfo === 'function' && (engine.pictureInfo(t.tiles[sel]) || {}).transcoded),
          transcode: (() => {
            const tc = typeof /** @type {any} */ (engine).transcodeInfo === 'function'
              ? /** @type {any} */ (engine).transcodeInfo(t.clockId || t.tiles[0]) : null;
            return {
              mode: prefs.transcodeMode, maxBitrateMbps: prefs.transcodeMaxBitrate, active: !!tc,
              resolution: (tc && tc.transcode && Number(tc.transcode.locked)) || prefs.transcodeRes || 0,
              defaultResolution: prefs.transcodeRes || 0,
              sourceHeight: (tc && tc.stream && Number(tc.stream.sourceHeight)) || (c0 && Number(c0.height)) || 2160,
            };
          })(),
        };
      },
      act: {
        stepSize: (/** @type {string} */ v) => { prefs.stepSize = v; drawBar(); controls.refresh(); toast(`Step buttons: ${W.VpeControls.stepName(v)}`); },
        loop: () => act.loop(),
        setAutoplay: (/** @type {string} */ m) => setOnEnd(m),
        cycleAB: () => markAB(null),
        copyFrame: () => act.copyFrame(),
        // The speed slider: its panel stays as it is while the slider owns the pointer (a redraw would end the drag).
        setRate: (/** @type {number} */ r) => setRate(r, false),
        pickRate: (/** @type {number} */ r) => setRate(r),
        stepRate: (/** @type {number} */ d) => setRate(prefs.rate + d * W.VpeControls.SPEED_STEP),
        setTranscode: (/** @type {string} */ m) => { prefs.transcodeMode = m; postHost({ type: 'transcodePref', mode: m }); controls.refresh(); toast(`Live transcode: ${m}`); },
        setTranscodeMaxBitrate: (/** @type {number} */ r) => { prefs.transcodeMaxBitrate = r; postHost({ type: 'transcodePref', maxBitrateMbps: r }); controls.refresh(); },
        setTranscodeResolution: (/** @type {number} */ h) => { prefs.transcodeRes = h; postHost({ type: 'transcodeResolution', clipId: tab().clockId || tab().tiles[0], height: h }); controls.refresh(); },
        saveTranscodeResolution: (/** @type {number} */ h) => { prefs.transcodeRes = h; postHost({ type: 'transcodePref', resolution: h }); controls.refresh(); toast('Saved default resolution'); },
        setPicture: (/** @type {string} */ m) => setPicture(m),
        zoomPicture: (/** @type {number} */ d) => {
          const t = tab();
          const minZ = t.picMode === 'actual' ? S.ZOOM_MIN : 1;
          const z = Math.max(minZ, Math.min(S.ZOOM_MAX, +(t.zoom + d * 0.25).toFixed(2)));
          if (session) run([{ type: 'zoomBy', factor: z / t.zoom }]);
          else commit(S.setZoom(ws, z));
          controls.refresh();
        },
        resetPicture: () => { if (session) run([{ type: 'resetPicture' }]); else commit(S.setZoom(ws, 1, 0, 0)); controls.refresh(); },
        selectSub: (/** @type {string} */ k) => {
          if (!subs) return;
          subs.select(k === 'off' ? -1 : Number(k));
          const st = subs.getState();
          toast(st.track < 0 ? 'Subtitles off' : `Subtitles: ${st.label}`);
        },
        loadSubs: () => postHost({ type: 'loadSubs' }),
        // The panel steps in seconds and fractions (controls.js renderSubs); null resets.
        subDelay: (/** @type {number | null} */ d) => { if (subs) { if (d === null) subs.resetDelay(); else subs.adjustDelay(d * 1000); } },
        subSize: (/** @type {number | null} */ d) => { if (subs) { if (d === null) subs.resetSize(); else subs.adjustSize(Math.round(d * 100)); } },
        copyInfo: (/** @type {any} */ d) => { postHost({ type: 'copyText', text: copyInfoText(d) }); toast('Details copied'); },
        useOriginal: () => {
          const t = tab();
          const id = t.tiles[Math.min(infoSel, t.tiles.length - 1)];
          if (id) postHost({ type: 'originalTile', clipId: id });
        },
        copyLink: () => act.copyLink(),
        external: () => postHost({ type: 'external' }),
        extSettings: () => postHost({ type: 'openSettings' }),
        openUrl: () => postHost({ type: 'openUrl' }),
        setQuality: (/** @type {any} */ pick) => postHost({ type: 'quality', clipId: tab().tiles[0], pick }),
      },
    });

    // ---- the real right-click menu (one video); with N >= 2 the tile menu takes the right-click instead ----
    // ctxmenu.js listens on the document itself, so create() adds no second opener (it used to open twice).
    ctxMenu = createContextMenu(W.VpeCtxMenu, {
      menu: need('ctxmenu'),
      container: env.container || doc.body,
      getState: () => {
        const t = tab();
        return { ready: true, playing: t.playing, loop: prefs.onEnd === 'loop', abSet: ab.isSet(), file: true, compareOpen: t.tiles.length >= 2 };
      },
      beforeOpen: () => { controls.closeAll(false); if (tileMenu) tileMenu.close(); },
      actions: {
        // From the menu "Set" always sets (at this moment); the A / B keys toggle (media/player.js MENU_ACTIONS).
        playPause: () => act.playPause(), loop: () => act.loop(), setA: () => markAB('a', true), setB: () => markAB('b', true),
        clearAB: () => act.clearAB(), copyFrame: () => act.copyFrame(), saveFrame: () => act.saveFrame(),
        copyTime: () => act.copyTime(), startCompare: () => act.capture(),
        // Add to Compare never turns a running capture off: with capture on it picks the next video instead.
        addToCompare: () => { if (tab().capture) act.pickVideo(); else act.capture(); },
        keys: () => controls.openSheet(cogBtn), cog: () => controls.show('main', cogBtn),
      },
    });

    // ---- the tiles' right-click menu (media/player-ui-tiles.js createTileMenu), N >= 2 ----
    if (Tiles) {
      tileMenu = Tiles.createTileMenu({
        doc, win, menuEl: tileMenuEl, ui: UI_PRIM,
        onAction: (/** @type {string} */ a, /** @type {any} */ c) => {
          const id = idOfVid.get(c.tile);
          if (!id || !tab().tiles.includes(id)) return;
          switch (a) {
            case 'playPause': act.playPause(); break;
            case 'setClock': act.setClock(id); break;
            case 'setSound': act.setSound(id); break;
            case 'offset': act.openTile(id); break;
            // The page copies the tile's PNG itself (the host has no image clipboard); it toasts, or saves instead.
            case 'copyFrame': if (frameExport && hasSnapshot) void frameExport.copyFrame(id); else postHost({ type: 'saveFrame', clipId: id }); break;
            case 'copyTime': act.copyTileTime(id); break;
            case 'replace': act.replace(id); break;
            case 'remove': act.removeTile(id); break;
            case 'add': act.pickVideo(); break;
            case 'leave': act.leaveCompare(); break;
            case 'keys': controls.openSheet(cogBtn); break;
            case 'settings': controls.show('main', cogBtn); break;
            default: break;
          }
        },
      });
      cleanups.push(() => tileMenu.dispose());
    }
    /** The tile under a pointer event (Split Wipe: the side of the divider), or null. */
    const tileIdAt = (/** @type {any} */ e) => {
      if (!Tiles) return null;
      const v = Tiles.tileAt(e.target, e.clientX, { stageLeft: stageEl.getBoundingClientRect().left, split: splitInfo() });
      return v === null ? null : (idOfVid.get(v) || null);
    };
    const openTileMenu = (/** @type {string} */ id, /** @type {number} */ x, /** @type {number} */ y) => {
      const t = tab();
      const off = S.getOffset(t, id);
      controls.closeAll(false);
      ctxMenu.close(false);
      tileMenu.open(x, y, {
        tile: vid(id), letter: letterOf(t, id), playing: t.playing, isClock: t.clockId === id, isSound: t.soundId === id,
        offsetHint: S.formatOffset(off).short, timeHint: fmt(shownOf(t, id).frame), dense: t.tiles.length >= DENSE_FROM,
        canAdd: t.tiles.length < t.maxVideos,
      });
    };
    listen(stageEl, 'contextmenu', (/** @type {MouseEvent} */ e) => {
      if (!tileMenu || tab().tiles.length < 2) return; // one video: ctxmenu.js's own document listener opens it
      const id = tileIdAt(e);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation(); // the document's player menu stays shut
      openTileMenu(id, e.clientX, e.clientY);
    });

    // ---- actions (the bar, the keys, the menus and the panels all land here) ----
    function setRate(/** @type {number} */ r, refresh = true) {
      if (session) run([{ type: 'setRate', rate: W.VpeControls.clampRate(r) }], { render: { skipCells: true } });
      else {
        prefs.rate = W.VpeControls.clampRate(r);
        drawBar();
        notifyIntent('prefs');
      }
      if (refresh) controls.refresh();
    }
    function setPicture(/** @type {string} */ m) {
      if (session) run([{ type: 'setPicture', mode: m }]);
      else {
        prefs.picMode = m;
        commit(S.setPicMode(ws, m));
      }
      controls.refresh();
      toast(pictureToastText(m));
    }
    /**
     * "Fill (126%)" like the single player (VpePicture.pictureToast): the mode and the percent of the video's pixels the
     * first tile's picture shows, as inspect.js says it. Just the mode's name when the engine cannot tell the size.
     */
    function pictureToastText(/** @type {string} */ m) {
      const P = W.VpePicture;
      if (!P || typeof P.name !== 'function') return m;
      const t = tab();
      const id = t.tiles[0];
      let pct = null;
      try {
        const c = /** @type {any} */ (engine.getClip(id) || {});
        const nat = typeof engine.naturalSize === 'function' ? engine.naturalSize(id) : { width: c.width, height: c.height };
        if (typeof engine.pictureRect === 'function' && nat && nat.width > 0) {
          const { width, height } = stageSize();
          const cell = S.deriveUi(t, { width, height }).cells[0] || { w: width, h: height };
          const r = picRect(id, cell.w, cell.h);
          if (r && r.w > 0) pct = P.percent(r, { w: nat.width, h: nat.height }, Number(win.devicePixelRatio) || 1);
        }
      } catch { /* no size yet: the name alone */ }
      return typeof P.pictureToast === 'function' ? P.pictureToast(m, pct, false) : P.name(m);
    }
    /** A / B (and the panel's rows) toggle that end; `reset` (the right-click menu's "Set") always sets it here. */
    function markAB(/** @type {'a' | 'b' | null} */ which, reset = false) {
      const t = tab();
      const sec = t.frame / fps();
      // The clip cuts at the pictures on screen (their own timestamps), not the slot the clock is at.
      const cap = captureMark(t);
      const pts = cap ? cap.pts : sec;
      const synthetic = cap ? cap.synthetic : false;
      if (session) {
        // The session keeps the marks (and says the toast); the page keeps the pictures they were set on.
        abPts.set(t.frame, { pts, synthetic });
        if (cap) abTileMarks.set(pts, cap.tiles);
        const v = session.transport.peek().ab;
        const end = which || (!v.a ? 'a' : !v.b ? 'b' : null);
        run([end ? { type: which && reset ? 'setAbMark' : 'toggleAbMark', end } : { type: 'clearAb' }], { kind: 'prefs' });
        controls.refresh();
        return;
      }
      if (which && reset) ab.reset(which, sec, t.frame, pts, synthetic);
      else if (which) ab.set(which, sec, t.frame, pts, synthetic);
      else ab.cycle(sec, t.frame, pts, synthetic);
      if (cap) abTileMarks.set(pts, cap.tiles);
      for (const k of [...abTileMarks.keys()]) if (k !== ab.aPts && k !== ab.bPts) abTileMarks.delete(k);
      toast(ab.toast((/** @type {number} */ s) => (W.VpeTime && typeof W.VpeTime.fmtClock === 'function' ? W.VpeTime.fmtClock(s) : fmt(Math.round(s * fps())))));
      controls.refresh();
      render({ kind: 'prefs' });
    }
    /** Zoom every tile by `factor` about a stage point (client coordinates); the picture under it stays put. */
    function zoomAt(/** @type {number} */ factor, /** @type {number | null} */ cx, /** @type {number | null} */ cy) {
      if (session) {
        // About the pointer on the tile it is over (CSS px from that tile's corner), else the clock tile's middle.
        const a = (cx !== null && cy !== null ? areaAt(cx, cy) : null) || pictureArea();
        if (!a) return;
        const r = stageEl.getBoundingClientRect();
        const at = cx !== null && cy !== null ? { x: cx - r.left - a.x, y: cy - r.top - a.y } : null;
        // The page draws at most S.ZOOM_MAX; the session's own limit (64 device px per video px) may be higher.
        const z = session.layout.peek().picture.zoom;
        run([measureAt(a), { type: 'zoomBy', factor: Math.min(factor, S.ZOOM_MAX / z), ...(at ? { at } : {}) }]);
        controls.refresh();
        return;
      }
      const t = tab();
      const minZ = t.picMode === 'actual' ? S.ZOOM_MIN : 1;
      const z = Math.max(minZ, Math.min(S.ZOOM_MAX, t.zoom * factor));
      if (z === t.zoom) return;
      const r = stageEl.getBoundingClientRect();
      const ox = cx === null ? 0 : cx - (r.left + r.width / 2);
      const oy = cy === null ? 0 : cy - (r.top + r.height / 2);
      const k = z / t.zoom;
      commit(S.setZoom(ws, z, ox - (ox - t.panX) * k, oy - (oy - t.panY) * k));
      controls.refresh();
    }
    /** A jump of the arrow keys: seconds, or 'frame' (one frame, paused). */
    const jumpBy = (/** @type {number | string} */ v, /** @type {number} */ dir) => (v === 'frame' ? tp.step(dir) : act.skip(dir * Number(v)));
    /** Reorder the tiles to `ids` (each step a player-state moveTile, so offsets and clock follow their clips). */
    const reorderTo = (/** @type {any} */ state, /** @type {string[]} */ ids) => {
      let next = state;
      ids.forEach((id, i) => {
        const from = S.getTab(next).tiles.indexOf(id);
        if (from >= 0 && from !== i) next = S.moveTile(next, from, i);
      });
      return next;
    };
    const tellOrder = () => { if (session) return; const t = tab(); postHost({ type: 'tileOrder', order: t.tiles.slice(), current: t.tiles[0] }); };
    /** The video a − / + key nudges in Compare: the tile under the pointer, else the one the panel shows. */
    const nudgeTarget = () => {
      const h = hover ? hover.current() : null;
      const id = h !== null && h !== undefined ? idOfVid.get(h) : null;
      return id && tab().tiles.includes(id) ? id : selected();
    };
    const act = {
      playPause: () => {
        if (vis) vis.forgetResume();
        // The decoders hear it before N synchronous tile canvas redraws.
        if (session) run([{ type: 'togglePlay' }], { render: { skipCells: true } });
        else ws = S.togglePlay(ws);
        const t = tab();
        playBtn.classList.toggle('playing', t.playing);
        if (idle) idle.wake();
        const playLabel = `${t.playing ? 'Pause' : 'Play'}${t.tiles.length >= 2 ? ' all' : ''}`;
        playBtn.setAttribute('aria-label', playLabel);
        playBtn.title = `${playLabel}  Space`;
        flashPlay(t.playing);
        if (!session) render({ skipCells: true, kind: 'play' });
      },
      skip: (/** @type {number} */ sec) => tp.seek(tab().frame + Math.round(sec * fps())),
      /** J / L: ten seconds, with the toast the player shows. */
      skipKey: (/** @type {number} */ sec) => { act.skip(sec); toast(`${sec > 0 ? '+' : ''}${sec} s`); },
      jump: (/** @type {{ dir: number, shift?: boolean }} */ o) => jumpBy(o.shift ? JUMP.shift : JUMP.arrow, o.dir),
      stepButton: (/** @type {number} */ dir) => stepBy(W.VpeControls, stepPrefs(), dir, { step: (n) => tp.step(n), skip: (sec) => act.skip(sec) }),
      home: () => tp.seek(0),
      end: () => tp.seek(tab().maxFrame, { pause: true }),
      seekTenth: (/** @type {number} */ n) => tp.seek((n / 10) * tab().maxFrame),
      rateStep: (/** @type {number} */ d) => { setRate(prefs.rate + d * W.VpeControls.SPEED_STEP); toast(W.VpeControls.speedText ? W.VpeControls.speedText(prefs.rate) : `${prefs.rate}×`); },
      /** The reset badge: back to one set speed. */
      rateSet: (/** @type {number} */ r) => { setRate(r); toast(W.VpeControls.speedText ? W.VpeControls.speedText(prefs.rate) : `${prefs.rate}×`); },
      volumeStep: (/** @type {number} */ d) => { act.volume(prefs.volume + d); toast(`Volume ${Math.round(prefs.volume * 100)}%`); },
      /** T: the shown time as m:ss.mmm (VpePlayerUiTools copyTimestamp), else in the bar's time format. */
      copyTime: () => {
        if (frameExport) { frameExport.copyTimestamp(); return; }
        const text = fmt(tab().frame); postHost({ type: 'copyText', text }); toast(`Copied ${text}`);
      },
      /** Shift+C: a link to this frame (the host turns it into a vscode:// URL). */
      copyLink: () => { if (frameExport) frameExport.copyLink(); else postHost({ type: 'copyLink' }); },
      copyTileTime: (/** @type {string} */ id) => {
        const t = tab();
        const text = `${letterOf(t, id)} ${fmt(shownOf(t, id).frame)}`;
        postHost({ type: 'copyText', text });
        toast(`Copied ${text}`);
      },
      // One video: the page grabs the frame itself (VpePlayerUiTools); Compare's view is the host's to save.
      saveFrame: () => { if (frameExport && hasSnapshot && single()) void frameExport.saveFrame(); else postHost({ type: 'saveFrame' }); },
      prevFrame: () => tp.step(-1),
      nextFrame: () => tp.step(1),
      seek: (/** @type {number} */ f) => tp.seek(f),
      mute: () => {
        if (!hasAudio(tab().soundId)) { toast('No audio track'); return; }
        if (session) { run([{ type: 'toggleMute' }]); return; }
        prefs.muted = !prefs.muted;
        render();
      },
      volume: (/** @type {number} */ v) => {
        const vol = Math.max(0, Math.min(1, v));
        // The slider at 0 mutes; any other volume unmutes.
        if (session) { run([{ type: 'setVolume', volume: vol }, ...(vol === 0 ? [{ type: 'setMuted', muted: true }] : [])]); return; }
        prefs.volume = vol; prefs.muted = prefs.volume === 0; render();
      },
      loop: () => {
        // The session says Loop on / off itself.
        if (session) run([{ type: 'toggleLoop' }], { kind: 'prefs' });
        else prefs.onEnd = W.VpeAutoplay.toggleLoop ? W.VpeAutoplay.toggleLoop(prefs.onEnd) : (prefs.onEnd === 'loop' ? 'off' : 'loop');
        if (rail) rail.refreshOnEnd();
        controls.refresh();
        if (session) return;
        toast(prefs.onEnd === 'loop' ? 'Loop on' : 'Loop off');
        notifyIntent('prefs');
      },
      setA: () => markAB('a'),
      setB: () => markAB('b'),
      /** A dragged pin: end `which` set at clock frame `f` (the position stays). */
      setMarkAt: (/** @type {'a' | 'b'} */ which, /** @type {number} */ f) => {
        const sec = f / fps();
        if (session) {
          abPts.set(f, { pts: sec, synthetic: false });
          run([{ type: 'setAbMark', end: which, frame: f }], { kind: 'prefs' });
        } else ab.reset(which, sec, f, sec, false);
        controls.refresh();
      },
      clearAB: () => {
        // The session says it when there was a range to clear.
        if (session && ab.isSet()) run([{ type: 'clearAb' }]);
        else { ab.clear(); abTileMarks.clear(); render(); toast('A–B range cleared'); }
        controls.refresh();
      },
      cycleTime: () => {
        const t = tab();
        if (t.tiles.length === 1 && /** @type {any} */ (engine.getClip(t.tiles[0]) || {}).live) return;
        prefs.timeMode = nextTimeMode(prefs.timeMode); render(); toast(TIME_MODE_NAMES[prefs.timeMode]);
      },
      cyclePicture: () => {
        const t = tab();
        if (t.zoom !== 1 || t.panX !== 0 || t.panY !== 0) { setPicture('fit'); return; }
        setPicture(PICTURE_MODES[(PICTURE_MODES.indexOf(/** @type {any} */ (t.picMode)) + 1) % PICTURE_MODES.length]);
      },
      copyFrame: () => {
        // The page copies the PNG itself (the host has no image clipboard); without a clipboard it saves instead.
        if (frameExport && hasSnapshot && single()) { void frameExport.copyFrame(); return; }
        postHost({ type: 'copyFrame' }); toast(tab().tiles.length > 1 ? 'View copied' : 'Frame copied');
      },
      /** C (one video): subtitles on / off; the CC button (ccClick) opens Settings › Subtitles when there are none. */
      cc: () => {
        if (!subs || !single()) return false;
        subs.ccClick();
        return true;
      },
      /** W: the scopes (luma waveform, RGB parade, vectorscope, histogram, off). */
      scopes: () => { if (!insp) return false; insp.cycleScopes(); return true; },
      fullscreen: () => { toggleFullscreen(); },
      info: () => controls.toggle('info', infoBtn),
      keys: () => controls.toggleSheet(),
      gotoBox: () => { if (gotoBox) gotoBox.open(); else return false; return true; },
      /**
       * Esc closes one thing, innermost first: a tile drag, a pending "Remove?", the tile menu, the panels and the
       * player menu, the notice banner, the inspection tools (inspector, scopes, X-ray), Sync offsets, the Spotlight,
       * last Capture (Add from the Explorer, docs/PRODUCT.md "Add Mode": Esc turns it off; the host is told).
       * Nothing left: false, and the key goes on (Zen Mode's Esc Esc, then VS Code).
       */
      escape: () => {
        const t = tab();
        if (tileDrag && tileDrag.isDragging()) { tileDrag.cancel(); return true; }
        if (t.removeConfirmId) { act.disarmRemove(); return true; }
        if (tileMenu && tileMenu.isOpen()) { tileMenu.close(); return true; }
        if (controls.anyOpen()) { controls.closeAll(true); return true; }
        if (ctxMenu.isOpen()) { ctxMenu.close(true); return true; }
        if (notices && notices.handleEscape()) return true;
        if (insp && insp.handleEscape()) { controls.refresh(); return true; }
        if (t.syncMode) { act.sync(); return true; }
        if (t.layout === 'spotlight' && t.spotlightId) { act.enlarge(t.spotlightId); return true; }
        if (t.capture) { act.capture(); return true; }
        return false;
      },
      capture: () => viaSession({ type: 'toggleCapture' }, () => { const r = S.toggleCapture(ws); commit(r.state, r.toast); }),
      split: () => viaSession({ type: 'toggleSplit' }, () => commit(S.toggleSplit(ws))),
      sync: () => {
        viaSession({ type: 'toggleSyncMode' }, () => commit(S.toggleSyncMode(ws)));
        toast(tab().syncMode ? 'Sync offsets: nudge each tile with − / +, Esc to finish' : 'Sync offsets off');
      },
      layout: (/** @type {string} */ m) => {
        const t = tab();
        const mode = S.normalizeLayout(m);
        if (!mode || mode === t.layout) return;
        withGlide(() => viaSession({ type: 'setLayout', layout: mode }, () => commit(S.setLayout(ws, m))));
        const ui = S.deriveUi(tab());
        if (ui.isMulti) announce(`Layout: ${ui.layoutLabel}`);
      },
      enlarge: (/** @type {string} */ id) => withGlide(() => viaSession({ type: 'toggleEnlarge', clipId: id }, () => commit(S.toggleEnlarge(ws, id)))),
      swap: () => {
        const t = tab();
        if (t.tiles.length !== 2) return false;
        withGlide(() => viaSession({ type: 'swapSides' }, () => commit(S.swapSides(ws))));
        tellOrder();
        const n = tab();
        announce(`Swapped: ${clipName(n.tiles[0])} is A, ${clipName(n.tiles[1])} is B`);
        return true;
      },
      /** Move a tile one slot earlier (-1) or later (1): the ▲ / ▼ buttons. */
      move: (/** @type {string} */ id, /** @type {number} */ d) => {
        const t = tab();
        const from = t.tiles.indexOf(id);
        const to = from + d;
        if (from < 0 || to < 0 || to >= t.tiles.length) return;
        withGlide(() => viaSession({ type: 'moveTile', from, to }, () => commit(S.moveTile(ws, from, to))));
        tellOrder();
        announce(`Moved ${clipName(id)} to ${S.TILE_KEYS[to]}`);
      },
      removeTile: (/** @type {string} */ id) => {
        const t = tab();
        if (t.tiles.length <= 1 || !t.tiles.includes(id)) return;
        // Leaving 2 videos for 1 is the way back to the single player: it keeps the clock (S.removeTile, unified).
        if (session) {
          run([{ type: 'removeClip', clipId: id }]);
          // Down to one video, the session says 'Back to single video' itself.
          if (tab().tiles.length > 1 && !tab().tiles.includes(id)) toast(`Removed ${clipName(id)}`);
          return;
        }
        const r = S.removeTile(ws, id);
        commit(r.state, r.toast || `Removed ${clipName(id)}`);
      },
      /** A pending "Remove?" goes (Esc, the pointer left its tile, a drag began). */
      disarmRemove: () => viaSession({ type: 'setRemoveConfirm', clipId: null }, () => commit(S.setRemoveConfirm(ws, null))),
      offsetUnit: (/** @type {string} */ id, /** @type {string} */ u) => viaSession({ type: 'setOffsetUnit', clipId: id, unit: u },
        () => commit(S.setOffsetUnit(ws, id, u, clipFps(id)))),
      resetOffset: (/** @type {string} */ id) => {
        viaSession({ type: 'resetOffset', clipId: id }, () => commit(S.resetOffset(ws, id)));
        toast(`${letterOf(tab(), id)} in step`);
      },
      heroRatio: (/** @type {number} */ r) => viaSession({ type: 'setHeroRatio', ratio: r }, () => commit(S.setHeroRatio(ws, r))),
      /** The tile's remove button: from 3 videos on the first click asks "Remove?" and the second removes. */
      removeClick: (/** @type {string} */ id) => {
        const t = tab();
        if (t.tiles.length > 2 && t.removeConfirmId !== id) { viaSession({ type: 'setRemoveConfirm', clipId: id }, () => commit(S.setRemoveConfirm(ws, id))); announce(`Remove ${clipName(id)}? Click again to remove`); return; }
        act.removeTile(id);
      },
      nudge: (/** @type {string} */ id, /** @type {number} */ d) => {
        if (session) run(Array.from({ length: Math.abs(Math.round(d)) }, () => ({ type: 'nudgeOffset', clipId: id, direction: d < 0 ? -1 : 1 })));
        else commit(S.nudgeOffset(ws, id, d, clipFps(id)));
        const t = tab();
        announce(`${letterOf(t, id)} ${S.formatOffset(S.getOffset(t, id)).long}`);
      },
      setClock: (/** @type {string} */ id) => {
        if (session) {
          if (tab().clockId === id || !tab().tiles.includes(id)) return;
          run([{ type: 'setClock', clipId: id }]);
        } else {
          const next = S.setClock(ws, id);
          if (next === ws) return;
          commit(next);
        }
        announce(`${letterOf(tab(), id)} sets the clock`);
      },
      setSound: (/** @type {string} */ id) => {
        if (!hasAudio(id)) { toast(`No audio track in ${letterOf(tab(), id)}`); return; }
        const was = tab().soundId;
        if (was === id) {
          if (session) run([{ type: 'toggleMute' }]);
          else { prefs.muted = !prefs.muted; render(); }
          toast(prefs.muted ? 'Muted' : `Sound from ${letterOf(tab(), id)}`);
          return;
        }
        if (session) { run([{ type: 'setMuted', muted: false }, { type: 'setSound', clipId: id }]); toast(`Sound from ${letterOf(tab(), id)}`); return; }
        prefs.muted = false;
        commit(S.setSound(ws, id), `Sound from ${letterOf(tab(), id)}`);
      },
      toggleStats: (/** @type {string} */ id) => viaSession({ type: 'toggleTileStats', clipId: id }, () => commit(S.toggleTileStats(ws, id))),
      openTile: (/** @type {string} */ id) => { selId = id; controls.show('cmpVid', cmpPanelBtn); },
      replace: (/** @type {string} */ id) => viaSession({ type: 'pickReplacement', clipId: id },
        () => postHost({ type: 'replaceVideo', oldId: id, exclude: tab().tiles.slice() })),
      leaveCompare: () => {
        const t = tab();
        const keepId = t.clockId || t.tiles[0];
        if (session) {
          if (t.tiles.length < 2) return;
          run([{ type: 'leaveCompare', keepId }]);
          return;
        }
        const r = S.leaveCompare(ws, keepId);
        if (r.state === ws) return;
        postHost({ type: 'leaveCompare', keepId, t: t.frame / fps() });
        commit(r.state, r.toast);
      },
      /** − / +: Compare nudges the hovered (else the selected) tile; the single player zooms. */
      minus: () => { if (tab().tiles.length >= 2) act.nudge(nudgeTarget(), -1); else zoomAt(1 / ZOOM_STEP, null, null); },
      plus: () => { if (tab().tiles.length >= 2) act.nudge(nudgeTarget(), 1); else zoomAt(ZOOM_STEP, null, null); },
      zoomAt: (/** @type {number} */ factor, /** @type {number} */ cx, /** @type {number} */ cy) => zoomAt(factor, cx, cy),
      resetView: () => { if (session) run([{ type: 'resetPicture' }]); else commit(S.resetView(ws)); },
      pickVideo: () => viaSession({ type: 'pickVideo' }, () => postHost(pickVideoMessage('unified', { exclude: tab().tiles }))),
      nextVideo: () => goNeighbour(rail, postHost, 1),
      prevVideo: () => goNeighbour(rail, postHost, -1),
    };
    let fsBusy = false;
    /**
     * Fullscreen (F, bar button, double-click): try real browser/monitor fullscreen first (as media/player.js and
     * media/compare.js did, which also enables the idle-bar auto-hide); fall back to VS Code Zen Mode (`focusMode`)
     * only when the Fullscreen API is unavailable or refused by the host.
     */
    async function toggleFullscreen() {
      if (fsBusy) return;
      fsBusy = true;
      try {
        const root = doc && doc.documentElement;
        if (doc && doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
          await doc.exitFullscreen();
        } else if (root && typeof root.requestFullscreen === 'function') {
          await root.requestFullscreen();
        } else {
          postHost({ type: 'focusMode' });
        }
      } catch {
        postHost({ type: 'focusMode' });
      } finally {
        fsBusy = false;
      }
    }
    /** The capture banner's and the add slot's "pick a video": the Folder Rail, else the host's picker. */
    const openPicker = () => { if (rail) rail.open(); else act.pickVideo(); };
    /** @type {Record<string, (...a: any[]) => any>} */
    const dispatchTable = act;
    /** The shared key table (keyCommand) over this page's actions; a key's argument, if any, is the first one. */
    /** @type {Record<string, (arg: any, e: any) => any>} */
    const keyTable = {};
    for (const [name, f] of Object.entries(act)) {
      const fn = /** @type {(...a: any[]) => any} */ (f);
      keyTable[name] = (/** @type {any} */ arg) => (arg === undefined ? fn() : fn(arg));
    }
    keyTable.skip = (/** @type {number} */ sec) => act.skipKey(sec);
    keyTable.fullscreen = (/** @type {any} */ _arg, /** @type {any} */ e) => { if (!e || !e.repeat) act.fullscreen(); };

    // ---- the real #bar ----
    const onClick = (/** @type {any} */ el, /** @type {(e?: any) => void} */ fn) => listen(el, 'click', fn);
    bindButtons([
      [cmpBtn, act.capture, true], [splitBtn, () => act.layout(tab().layout === 'split' ? 'grid' : 'split'), true],
      [spotBtn, () => act.layout('spotlight'), true], [gridBtn, () => act.layout('grid'), true], [swapBtn, act.swap, true],
      [syncBtn, act.sync, true], [cmpPanelBtn, () => controls.toggle('cmp', cmpPanelBtn), true],
      [playBtn, act.playPause, true], [prevBtn, () => act.stepButton(-1), true], [nextBtn, () => act.stepButton(1), true],
      [muteBtn, act.mute, true], [timeEl, act.cycleTime, true], [setABtn, act.setA, true], [setBBtn, act.setB, true],
      [cogBtn, () => controls.toggle('main', cogBtn), true], [infoBtn, act.info, true],
      [rateBtn, () => controls.toggle('speed', rateBtn), true], [tracksBtn, () => ccClick(), true],
      [picBtn, act.cyclePicture, true], [fullBtn, act.fullscreen, true],
      [liveChipEl, () => controls.toggle('transcode', liveChipEl), true],
    ], onClick);
    bindStepBadges([prevSize, nextSize], (b) => controls.toggle('step', b), (el, type, fn) => listen(el, type, fn));
    listen(prevBtn, 'contextmenu', (/** @type {MouseEvent} */ e) => {
      if (!single()) return;
      e.preventDefault(); e.stopPropagation(); act.prevVideo();
    });
    listen(nextBtn, 'contextmenu', (/** @type {MouseEvent} */ e) => {
      if (!single()) return;
      e.preventDefault(); e.stopPropagation(); act.nextVideo();
    });
    if (volEl) listen(volEl, 'input', () => act.volume(Number(volEl.value)));
    // A drag on the seek bar or the volume keeps going off its edges, even outside the webview (media/range-drag.js:
    // pointer capture). The seek bar seeks as it goes and lands on the frame where it is let go.
    const RangeDrag = W.VpeRangeDrag || null;
    seekDrag = RangeDrag ? RangeDrag.bindSeek(seekEl, {
      // With seek-bar thumbnails active, hold the main picture while dragging and seek on release (commit).
      preview: (/** @type {number} */ f) => { if (!thumbCanvas) act.seek(f); else render({ skipCells: true }); }, // the time follows the slider
      finish: () => render(),
      commit: (/** @type {number} */ f) => act.seek(f),
    }) : null;
    if (!seekDrag) listen(seekEl, 'input', () => act.seek(Number(seekEl.value)));
    volDrag = RangeDrag && volEl ? RangeDrag.bind(volEl) : null;
    if (volDrag && W.VpeControls.holdVolumeOpen) W.VpeControls.holdVolumeOpen(volEl);
    cleanups.push(() => { if (seekDrag) seekDrag.stop(); if (volDrag) volDrag.stop(); });
    // The wheel over the speed button walks the presets (Shift: steps of 0.05) and opens the speed popover for a
    // moment instead of a toast (controls.peek); over the volume it steps the volume (media/player.js). Chromium turns Shift+wheel into a
    // horizontal scroll, hence deltaX. A touchpad sends many small deltas: a preset needs a notch's worth of them.
    if (rateBtn) {
      let wheelAcc = 0;
      listen(rateBtn, 'wheel', (/** @type {WheelEvent} */ e) => {
        const d = e.deltaY || e.deltaX;
        if (!d) return;
        e.preventDefault();
        const C = W.VpeControls;
        if (e.shiftKey) setRate(prefs.rate + (d < 0 ? 1 : -1) * C.SPEED_STEP);
        else {
          wheelAcc = Math.sign(wheelAcc) === Math.sign(d) ? wheelAcc + d : d;
          if (Math.abs(wheelAcc) < WHEEL_NOTCH && e.deltaMode === 0) return;
          wheelAcc = 0;
          setRate(C.presetRate ? C.presetRate(prefs.rate, d < 0 ? 1 : -1) : prefs.rate + (d < 0 ? 1 : -1) * C.SPEED_STEP);
        }
        controls.peek('speed', rateBtn);
      }, { passive: false });
    }
    // The reset badge above the speed button: back to 1×; focus moves to the speed button as the badge goes away.
    if (rateReset) {
      listen(rateReset, 'click', (/** @type {MouseEvent} */ e) => {
        e.stopPropagation();
        const had = doc.activeElement === rateReset;
        act.rateSet(1);
        if (had && rateBtn) rateBtn.focus();
      });
    }
    if (volEl && RangeDrag) {
      cleanups.push(RangeDrag.wheelStep(volEl, (/** @type {number} */ dir) => {
        if (!hasAudio(tab().soundId)) return false;
        act.volumeStep(dir * 0.05);
      }));
    }
    // Dragging an A–B pin moves that end to the nearest frame: the same helper as media/player.js and media/compare.js.
    if (W.VpeAbLoop.bindPin) {
      bindAbPins(W.VpeAbLoop, { a: abA, b: abB, seek: seekEl, tip: tipEl }, {
        ready: () => true,
        n: () => tab().maxFrame + 1,
        fps,
        dur: () => tab().maxFrame / fps(),
        tipLabel: (snap) => clockText(snap.t),
        commit: (w, snap) => act.setMarkAt(w, snap.f),
        end: () => { if (tipEl) tipEl.hidden = true; render(); },
      });
    }

    // ---- seek bar hover tip and thumbnail (media/player-ui-input.js) ----
    /** @type {any} */
    let thumbCanvas = null;
    if (Input && tipEl && typeof engine.thumbnail === 'function') {
      thumbCanvas = doc.createElement('canvas');
      thumbCanvas.className = 'seek-thumb';
      thumbCanvas.hidden = true;
      thumbCanvas.setAttribute('aria-hidden', 'true');
      if (tipEl.parentNode) tipEl.parentNode.insertBefore(thumbCanvas, tipEl);
      cleanups.push(() => { if (thumbCanvas.parentNode) thumbCanvas.parentNode.removeChild(thumbCanvas); });
    }
    const seekHover = Input && tipEl ? Input.bindSeekHover({
      seekEl, tipEl, thumbCanvas, win,
      getInfo: () => {
        const t = tab();
        return { frames: t.maxFrame + 1, fps: fps(), duration: t.maxFrame / fps(), letter: t.tiles.length >= 2 ? letterOf(t, t.clockId) : undefined, formatTime: clockText };
      },
      onThumbnail: thumbCanvas ? (/** @type {number} */ sec, /** @type {any} */ cv, /** @type {boolean} */ scrubbing, /** @type {{ px: number }} */ place) => {
        cv.hidden = false;
        cv.style.left = `${place.px}px`;
        /** @type {any} */ (engine).thumbnail(tab().clockId || tab().tiles[0], sec, cv, scrubbing);
      } : undefined,
      onThumbnailLeave: (/** @type {boolean} */ immediate) => {
        if (thumbCanvas) thumbCanvas.hidden = true;
        if (typeof engine.thumbnailLeave === 'function') engine.thumbnailLeave(immediate);
      },
    }) : null;
    if (seekHover) cleanups.push(() => seekHover.dispose());

    // ---- Spotlight splitter (along tab.dock) and Split Wipe divider ----
    /** When a splitter drag ended: the click that follows is not a play / pause. */
    let splitterEndedAt = -Infinity;
    if (splitterEl) {
      /** @type {{ id: number } | null} */
      let sDrag = null;
      const ratioFrom = (/** @type {any} */ ev) => {
        const r = stageEl.getBoundingClientRect();
        const w = Math.max(1, r.width - S.GAP), h = Math.max(1, r.height - S.GAP);
        return spotlightRatioAt(tab().dock, ev.clientX - r.left, ev.clientY - r.top, w, h);
      };
      listen(splitterEl, 'pointerdown', (/** @type {any} */ e) => {
        if (e.button !== 0 || sDrag || tab().layout !== 'spotlight') return;
        e.preventDefault();
        e.stopPropagation();
        sDrag = { id: e.pointerId };
        splitterEl.classList.add('dragging');
        try { splitterEl.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      });
      listen(splitterEl, 'pointermove', (/** @type {any} */ e) => {
        if (!sDrag || e.pointerId !== sDrag.id) return;
        act.heroRatio(ratioFrom(e));
      });
      const endS = (/** @type {any} */ e) => {
        if (!sDrag || (e && e.pointerId !== undefined && e.pointerId !== sDrag.id)) return;
        const id = sDrag.id;
        sDrag = null;
        splitterEl.classList.remove('dragging');
        try { if (splitterEl.hasPointerCapture(id)) splitterEl.releasePointerCapture(id); } catch { /* synthetic pointer */ }
        splitterEndedAt = Date.now();
      };
      listen(splitterEl, 'pointerup', endS);
      listen(splitterEl, 'pointercancel', endS);
      listen(splitterEl, 'click', (/** @type {any} */ e) => e.stopPropagation());
      listen(splitterEl, 'dblclick', (/** @type {any} */ e) => { e.stopPropagation(); act.heroRatio(S.HERO_DEFAULT); });
      // The same keys as Compare's splitter (media/compare.js): arrows along the dock, Shift for big steps, Home / End.
      listen(splitterEl, 'keydown', (/** @type {KeyboardEvent} */ e) => {
        const next = spotlightKeyRatio(e, tab().dock, tab().heroRatio, 0.1, 0.9);
        if (next === null) return;
        e.preventDefault(); e.stopPropagation();
        act.heroRatio(next);
      });
    }
    // The Split Wipe divider: the same binding as media/compare.js, over the picture as shown (letterboxing).
    /** @type {{ x: number, y: number, w: number, h: number } | null} */
    let lastSplitPic = null;
    bindSplitDivider(dividerEl, {
      stageRect: () => stageEl.getBoundingClientRect(),
      pictureRect: () => lastSplitPic,
      get: () => tab().split,
      set: (r) => viaSession({ type: 'setSplit', ratio: r }, () => commit(S.setSplitRatio(ws, r))),
      onDragEnd: (moved) => { if (moved) splitterEndedAt = Date.now(); },
      listen: (el, type, fn) => listen(el, type, fn),
    });
    /** Split Wipe for the tile modules: [A, B] video numbers and the divider over the picture. */
    const splitInfo = () => {
      const t = tab();
      if (t.layout !== 'split' || t.tiles.length !== 2 || !lastSplitPic) return null;
      return { tiles: [vid(t.tiles[0]), vid(t.tiles[1])], picX: lastSplitPic.x, picW: lastSplitPic.w, ratio: t.split };
    };

    // ---- the tile under the pointer: a pending "Remove?" is cancelled when the pointer leaves its tile ----
    const hover = Tiles ? Tiles.hoverTracker({
      cellsEl, stage: stageEl, getSplit: splitInfo,
      onChange: (/** @type {number | null} */ _next, /** @type {number | null} */ prev) => {
        const t = tab();
        if (prev !== null && t.removeConfirmId && idOfVid.get(prev) === t.removeConfirmId) act.disarmRemove();
      },
    }) : null;
    if (hover) cleanups.push(() => hover.dispose());

    // ---- tile drag: reorder, Spotlight swap, Spotlight edge dock (media/player-ui-tiles.js bindTileDrag) ----
    /** @type {{ order: string[], dock: string, video: number, dx: number, dy: number } | null} */
    let preview = null;
    /** @type {any} */
    let skeletonEl = null;
    const showSkeleton = (/** @type {any} */ sk) => {
      if (!sk) { if (skeletonEl) skeletonEl.hidden = true; return; }
      if (!skeletonEl) {
        skeletonEl = doc.createElement('div');
        skeletonEl.className = 'skeleton';
        skeletonEl.innerHTML = '<span class="skeleton-label"></span>';
        stageEl.appendChild(skeletonEl);
        cleanups.push(() => { if (skeletonEl.parentNode) skeletonEl.parentNode.removeChild(skeletonEl); });
      }
      skeletonEl.hidden = false;
      Object.assign(skeletonEl.style, { left: `${sk.rect.x}px`, top: `${sk.rect.y}px`, width: `${sk.rect.w}px`, height: `${sk.rect.h}px` });
      skeletonEl.firstChild.textContent = sk.label;
    };
    /** Drag order: the Spotlight main tile first (the tile module's hero is order[0]), then the slots. */
    const dragOrder = () => {
      const t = tab();
      const ids = t.layout === 'spotlight' && t.spotlightId ? [t.spotlightId, ...t.tiles.filter((x) => x !== t.spotlightId)] : t.tiles;
      return ids.map(vid);
    };
    /** A tab drawn in `order` (video numbers) with `dock`: the state the drop would make. */
    const tabFor = (/** @type {number[]} */ order, /** @type {string} */ dock) => {
      const t = tab();
      const ids = order.map((v) => /** @type {string} */ (idOfVid.get(v)));
      return { ...t, tiles: ids, dock, spotlightId: t.layout === 'spotlight' ? ids[0] : null };
    };
    const stageSize = () => ({ width: stageEl.clientWidth || 680, height: stageEl.clientHeight || 370 });
    const tileDrag = Tiles ? Tiles.bindTileDrag({
      stage: stageEl, cellsEl, win, grid: Grid,
      getLayout: () => ({ mode: S.deriveUi(tab()).effectiveLayout, dock: tab().dock }),
      getOrder: dragOrder,
      getCells: (/** @type {number[]} */ order, /** @type {string} */ dock) => S.deriveUi(tabFor(order, dock), stageSize()).cells
        .map((/** @type {any} */ c) => ({ x: c.x, y: c.y, w: c.w, h: c.h, tiles: [vid(c.clipId)] })),
      isZoomed: () => {
        const t = tab();
        if (t.zoom !== 1 || t.panX !== 0 || t.panY !== 0) return true;
        if (t.picMode === 'fit' || t.picMode === 'stretch' || typeof engine.pictureRect !== 'function') return false;
        const { width, height } = stageSize();
        const r = picRect(t.tiles[0], width, height);
        return !!r && (r.w > width + 0.5 || r.h > height + 0.5);
      },
      onBusyChange: (/** @type {boolean} */ busy) => {
        if (!busy) return;
        controls.closeAll(false);
        ctxMenu.close(false);
        if (tileMenu) tileMenu.close();
        if (tab().removeConfirmId) act.disarmRemove();
      },
      onPreview: (/** @type {any} */ p) => {
        const changed = !preview || p.changed;
        preview = { order: p.order.map((/** @type {number} */ v) => /** @type {string} */ (idOfVid.get(v))), dock: p.dock, video: p.video, dx: p.dx, dy: p.dy };
        showSkeleton(p.skeleton);
        if (changed) withGlide(render, preview.order.find((id) => vid(id) === p.video) || null); else render();
      },
      onCommitOrder: (/** @type {number[]} */ order) => {
        preview = null;
        showSkeleton(null);
        const ids = order.map((v) => /** @type {string} */ (idOfVid.get(v)));
        const t = tab();
        withGlide(() => {
          if (session) {
            inSession(() => {
              for (const [from, to] of movesTo(t.tiles, ids)) session.execute({ type: 'moveTile', from, to });
              if (t.layout === 'spotlight' && session.layout.peek().spotlightId !== ids[0]) session.execute({ type: 'toggleEnlarge', clipId: ids[0] });
            });
            return;
          }
          let next = reorderTo(ws, ids);
          if (t.layout === 'spotlight' && S.getTab(next).spotlightId !== ids[0]) next = S.toggleEnlarge(next, ids[0]);
          commit(next);
        });
        tellOrder();
        const moved = ids.find((id, i) => t.tiles[i] !== id);
        if (t.layout === 'spotlight' && t.spotlightId !== ids[0]) announce(`${clipName(ids[0])} in Spotlight`);
        else if (moved) announce(`Moved ${clipName(moved)} to ${letterOf(tab(), moved)}`);
      },
      onCommitDock: (/** @type {string} */ edge) => {
        preview = null;
        showSkeleton(null);
        withGlide(() => viaSession({ type: 'setDock', dock: edge }, () => commit(S.setDock(ws, edge))));
        announce(`Spotlight docked ${edge}`);
      },
      onCancel: () => { preview = null; showSkeleton(null); withGlide(render); },
    }) : null;
    if (tileDrag) cleanups.push(() => tileDrag.dispose());

    // ---- wheel: step while paused, Ctrl+wheel zoom about the pointer, drag to pan a zoomed picture ----
    let panLast = { dx: 0, dy: 0 };
    /** The tile a pan began on: the drag moves its picture under the pointer. @type {any} */
    let panArea = null;
    const wheelPan = Input ? Input.bindStageWheelAndPan({
      stage: stageEl, win,
      isPlaying: () => tab().playing,
      isZoomed: () => {
        const t = tab();
        if (t.zoom !== 1 || t.panX !== 0 || t.panY !== 0) return true;
        if (t.picMode === 'fit' || t.picMode === 'stretch' || typeof engine.pictureRect !== 'function') return false;
        const { width, height } = stageSize();
        const r = picRect(t.tiles[0], width, height);
        return !!r && (r.w > width + 0.5 || r.h > height + 0.5);
      },
      isBlocked: () => !!(tileDrag && tileDrag.isDragging()),
      getZoom: () => tab().zoom,
      // The wheel's own jump sizes (jump.wheel, jump.wheelShift): a frame by default, Shift+wheel a second.
      onStepWheel: (/** @type {number} */ dir, /** @type {boolean} */ shift) => jumpBy(shift ? JUMP.wheelShift : JUMP.wheel, dir),
      onZoomWheel: (/** @type {number} */ factor, /** @type {number} */ cx, /** @type {number} */ cy) => zoomAt(factor, cx, cy),
      onPanStart: (/** @type {{ clientX: number, clientY: number }} */ e) => {
        panLast = { dx: 0, dy: 0 };
        panArea = session ? areaAt(e.clientX, e.clientY) || pictureArea() : null;
        return true;
      },
      onPanMove: (/** @type {number} */ dx, /** @type {number} */ dy) => {
        const ddx = dx - panLast.dx, ddy = dy - panLast.dy;
        panLast = { dx, dy };
        if (session) run([...(panArea ? [measureAt(panArea)] : []), { type: 'panBy', dx: ddx, dy: ddy }]);
        else commit(S.panBy(ws, ddx, ddy));
      },
    }) : null;
    if (wheelPan) cleanups.push(() => wheelPan.dispose());
    /** The click after a tile drag, a pan or a splitter drag is its release, not a play / pause. */
    const consumeDragClick = () => (tileDrag && tileDrag.wasRecentDrag())
      || (wheelPan && wheelPan.wasRecentPan()) || Date.now() - splitterEndedAt < DRAG_CLICK_MS;

    // ---- fullscreen idle bar, Zen Mode Esc Esc, auto-pause hidden tabs, the go-to box ----
    const idle = Input ? Input.createIdleController({ doc, win, isPlaying: () => tab().playing }) : null;
    if (idle) cleanups.push(() => idle.dispose());
    const zen = Input ? Input.createZenEscTracker({ win, onExitZen: () => postHost({ type: 'focusModeExited' }) }) : null;
    const vis = Input ? Input.createVisibilityController({
      doc, win, playback: transport.createVisibilityPlayback(!doc.hidden),
      isPlaying: () => tab().playing,
      onAutoPause: () => tp.setPlaying(false),
      onAutoResume: () => tp.setPlaying(true),
      onHideCleanup: () => {
        if (seekHover) seekHover.cancel(true);
        if (tileDrag) tileDrag.cancel();
        if (wheelPan) wheelPan.cancel();
      },
    }) : null;
    if (vis) cleanups.push(() => vis.dispose());
    /** @type {any} */
    let gotoBox = null;
    if (Input) {
      const boxEl = doc.createElement('div');
      boxEl.id = 'goto';
      boxEl.hidden = true;
      boxEl.innerHTML = '<input id="gotoInput" type="text" autocomplete="off" spellcheck="false" aria-label="Go to frame, time or percent" placeholder="Frame, 1:23.4 or 50%">';
      stageEl.appendChild(boxEl);
      cleanups.push(() => { if (boxEl.parentNode) boxEl.parentNode.removeChild(boxEl); });
      gotoBox = Input.createGotoBox({
        doc, win, inputEl: boxEl.querySelector('input'), boxEl,
        getClipMeta: () => { const t = tab(); return { fps: fps(), duration: t.maxFrame / fps(), frames: t.maxFrame + 1, current: t.frame }; },
        onSeek: (/** @type {any} */ g) => tp.seek('frame' in g ? g.frame : Math.round(g.time * fps()), { pause: true }),
        onToast: toast,
        formatTime: clockText,
      });
      cleanups.push(() => gotoBox.dispose());
    }

    // ---- tools (media/player-ui-tools.js): the notice banner, inspection, subtitles, frame save / copy / export ----
    const hostPort = { postMessage: (/** @type {any} */ m) => postHost(m) };
    const hasSnapshot = typeof engine.snapshot === 'function';
    /** An optional engine method as a plain function (missing ones stay undefined: the tools then say so). */
    const engineFn = (/** @type {string} */ name) => {
      const e = /** @type {any} */ (engine);
      return typeof e[name] === 'function' ? (/** @type {any[]} */ ...a) => e[name](...a) : undefined;
    };
    /** The engine as the tool controllers read it: a still of the shown frame as bytes, frame k shown paused. */
    const toolEngine = {
      statsText: engineFn('statsText'), packetIndex: engineFn('packetIndex'), chapters: engineFn('chapters'),
      pixelAt: engineFn('pixelAt'), cueAt: engineFn('cueAt'), selectSubtitle: engineFn('selectSubtitle'),
      snapshot: hasSnapshot ? (/** @type {string} */ id) => {
        const bytes = (/** @type {any} */ s) => (s && s.data !== undefined ? s.data : s);
        // An exact frame comes from the extension host (Live transcode): the still is then a promise.
        const s = /** @type {any} */ (engine).snapshot(id, shownOf(tab(), id).frame);
        return s && typeof s.then === 'function' ? s.then(bytes) : bytes(s);
      } : undefined,
      /**
       * Frame k of clip `id`, paused. With a decoder (engine.showFrame) the answer waits for the frame it really
       * presented (VFR or gapped video can land on a neighbour), and the bar then shows that one.
       */
      showFrame: (/** @type {string} */ id, /** @type {number} */ k, /** @type {any} */ opts) => {
        if (typeof engine.showFrame !== 'function') {
          tp.seek(k, { pause: true });
          return shownOf(tab(), id).frame;
        }
        tp.setPlaying(false);
        const signal = opts && opts.signal;
        return Promise.resolve(/** @type {any} */ (engine).showFrame(id, k, { signal })).then((/** @type {any} */ f) => {
          if (typeof f !== 'number' || !Number.isFinite(f)) return null;
          const t = tab();
          if (!disposed && !(signal && signal.aborted) && t.tiles.includes(id)) {
            // The decoder is there already: the position follows, nothing is told back.
            if (session) inSession(() => session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0], frame: clockFrameOf(t, id, f) }));
            else commit(S.seekFrame(ws, clockFrameOf(t, id, f)), '', 'presentation');
          }
          return f;
        });
      },
    };
    /**
     * Before an exact pixel tool or a still: offer the full-resolution picture once (media/player.js exactTool),
     * unless the page fetches that tool's exact frames from the host itself (engine.exactFrames: Live transcode keeps
     * playing, docs/PRODUCT.md). @param {string} [tool] 'inspector', 'scopes', 'save', 'copy', 'export'
     */
    const exactTool = (tool) => {
      if (!notices || typeof engine.pictureInfo !== 'function') return;
      const id = tab().tiles[0];
      const own = /** @type {any} */ (engine).exactFrames;
      if (tool && typeof own === 'function' && own(id, tool)) return;
      const info = engine.pictureInfo(id);
      if (info) notices.maybeShowReducedRes(info);
    };
    /** The saved state: debounced, and only when the page has a store (persist runs on every change). */
    const snapshotState = () => {
      const t = tab();
      return {
        ...(prefsSync ? prefsSync.loadSaved() : {}), ...playbackPrefsNow(), clipId: t.tiles[0], time: t.frame / fps(),
        dismissals: notices ? notices.getDismissals() : saved.dismissals || {},
        subs: subs ? { track: subs.getState().track, delayMs: subs.getState().delayMs, sizePct: subs.getState().sizePct } : saved.subs,
      };
    };
    const persist = () => { if (prefsSync && storage && !disposed) prefsSync.scheduleSave(snapshotState()); };
    const playbackPrefsNow = () => ({ volume: prefs.volume, rate: prefs.rate, timeMode: prefs.timeMode, stepSize: prefs.stepSize });
    const stageEls = /** @type {any[]} */ ([]);
    const ownEl = (/** @type {string} */ tag, /** @type {string} */ cls) => {
      const x = doc.createElement(tag);
      x.id = cls;
      x.className = cls;
      x.hidden = true;
      stageEl.appendChild(x);
      stageEls.push(x);
      return x;
    };
    cleanups.push(() => { for (const x of stageEls.splice(0)) if (x.parentNode) x.parentNode.removeChild(x); });
    if (Tools) {
      const noticeEl = $('notice');
      if (noticeEl) {
        notices = Tools.createNoticeController({
          // create() routes Esc itself (escape: the banner after the panels), so the banner adds no key listener.
          doc: {
            createElement: (/** @type {string} */ t) => doc.createElement(t),
            get activeElement() { return doc.activeElement; },
            addEventListener() {}, removeEventListener() {},
          },
          win, noticeEl, playBtnEl: playBtn,
          reducedResHelper: W.VpeReducedResNotice || undefined, slowHelper: W.VpeSlowNotice || undefined,
          onAction: (/** @type {string} */ id, /** @type {any} */ detail) => postHost({ type: 'action', id, ...(detail || {}) }),
          onDismiss: () => persist(),
          onAnnounce: announce,
          dismissals: saved.dismissals,
        });
        cleanups.push(() => notices.dispose());
      }
      const calloutEl = $('capCallout');
      if (calloutEl && Tools.createCalloutController) {
        // The overlay engine (media/ui/floating.ts) puts it in the top layer next to the "Adding videos" button.
        const engine = () => /** @type {any} */ (W.VpeWebviewUi && W.VpeWebviewUi.positionAnchored ? W.VpeWebviewUi : null);
        callout = Tools.createCalloutController({
          doc, el: calloutEl, onAnnounce: announce,
          place: (/** @type {any} */ el) => {
            // At once above the button's right edge; the overlay engine then keeps it there (flip / shift / resize).
            const r = cmpBtn.getBoundingClientRect ? cmpBtn.getBoundingClientRect() : null;
            if (r && r.width) {
              el.style.left = `${Math.max(8, r.right - el.offsetWidth)}px`;
              el.style.top = `${Math.max(8, r.top - el.offsetHeight - 8)}px`;
            }
            const e = engine();
            if (!e) return undefined;
            e.showTopLayer(el);
            const stop = e.positionAnchored(cmpBtn, el, { placement: 'top-end', offset: 8 });
            return () => { stop(); e.hideTopLayer(el); };
          },
        });
        cleanups.push(() => callout.dispose());
      }
      const iw = env.inspectWidgets || {};
      insp = Tools.createInspectionController({
        doc, win, engine: toolEngine, host: hostPort,
        widgets: { ...iw, stats: iw.stats || $('stats') || ownEl('pre', 'stats') },
        // Compare: the tile under the pointer, else the one the panel shows.
        getActiveClip: () => (single() ? tab().tiles[0] : nudgeTarget()),
        getFrame: () => ({ frame: tab().frame, t: tab().frame / fps() }),
        onToast: toast,
        onSeek: (/** @type {number} */ sec) => tp.seek(Math.round(sec * fps())),
        onBeforeInspect: exactTool,
        isSingle: single,
        listen: false, // the page's key handler routes the tool keys (keyCommand has W and X, Esc has an order)
      });
      cleanups.push(() => insp.dispose());
      const subsEl = $('subs');
      if (subsEl) {
        subs = Tools.createSubtitleController({
          doc, win, subsEl, engine: toolEngine, host: hostPort,
          getClipId: () => tab().tiles[0],
          getTime: () => tab().frame / fps(),
          getPictureRect: () => {
            const t = tab();
            const { width, height } = stageSize();
            return typeof engine.pictureRect === 'function'
              ? picRect(t.tiles[0], width, height) : { x: 0, y: 0, w: width, h: height };
          },
          onToast: toast,
          onUpdate: () => { drawBar(); controls.refresh(); persist(); },
          onOpenPage: (/** @type {string} */ page) => {
            if (controls.view() === page) controls.close(true); else controls.show(page, tracksBtn || cogBtn);
          },
          saved: saved.subs,
        });
        cleanups.push(() => subs.dispose());
      }
      frameExport = Tools.createFrameExportController({
        win, engine: toolEngine, host: hostPort,
        getContext: (/** @type {any} */ clipId) => {
          const t = tab();
          const id = clipId !== undefined && t.tiles.includes(clipId) ? clipId : (t.clockId || t.tiles[0]);
          if (!id) return null;
          const f = shownOf(t, id).frame;
          const r = clipFps(id);
          return { clipId: id, frame: f, t: f / r, fps: r, compare: t.tiles.length > 1, page: env.page };
        },
        onToast: toast,
        onPause: () => tp.setPlaying(false),
        onBeforeSnapshot: exactTool,
        getRange: (/** @type {string} */ kind) => (kind === 'clipRange' ? ab.presentationRange() : ab.exportRange(fps(), tab().maxFrame + 1)),
        getClipRanges: clipRangesNow,
        onRefuse: () => { if (notices) notices.showClipRefusal({ syntheticTimes: true }); },
      });
      cleanups.push(() => frameExport.dispose());
    }
    /** The CC button: subtitles on / off, or Settings › Subtitles when there are none (media/player.js ccClick). */
    const ccClick = () => { if (subs) subs.ccClick(); else controls.toggle('subs', tracksBtn); };
    /** A click on the picture with the pixel inspector on copies the pixel under it (picture coordinates). */
    const pickPixel = (/** @type {any} */ e, /** @type {string} */ id) => {
      const t = tab();
      const sr = stageEl.getBoundingClientRect();
      const { width, height } = stageSize();
      const pic = typeof engine.pictureRect === 'function'
        ? picRect(id, width, height) : { x: 0, y: 0, w: width, h: height };
      const c = /** @type {any} */ (engine.getClip(id) || {});
      const nat = typeof engine.naturalSize === 'function' ? engine.naturalSize(id) : { width: c.width || pic.w, height: c.height || pic.h };
      if (!(pic.w > 0 && pic.h > 0)) return false;
      const x = Math.floor(((e.clientX - sr.left - pic.x) / pic.w) * nat.width);
      const y = Math.floor(((e.clientY - sr.top - pic.y) / pic.h) * nat.height);
      return insp.pickAt(x, y);
    };

    // ---- lifecycle (media/player-ui-lifecycle.js): prefs sync, frame links / resume, rail handoff, overlay ----
    if (Life) {
      /** Without a store the prefs still sync between tabs; nothing is written. */
      let mem = {};
      const memStore = { getState: () => mem, setState: (/** @type {any} */ s) => { mem = s; } };
      prefsSync = Life.createPrefsSync({
        win, host: hostPort, storage: storage || memStore,
        // Another tab changed a shared pref: apply it quietly (drawBar's publish then finds nothing new).
        onApplyPlaybackPrefs: (/** @type {any} */ p) => {
          if (p.timeMode !== undefined) prefs.timeMode = p.timeMode;
          if (p.stepSize !== undefined) prefs.stepSize = p.stepSize;
          /** @type {any} */
          const shared = {};
          if (p.volume !== undefined) shared.volume = p.volume;
          if (p.rate !== undefined) shared.rate = W.VpeControls.clampRate(p.rate);
          if (session) inSession(() => session.handleHostEvent({ type: 'prefs', prefs: shared }), { kind: 'prefs' });
          else { Object.assign(prefs, shared); render({ kind: 'prefs' }); }
          controls.refresh();
        },
        // VS Code's settings changed: the jump sizes, what the step buttons step, Live transcode.
        onApplyLivePrefs: (/** @type {any} */ p) => {
          if (p.jump) {
            for (const k of /** @type {const} */ (['arrow', 'shift', 'ctrl', 'wheel', 'wheelShift'])) {
              const v = p.jump[k];
              if (v === 'frame') JUMP[k] = 'frame';
              else if (Number(v) > 0) JUMP[k] = Number(v);
            }
          }
          if (p.stepButtons) stepButtons = p.stepButtons;
          if (p.transcode) prefs.transcodeMode = p.transcode;
          if (p.transcodeMaxBitrate !== undefined) prefs.transcodeMaxBitrate = p.transcodeMaxBitrate;
          if (p.transcodeResolution !== undefined) prefs.transcodeRes = p.transcodeResolution;
          drawBar();
          controls.refresh();
        },
      });
      prefsSync.seed(playbackPrefsNow());
      cleanups.push(() => { if (storage) prefsSync.saveNow(snapshotState()); prefsSync.dispose(); });
      gotoResume = Life.createGotoAndResume({
        // A frame link opens paused on its frame (1-based in links, 0-based in the state).
        onSeek: (/** @type {any} */ g) => tp.seek('frame' in g ? g.frame - 1 : Math.round(g.time * fps()), { pause: true }),
        onSetLayout: (/** @type {string} */ m) => { if (!single()) act.layout(m); },
        onToast: toast,
      });
      railCtl = Life.createRailHandoffController({
        host: hostPort, rail, autoplayNext: transport.autoplayNext,
        onSetAutoplay: (/** @type {string} */ m) => setOnEnd(m, { silent: true }),
        onPlayFromStart: () => {
          if (session) { run([{ type: 'seekFrame', frame: 0 }, { type: 'play' }]); return; }
          const base = S.seekFrame(ws, 0);
          commit(S.getTab(base).playing ? base : S.togglePlay(base));
        },
      });
      if (env.railCarry) railCtl.adoptCarry(env.railCarry);
      const overlayEl = $('overlay'), messageEl = $('message'), hintEl = $('hint');
      if (overlayEl && messageEl && hintEl) {
        overlay = Life.createOverlayController({
          doc, overlayEl, messageEl, hintEl, actionEl: $('action') || undefined, host: hostPort, onAnnounce: announce,
        });
      }
      bridge = Life.createLifecycleBridge({
        win, host: hostPort,
        onPauseForTest: () => { if (!tab().playing) return false; tp.setPlaying(false); return true; },
        onToast: toast,
        onDispose: () => disposeAll(),
      });
      cleanups.push(() => bridge.dispose());
    }
    /** The tile size the host decodes for (native ffmpeg scales to it): the first cell, in device pixels. */
    let lastTileSizeKey = /** @type {string | null} */ (null);
    const tileNow = () => {
      const t = tab();
      const ui = S.deriveUi(t, stageSize());
      const c = ui.cells[0];
      if (!c) return null;
      const dpr = win.devicePixelRatio || 1;
      const pic = !ui.isMulti && typeof engine.pictureRect === 'function'
        ? picRect(c.clipId, c.w, c.h)
        : null;
      const w = Math.round((pic && pic.w > 0 ? pic.w : c.w) * dpr);
      const h = Math.round((pic && pic.h > 0 ? pic.h : c.h) * dpr);
      // Compare: each tile's own cell (a Spotlight's side tiles are smaller than its hero), so the host decodes every
      // native tile at its cell's size (src/unified-session.js keeps them per clip).
      const tiles = ui.isMulti
        ? ui.cells.map((/** @type {any} */ x) => ({ clipId: x.clipId, w: Math.round(x.w * dpr), h: Math.round(x.h * dpr) }))
        : undefined;
      return { w, h, n: ui.n, layout: ui.effectiveLayout, zoom: t.zoom, rate: prefs.rate, actual: t.picMode === 'actual', ...(tiles ? { tiles } : {}) };
    };
    /** Layout, size, zoom or speed changed: tell the host after a quiet spell. */
    const checkTileSize = () => {
      if (!bridge) return;
      const tile = tileNow();
      const key = tile ? JSON.stringify(tile) : '';
      if (key === lastTileSizeKey) return;
      lastTileSizeKey = key;
      if (tile) bridge.scheduleTileSize(tileNow, prefs.transcodeMode !== 'always');
    };
    /** The clip this single page shows: the rail learns its size once, a waiting handoff may apply, X-ray reloads. */
    let lastSeedId = /** @type {string | null} */ (null);
    const seedClip = () => {
      const t = tab();
      if (t.tiles.length !== 1 || t.tiles[0] === lastSeedId) return;
      lastSeedId = t.tiles[0];
      if (insp) insp.refresh({ clipChanged: true });
      if (!railCtl) return;
      const c = /** @type {any} */ (engine.getClip(lastSeedId) || {});
      const r = c.fps || fps();
      railCtl.resetClip();
      railCtl.seedSelf({ duration: (c.frames || t.maxFrame + 1) / r, width: c.width, height: c.height, codec: c.codec });
      railCtl.markReady();
    };

    /** Keys of the tool controllers: inspection (W, X with one video, Shift+X, Shift+I, { }, PageUp / PageDown) and subtitles. */
    const INSPECT_KEYS = new Set(['w', 'W', 'x', 'X', 'I', '{', '}', 'PageUp', 'PageDown']);
    const SUB_KEYS = new Set(['c', 'C', 'v', 'V', 'g', 'G', 'h', 'H']);
    const toolKey = (/** @type {any} */ e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) {
        // AltGr types { } on many layouts: the inspection controller accepts it.
        if (!(e.getModifierState && e.getModifierState('AltGraph'))) return false;
      }
      if (e.shiftKey && (e.key === 'C' || e.key === 'c') && !e.ctrlKey && !e.altKey) { act.copyLink(); return true; }
      if (insp && INSPECT_KEYS.has(e.key) && insp.handleKey(e)) { controls.refresh(); return true; }
      // C: subtitles on / off, or (no track yet) Settings › Subtitles to load a file; C again closes it.
      if (subs && single() && (e.key === 'c' || e.key === 'C') && !e.shiftKey) { subs.ccClick(); return true; }
      if (subs && single() && SUB_KEYS.has(e.key)) return subs.handleKey(e);
      return false;
    };

    // ---- keyboard shortcuts ----
    listen(env.keyTarget || doc, 'keydown', (/** @type {KeyboardEvent} */ e) => {
      // Typing in a field (the rail filter), a list box, or Space / Enter on a focused button: not player keys.
      if (W.VpeModes && W.VpeModes.ownsKey) { if (W.VpeModes.ownsKey(e)) return; } else {
        const t = /** @type {any} */ (e.target);
        if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      }
      // A tile drag took this Esc itself.
      if (e.key === 'Escape' && e.defaultPrevented) return;
      // Ctrl / Cmd keys the shared table leaves to VS Code, except the player's own: ←/→ jump, C copy, G go to.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const k = e.key;
        let used = false;
        if (k === 'ArrowLeft' || k === 'ArrowRight') { jumpBy(JUMP.ctrl, k === 'ArrowLeft' ? -1 : 1); used = true; }
        else if (k === 'c' || k === 'C') { act.copyFrame(); used = true; }
        else if (k === 'g' || k === 'G') used = act.gotoBox() !== false;
        if (used) { e.preventDefault(); return; }
      }
      if (toolKey(e)) { e.preventDefault(); return; }
      const altGr = !!(e.getModifierState && e.getModifierState('AltGraph'));
      if (runKey(e, keyTable, { altGr })) { e.preventDefault(); return; }
      if (zen && e.key === 'Escape') zen.onKey(e);
    });

    // ---- drag & drop a video file onto the player to compare ----
    const dropHintEl = $('dropHint');
    let dragDepth = 0;
    const hasDropUri = (/** @type {any} */ dt) => {
      // URLs and image sequences compare with nothing (the host refuses too): no hint, the drop goes on to VS Code.
      const fileOnly = tab().tiles.every((/** @type {string} */ id) => {
        const c = /** @type {any} */ (engine.getClip(id) || {});
        return (c.sourceKind || c.kind || 'file') === 'file';
      });
      if (!fileOnly || !dt || !dt.types) return false;
      const types = Array.from(dt.types);
      return types.includes('text/uri-list') || types.includes('application/vnd.code.uri-list') || types.includes('resourceurls');
    };
    const dropUris = (/** @type {any} */ dt) => {
      if (!dt || typeof dt.getData !== 'function') return [];
      const out = /** @type {string[]} */ ([]);
      for (const k of ['application/vnd.code.uri-list', 'text/uri-list']) {
        const raw = dt.getData(k);
        if (!raw) continue;
        for (const line of String(raw).split(/\r?\n/)) {
          const s = line.trim();
          if (s && !s.startsWith('#') && !out.includes(s)) out.push(s);
        }
      }
      if (!out.length) {
        const raw = dt.getData('resourceurls');
        if (raw) {
          try {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) for (const u of arr) if (typeof u === 'string' && u && !out.includes(u)) out.push(u);
          } catch { /* ignore */ }
        }
      }
      return out;
    };
    listen(doc, 'dragenter', (/** @type {any} */ e) => {
      if (!hasDropUri(e.dataTransfer)) return;
      dragDepth++;
      if (dropHintEl) dropHintEl.hidden = false;
      e.preventDefault();
    });
    listen(doc, 'dragover', (/** @type {any} */ e) => {
      if (!hasDropUri(e.dataTransfer)) return;
      if (dropHintEl) dropHintEl.hidden = false;
      e.preventDefault();
    });
    listen(doc, 'dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth && dropHintEl) dropHintEl.hidden = true;
    });
    listen(doc, 'drop', (/** @type {any} */ e) => {
      dragDepth = 0;
      if (dropHintEl) dropHintEl.hidden = true;
      if (!hasDropUri(e.dataTransfer)) return;
      const uris = dropUris(e.dataTransfer);
      if (!uris.length) return;
      e.preventDefault();
      postHost({ type: 'compareDrop', uris });
    });

    // ---- the stage: one cell per tile, from deriveUi ----
    // Cells are kept per clip while the structure (single / multi, Split or not) holds, so a click lands mid-playback
    // and reorder, swap, dock and layout changes glide the same elements (FLIP) instead of rebuilding them.
    let lastCellsKey = '';
    /** @type {Map<string, { cell: any, cv: any, ov: any, stats: any, move: any, frEl: any, offEl: any, ovKey: string, statsKey: string }>} */
    const cellNodes = new Map();
    /** @type {any} */
    let addSlotNode = null;
    /** The pending single click of a tile (see DBLCLICK_MS). */
    let clickTimer = 0;
    const DBLCLICK_MS = 250;
    cleanups.push(() => { if (clickTimer) win.clearTimeout(clickTimer); });
    const NOT_A_TILE_CLICK = 'button, .tile-stats, #menu';

    /**
     * A click on the picture that only ends something: the release of a drag or pan, or a press that closed a panel
     * or a menu (their consumeDismiss: the press closed it before this click), or one that closes what is still open.
     * True when the click is used up; it then neither plays / pauses nor enlarges.
     */
    function dismissClick() {
      // Both are read (and reset) every time: a stale "dismissed" must not swallow a later click.
      const pressed = [controls, ctxMenu].map((x) => !!(x && typeof x.consumeDismiss === 'function' && x.consumeDismiss()));
      if (consumeDragClick()) return true;
      if (pressed.includes(true)) return true;
      if (controls.anyOpen() || ctxMenu.isOpen() || (tileMenu && tileMenu.isOpen())) {
        controls.closeAll(false); ctxMenu.close(false); if (tileMenu) tileMenu.close(); return true;
      }
      return false;
    }
    /** What on the stage is not the picture: its own controls, banners and boxes. */
    const NOT_THE_PICTURE = 'button, input, a, #notice, #goto, #splitter, #divider, #menu, #ctxmenu, .tile-stats';
    // One video: a click anywhere on the picture (the tile's canvas, the stage around a letterboxed picture, a
    // subtitle) plays / pauses at once (no double-click wait: the double-click is fullscreen), as media/player.js.
    listen(stageEl, 'click', (/** @type {any} */ e) => {
      if (!single()) return;
      if (e.target && e.target.closest && e.target.closest(NOT_THE_PICTURE)) return;
      if (dismissClick()) return;
      if (insp && insp.getState().inspector && pickPixel(e, tab().tiles[0])) return;
      act.playPause();
    });
    listen(stageEl, 'dblclick', (/** @type {any} */ e) => {
      if (!single()) return;
      if (e.target && e.target.closest && e.target.closest(NOT_THE_PICTURE)) return;
      act.fullscreen();
    });

    /** The clock frame at which tile `id` shows its frame `f` (shownOf the other way round). */
    function clockFrameOf(/** @type {any} */ t, /** @type {string} */ id, /** @type {number} */ f) {
      const off = S.getOffset(t, id);
      const r = clipFps(id);
      const offFrames = off.unit === 'ms' ? (off.v / 1000) * r : off.v;
      return Math.round(((f - offFrames) / r) * (t.fps || fps()));
    }

    /** The frame a tile shows at the clock frame (offset in frames or ms), and whether it is past either end. */
    let realised = /** @type {import('./playback/player').PlayerState | undefined} */ (undefined);
    function shownOf(/** @type {any} */ t, /** @type {string} */ id) {
      if (realised && id in realised.outOfRange) {
        return { frame: realised.shown[id] ?? realised.target[id] ?? 0, out: realised.outOfRange[id] };
      }
      const off = S.getOffset(t, id);
      if (typeof engine.shownFrame === 'function') {
        // The clock frame counts frames of the clock tile: its rate goes along (Compare may mix 24 and 60 fps).
        const r = engine.shownFrame(id, t.frame, off, t.fps || fps());
        if (r && r.frame !== null) return { frame: r.frame, out: !!r.outOfRange };
        const f = t.frame + (off.unit === 'ms' ? Math.round((off.v / 1000) * clipFps(id)) : off.v);
        return { frame: Math.max(0, f), out: true };
      }
      const f = t.frame + (off.unit === 'ms' ? Math.round((off.v / 1000) * clipFps(id)) : off.v);
      return { frame: Math.max(0, f), out: f < 0 || f > t.maxFrame };
    }

    /** One tile's overlay markup (Compare's pill, ⓘ, sound, remove, nudge, ▲ / ▼), as media/compare.js draws it. */
    function overlayHtml(/** @type {any} */ t, /** @type {any} */ r, /** @type {any} */ ui) {
      const id = r.clipId;
      const v = vid(id);
      const k = r.letter;
      const name = esc(clipName(id));
      const n = t.tiles.length;
      const side = r.role === 'split-a' ? 'L' : r.role === 'split-b' ? 'R' : '';
      const isHero = r.role === 'hero';
      const confirming = t.removeConfirmId === id;
      const statsOn = t.statsOpen.includes(id);
      const audio = hasAudio(id);
      const heard = audio && t.soundId === id && !prefs.muted;
      const isClock = t.clockId === id;
      const off = S.formatOffset(S.getOffset(t, id));
      const enl = isHero ? 'Back to grid' : 'Enlarge tile';
      let rm = '';
      if (n > 2 && confirming) rm = `<button type="button" class="tbtn rm confirm" data-act="remove" data-rm data-i="${v}" aria-label="Confirm remove ${name} from Compare" title="Click again to remove">Remove?</button>`;
      else rm = `<button type="button" class="tbtn rm" data-act="remove" data-rm data-i="${v}" aria-label="Remove ${k} from compare" title="${n > 2 ? 'Remove from compare' : 'Remove from compare (back to one video)'}">${ICONS.close}</button>`;
      const top = side ? '' : `<div class="tile-top-acts"><button type="button" class="tbtn" data-act="enlarge" data-enlarge data-i="${v}" title="${enl}" aria-label="${enl} ${k}">${isHero ? ICONS.collapse : ICONS.expand}</button>${rm}</div>`;
      const soundBtn = !audio
        ? `<button class="mute-mini no-audio" type="button" data-act="sound" data-i="${v}" aria-label="No audio track in ${k}" aria-disabled="true" title="No audio track">${ICONS.noAudio}</button>`
        : `<button class="mute-mini${heard ? ' on' : ''}" type="button" data-act="sound" data-i="${v}" aria-label="${heard ? `Mute ${k}` : `Sound from ${k}`}" aria-pressed="${heard}" title="${heard ? 'Mute' : `Sound from ${k}`}">${heard ? ICONS.sound : ICONS.muted}</button>`;
      const pill = `<div class="tile-bottom-pill pill ${side === 'R' ? 'right' : 'left'}${isClock ? ' clock' : ''}" data-zoom-drag="1">`
        + '<span class="zoom-grip" title="Drag here to reposition while zoomed" aria-hidden="true">⋮⋮</span>'
        + `<button class="pill-open" type="button" data-act="openVid" data-i="${v}" title="${name}: offset, clock, sound, replace, remove" aria-label="${k}: ${name}${isClock ? ', sets the clock' : ''}. Offset, clock and sound"><span class="ltr">${k}</span><span class="nm">${name}</span><span class="fr mono"></span></button>`
        + (side ? '' : `<button class="mute-mini${statsOn ? ' info-on' : ''}" type="button" data-act="info" data-i="${v}" aria-label="Toggle details for ${k}" aria-pressed="${statsOn}" title="Toggle clip details (mismatch highlighted)">${ICONS.info}</button>`)
        + soundBtn
        + '</div>';
      const nudge = `<div class="sync-pill nudge${side === 'R' ? ' right below' : side === 'L' ? ' left below' : ''}" role="group" aria-label="Offset of ${k}">`
        + `<button type="button" data-act="nudge" data-i="${v}" data-d="-1" aria-label="${k} earlier" title="Earlier (−)">−</button>`
        + `<button class="offv mono" type="button" data-act="openVid" data-i="${v}" title="Offset of ${k}" aria-label="Offset of ${k}: ${off.long}">${off.short}</button>`
        + `<button type="button" data-act="nudge" data-i="${v}" data-d="1" aria-label="${k} later" title="Later (+)">+</button>`
        + '</div>';
      void ui;
      return top + pill + nudge;
    }
    /** The facts overlayHtml() reads, as the Preact overlay's props. */
    function overlayProps(/** @type {any} */ t, /** @type {any} */ r) {
      const id = r.clipId;
      const audio = hasAudio(id);
      const off = S.formatOffset(S.getOffset(t, id));
      return {
        vid: vid(id), letter: r.letter, name: clipName(id), tileCount: t.tiles.length,
        side: r.role === 'split-a' ? 'L' : r.role === 'split-b' ? 'R' : '',
        isHero: r.role === 'hero', confirming: t.removeConfirmId === id, statsOn: t.statsOpen.includes(id),
        hasAudio: audio, heard: audio && t.soundId === id && !prefs.muted, isClock: t.clockId === id,
        offsetShort: off.short, offsetLong: off.long,
        icons: {
          close: ICONS.close, expand: ICONS.expand, collapse: ICONS.collapse, info: ICONS.info,
          sound: ICONS.sound, muted: ICONS.muted, noAudio: ICONS.noAudio,
        },
      };
    }
    function moveHtml(/** @type {any} */ t, /** @type {string} */ id) {
      const v = vid(id);
      const pos = t.tiles.indexOf(id);
      return [-1, 1].map((d) => {
        const label = `Move ${esc(clipName(id))} ${d < 0 ? 'earlier' : 'later'}`;
        const dis = pos + d < 0 || pos + d >= t.tiles.length ? ' disabled' : '';
        return `<button type="button" class="tbtn" data-act="move" data-i="${v}" data-d="${d}" aria-label="${label}" title="${label}"${dis}>${d < 0 ? ICONS.up : ICONS.down}</button>`;
      }).join('');
    }

    // One delegated click handler for every tile button: the overlays are rebuilt when their state changes.
    listen(cellsEl, 'click', (/** @type {any} */ e) => {
      const b = e.target && e.target.closest ? e.target.closest('[data-act]') : null;
      if (!b || !cellsEl.contains(b) || b.disabled) return;
      const id = idOfVid.get(Number(b.dataset.i));
      if (!id || !tab().tiles.includes(id)) return;
      e.stopPropagation();
      switch (b.dataset.act) {
        case 'enlarge': act.enlarge(id); break;
        case 'remove': act.removeClick(id); break;
        case 'nudge': act.nudge(id, Number(b.dataset.d)); break;
        case 'openVid': act.openTile(id); break;
        case 'info': act.toggleStats(id); break;
        case 'sound': act.setSound(id); break;
        case 'move': {
          const d = Number(b.dataset.d);
          const focused = Tiles ? Tiles.moveArrowHandlers.wasFocused(doc, b) : false;
          act.move(id, d);
          if (focused && Tiles) Tiles.moveArrowHandlers.refocus(cellsEl, vid(id), d);
          break;
        }
        default: break;
      }
    });

    function buildCells(/** @type {any} */ ui) {
      cellNodes.clear();
      addSlotNode = null;
      cellsEl.textContent = '';
      for (const r of ui.cells) {
        const cell = doc.createElement('div');
        const split = r.role.startsWith('split');
        cell.className = `cell${split ? ' split' : ''}`;
        cell.dataset.clip = r.clipId;
        cell.dataset.role = r.role;
        cell.dataset.tile = split ? 'split' : String(vid(r.clipId));
        if (r.role === 'split-b') cell.style.background = 'transparent';
        const cv = doc.createElement('canvas');
        cell.appendChild(cv);
        /** @type {any} */
        let ov = null, stats = null, move = null;
        if (ui.isMulti) {
          if (!split) {
            cell.appendChild(Object.assign(doc.createElement('div'), { className: 'cell-border' }));
            const ended = doc.createElement('div');
            ended.className = 'ended-ov';
            ended.innerHTML = '<span class="ended-badge">No frame (clip ended)</span>';
            cell.appendChild(ended);
            stats = doc.createElement('div');
            stats.className = 'tile-stats';
            cell.appendChild(stats);
          } else if (r.role === 'split-b') {
            const oor = doc.createElement('div');
            oor.className = 'oor';
            oor.hidden = true;
            oor.textContent = 'One side has no picture at this moment';
            cell.appendChild(oor);
          }
          ov = doc.createElement('div');
          ov.className = 'ov';
          cell.appendChild(ov);
          if (!split) {
            move = doc.createElement('div');
            move.className = 'move';
            cell.appendChild(move);
          }
        }
        // A tile's double-click enlarges it, so its single click waits out the double-click window: playback
        // never stutters pause → play before the enlarge. One video (and Split) play at once, as media/player.js.
        const enlargeable = ui.isMulti && !split;
        // One video: the stage's own click handler (pictureClick) takes it, wherever on the picture it lands.
        cell.addEventListener('click', (/** @type {any} */ e) => {
          if (!ui.isMulti) return;
          if (e.target && e.target.closest && e.target.closest(NOT_A_TILE_CLICK)) return;
          if (dismissClick()) return;
          if (!enlargeable) { act.playPause(); return; }
          if (clickTimer) win.clearTimeout(clickTimer);
          clickTimer = win.setTimeout(() => { clickTimer = 0; act.playPause(); }, DBLCLICK_MS);
        });
        cell.addEventListener('dblclick', (/** @type {any} */ e) => {
          if (!ui.isMulti) return;
          if (e.target && e.target.closest && e.target.closest(NOT_A_TILE_CLICK)) return;
          if (clickTimer) { win.clearTimeout(clickTimer); clickTimer = 0; }
          if (enlargeable) act.enlarge(r.clipId);
        });
        cellsEl.appendChild(cell);
        cellNodes.set(r.clipId, { cell, cv, ov, stats, move, frEl: null, offEl: null, ovKey: '', statsKey: '' });
      }
      if (ui.addSlot) {
        const slot = doc.createElement('div');
        slot.className = 'cell add';
        slot.innerHTML = '<button type="button" class="addcell">+ Add video</button>';
        // Clicking the empty space around the compact button still toggles play/pause like any tile.
        slot.addEventListener('click', (/** @type {any} */ e) => {
          if (e.target && e.target.closest && e.target.closest('button')) return;
          if (dismissClick()) return;
          act.playPause();
        });
        const b = slot.querySelector('button');
        if (b) b.addEventListener('click', (e) => { e.stopPropagation(); openPicker(); });
        cellsEl.appendChild(slot);
        addSlotNode = slot;
      }
    }

    function renderCells(/** @type {any} */ t, /** @type {any} */ ui) {
      stageEl.classList.toggle('sync-mode', t.syncMode && ui.isMulti);
      cellsEl.classList.toggle('dense', ui.n >= DENSE_FROM);
      // The structure: which clips, single or multi, Split or not, whether there is a "+ Add video" cell.
      // Split Wipe's two cells differ by side (split-b is drawn clipped, on top, with the "no picture" note), so a Swap
      // there builds them again in the new order; elsewhere the same cells glide to their new places.
      const split = ui.effectiveLayout === 'split';
      const key = `${ui.isMulti ? 1 : 0}|${split ? 1 : 0}|${ui.addSlot ? 1 : 0}|${(split ? t.tiles.slice() : t.tiles.slice().sort()).join(',')}`;
      if (key !== lastCellsKey) { lastCellsKey = key; buildCells(ui); }
      // A drag preview lays the cells out as the drop would (the state changes only on the drop).
      const lay = preview && ui.effectiveLayout !== 'split' ? S.deriveUi({ ...t, tiles: preview.order, dock: preview.dock, spotlightId: t.layout === 'spotlight' ? preview.order[0] : null }, stageSize()) : ui;
      const baseA = t.tiles[0] ? statsClip(t.tiles[0]) : null;
      const factsA = t.tiles[0] ? facts(t.tiles[0]) : null;
      for (const r of lay.cells) {
        const entry = cellNodes.get(r.clipId);
        if (!entry) continue;
        const real = ui.cells.find((/** @type {any} */ c) => c.clipId === r.clipId) || r;
        const lifted = preview && preview.video === vid(r.clipId);
        const at = lifted ? real : r;
        Object.assign(entry.cell.style, { left: `${at.x}px`, top: `${at.y}px`, width: `${at.w}px`, height: `${at.h}px` });
        entry.cell.style.transform = lifted && preview ? `translate(${preview.dx}px, ${preview.dy}px)` : (glide && glide.isActive() ? entry.cell.style.transform : '');
        entry.cell.style.zIndex = lifted ? '5' : '';
        entry.cell.dataset.letter = real.letter;
        // Letterboxing: the tile chrome hugs the picture as shown (media/compare.js --pic-l / -r / -t / -b).
        const pic = typeof engine.pictureRect === 'function'
          ? picRect(r.clipId, at.w, at.h)
          : { x: 0, y: 0, w: at.w, h: at.h };
        const inset = (/** @type {number} */ v) => `${Math.max(0, Math.round(v))}px`;
        entry.cell.style.setProperty('--pic-l', inset(pic.x));
        entry.cell.style.setProperty('--pic-t', inset(pic.y));
        entry.cell.style.setProperty('--pic-r', inset(at.w - pic.x - pic.w));
        entry.cell.style.setProperty('--pic-b', inset(at.h - pic.y - pic.h));
        if (r.role === 'split-a') {
          const px = Math.max(0, pic.x);
          const py = Math.max(0, pic.y);
          lastSplitPic = {
            x: at.x + px,
            y: at.y + py,
            w: Math.max(0, Math.min(at.w, pic.x + pic.w) - px),
            h: Math.max(0, Math.min(at.h, pic.y + pic.h) - py),
          };
        }
        const shown = shownOf(t, r.clipId);
        if (entry.ov) {
          const ovKey = [real.letter, real.role, t.tiles.length, t.removeConfirmId === r.clipId, t.statsOpen.includes(r.clipId),
            t.soundId === r.clipId, prefs.muted, t.clockId === r.clipId, JSON.stringify(S.getOffset(t, r.clipId)), t.tiles.indexOf(r.clipId)].join('|');
          if (ovKey !== entry.ovKey) {
            entry.ovKey = ovKey;
            const tileUi = /** @type {any} */ (globalThis).VpeWebviewUi;
            // The Preact overlay (media/ui/TileOverlay.tsx) once the UI bundle has run; Node's fake-DOM tests build the string.
            if (tileUi && typeof tileUi.renderTileOverlay === 'function') tileUi.renderTileOverlay(entry.ov, overlayProps(t, real));
            else entry.ov.innerHTML = overlayHtml(t, real, ui);
            if (entry.move) entry.move.innerHTML = moveHtml(t, r.clipId);
            entry.frEl = entry.ov.querySelector('.fr');
            entry.offEl = entry.ov.querySelector('.offv');
          }
          entry.cell.classList.toggle('confirming', t.removeConfirmId === r.clipId);
          if (entry.frEl) entry.frEl.textContent = shown.out ? '—' : `#${shown.frame}`;
        }
        if (entry.stats) {
          const open = t.statsOpen.includes(r.clipId);
          entry.cell.classList.toggle('show-stats', open);
          const statsKey = open ? `${real.letter}|${t.tiles[0]}` : '';
          if (statsKey !== entry.statsKey) {
            entry.statsKey = statsKey;
            if (open && Tiles && Grid) {
              const isA = t.tiles[0] === r.clipId;
              Tiles.renderTileStatsCard({
                doc, el: entry.stats, index: vid(r.clipId), clip: statsClip(r.clipId), facts: facts(r.clipId),
                baseClip: isA ? null : baseA, baseFacts: isA ? null : factsA, letter: real.letter, closeIcon: ICONS.close,
                grid: Grid, onClose: () => act.toggleStats(r.clipId), focusRoot: cellsEl,
              });
            } else entry.stats.textContent = '';
          }
        }
        if (r.role === 'split-b') {
          const oor = entry.cell.querySelector('.oor');
          if (oor) oor.hidden = !(shown.out || shownOf(t, t.tiles[0]).out);
        } else if (ui.isMulti) entry.cell.classList.toggle('ended', shown.out);
        engine.draw(entry.cv, r.clipId, shown.frame, {
          width: at.w,
          height: at.h,
          splitClipRatio: r.role === 'split-b' ? t.split : null,
          splitClipX: r.role === 'split-b' && lastSplitPic ? (lastSplitPic.x - at.x) + lastSplitPic.w * t.split : null,
          picMode: t.picMode, zoom: t.zoom, ...panFor(r.clipId, at.w, at.h),
        });
      }
      if (lay.addSlot && addSlotNode) {
        Object.assign(addSlotNode.style, { left: `${lay.addSlot.x}px`, top: `${lay.addSlot.y}px`, width: `${lay.addSlot.w}px`, height: `${lay.addSlot.h}px` });
      }
    }

    /** The bar's own state (prefs-driven parts that do not need the stage size). */
    function drawBar() {
      const t = tab();
      const multi = t.tiles.length > 1;
      if (rateBtn) {
        const sp = W.VpeControls.speedText ? W.VpeControls.speedText(prefs.rate) : `${prefs.rate}×`;
        rateBtn.textContent = sp;
        rateBtn.setAttribute('aria-label', `Speed ${sp}`);
      }
      // The reset badge only while the speed is not 1× (always visible then, so an off-normal speed is never missed).
      if (rateReset) rateReset.hidden = Math.abs(prefs.rate - 1) < 1e-6;
      if (picBtn && W.VpePicture) pictureButton(picBtn, W.VpePicture, t.picMode, multi ? 'all videos' : '');
      else if (picBtn) picBtn.dataset.mode = t.picMode;
      // CC: one video only, and (with the subtitle controller) only once the clip has a track; until then C and
      // ⚙ › Subtitles offer to load a file. Without the controller there are no tracks and CC stays off.
      if (tracksBtn) tracksBtn.hidden = multi || !!(subs && !subs.getCcButtonState().visible);
      if (tracksBtn && subs) {
        const cc = subs.getCcButtonState();
        tracksBtn.classList.toggle('on', cc.on);
        tracksBtn.setAttribute('aria-label', cc.label);
        tracksBtn.title = cc.title;
      } else if (tracksBtn) tracksBtn.classList.toggle('on', false);
      if (muteBtn) {
        const noAudio = !hasAudio(t.soundId);
        muteBtn.disabled = noAudio;
        if (volEl) volEl.disabled = noAudio;
        if (muteBtn.parentElement) muteBtn.parentElement.classList.toggle('no-audio', noAudio);
        if (noAudio) {
          muteBtn.classList.toggle('muted', true);
          muteBtn.removeAttribute('aria-pressed');
          muteBtn.setAttribute('aria-label', 'No audio track');
          muteBtn.title = 'No audio track';
        } else {
          muteBtn.classList.toggle('muted', prefs.muted);
          muteBtn.setAttribute('aria-pressed', String(prefs.muted));
          const from = multi ? ` (sound from ${letterOf(t, t.soundId)})` : '';
          muteBtn.setAttribute('aria-label', `${prefs.muted ? 'Unmute' : 'Mute'}${from}`);
          muteBtn.title = `${prefs.muted ? 'Unmute' : 'Mute'}${from}  M`;
        }
      }
      if (volEl) volEl.value = String(prefs.muted ? 0 : prefs.volume);
      if (prevSize && nextSize) W.VpeControls.drawStepBadges([prevSize, nextSize], W.VpeControls.stepSizeOf(stepPrefs()));
      if (setABtn && setBBtn) W.VpeControls.drawRangeButtons(setABtn, setBBtn, ab);
      if (abMarks && abA && abB) W.VpeControls.drawRangeMarks(abMarks, abA, abB, ab.marks(t.maxFrame / fps()));
      // Remote Live transcode status chip (#remoteLiveBtn): shows height, bitrate cap & ABR direction in remote windows.
      if (liveChipEl && typeof W.VpeControls.remoteChipState === 'function') {
        const tc = typeof /** @type {any} */ (engine).transcodeInfo === 'function'
          ? /** @type {any} */ (engine).transcodeInfo(t.clockId || t.tiles[0]) : null;
        const remote = !!(tc && tc.stream && tc.stream.linkAdaptive);
        const st = W.VpeControls.remoteChipState({
          remote, active: !!tc, height: tc && tc.transcode && tc.transcode.h, transcode: tc && tc.transcode,
        });
        liveChipEl.hidden = !st.visible;
        if (st.visible) {
          liveChipEl.textContent = st.text;
          liveChipEl.title = st.title;
          liveChipEl.setAttribute('aria-label', st.ariaLabel);
          liveChipEl.classList.toggle('adapting', !!st.adapting);
        }
      }
      // The other tabs follow a changed volume, speed, time format or step size (unchanged values post nothing).
      if (prefsSync) prefsSync.publishPlaybackPrefs(playbackPrefsNow());
      checkTileSize();
    }

    /** The folder capsule is a single-video control: hidden in Compare whatever the host's pos answer said. */
    function syncCapsule(/** @type {boolean} */ isMulti) {
      const folderCap = $('folderCap');
      if (folderCap && isMulti) folderCap.hidden = true;
      if (rail && typeof rail.setCompare === 'function') rail.setCompare(isMulti);
    }

    /** The Spotlight splitter on the band between the main tile and the strip, along the dock. */
    function drawSplitter(/** @type {any} */ t, /** @type {any} */ ui) {
      if (!splitterEl) return;
      splitterEl.hidden = !ui.showSplitter || !ui.splitter;
      if (splitterEl.hidden) return;
      const sp = ui.splitter;
      const horiz = sp.orientation === 'horizontal';
      splitterEl.classList.toggle('h', horiz);
      splitterEl.classList.toggle('v', !horiz);
      splitterEl.setAttribute('role', 'separator');
      splitterEl.setAttribute('tabindex', '0');
      splitterEl.setAttribute('aria-label', 'Spotlight size');
      // The bar is 8 px wider than the gap so it is easy to grab (compare-grid spotlightLayout).
      Object.assign(splitterEl.style, horiz
        ? { left: `${sp.x}px`, top: `${sp.y - 4}px`, width: `${sp.w}px`, height: `${sp.h + 8}px` }
        : { left: `${sp.x - 4}px`, top: `${sp.y}px`, width: `${sp.w + 8}px`, height: `${sp.h}px` });
      const pct = Math.round(t.heroRatio * 100);
      splitterEl.setAttribute('aria-orientation', horiz ? 'horizontal' : 'vertical');
      splitterEl.setAttribute('aria-valuemin', '10');
      splitterEl.setAttribute('aria-valuemax', '90');
      splitterEl.setAttribute('aria-valuenow', String(pct));
      splitterEl.setAttribute('aria-valuetext', `Spotlight ${pct}%`);
    }

    let lastSound = '';
    let lastCmpBtnKey = '';
    /**
     * Add mode with one video: a callout at the bar's "Adding videos" button (docs/DESIGN.md, Building blocks), once per
     * start of Add mode. Browse folder opens the Folder Rail (else the host's picker) and closes it; Stop adding ends Add
     * mode; × or a press outside closes it until Add mode starts again. Esc ends Add mode (escape), which closes it too.
     */
    let capCalloutSeen = false;
    function syncCaptureCallout(/** @type {boolean} */ want) {
      if (!callout) return;
      if (!want) {
        capCalloutSeen = false;
        callout.close();
        return;
      }
      if (capCalloutSeen) return;
      capCalloutSeen = true;
      callout.show({
        title: 'Adding videos',
        text: rail ? 'Open a video from the Explorer to add it, or browse this folder.' : 'Open a video from the Explorer to add it, or choose one here.',
        action: rail
          ? { label: 'Browse folder', title: 'Show the videos of this folder beside the picture', run: () => openPicker(), close: true }
          : { label: 'Choose video…', title: 'Pick a video to add', run: () => openPicker(), close: true },
        // Not close: true: ending Add mode closes it through render.
        secondary: { label: 'Stop adding', title: 'Stop adding videos to Compare (Esc)', run: () => act.capture() },
      });
    }
    function render(/** @type {{ skipCells?: boolean, kind?: Parameters<typeof notifyIntent>[0] }} */ opts = {}) {
      if (disposed) return;
      // A new stage size moves the shared picture view: the session measures it before the cells are drawn.
      if (session) syncViewport();
      notifyIntent(opts.kind);
      realised = env.playbackState?.();
      postCapture();
      syncNoticeContext();
      const t = tab();
      const { width, height } = stageSize();
      const ui = S.deriveUi(t, { width, height });

      if (!opts.skipCells) {
        lastSplitPic = null;
        renderCells(t, ui);
      }
      const c0 = ui.cells[0];
      const pic0 = c0 && typeof engine.pictureRect === 'function'
        ? picRect(c0.clipId, c0.w, c0.h)
        : null;
      const pannable = t.zoom > 1 || t.panX !== 0 || t.panY !== 0
        || !!(c0 && pic0 && t.picMode !== 'fit' && t.picMode !== 'stretch' && (pic0.w > c0.w + 0.5 || pic0.h > c0.h + 0.5));
      stageEl.classList.toggle('pannable', pannable);
      drawSplitter(t, ui);
      if (dividerEl) {
        dividerEl.hidden = !ui.showDivider;
        if (ui.showDivider) {
          const pic = lastSplitPic || { x: 0, y: 0, w: width, h: height };
          dividerEl.style.left = `${Math.round(pic.x + pic.w * t.split)}px`;
          dividerEl.style.top = `${Math.round(pic.y)}px`;
          dividerEl.style.height = `${Math.round(pic.h)}px`;
          dividerEl.style.bottom = 'auto';
          const pct = Math.round(t.split * 100);
          dividerEl.setAttribute('aria-valuenow', String(pct));
          dividerEl.setAttribute('aria-valuetext', `A ${pct}%, B ${100 - pct}%`);
        }
      }
      syncCaptureCallout(ui.showCaptureBanner);

      // Compare's layout buttons: Spotlight / Equal Grid (N >= 2), Split Wipe and Swap (N = 2).
      const layoutBtn = (/** @type {any} */ b, /** @type {boolean} */ show, /** @type {boolean} */ on) => {
        b.hidden = !show;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', String(on));
      };
      layoutBtn(spotBtn, ui.isMulti, ui.effectiveLayout === 'spotlight');
      layoutBtn(gridBtn, ui.isMulti, ui.effectiveLayout === 'grid');
      layoutBtn(splitBtn, ui.showSplitBtn, ui.effectiveLayout === 'split');
      swapBtn.hidden = ui.n !== 2;
      cmpPanelBtn.hidden = !ui.isMulti;
      if (cmpGroupEl) cmpGroupEl.hidden = !ui.isMulti;
      layoutBtn(syncBtn, ui.showSyncBtn, t.syncMode);
      cmpBtn.classList.toggle('cap-on', t.capture);
      cmpBtn.title = ui.captureTitle;
      cmpBtn.setAttribute('aria-pressed', String(t.capture));
      const cmpKey = `${t.capture ? 1 : 0}|${ui.captureLabel}`;
      if (cmpKey !== lastCmpBtnKey) {
        lastCmpBtnKey = cmpKey;
        cmpBtn.innerHTML = t.capture
          ? `<span class="cap-pulse"></span><span>${esc(ui.captureLabel)}</span>`
          : `${ICONS.compare}<span>${esc(ui.captureLabel)}</span>`;
      }

      const isLive = !ui.isMulti && !!(/** @type {any} */ (engine.getClip(t.tiles[0]) || {}).live);
      seekEl.disabled = isLive;
      seekEl.max = String(t.maxFrame);
      // While the seek bar is pressed or dragged it shows where the pointer is, not the decoder's last frame, and so does
      // the time: the UI moves on the input even when the seek waits for the release (thumbnails: the picture is held).
      const dragging = !!(seekDrag && seekDrag.dragging());
      if (!dragging) seekEl.value = String(t.frame);
      const at = dragging ? Math.max(0, Math.min(t.maxFrame, Number(seekEl.value) || 0)) : t.frame;
      const rd = timeReadout({
        f: at, t: at / fps(), dur: t.maxFrame / fps(), fps: fps(), nFrames: t.maxFrame + 1, mode: prefs.timeMode,
        live: isLive,
        fmtClock: clockText, fmtTimecode: W.VpeTime ? W.VpeTime.fmtTimecode : (/** @type {number} */ f) => String(f),
      });
      if (nowEl) nowEl.textContent = rd.now;
      if (durEl) durEl.textContent = rd.dur;
      // The seek slider speaks the clock tile's time (Compare: with its letter first).
      const letter = ui.isMulti ? letterOf(t, t.clockId) : undefined;
      // Empty (not hidden) with one video: the button's text is then the time alone.
      if (timeLetterEl) timeLetterEl.textContent = letter ? `${letter} ` : '';
      const aria = Input
        ? Input.formatSeekAria({ letter, timeText: clockText(at / fps()), durText: clockText(t.maxFrame / fps()), frame: at })
        : `${letter ? `${letter} ` : ''}${clockText(at / fps())} of ${clockText(t.maxFrame / fps())}, frame ${at + 1}`;
      seekEl.setAttribute('aria-valuetext', aria);
      if (timeEl) {
        const pos = `${letter ? `${letter} ` : ''}${clockText(at / fps())}, frame ${at + 1}`;
        timeEl.setAttribute('aria-label', `Position ${pos}. Click to change the format.`);
      }
      namePlaceholders();
      playBtn.classList.toggle('playing', t.playing);
      const playLabel = `${t.playing ? 'Pause' : 'Play'}${ui.isMulti ? ' all' : ''}`;
      playBtn.setAttribute('aria-label', playLabel);
      playBtn.title = `${playLabel}  Space`;
      drawBar();

      // The engine hears one tile (none while muted); with the session its engine routes the sound.
      const sound = `${prefs.muted ? '' : t.soundId}|${prefs.volume}|${prefs.muted}`;
      if (!session && sound !== lastSound) {
        lastSound = sound;
        if (typeof engine.setSoundSource === 'function') engine.setSoundSource(prefs.muted ? null : t.soundId);
        if (typeof engine.setVolume === 'function') engine.setVolume(prefs.volume, prefs.muted);
      }

      // The host learns about every change of this tab's videos (rail members, folder position).
      const key = tilesKey(S, t);
      if (key !== lastTilesKey && !session) {
        lastTilesKey = key;
        postHost({ type: 'tiles', tabId: t.id, tiles: t.tiles.slice(), current: t.tiles[0] });
      }
      syncCapsule(ui.isMulti);
      // Subtitles belong to the single player: the cue of the shown time over the picture.
      if (subs) { if (ui.isMulti) subs.dispose(); else subs.render(); }
      seedClip();
      persist();
      if (controls && controls.view && (controls.view() === 'cmp' || controls.view() === 'cmpVid') && !ui.isMulti) controls.close(false);
      if (tileMenu && !ui.isMulti && tileMenu.isOpen()) tileMenu.close();
      if (env.onChange) env.onChange(ws, ui);
    }

    // ---- playback clock: a decoder reports its frames and its end; without one (tickMs > 0) the page ticks ----
    /** The decoder presented `frame` (clock frames): the bar and the stage follow, nothing is told back. */
    function decoderFrame(/** @type {number} */ frame) {
      if (disposed || !Number.isFinite(frame)) return;
      const t = tab();
      const wrap = transport.abWrap(ab, frame / fps(), t.playing);
      if (session) {
        // Reaching B, the session goes back to A: the decoder hears that seek as a restart.
        inSession(() => session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0], frame }), wrap !== null ? { as: 'restart' } : {});
        return;
      }
      if (wrap !== null) { restartAt(Math.round(wrap * fps())); return; }
      commit(S.seekFrame(ws, frame), '', 'presentation');
    }
    /** Play again from clock frame `f`: the decoder stopped at its end, so it hears the seek and the play. */
    function restartAt(/** @type {number} */ f) {
      if (session) { run([{ type: 'seekFrame', frame: f }, { type: 'play' }], { as: 'restart' }); return; }
      commit(S.seekFrame(tab().playing ? ws : S.togglePlay(ws), f), '', 'restart');
    }
    /** The decoder paused by itself (its end, or decoding stopped) at `frame`: the session follows, the decoder hears nothing. */
    function endedAt(/** @type {number} */ frame) {
      const t = tab();
      if (session) {
        inSession(() => {
          session.execute({ type: 'pause' });
          session.handlePlaybackEvent({ type: 'frame', clipId: t.clockId || t.tiles[0], frame });
        }, { as: 'presentation' });
        return;
      }
      commit(S.seekFrame(t.playing ? S.togglePlay(ws) : ws, frame), '', 'presentation');
    }
    /**
     * What the end of the file does, by the session's rules (the ones its 'ended' event then carries out): a range
     * that loops (or A alone before the end) wins, then Loop; B alone on frame 0 or A on the last frame loop nothing.
     * @param {import('./playback/transport').EndReason} reason
     */
    function sessionEndAction(reason) {
      if (reason !== 'natural') return /** @type {const} */ ({ action: 'stopped' });
      const T = session.transport.peek();
      if (T.ab.endTarget !== null) return /** @type {const} */ ({ action: 'ab', to: T.ab.endTarget / T.fps });
      if (T.onEnd === 'loop') return /** @type {const} */ ({ action: 'loop', to: 0 });
      return /** @type {const} */ ({ action: 'end' });
    }
    /** @param {{ natural?: boolean, stopped?: boolean, reason?: import('./playback/transport').EndReason }} [o] */
    function decoderEnded(o = {}) {
      if (disposed) return 'none';
      const t = tab();
      const reason = transport.reportedReason(o);
      const decision = session ? sessionEndAction(reason) : transport.endAction(reason, prefs.onEnd, ab);
      if (decision.action === 'stopped') {
        if (t.playing) endedAt(t.frame);
        showStopped(t.frame);
        return 'stopped';
      }
      if ('to' in decision) {
        // The session takes the A–B range or Loop back (a seek even onto the frame it is at); the decoder restarts.
        if (session) inSession(() => session.handlePlaybackEvent({ type: 'ended', clipId: t.clockId || t.tiles[0], natural: true }), { as: 'restart' });
        else restartAt(Math.round(decision.to * fps()));
        return decision.action;
      }
      endedAt(t.maxFrame);
      if ((o.natural ?? true) && t.tiles.length === 1) {
        const clip = /** @type {any} */ (engine.getClip(t.tiles[0]) || {});
        const visible = vis ? vis.isVisible() : !doc.hidden;
        const isFile = clip.sourceKind !== 'url' && clip.kind !== 'url';
        if (railCtl) railCtl.onNaturalEnd({ visible, rate: prefs.rate, isFile, autoplayMode: prefs.onEnd });
        else if (rail && transport.autoplayNext({ visible, natural: true, rate: prefs.rate, file: isFile, mode: prefs.onEnd })) {
          rail.go(1, true);
        }
      }
      return 'end';
    }
    /** The notice for decoding that stopped at clock frame `f` (docs/notes/notifications.md); Retry plays on from there. */
    function showStopped(/** @type {number} */ f) {
      if (!notices) return;
      const sec = f / fps();
      const at = W.VpeTime && W.VpeTime.fmtClock ? W.VpeTime.fmtClock(sec, false) : clockFallback(sec);
      notices.show({
        kind: 'error', key: 'decodeStopped',
        text: `Playback stopped at ${at}: the video could not be played past this point. The file may be damaged or incomplete.`,
        action: { label: 'Retry', run: () => restartAt(f), close: true, title: `Try again to play from ${at}` },
      });
    }
    const tickMs = env.tickMs === undefined ? 0 : env.tickMs;
    if (tickMs > 0) {
      const timer = win.setInterval(() => {
        const t = tab();
        if (!t.playing) return;
        if (t.frame >= t.maxFrame || transport.abWrap(ab, t.frame / fps(), true) !== null) { decoderEnded(); return; }
        decoderFrame(t.frame + 1);
      }, tickMs);
      cleanups.push(() => win.clearInterval(timer));
    }
    if (typeof win.ResizeObserver === 'function') {
      const ro = new win.ResizeObserver(() => render());
      ro.observe(stageEl);
      cleanups.push(() => ro.disconnect());
    }
    listen(win, 'resize', render);

    // ---- host -> page ----
    function onHostMessage(/** @type {any} */ msg) {
      if (!msg || disposed) return;
      if (msg.type === 'rail') { if (rail) rail.onMessage(msg); syncCapsule(tab().tiles.length >= 2); return; }
      if (session && (msg.type === 'toast' || msg.type === 'capture')) { inSession(() => platform.receive(msg)); return; }
      if (msg.type === 'toast') {
        // The host may say how long (ms); else the toast's own default.
        const ms = Number(msg.ms);
        const text = String(msg.text || '');
        if (Number.isFinite(ms) && ms > 0) toast(text, Math.min(10000, Math.max(1, ms))); else toast(text);
        return;
      }
      // Capture changed in the host (Command Palette, Esc in VS Code, an editor switch): the banner and the Compare
      // button follow, and the change is not posted back (lastPostedCapture already says so).
      if (msg.type === 'capture') {
        const on = !!msg.on;
        lastPostedCapture = on;
        if (!!tab().capture !== on) { const r = S.toggleCapture(ws); commit(r.state, r.toast); }
        return;
      }
      if (msg.type === 'focusMode') { if (zen) zen.setActive(!!msg.active); return; }
      // F fell back to Zen Mode, which centers the video: the host asks once per window (docs/keys.md).
      if (msg.type === 'zenLayoutOffer') {
        if (notices) {
          notices.show({
            kind: 'zenLayout',
            text: 'Fullscreen uses VS Code\'s Zen Mode, which shows the video in a centered column. Fill the whole '
              + 'screen instead? This turns off Zen Mode\'s centered layout for all of VS Code.',
            action: { label: 'Fill the screen (all of VS Code)', id: 'zenFullWidth', close: true,
              title: 'Sets zenMode.centerLayout to false in your user settings' },
            settings: { label: 'Settings', id: 'zenLayoutSettings', title: 'Open the Zen Mode: Center Layout setting' },
            hide: { label: 'Keep centered', id: 'hideZenLayoutNotice', close: true, title: 'Keep the centered column and stop asking' },
          });
        }
        return;
      }
      if (msg.type === 'hideZenLayoutNotice') { if (notices) notices.hide('zenLayout'); return; }
      if (msg.type === 'setVisible') { if (vis) vis.setVisible(msg.visible !== false, msg.active !== false); return; }
      // A notice turned off in Settings: remembered, and closed if it shows (media/player.js).
      if (msg.type === 'hideReducedResNotice' || msg.type === 'hideSlowPlaybackNotice') {
        const kind = msg.type === 'hideReducedResNotice' ? 'reducedRes' : 'slowPlayback';
        if (notices) { notices.setDismissals({ ...notices.getDismissals(), [kind]: true }); notices.hide(kind); }
        persist();
        return;
      }
      if (msg.type === 'slowPlayback') {
        // The clip may have switched to Live transcode since the last render: the context first.
        syncNoticeContext();
        if (notices) notices.maybeShowSlowPlayback(msg);
        return;
      }
      if (prefsSync && prefsSync.onHostMessage(msg)) return;
      if (gotoResume && gotoResume.handleGotoMessage(msg)) return;
      if (railCtl && railCtl.onHostMessage(msg)) return;
      if (overlay && overlay.onHostMessage(msg, { started: false })) return;
      if (bridge && bridge.onHostMessage(msg)) return;
      if (subs && subs.onHostMessage(msg)) return;
      if (frameExport && frameExport.onHostMessage(msg)) return;
      const r = applyHostMessage(S, ws, msg, engine.getClip);
      if (r.handled) {
        // A video arrived: an error left over from the one before is gone.
        if (overlay && overlay.isShown()) overlay.hide();
        // Another tab of the page (the mock-up's tab strip) is outside the session: it takes that tab afterwards.
        if (!session) { commit(r.state, r.toast); return; }
        if (S.getTab(r.state).id !== tab().id) {
          // The session takes the incoming tab before anything (the toast) lets it copy its view into that tab.
          const prev = tab();
          ws = r.state;
          syncClock(prev);
          seedSession();
          render();
          if (r.toast) toast(r.toast);
          return;
        }
        sessionVideo(msg);
      }
    }

    /** openVideo / replaceTile / removeVideo through the session, plus what stays the page's: the position. */
    function sessionVideo(/** @type {any} */ msg) {
      const before = tab();
      // The page never shows no video (S.removeTile): the session would be left empty.
      if (msg.type === 'removeVideo' && before.tiles.length <= 1) return;
      let changed = false;
      inSession(() => {
        platform.receive(msg);
        const now = session.layout.peek().tiles.map((/** @type {any} */ x) => x.clipId);
        changed = before.tiles.join(',') !== now.join(',');
        // Folder navigation in the single player: the next video starts paused at its start.
        if (msg.type === 'openVideo' && msg.replace && before.tiles.length === 1 && !before.capture && changed) {
          session.execute({ type: 'pause' });
          session.execute({ type: 'seekFrame', frame: 0 });
        }
        // Autoplay "Play next in folder": the next one plays from its start; a manual Next keeps play / pause.
        if (msg.type === 'replaceTile' && changed && msg.autoPlay === true) {
          session.execute({ type: 'seekFrame', frame: 0 });
          session.execute({ type: 'play' });
        }
      });
      const after = tab();
      if (msg.type === 'replaceTile' && changed) {
        toast(`Replaced with ${msg.label || clipName(msg.newId)}`);
      } else if (msg.type === 'removeVideo' && changed) {
        toast(after.tiles.length === 1 ? 'Back to single video' : 'Removed from Compare');
      }
    }

    // The page is built: session changes draw from here on (what came before is copied in now).
    pageReady = true;
    if (session) {
      sessionDepth++;
      try { adoptCompare(); mirrorSession(); } finally { sessionDepth--; }
      engineBridge.take();
    }

    // ---- what a newly opened page shows first: a frame link, else the saved position of this video ----
    if (gotoResume) {
      const t0 = tab();
      gotoResume.applyOpenTarget({
        gotoCfg: env.goto, fragment: env.fragment,
        savedTime: saved.clipId === t0.tiles[0] ? saved.time : undefined, duration: t0.maxFrame / fps(),
      });
    }

    // ---- waiting for a frame: a seek, step or start that has not shown yet (docs/notes/seek-pending-feedback.md) ----
    /** When each tile began waiting (setLoading), by clip id. @type {Map<string, number>} */
    const loadingSince = new Map();
    /** Tiles whose spinner shows now: their wait passed LOADING_DELAY_MS. @type {Set<string>} */
    let loadingShown = new Set();
    // A wait the session's timer ended or passed its delay between ticks.
    onLoadingChange = () => { if (session && !disposed) showLoading(new Set(session.transport.peek().loading)); };
    const seekRowEl = seekEl && seekEl.parentElement;
    /**
     * The decoders of these tiles still work on the frame asked for (media/player-unified.js calls this every animation
     * frame while any decoder is busy, and once with none when they all settle). The position already moved at the
     * click; after LOADING_DELAY_MS of waiting the tile shows a spinner over its picture and the seek bar pulses, so a
     * slow seek (a remote link, a long GOP) never looks like a click that was lost.
     * @param {string[]} ids @param {number} [now]
     */
    function setLoading(ids, now = win.performance ? win.performance.now() : Date.now()) {
      if (session) {
        // The session times the waits (on this tick's clock) and says which tiles show a spinner.
        waitNow = now;
        try { inSession(() => session.handlePlaybackEvent({ type: 'waiting', clipIds: ids.slice() })); } finally { waitNow = null; }
        showLoading(new Set(session.transport.peek().loading));
        return;
      }
      const want = new Set(ids);
      for (const id of [...loadingSince.keys()]) if (!want.has(id)) loadingSince.delete(id);
      for (const id of want) if (!loadingSince.has(id)) loadingSince.set(id, now);
      showLoading(loadingAfter(loadingSince, now, LOADING_DELAY_MS));
    }
    /** The spinners of these tiles show (and the seek bar pulses). @param {Set<string>} shown */
    function showLoading(shown) {
      const same = shown.size === loadingShown.size && [...shown].every((id) => loadingShown.has(id));
      // Cells are rebuilt on layout changes: re-apply when a shown tile's cell lost its class.
      if (same && [...shown].every((id) => { const e = cellNodes.get(id); return !e || e.cell.classList.contains('loading'); })) return;
      loadingShown = shown;
      for (const [id, entry] of cellNodes) {
        const on = shown.has(id);
        entry.cell.classList.toggle('loading', on);
        if (on) entry.cell.setAttribute('aria-busy', 'true'); else entry.cell.removeAttribute('aria-busy');
      }
      if (seekRowEl) seekRowEl.classList.toggle('seeking', shown.size > 0);
    }

    function disposeAll() {
      if (disposed) return;
      disposed = true;
      for (const c of cleanups.splice(0)) c();
    }

    const controller = {
      render,
      onHostMessage,
      /** Run one action by name (the same table the keys, bar and menus use). */
      /** The headless session (media/dist/session-core.js), or null without it. */
      session: () => session,
      dispatch: (/** @type {string} */ name, /** @type {any[]} */ ...args) => {
        if (!dispatchTable[name]) throw new Error(`player-ui: unknown action ${name}`);
        return dispatchTable[name](...args);
      },
      actions: () => Object.keys(dispatchTable),
      getState: () => ws,
      setState: (/** @type {any} */ next, /** @type {'presentation' | 'prefs'} */ kind = 'prefs') => {
        const prevTab = tab();
        ws = next;
        if (!session) {
          if (kind !== 'presentation') ab.clear();
          render({ kind });
          return;
        }
        if (compareKey(tab()) !== sessionKey) { seedSession(); render({ kind }); return; }
        // The same videos: the position, play / pause and picture the caller set go to the session, committed as asked.
        const t = tab();
        const pictureSet = t.picMode !== prevTab.picMode || t.zoom !== prevTab.zoom || t.panX !== prevTab.panX || t.panY !== prevTab.panY;
        inSession(() => {
          const T = session.transport.peek();
          if (t.frame !== T.frame) {
            if (kind === 'presentation') session.handlePlaybackEvent({ type: 'frame', clipId: T.clockId || t.tiles[0], frame: t.frame });
            else session.execute({ type: 'seekFrame', frame: t.frame });
          }
          if (t.playing !== T.playing) session.execute({ type: t.playing ? 'play' : 'pause' });
          if (pictureSet) session.execute({ type: 'setPictureView', view: viewOf(t) });
        }, { as: kind, kind });
      },
      getPrefs: () => ({ ...prefs, picMode: tab().picMode, loop: prefs.onEnd === 'loop', abSet: ab.isSet() }),
      /** Whether the seek bar or the volume slider is being dragged (the test hooks' drag state). */
      dragState: () => ({ seek: !!(seekDrag && seekDrag.dragging()), volume: !!(volDrag && volDrag.dragging()) }),
      /** The clock video's decoder learnt its real fps / length: the seek bar, readout and stepping follow it. */
      syncClockMeta: () => {
        const before = ws;
        syncClock(null);
        if (session) {
          inSession(() => { for (const id of tab().tiles) session.handlePlaybackEvent({ type: 'clipInfo', clip: clipInput(id) }); },
            ws !== before ? { kind: 'change' } : {});
          return;
        }
        if (ws !== before) render();
      },
      setLoading,
      /** The tiles whose loading spinner shows (tests and the harness). */
      loading: () => [...loadingShown],
      /** A decoder clock (tickMs: 0) presented this clock frame: the UI follows as a presentation commit. */
      onDecoderFrame: (/** @type {number} */ frame) => decoderFrame(frame),
      /** A decoder clock reached its end: A-B wrap, Loop, or pause and Autoplay next. */
      onDecoderEnded: (/** @type {{ natural?: boolean, stopped?: boolean, reason?: import('./playback/transport').EndReason }} */ o) => decoderEnded(o),
      rail,
      controls,
      ctxMenu,
      tileMenu,
      ab,
      /** The tile gesture and input controllers (null without their widget modules), for tests and the harness. */
      parts: {
        glide, tileDrag, hover, seekHover, wheelPan, idle, zen, vis, gotoBox,
        notices, insp, subs, frameExport, prefsSync, gotoResume, railCtl, overlay, bridge,
      },
      dispose: () => disposeAll(),
    };
    // More than the contract (rail, controls, menus, ab), so checked as a value, not as a fresh literal.
    return /** @satisfies {UnifiedControllerApi} */ (controller);
  }

  /** A wait shorter than this shows nothing (a seek from memory lands in a frame or two): no flicker. */
  const LOADING_DELAY_MS = 150;
  /**
   * The tiles whose spinner shows: those waiting at least `delay` ms. Pure (Node-tested).
   * @param {Map<string, number>} since @param {number} now @param {number} delay
   */
  function loadingAfter(since, now, delay) {
    const out = new Set();
    for (const [id, t] of since) if (now - t >= delay) out.add(id);
    return out;
  }

  const api = {
    LOADING_DELAY_MS, loadingAfter,
    HOST_COMMANDS, PICTURE_MODES, TIME_MODE_NAMES, pickVideoMessage, defaultPrefs, keyCommand, keyAction, runKey, nextTimeMode, timeReadout,
    formatTime, bindButtons, stepBy, bindStepBadges, pinPercent, bindAbPins, pictureButton, copyInfoText, createContextMenu,
    createFolderRail, goNeighbour, spotlightRatioAt, spotlightKeyRatio, splitKeyRatio, splitRatioAt,
    bindSplitDivider, applyHostMessage, compareRows, create,
  };
  // checkJs: end

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else /** @type {any} */ (globalThis).VpePlayerUi = api;
})();
