// @ts-check
'use strict';
// Frame player: JPEG/PNG frames decoded by the browser, on a canvas. Used for MJPEG AVI and image
// sequences. Frame accurate by construction. A DecoderPort (media/playback/decoder-port.ts). The page
// (media/player-unified.js) gives it the canvas, the host channel, the clock and the page's live settings (rate,
// loop, volume) through createFramePlayer's `deps`, so a Node test can drive the class with stubs
// (test/unit/frame_player_test.js, test/unit/decoder_port_test.js).
(function () {
  const { clock: clockApi, decoderPort, timeline, transport } = typeof module === 'object' && module.exports
    ? require('./dist/playback-core')
    : /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis)).VpePlayback;
  // checkJs: start
  /**
   * @typedef {object} FramePlayerDeps
   * @property {any} canvas the page's #canvas
   * @property {{ postMessage: (m: any) => void }} vscode the host channel
   * @property {(...a: any[]) => void} log
   * @property {(text: string) => void} showMessage the overlay message ('' clears it)
   * @property {(blocked: boolean) => void} [onAudioBlocked]
   * @property {{ now: () => number }} [clock] the page's (default: performance.now)
   * @property {() => number} getRate
   * @property {() => boolean} [getLoop] the page's loop; without it, what setLoop() was given
   * @property {() => boolean} getMuted
   * @property {() => number} getVolume
   * @property {(player: any, info: import('./playback/transport').EndReport) => void} [onEnded] playback paused at the end (loop off)
   */

  /** @param {FramePlayerDeps} deps */
  function createFramePlayer(deps) {
    const { canvas, vscode, log, showMessage, getRate, getMuted, getVolume } = deps;
    const onEnded = deps.onEnded || (() => {});
    const clock = deps.clock || clockApi.createSystemClock();

    class FramePlayer {
      /**
       * @param {{ frames: number, fps: number, width?: number, height?: number, duration?: number }} meta
       * @param {ArrayBuffer | Uint8Array | Array<ArrayBuffer | Uint8Array> | null | undefined} [wav]
       */
      constructor(meta, wav) {
        this.meta = meta;
        this.n = meta.frames;
        this.fps = meta.fps;
        this.duration = this.n / this.fps;
        this.t = 0;
        this.runFrom = 0;
        this.gen = 0;
        this.playing = false;
        this.last = 0;
        /** @type {Map<number, any>} */ this.bitmaps = new Map();
        /** @type {Set<number>} */ this.inflight = new Set();
        // Which request each frame in flight belongs to: the host echoes req, so a reply to one from before a hide
        // cannot stand in for (or clear) the newer request for that frame.
        /** @type {Map<number, number>} */ this.asked = new Map();
        this.reqSeq = 0;
        this.shown = -1;
        this.shownCount = 0;
        this.disposed = false;
        this.hidden = false;
        // Bumped on hide and show: a picture decoded across one belongs to requests that are gone.
        this.epoch = 0;
        this.redraw = false;
        /** @type {{ gen: number, frame: number } | null} */ this.seekTo = null;
        this.loopSet = false;
        this.events = decoderPort.createPortEvents({ onListenerError: (e, event) => log(`DecoderPort ${event} listener failed: ${e}`) });
        this.audioPending = false;
        this.audioBlocked = false;
        this.ctx = canvas.getContext('2d');
        if (meta.width) { canvas.width = meta.width; canvas.height = meta.height; }
        canvas.hidden = false;
        /** @type {any} */ this.audio = null;
        // wav: one buffer, or the parts the host sent ahead in 'wavPart' messages.
        const wavParts = Array.isArray(wav) ? wav : wav ? [wav] : [];
        if (wavParts.some((b) => b.byteLength)) {
          this.audio = new Audio(URL.createObjectURL(new Blob(/** @type {any} */ (wavParts), { type: 'audio/wav' })));
          this.audio.preload = 'auto';
        }
        this.request(0);
      }

      loopOn() { return deps.getLoop ? deps.getLoop() : this.loopSet; }

      frameAt(t) {
        return timeline.frameAt(t, { fps: this.fps, frames: this.n }, { rounding: 'plain' });
      }
      currentFrame() { return this.frameAt(this.t); }
      currentTime() { return this.t; }
      isPlaying() { return this.playing; }

      play() {
        const restart = transport.playFrom({ atEnd: this.frameAt(this.t) >= this.n - 1,
          pending: false, start: 0 });
        if (restart !== null) { this.gen++; this.t = restart; }
        this.playing = true;
        this.runFrom = this.t; // Autoplay: how far playback ran before the end
        this.last = clock.now();
        this.syncAudio(true, true);
      }
      pause() {
        this.playing = false;
        if (this.audio) this.audio.pause();
      }
      beginScrub() {
        this.scrubbing = true;
        this.audio?.pause();
      }
      endScrub() {
        this.scrubbing = false;
        this.last = clock.now();
      }
      seekTime(t) { this.seekFrame(Math.floor(t * this.fps)); }
      seekFrame(i) {
        i = Math.max(0, Math.min(this.n - 1, i));
        this.gen++;
        this.seekTo = { gen: this.gen, frame: i };
        this.t = (i + 0.5) / this.fps;
        this.runFrom = this.t;
        this.syncAudio(true);
      }
      setRate() { this.syncAudio(true); }
      setVolume() {
        if (!this.audio) return;
        this.audio.muted = getMuted();
        this.audio.volume = getVolume();
        if (this.playing) this.syncAudio(false);
      }
      setLoop(loop) { this.loopSet = !!loop; }

      unlockAudio() {
        if (this.audioBlocked) this.syncAudio(true, true);
      }

      syncAudio(force, retryBlocked = false) {
        const a = this.audio;
        if (!a) return;
        a.playbackRate = getRate();
        a.muted = getMuted();
        a.volume = getVolume();
        if (this.scrubbing || this.hidden || !this.playing || this.t >= a.duration) { if (!a.paused) a.pause(); return; }
        if (force || Math.abs(a.currentTime - this.t) > 0.12) a.currentTime = this.t;
        if (!a.paused || this.audioPending || (this.audioBlocked && !retryBlocked)) return;
        this.audioPending = true;
        const report = (/** @type {boolean} */ blocked) => {
          this.audioPending = false;
          if (this.disposed || this.audioBlocked === blocked) return;
          this.audioBlocked = blocked;
          deps.onAudioBlocked?.(blocked);
        };
        void a.play().then(() => report(false), (/** @type {unknown} */ error) => {
          const denied = (error instanceof DOMException || error instanceof Error) && error.name === 'NotAllowedError';
          report(this.audioBlocked || denied);
        });
      }

      tick(now) {
        if (this.scrubbing || this.disposed) return;
        if (this.hidden) { this.last = now; return; }
        // The asked frame already on screen: landed there, before playback moves on.
        this.landSeek(false);
        // A listener may have closed or hidden it.
        if (this.disposed || this.hidden) return;
        if (this.playing) {
          this.t += (Math.min(250, now - this.last) / 1000) * getRate();
          if (this.t >= this.duration) {
            if (this.loopOn()) { this.gen++; this.t = transport.loopTime(this.t, 0, this.duration); this.syncAudio(true); }
            else {
              const report = transport.endReport('natural', this.duration, this.runFrom, true, false);
              this.t = (this.n - 0.5) / this.fps;
              this.pause();
              this.events.emit('end', { gen: this.gen, reason: report.reason, terminal: true, lastPts: this.duration });
              onEnded(this, report);
              if (this.disposed || this.hidden) return;
            }
          }
          this.syncAudio(false);
        }
        this.last = now;
        const target = this.frameAt(this.t);
        this.request(target);
        let drew = false;
        if (target !== this.shown || this.redraw) {
          const bmp = this.bitmaps.get(target);
          if (bmp) {
            if (canvas.width !== bmp.width || canvas.height !== bmp.height) {
              canvas.width = bmp.width;
              canvas.height = bmp.height;
              if (!this.meta.width) { this.meta.width = bmp.width; this.meta.height = bmp.height; }
            }
            this.ctx.drawImage(bmp, 0, 0);
            this.shown = target;
            this.shownCount++;
            this.redraw = false;
            drew = true;
            this.events.emit('picture', { pts: target / this.fps, frame: target, gen: this.gen, quality: 'full',
              width: bmp.width, height: bmp.height });
          }
        }
        this.landSeek(drew);
      }

      /** The pending seek lands with its first picture drawn, or on the asked frame when that is on screen. */
      landSeek(drew) {
        const s = this.seekTo;
        if (!s) return;
        if (s.gen !== this.gen) { this.seekTo = null; return; }
        if (this.redraw || !(drew || this.shown === s.frame)) return;
        this.seekTo = null;
        this.events.emit('seeked', { gen: s.gen, pts: this.shown / this.fps, frame: this.shown });
      }

      /** Asks the host for the frames to keep ahead of (and a few behind) the target; drops far ones. */
      request(target) {
        const loop = this.loopOn();
        const ahead = Math.max(6, Math.min(120, Math.ceil(this.fps * getRate() * 0.75) + 4));
        const want = [];
        for (let k = 0; k <= ahead; k++) {
          let i = target + k;
          if (i >= this.n) { if (!loop) break; i -= this.n; }
          if (!this.bitmaps.has(i) && !this.inflight.has(i)) want.push(i);
        }
        // Keep a few frames behind for stepping backwards.
        for (let k = 1; k <= 4; k++) {
          const i = target - k;
          if (i >= 0 && !this.bitmaps.has(i) && !this.inflight.has(i)) want.push(i);
        }
        if (!want.length || this.inflight.size > ahead * 2) return;
        const req = ++this.reqSeq;
        for (const i of want) { this.inflight.add(i); this.asked.set(i, req); }
        vscode.postMessage({ type: 'frames', indices: want, req });
        this.evict(target, ahead);
      }

      evict(target, ahead) {
        if (this.bitmaps.size < ahead * 3 + 30) return;
        const loop = this.loopOn();
        for (const [i, bmp] of this.bitmaps) {
          let d = i - target;
          if (loop && d < -this.n / 2) d += this.n;
          if (d < -20 || d > ahead * 2) { bmp.close(); this.bitmaps.delete(i); }
        }
      }

      /** @param {number} index @param {any} data @param {number} [req] the request it answers (a host that sends none: any) */
      onFrame(index, data, req) {
        const current = () => req === undefined || this.asked.get(index) === req;
        if (this.disposed || this.hidden || !current()) return;
        const epoch = this.epoch;
        createImageBitmap(new Blob([data])).then((bmp) => {
          if (this.disposed || epoch !== this.epoch || !current()) { bmp.close(); return; }
          this.inflight.delete(index);
          this.asked.delete(index);
          const old = this.bitmaps.get(index);
          if (old) old.close();
          this.bitmaps.set(index, bmp);
          if (this.shown < 0) showMessage('');
        }, (e) => {
          if (this.disposed || epoch !== this.epoch || !current()) return;
          this.inflight.delete(index);
          this.asked.delete(index);
          log(`frame ${index} failed to decode: ${e}`);
          if (this.shown < 0) showMessage(`Frame ${index + 1} could not be decoded.`);
        });
      }

      // ---- DecoderPort ----
      portFacts() {
        const frame = this.currentFrame();
        const presented = this.shown >= 0;
        // It draws its target once that picture has arrived and decoded: until then each tick looks again.
        const busy = !this.disposed && !this.hidden && (this.playing || this.redraw || this.shown !== frame);
        return {
          gen: this.gen, ready: false, reportsPictures: true, presented, shown: presented ? this.shown : null,
          shownCount: this.shownCount, frame, frames: this.n, playing: this.playing, phase: null, pendingSeek: false,
          stale: false, owesFrame: busy, busy, waitingPicture: false, loop: null,
        };
      }
      portInfo() {
        return { kind: 'frames', startT: 0, duration: this.duration, fps: this.fps, frames: this.n,
          width: this.meta.width || 0, height: this.meta.height || 0, hasAudio: !!this.audio, lossy: false };
      }
      onPort(event, cb) { return this.events.on(event, cb); }
      canServe(target) {
        const i = 'frame' in target ? target.frame : this.frameAt(target.pts);
        return this.bitmaps.has(i) || i === this.shown ? { cost: 'cached', ms: 0 } : { cost: 'decode' };
      }
      setOutputSize() { return false; }
      /** Hidden: no requests and no time; the bitmaps go (the host sends them again). */
      setHidden(h) {
        if (this.hidden === !!h) return;
        this.hidden = !!h;
        this.epoch++;
        if (h) {
          this.audio?.pause();
          for (const bmp of this.bitmaps.values()) bmp.close();
          this.bitmaps.clear();
          this.inflight.clear();
          this.asked.clear();
        } else {
          this.last = clock.now();
          this.redraw = true;
          this.syncAudio(true);
          this.request(this.frameAt(this.t));
        }
      }
      close() { this.dispose(); }

      dispose() {
        if (this.disposed) return;
        this.events.clear();
        this.disposed = true;
        this.pause();
        const audio = this.audio;
        this.audio = null;
        if (audio) {
          URL.revokeObjectURL(audio.src);
          audio.removeAttribute('src');
          audio.load();
        }
        for (const bmp of this.bitmaps.values()) bmp.close();
        this.bitmaps.clear();
        this.inflight.clear();
        this.asked.clear();
      }

      snapshotSource() { return canvas; }
      bufferedRanges() { return []; }
    }

    return FramePlayer;
  }

  const api = { createFramePlayer };
  const commonJs = /** @type {{ exports?: typeof api } | undefined} */ (
    // @ts-ignore The webview has no CommonJS globals.
    typeof module === 'undefined' ? undefined : module
  );
  if (commonJs) commonJs.exports = api;
  else /** @type {typeof globalThis & { VpeFramePlayer?: typeof api }} */ (globalThis).VpeFramePlayer = api;
  // checkJs: end
})();
