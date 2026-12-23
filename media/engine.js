/* global VpeCodecUtils, VpeDecoderBoot, ThumbService, VpeHdr, VpePlatform, VpeGlRenderer, VpeEngine */
// @ts-check
'use strict';

/* exported createEngine, matrixBySize */
const { GLRenderer, matrixBySize } = VpeGlRenderer;
const { taggedMatrix, h264Config, hdrLabel, toWebAudio, AUDIO_CODECS, speedText,
  nv12ToI420 } = VpeCodecUtils;
const { timeline, transport, clock: clockApi, decoderPort, EnginePortAdapter, AudioOutput, MediaClock, PcmQueue, keepInOrder,
  SharedAudioContext, TransportFsm, slowTilePolicy, audioDemand, sync: syncPolicy, FALLBACK_FPS, PtsLanding, pictureAfter, pictureCovering, coveredBack, PICTURE_PTS_SLACK_S } = /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis)).VpePlayback;
const { memFor, pictureArea, startupTimeline, mark } = VpeDecoderBoot;

// eslint-disable-next-line no-unused-vars
function createEngine(env) {
  const { DecodePipeline, EpochTracker, FollowerHoldTracker, FrameCopier, FrameStream, NativeRoute, PageRoute, PLAY_AHEAD_S, RemoteRoute, RendererVideoSink, SoundIntake,
    StepHistory, SubtitleCues, ThumbFeed, WebCodecsStage, WorkerWaits, contiguousAudioEnd, frameBytes } = VpeEngine;
  // The host belongs to whoever made it: a player closes only what it opened.
  const { host, canvas, log, showMessage, getState, setMuteUi, toast } = env;
  /** @type {any} */
  const clock = env.clock || clockApi.createSystemClock();
  const { bootDecoder, preload, takePreload, dropPreload } = VpeDecoderBoot.create(env);
  // Test hook: must match ffmpeg's gray output (BT.709 limited range) that test/vscode compares with.
  const sharpThumb = (vf, t) => {
    try {
      const w = Math.min(320, vf.displayWidth);
      const h = Math.min(180, vf.displayHeight);
      const cv = new OffscreenCanvas(w, h);
      const cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(vf, 0, 0, w, h, 0, 0, w, h);
      const px = cx.getImageData(0, 0, w, h).data;
      const y = new Uint8Array(w * h);
      for (let i = 0; i < y.length; i++) {
        y[i] = Math.round(16 + (0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2]) * 219 / 255);
      }
      let bin = '';
      for (let i = 0; i < y.length; i++) bin += String.fromCharCode(y[i]);
      return { t, w, h, x: 0, y: 0, size: [vf.displayWidth, vf.displayHeight], luma: btoa(bin) };
    } catch (e) { return { t, error: String(e && e.message || e) }; }
  };
  const SPEED_WARMUP_MS = 1500;
  const SPEED_SAMPLE_MS = 3000;
  const FAST_CODECS = new Set(['hevc', 'h264']); // only these honour skip_loop_filter
  const DECODE_STEPS = new Set(['more', 'seek', 'segment']);
  const SETUP_NOTICE_RATIO = 0.5;
  const onTracks = env.onTracks || (() => {});
  const isClock = env.isClock || (() => true);
  const isPriority = env.isPriority || isClock;
  const tileCount = env.tileCount || (() => 1);
  const aboutToPlay = env.aboutToPlay || (() => false);
  const onEnded = env.onEnded || (() => {});
  const wake = env.wake || (() => {});

  const RATE_WINDOW = 4000;
  // Hardware decoders stall when all their output surfaces are held.
  const GPU_FRAMES = 6;
  const RUN_GPU_FRAMES = 4;
  const PAUSED_AHEAD_S = 1.0;
  const wcFailed = new Set();
  // A Blob URL module and an AudioWorkletNode: the worklet sink; without them the buffer-source sink stays.
  const workletGlobals = () => (typeof AudioWorkletNode === 'function' && typeof Blob === 'function' && typeof URL === 'function'
    ? { Blob, URL, AudioWorkletNode } : null);
  class LibavPlayer {
    /** @param {any} meta @param {any} cfg @param {{ videoSink?: any }} [opts] videoSink: where pictures go instead of the canvas. */
    constructor(meta, cfg, opts = {}) {
      this.meta = meta;
      this.cfg = cfg;
      if (cfg.videoOnly) this.slowWarned = true;
      /** @type {(() => number) | null} */
      this.followerClock = null;
      /** @type {number | undefined} */
      this.frameBudget = undefined;
      /** @type {import('./engine/index').StepHistory | undefined} */
      this.ownStepHistory = undefined;
      this.fps = 0;
      this.n = 0;
      this.startT = null;
      this.queue = [];
      this.playing = false;
      this.pauseT = 0;
      this.shownT = null;
      this.shownStale = false;
      this.seekTarget = null;
      this.seekGoal = null;
      /** The step back whose pictures are not held, only timed. */
      this.timedOnly = null;
      /** A seek left the subtitles from before it unread. */
      this.subsOwed = false;
      /** Rises with every seek or step asked of the decoder; the decodes it makes for a step keep it. */
      this.portOp = 0;
      this.hold = null;
      this.tsSeen = [];
      canvas.hidden = false;
      if (cfg.noWebgl) throw new Error('WebGL2 is not available'); // test hook (VPE_NO_WEBGL)
      // Chromium allows 16 WebGL contexts per page: Compare's large grid shares one renderer.
      this.gl = env.createRenderer ? env.createRenderer(GLRenderer) : new GLRenderer(canvas);
      this.gl.setRotation(cfg.rotation || 0);
      this.gl.onUploaded = (buf) => this.recycleBuffer(buf);
      this.rotation = [90, 180, 270].includes(cfg.rotation) ? cfg.rotation : 0;
      // An injected sink gets every picture instead of the renderer, so the renderer hands no planes back to recycle.
      this.sinkInjected = !!opts.videoSink;
      this.sink = opts.videoSink || null;
      if (this.sinkInjected) this.sink.setRotation?.(this.rotation);
      this.wantPort = new EnginePortAdapter(this, (ack) => this.ports().emit('ack', ack));
      this.ac = null;
      this.rate = 1;
      this.loopEnabled = true;
      this.whenSlow = cfg.whenSlow === 'skip' ? 'skip' : 'every';
      this.initAudio();
      this.mem = memFor(cfg);
      this.started = this.start();
    }

    async start() {
      if (this.meta.native) {
        const native = host.native;
        if (!native) {
          // Later commands (a seek, a resize) must not throw.
          this.worker = { postMessage() {}, terminate() {} };
          showMessage('The decoder failed to start.', 'There is no native decoder here.');
          return;
        }
        this.cfg = { ...this.cfg, native: true };
        this.worker = this.nativeRoute().connect(native);
        mark('engine');
        log('engine: native ffmpeg backend');
        const hdr = await this.hdrStart();
        if (this.disposed) return;
        const view = pictureArea();
        this.worker.postMessage({ type: 'open', ...(hdr && hdr.on ? { hdr: true } : {}), ...(view ? { view } : {}),
          ...(this.wantsAudio === false ? { wantsAudio: false } : {}) });
        this.openSent = true;
        return;
      }
      try {
        mark('engine');
        this.boot = takePreload() || bootDecoder(this.cfg, this.mem);
        const d = await this.boot.promise;
        if (this.disposed) return;
        this.workerBlob = d.url; // kept: the pool starts more workers from it
        this.libavBlobs = d.libav;
        this.worker = d.worker;
        this.worker.onmessage = (e) => this.onWorker(e.data);
        this.worker.onerror = (e) => { log(`worker error: ${e.message} ${e.filename}:${e.lineno}`); showMessage('The decoder failed to start.', e.message); };
        mark('libavFetched');
        log(`engine: decoder ${d.preloaded ? 'preloaded' : 'loaded'} (worker source ${d.chars} chars)`);
        for (const m of d.queue) this.onWorker(m);
        if (d.error) this.worker.onerror(d.error);
      } catch (err) {
        if (this.disposed) { this.revokeBlobs(); return; }
        log(`engine start failed: ${err && err.stack || err}`);
        showMessage('The decoder failed to start.', String(err && err.message || err));
      } finally { this.boot = null; }
    }

    blockReader() {
      return this.blockCache ??= new VpePlatform.BlockCache({
        source: host.openBytes(this.meta.size), budget: this.mem.blocks,
        link: this.cfg.net ? 'net' : this.cfg.remote ? 'remote' : 'local', sharers: tileCount,
        send: (rid, message, transfer) => this.sendBlock(rid, message, transfer),
        log,
      });
    }

    onWorkerRead(pos, len, rid = 0) {
      if (!this.disposed) this.blockReader().read(pos, len, rid);
    }

    dropBlockReader(rid) { this.blockCache?.dropReader(rid); }

    async onWorker(m) {
      if (this.disposed) return;
      wake();
      this.ownWorkerWaits?.settle(m);
      switch (m.type) {
        case 'ready': mark('libavReady'); this.worker.postMessage({ type: 'open', size: this.meta.size }); break;
        case 'read': this.onWorkerRead(m.pos, m.len, m.rid); break;
        case 'readers': for (const rid of m.drop) this.dropBlockReader(rid); break;
        case 'streams': mark('streams'); await this.onStreams(m.info); break;
        case 'transport':
          this.route.receive(m);
          this.onNativeSize(m);
          this.refreshNativeFrame(true);
          break;
        case 'refresh': if (this.info && !this.hidden) this.refreshNativeFrame(); break;
        case 'size': this.onNativeSize(m); break;
        case 'transcodeInfo':
          if (this.info && m.transcode) {
            this.info.transcode = m.transcode;
            if (m.transcode.lossy !== undefined) this.nativeLossy = !!m.transcode.lossy;
            this.route.receive(m);
            this.noteRendition();
            env.onMeta(this);
          }
          break;
        case 'configured': mark('configured'); this.onConfigured(m); break;
        case 'batch': case 'fillBatch': case 'sharpFrame': case 'quickFrame': case 'link': this.route.receive(m); break;
        case 'seeked':
          if (m.gen === this.gen) {
            // Order matters: the route feeds held packets in unasked, then pump sends the one next request.
            this.pipeline().answered();
            this.skipping = false;
            this.route.seeked(m);
            this.pump();
          }
          break;
        case 'subs': this.subtitleCues().receive(m); wake(); break;
        case 'subLead': if (m.gen === this.gen && !m.done) { this.subsOwed = true; this.pump(); } break;
        case 'videoMode': this.onVideoMode(m); break;
        case 'videoReread': this.onVideoReread(m); break;
        case 'audioReread': this.onAudioReread(m); break;
        case 'log': log(m.msg); break;
        case 'error':
          if (m.where === 'rereadAudio') { log(`worker rereadAudio error: ${m.message}`); this.onAudioReread({ gen: m.gen, rewound: false }); break; }
          // A reply to an older request (the worker stamps its gen) neither counts nor shows.
          if (DECODE_STEPS.has(m.where) && m.gen !== undefined && m.gen !== this.gen) break;
          this.loopCache = null;
          if (DECODE_STEPS.has(m.where) && this.decodeError(m)) break;
          if (m.where === 'open' || m.where === 'init') {
            this.ports().emit('error', { gen: this.gen, where: m.where, message: String(m.message), fatal: true });
          }
          log(`worker ${m.where} error: ${m.message}`);
          if (m.where === 'open') showMessage('This file could not be opened.', 'It may be damaged or incomplete (for example a recording that was cut off before it finished), or not a video file.');
          else if (m.where === 'init') showMessage('The decoder could not be loaded.', m.message);
          this.pipeline().answered();
          if (m.where === 'rereadVideo') this.onVideoReread({ gen: this.gen, rewound: false });
          if (m.where === 'config' && this.pipeline().configured(String(m.message))) this.resumeInSoftware();
          if (m.where === 'videoMode') this.onVideoMode({ error: m.message });
          break;
      }
    }

    async onStreams(info) {
      if (this.cfg.videoOnly) info = { ...info, audio: null };
      this.info = info;
      if (!this.meta.duration && info.duration) this.meta.duration = info.duration;
      const v = info.video;
      const a = info.audio;
      let video = 'none';
      let audio = 'none';
      const dv = v && typeof VpeHdr !== 'undefined' ? VpeHdr.dolbyVision(v.dv) : null;
      if (dv && !dv.supported) {
        log(`unsupported: ${dv.label} (base layer compatibility ${dv.compat})`);
        showMessage(`Dolby Vision profile ${dv.profile} isn't supported.`, "This file has no HDR10, HLG or SDR base layer: its colours need Dolby's own decoder (profile 5 is used by streaming services). Dolby Vision profile 8 (and 7) files play, as HDR10 or HLG.");
        return;
      }
      if (info.native) {
        this.meta.width = v ? v.sourceWidth : 0;
        this.meta.height = v ? v.sourceHeight : 0;
        this.setHdrPeak((v && v.hdrPeak) || 0);
        this.setupHdr(v);
        this.updateNativeSize();
        if (v && v.fps) { this.fps = v.fps; this.n = info.duration > 0 ? Math.max(1, Math.round(info.duration * v.fps)) : 0; this.meta.fps = v.fps; this.meta.frames = this.n; this.tsSeen = new Array(40); env.onMeta(this); }
        this.nativeRoute().adopt(info);
        return;
      }
      if (v) {
        video = 'soft';
        let conf = null;
        if (v.codec === 'h264') conf = h264Config(v);
        else if (v.codec === 'vp8') conf = { codec: 'vp8', codedWidth: v.width, codedHeight: v.height };
        // WebCodecs frames in WebGL stay PQ/HLG in BT.2020, not tone-mapped (Edge 2026-11): HDR goes to software.
        this.setHdrPeak(v.hdrPeak || 0);
        const skipped = conf && (v.colorTrc === 16 || v.colorTrc === 18) ? 'HDR, exact tone mapping' : null;
        if (skipped) log('HDR video: decoded in software for tone mapping');
        this.setupHdr(v);
        if (conf && await this.webCodecs().supportsVideo(conf, skipped)) { video = 'webcodecs'; this.webCodecs().useVideo(conf); }
        this.meta.width = v.width;
        this.meta.height = v.height;
        const dur = this.meta.duration || 0;
        const stated = v.fps > 0 ? v.fps : v.frames > 0 && dur > 0 ? v.frames / dur : 0;
        if (stated > 0 && dur > 0 && !this.fps) this.setFrameRate(stated);
      }
      if (a) {
        const r = await this.audioConfig(a);
        audio = r.mode;
        if (r.conf) this.webCodecs().useAudio(r.conf);
        this.audioId = a.id === undefined ? null : a.id;
      }
      this.meta.label = `${v ? v.codec : 'no video'}${a ? ` + ${a.codec}` : ''}${hdrLabel(v, this.hdrOutput)} · decoded: video ${video === 'webcodecs' ? 'by the GPU (WebCodecs)' : video === 'soft' ? 'by the built-in decoder' : '–'}, audio ${audio === 'webcodecs' ? 'WebCodecs' : audio === 'soft' ? 'built-in decoder' : '–'}`;
      if (info.remoteStream) {
        this.remoteStream = true;
        const { label, lossy } = this.remoteRoute().adopt(info, this.cfg.packetCacheMB);
        this.meta.label = label;
        this.nativeLossy = lossy;
      }
      log(`streams: ${JSON.stringify({ v: v && { c: v.codec, w: v.width, h: v.height, fmt: v.format }, a: a && { c: a.codec, sr: a.sampleRate, ch: a.channels }, dur: info.duration })} -> video ${video}, audio ${audio}`);
      if (!this.disposed) this.worker.postMessage({ type: 'config', video, audio, deep: !!this.gl.norm16 });
    }

    /** How to decode the sound track `a`: with WebCodecs when it takes the codec here. */
    async audioConfig(a) {
      const codec = AUDIO_CODECS[a.codec];
      return codec ? this.webCodecs().chooseAudio(a, codec) : { mode: 'soft', conf: null };
    }

    webCodecs() {
      return (this.ownWebCodecs ??= new WebCodecsStage({
        codecs: globalThis,
        epochs: this.epochs(),
        onPicture: (t, vf) => {
          const fr = { t, vf, bytes: frameBytes({ vf }) };
          // Chromium can default untagged SD to BT.709 or miss a container-only tag: our shader converts instead.
          if (!this.noSpill && this.frameMatrix(vf) !== (taggedMatrix(vf.colorSpace && vf.colorSpace.matrix) || 709)) this.frameCopier().toMemory(fr);
          this.addFrame(fr);
        },
        onSound: (t, sampleRate, planes) => this.addAudio(t, sampleRate, planes),
        onPacketTime: (t) => this.trackTs(t),
        countedTime: (from, count) => timeline.countedTime(from, count, this.fps),
        onVideoOpened: () => { this.decodeRun = null; },
        onVideoRestarted: (from) => {
          this.loopCache = null;
          if (from === null || this.route.traits.hosted) return null;
          const gen = this.pipeline().beginReread(); // blocks pump and EOF until 'videoReread'
          this.worker.postMessage({ type: 'rereadVideo', gen, t: from });
          return { readTo: this.readVT };
        },
        onVideoToSoft: () => {
          this.loopCache = null;
          this.vmode = 'soft';
          this.pipeline().reconfigure();
          this.worker.postMessage({ type: 'config', video: 'soft', audio: this.amode, deep: !!this.gl.norm16 });
        },
        onAudioToSoft: () => this.switchSoundToSoftware(),
        audioCodec: () => this.info.audio.codec,
        hasFailed: (codec) => wcFailed.has(codec) || (this.cfg.wcFailed || []).includes(codec),
        onCodecFailed: (codec, reason) => {
          wcFailed.add(codec);
          host.report({ type: 'wcFailed', codec, reason });
        },
        now: () => performance.now(),
        wake,
        log,
      }));
    }

    // Read views of the stage: the statistics panel, the previews and the paused stills.
    get vdec() { return this.ownWebCodecs?.video ?? null; }

    get vconf() { return this.ownWebCodecs?.videoConfig ?? null; }

    get wcInfo() { return this.ownWebCodecs?.info ?? null; }

    onConfigured(m) {
      if (this.pipeline().configured()) { this.vmode = m.video; this.resumeInSoftware(); return; }
      this.vmode = m.video;
      this.amode = m.audio;
      this.noteRendition();
      if (m.videoError) log(m.videoError);
      if (m.audioError) log(m.audioError);
      if (this.vmode === 'none' && this.amode === 'none') {
        showMessage('This video uses a codec the built-in decoder does not include.', m.videoError || m.audioError || '');
        return;
      }
      if (this.info.video && this.vmode === 'none') showMessage('The picture uses a codec the built-in decoder does not include.', m.videoError || '');
      if (this.info.audio && this.amode === 'none') toast(`No sound: ${this.info.audio.codec} is not in the built-in decoder`);
      if (this.vmode === 'webcodecs') this.webCodecs().openVideo();
      if (this.amode === 'webcodecs') this.webCodecs().openAudio();
      this.ensureAudio();
      env.onReady(this);
      this.beginLoopCache();
      if (this.info.tracks) onTracks(this);
      this.pump();
    }

    resumeInSoftware() { this.noteRendition(); this.seekAbs(this.shownT !== null ? this.shownT : this.pauseT); }

    onAudioReread(m) {
      const done = this.soundIn().answer(m.gen, this.gen, !!m.rewound); if (!done) return;
      if (done.rewound) {
        this.pcm.clear();
        this.audioKeepUntil = undefined;
        this.ownWebCodecs?.reopenAudio();
        this.pipeline().rewound();
        this.readVT = undefined;
      } else log('the sound could not be read again; it continues where it was read to');
      this.pump();
    }

    onVideoReread(m) {
      const outcome = this.pipeline().rereadDone(m.gen, !!m.rewound);
      if (outcome === 'stale') return;
      if (outcome !== 'rewound') {
        log('the picture could not be read again after the decoder error; continuing at the next keyframe read');
        if (outcome === 'eof') { this.finishEof(); return; }
      }
      this.pump();
    }

    openGopToSoft() {
      if (!this.pipeline().switchToSoftware()) return; // no reads until videoMode
      log('open-GOP H.264: no IDR to start WebCodecs at; decoding the picture in software');
      this.webCodecs().giveUpVideo('open GOP, no IDR');
      this.worker.postMessage({ type: 'videoMode', video: 'soft' });
    }

    onVideoMode(m) {
      const pipe = this.pipeline();
      if (pipe.recovery.kind !== 'switching') return;
      if (!pipe.videoMode(m.video === 'soft', String(m.error || ''))) {
        log(`software video failed: ${m.error || ''}`);
        return;
      }
      this.vmode = 'soft';
      this.noteRendition();
      const t = this.seekTarget !== null ? this.seekTarget : this.shownT !== null && !this.playing ? this.shownT : this.now();
      this.seekAbs(t);
    }

    checkAudioLag() {
      if (!this.ownWebCodecs) return;
      const heard = this.amode === 'webcodecs' && this.playing && this.seekTarget === null && !this.route.traits.hosted;
      this.ownWebCodecs.checkAudioLag(heard ? { now: this.now(), end: this.pcm.end(), rate: this.rate } : null);
    }

    switchSoundToSoftware() {
      return this.workerWaits().run(async () => {
        if (this.disposed) return;
        this.loopCache = null;
        const now = this.now();
        this.webCodecs().closeAudio();
        const end = this.pcm.end();
        const from = end !== undefined ? Math.max(now, end) : now;
        this.audioKeepUntil = from;
        const reply = this.workerWaits().wait('audioSelected', 'selectAudio');
        this.worker.postMessage({ type: 'selectAudio', id: this.audioId, mode: 'soft', t: from });
        let r;
        try { r = await reply; } catch (e) { if (e && e.disposed) return; log(`sound to the built-in decoder failed: ${e && e.message || e}`); return; }
        if (this.disposed) return;
        this.amode = r.audio;
        this.webCodecs().useAudio(null);
        if (r.audioError) log(r.audioError);
        if (r.rewound) { this.pipeline().rewound(); this.catchUp = true; this.readVT = undefined; }
        this.pump();
      }).catch((e) => { if (!e || !e.disposed) throw e; });
    }

    // Lazy parts: the engine tests build players without the constructor.
    initAudio() {
      this.audioOutput = this.createAudioOutput();
    }

    get pcm() { return this.ownPcm || (this.ownPcm = new PcmQueue()); }

    soundIn() { return (this.ownSoundIn ??= new SoundIntake()); }

    /** The decoded sound (media/playback/pcm-queue.ts), oldest first. */
    get audio() { return this.pcm.chunks; }

    get transportFsm() { return this.ownFsm || (this.ownFsm = new TransportFsm(slowTilePolicy(this.cfg && this.cfg.onSlowTile))); }

    createAudioOutput() {
      return new AudioOutput(clock, {
        playing: () => this.playing,
        hidden: () => this.hidden,
        enabled: () => this.amode !== 'none',
        chunks: () => this.pcm.chunks,
        onRunning: () => wake(),
        onAutoplayMute: setMuteUi,
        beforeWakeEnds: () => {
          const held = this.now();
          return () => {
            if (this.playing && !this.disposed) this.anchor(held, 'wake');
            wake();
          };
        },
        stretch: () => {
          const Stretch = globalThis.TimeStretch;
          return Stretch && ((channels, sampleRate) => new Stretch({ channels, sampleRate }));
        },
        holdOnUnderrun: () => !this.followerClock && this.wantsAudio !== false,
        endT: () => (this.startT !== null && this.meta.duration ? (this.startT || 0) + this.meta.duration : Infinity),
        onBuffering: (held) => { this.transport({ type: held ? 'underrun' : 'refilled' }); },
      });
    }

    /**
     * Every start, stop and re-anchor of the sound goes through the transport state machine
     * (media/playback/transport-fsm.ts): only a seek lets sound already heard play again.
     * @param {import('./playback/transport-fsm').TransportEvent} e
     */
    transport(e) {
      const fx = this.transportFsm.dispatch(e);
      if (fx.mute !== null) this.audioOutput.setSilenced(fx.mute);
      if (fx.forgetHeard) this.audioOutput.forgetHeard();
      if (fx.stopAudio) this.audioOutput.stop();
      if (fx.anchor) this.anchor(fx.anchor.t, fx.anchor.why);
    }

    /** Same timeline, new anchor: what was heard is not heard again. */
    reanchor(t, why = 'seek') { this.transport({ type: 'reanchor', at: t, why }); }

    /** A jump the viewer asked for. */
    jumpTo(t) { this.transport({ type: 'seek', to: t, playing: !!this.playing }); }

    ensureAudio() {
      if (!this.info.audio || this.ac) return;
      // The page shares one AudioContext between its tiles (DecoderFactory); alone, the player owns one.
      if (env.audio) this.attachLease(env.audio());
      else this.attachAudio(new AudioContext({ latencyHint: 'playback' }));
      if (this.route.traits.resamples) this.worker.postMessage({ type: 'audioRate', rate: this.ac.sampleRate });
    }

    /** @param {any} ac a context this player owns: closed with it */
    attachAudio(ac) {
      this.attachLease(new SharedAudioContext({ create: () => ac, closeWhenEmpty: true, worklet: workletGlobals() }).lease());
    }

    /** @param {import('./playback/audio-sink').AudioLease} lease */
    attachLease(lease) {
      this.ac = lease.context;
      this.audioOutput.attach(lease);
    }

    get sources() { return this.audioOutput.sources; }
    get acWaking() { return this.audioOutput.waking; }

    audioBlocked() { return this.audioOutput.audioBlocked(); }
    unlockAudio() { this.audioOutput.unlock(); }

    onBatch(m) {
      wake();
      if (m.gen !== this.gen) return;
      // Only the producer's batch answers the request in flight; the page's own packets (m.local) answer none.
      if (!m.local) {
        this.pipeline().answered();
        this.videoEnd = !!(m.eof || m.videoEnd);
      }
      if (this.catchUp) {
        const items = this.amode !== 'none' ? m.audio.filter((it) => it.aid === undefined || it.aid === this.audioId) : m.video;
        const hi = items.reduce((x, it) => (it.t !== null && it.t > x ? it.t : x), -Infinity);
        if (m.eof || hi >= this.now() + 1) this.catchUp = false;
      }
      const keep = this.packetCache && !m.local ? this.packetCache : null;
      for (const it of m.video) {
        if (it.t !== null && it.t !== undefined && !(it.t <= this.readVT)) this.readVT = it.t;
        if (keep && it.kind === 'packet') keep.add(m.gen, it);
        if (it.kind === 'packet') {
          if (this.pipeline().rereading) continue;
          // Return, not continue: the software decoder re-reads this batch; its EOF must not clear the pending seek.
          if (this.ownWebCodecs?.decodeVideo(it) === 'open-gop') { this.openGopToSoft(); return; }
        } else if (it.kind === 'yuv') {
          const t = it.t === null ? timeline.countedTime(this.lastT || 0, 1, this.fps) : it.t;
          this.trackTs(t);
          this.addFrame({ t, yuv: it, bytes: it.data.byteLength });
        }
      }
      for (const it of this.soundIn().take(m.gen, m.audio, this.audioId)) {
        if (it.kind === 'packet') {
          this.ownWebCodecs?.decodeAudio(it);
        } else {
          const got = SoundIntake.decoded(it, this.audioKeepUntil);
          if (got) this.addAudio(got.t, got.sampleRate, got.planes, got.mask);
        }
      }
      if (m.eof) this.finishEof();
      this.pump();
    }

    finishEof() {
      this.pipeline().whenFlushed(this.ownWebCodecs?.flush() ?? [], (outcome) => {
        if (outcome === 'rewound') this.pump();
        if (outcome !== 'eof') return;
        if (!this.fps && this.tsSeen.length >= 3 && this.tsSeen.length < 24) this.measureRate();
        if (this.seekTarget !== null) {
          if (!this.playing && this.landTimed(this.timedOnly)) return;
          if (this.seekGoal && this.hold && !this.playing) this.landGoal(this.hold.t);
          this.insertHold();
          this.seekTarget = null;
          if (this.playing) this.reanchor(this.pauseT);
        }
        this.pump();
      });
    }

    /** Where the pictures and the sound come from: the one place that tells the producers apart. */
    get route() { return this.remoteStream ? this.remoteRoute() : this.cfg?.native ? this.nativeRoute() : this.pageRoute(); }

    pageRoute() { return (this.ownPageRoute ??= new PageRoute({ deliver: (m) => this.onBatch(m) })); }

    nativeRoute() {
      return (this.ownNativeRoute ??= new NativeRoute({
        openStream: (o) => FrameStream.open(o),
        post: (m) => this.worker.postMessage(m),
        gen: () => this.gen,
        onMessage: (m) => this.onWorker(m),
        onResize: () => this.refreshNativeFrame(false),
        deliver: (m) => this.onBatch(m),
        onAnswered: () => this.pipeline().answered(),
        onPicture: (fr) => {
          if (!this.firstShown) mark('nativeFrameReceived');
          this.addFrame(fr);
        },
        takesSound: (m) => this.soundIn().take(m.gen, [m], undefined).length > 0,
        onSound: (t, sampleRate, planes) => this.addAudio(t, sampleRate, planes),
        // The source size for untagged video, even when ffmpeg scales it down for transport.
        matrix: (v) => taggedMatrix(v.colorSpace) || matrixBySize(v.sourceWidth, v.sourceHeight),
        prepare: (w, h) => {
          mark('nativePrepareStart');
          this.gl.prepareNative(w, h);
          mark('nativePrepareEnd');
        },
        steps: () => ({
          shown: this.shownT, fps: this.fps || FALLBACK_FPS, budgetBytes: this.stepHistory().budgetBytes, frameBytes: frameBytes(this.shownFrame ?? this.lastShown),
          eligible: !this.hidden && this.scrubHeldT === undefined && this.vmode !== 'none',
        }),
        wake,
        log,
      }));
    }

    remoteRoute() {
      return (this.ownRemoteRoute ??= new RemoteRoute({
        epochs: this.epochs(),
        player: () => ({
          gen: this.gen, playing: !!this.playing, hidden: !!this.hidden || this.disposed, rate: this.rate, fps: this.fps || FALLBACK_FPS,
          startT: this.startT || 0, shownT: this.shownT, shownCount: this.shownCount || 0, seekTarget: this.seekTarget,
          settled: this.seekTarget === null && !this.shownStale && !this.pendingStep(), aboutToPlay: aboutToPlay(),
          sinceSeekMs: this.seekStartMs !== undefined ? Math.round(performance.now() - this.seekStartMs) : null,
          queuedTo: this.queue.length ? this.queue[this.queue.length - 1].t : null, videoEnd: !!this.videoEnd, hasSound: this.amode !== 'none',
          takesPackets: this.vmode === 'webcodecs', videoConfig: this.vconf, lossy: !!this.nativeLossy,
        }),
        stream: () => this.info?.remoteStream,
        stage: () => this.ownWebCodecs,
        codecs: globalThis,
        bootOpus: () => bootDecoder({ ...this.cfg, singleWorker: true }, this.mem),
        hooks: () => ({ bytesPerSecond: this.debugRemoteRate, soundCacheOff: this.soundCacheOff, warm: this.warmHook, fastFirst: this.fastFirstHook, quick: this.quickHook }),
        tile: () => ({ clock: !!isClock(), priority: !!isPriority() }),
        pace: (nowMs) => ({ fps: this.info.remoteStream.fps, decodeFps: this.decodeRate, late: this.behindUntil > nowMs }),
        post: (m) => this.worker.postMessage(m),
        deliver: (m) => this.onBatch(m),
        onAnswered: () => this.pipeline().answered(),
        pump: () => this.pump(),
        landOn: (t) => {
          this.seekTarget = this.pauseT = t;
          this.anchor(t);
        },
        keepSoundUntil: (t) => { this.audioKeepUntil = t; },
        frameAt: (t) => this.frameAt(t),
        present: (vf, picture) => this.present(vf, null, picture),
        onSharpShown: (t) => this.thumbFeed().capture(t),
        onPicture: (picture) => this.ports().emit('picture', picture),
        thumbnail: (vf, t) => (this.cfg.debug || env.debug ? sharpThumb(vf, t) : null),
        wake,
        now: () => performance.now(),
        rel: (t) => this.rel(t),
        log,
      }));
    }

    // Read and set by the debug probes; quickStats also by timeline.previewReady.
    get packetCache() { return this.ownRemoteRoute?.cache ?? null; }

    set packetCache(cache) { this.remoteRoute().cache = cache; }

    get sharp() { return this.ownRemoteRoute?.stills.pending ?? null; }

    get sharpStats() { return this.ownRemoteRoute?.stills.sharpStats; }

    get sharpThumb() { return this.ownRemoteRoute?.stills.sharpThumb ?? null; }

    get quickStats() { return this.ownRemoteRoute?.stills.quickStats; }

    get sharpOff() { return !!this.ownRemoteRoute?.stills.sharpOff; }

    set sharpOff(off) { this.remoteRoute().stills.sharpOff = off; }

    cancelSharp() { this.ownRemoteRoute?.stills.cancel(); }

    get nativeColour() { return this.ownNativeRoute?.colour; }

    get frameStream() { return this.ownNativeRoute?.link.current ?? null; }

    get ndvStats() { return this.ownNativeRoute?.link.stats ?? null; }

    set ndvStats(stats) { this.nativeRoute().link.stats = stats; }

    postView(view) {
      this.nextView = null;
      this.worker.postMessage({ type: 'view', ...view, ...(this.route.traits.viewTellsPlaying && this.playing ? { playing: true } : {}) });
    }

    onNativeSize({ width, height }) {
      if (!this.info?.video || !Number.isFinite(width) || !Number.isFinite(height)) return;
      Object.assign(this.info.video, { width, height });
      this.updateNativeSize();
      this.noteRendition();
      env.onMeta(this);
    }

    updateNativeSize() {
      const { label, lossy } = this.nativeRoute().describe(this.info, hdrLabel(this.info.video, this.hdrOutput));
      this.meta.label = label;
      this.nativeLossy = lossy;
    }

    refreshNativeFrame(recoverTransport = false, rel) {
      this.packetCache?.clear();
      this.ownStepHistory?.invalidate('params');
      this.noteRendition();
      const start = this.startT || 0;
      const end = this.meta.duration ? start + this.meta.duration - 0.5 / (this.fps || FALLBACK_FPS) : Infinity;
      const playhead = this.startT === null ? this.pauseT : this.now();
      const target = rel === undefined || this.startT === null ? playhead : start + rel;
      // A seek still in flight wins over the clock sample a resize brings: the resize must not cancel it.
      const t = this.seekTarget ?? Math.max(start, Math.min(target, end));
      this.seekAbs(t, this.playing, recoverTransport);
    }

    trackTs(t) {
      if (t === null || this.tsSeen.length >= 40) return;
      this.tsSeen.push(t);
      if (this.tsSeen.length >= 24) this.measureRate();
    }

    measureRate() {
      const rate = timeline.measureRate(this.tsSeen);
      if (rate) this.setFrameRate(rate.fps);
    }

    setFrameRate(fps) {
      const rate = timeline.rateAndCount(fps, this.meta.duration);
      this.fps = rate.fps;
      this.n = rate.frames;
      this.meta.fps = this.fps;
      this.meta.frames = this.n;
      env.onMeta(this);
    }

    addFrame(fr) {
      this.linkFrame(fr);
      const nowMs = performance.now();
      if (!this.rateFrom) this.rateFrom = nowMs;
      (this.rateWin = this.rateWin || []).push([nowMs, fr.t]);
      while (this.rateWin.length && nowMs - this.rateWin[0][0] > RATE_WINDOW) this.rateWin.shift();
      if (this.startT === null) {
        this.startT = fr.t;
        if (!this.playing) this.pauseT = fr.t;
        else if (this.seekTarget === null) { this.pauseT = fr.t; this.reanchor(fr.t); }
        this.ownSubtitleCues?.release();
      }
      this.lastT = fr.t;
      if (this.seekTarget !== null) {
        const goal = this.playing ? null : this.seekGoal;
        const d = goal ? goal.offer(fr.t) : timeline.landingDecision({ target: this.seekTarget, gen: this.gen, playing: this.playing,
          timing: { startT: this.startT, fps: this.frameNumberRate(), frames: this.n }, playbackFps: this.fps,
          land: this.seekLand, holding: !!this.hold }, fr);
        if (d.kind === 'drop') { this.release(fr); return; }
        // After this batch: its later pictures would otherwise land on the new seek.
        if (d.kind === 'extend') { this.release(fr); queueMicrotask(() => this.extendStep(goal, d.to)); return; }
        if (d.kind === 'wait' && d.back) {
          if (this.timedOnly === goal) { this.release(fr); return; }
          const run = this.holdRun || (this.holdRun = []);
          run.push(fr);
          if (run.length > goal.keep) this.stepHistory().keep(run.shift());
          this.hold = run[0];
          this.freeSurfaces();
          return;
        }
        if (d.picture === 'back' && this.timedOnly === goal) { this.release(fr); queueMicrotask(() => this.landTimed(goal)); return; }
        if (d.kind === 'wait') {
          if (this.hold) this.stepHistory().keep(this.hold);
          this.hold = fr;
          return;
        }
        const landed = (d.picture === 'held' ? this.hold : d.picture === 'back' ? this.holdRun?.[0] ?? fr : fr).t;
        if (d.picture === 'back') this.insertHold();
        else {
          if (d.picture === 'held') this.insert(this.hold);
          else {
            if (this.hold) this.stepHistory().keep(this.hold);
            if (d.clockTo !== undefined) this.pauseT = d.clockTo;
          }
          this.hold = null;
        }
        if (goal) this.landGoal(landed);
        this.seekTarget = null;
        // Landed when its picture is drawn (tick), not when decoded: a frame never shown is no landing.
        if (this.seekStartMs !== undefined) this.epochs().mark('landing');
        if (!this.playing) this.route.notify('landed');
        if (this.playing) this.reanchor(this.pauseT);
      }
      this.insert(fr);
      if (this.loopCache && this.keepLoopBytes(fr.yuv ? fr.yuv.data.buffer.byteLength : frameBytes(fr))) {
        this.loopCache.video.push(fr);
        if (fr.yuv) this.loopCache.buffers.add(fr.yuv.data.buffer);
        // Held VideoFrames can use up the decoder's surfaces before it reaches EOF.
        else this.frameCopier().toMemory(fr);
      }
      if (!this.playing || this.readAheadS() > PLAY_AHEAD_S) this.frameCopier().spill(this.queue);
    }

    // A VideoFrame clone holds the decoder's surface too.
    gpuFrames() {
      let n = this.queue.reduce((k, f) => k + (f.vf ? 1 : 0), 0);
      if (this.hold && this.hold.vf) n++;
      if (this.holdRun) for (const x of this.holdRun) if (x !== this.hold && x.vf) n++;
      if (this.lastShown && this.lastShown.vf) n++;
      return n + (this.ownStepHistory?.gpuFrames ?? 0);
    }

    frameMatrix(vf) {
      const v = this.info && this.info.video;
      const tag = v && taggedMatrix(v.colorSpace);
      if (tag) return tag;
      const fallback = matrixBySize(v ? v.width : vf.codedWidth, v ? v.height : vf.codedHeight);
      const frame = taggedMatrix(vf.colorSpace && vf.colorSpace.matrix);
      // A BT.709 frame alone cannot distinguish Chromium's default from a stream tag.
      return frame && frame !== 709 ? frame : fallback;
    }

    shownMatrix(display = false) {
      if (display && this.gl.hdr) return 709;
      const s = this.lastShown;
      if (s && s.yuv) return s.yuv.space || matrixBySize(s.yuv.width, s.yuv.height);
      if (s && s.vf) return this.frameMatrix(s.vf);
      const v = this.info && this.info.video;
      return v && taggedMatrix(v.colorSpace) || matrixBySize(v ? v.width : canvas.width, v ? v.height : canvas.height);
    }

    frameCopier() {
      return (this.ownFrameCopier ??= new FrameCopier({
        // Edge's hardware decoder stops after ~13 held frames.
        gpuRoom: () => GPU_FRAMES - (this.hold && this.hold.vf ? 1 : 0) - (this.lastShown && this.lastShown.vf ? 1 : 0) - (this.ownStepHistory?.gpuFrames ?? 0),
        matrix: (vf) => this.frameMatrix(vf),
        toI420: nv12ToI420,
        onResize: (fr, delta) => { if (this.loopCache?.video.includes(fr)) this.keepLoopBytes(delta); },
        onSettled: () => { this.freeSurfaces(); wake(); this.pump(); },
        log,
      }));
    }

    /**
     * The run of a step back can be longer than a hardware decoder has output surfaces: held on the GPU it stopped the
     * decoder for good. Its pictures move to memory; where they cannot, only their times are kept (landTimed).
     */
    freeSurfaces() {
      const run = this.holdRun;
      if (!run) return;
      this.frameCopier().spill(run, RUN_GPU_FRAMES);
      if (!this.noSpill || run.filter((f) => f.vf).length <= RUN_GPU_FRAMES) return;
      this.timedOnly = this.seekGoal;
      this.releaseHold();
    }

    /** Lands a step whose pictures could not be held: its picture's time is known now, so it alone is decoded again. */
    landTimed(goal) {
      const t = goal && goal === this.timedOnly && goal === this.seekGoal ? goal.backTo : null;
      if (t === null) return false;
      this.extendStep(goal, t, PtsLanding.cover(t, this.startT || 0));
      return true;
    }

    /** This clip's frames cannot be copied to memory: they stay on the GPU. */
    get noSpill() { return !!this.ownFrameCopier?.noSpill; }

    set noSpill(on) { this.frameCopier().noSpill = on; }

    insert(fr) {
      const q = this.queue;
      let i = q.length;
      while (i > 0 && q[i - 1].t > fr.t) i--;
      q.splice(i, 0, fr);
    }

    release(fr) { if (fr.vf) fr.vf.close(); }

    addAudio(t, sampleRate, planes, mask = 0) {
      if (!this.ac || !planes.length || !planes[0].length) return;
      planes = toWebAudio(planes, mask);
      const prev = this.pcm.last();
      const at = prev && Math.abs(t - (prev.t + prev.dur)) < 0.005 ? prev.t + prev.dur : t;
      const ps = this.playStart;
      if (ps && ps.soundReadyMs === undefined && at <= ps.from + 0.02 && at + planes[0].length / sampleRate > ps.from + 0.02) {
        ps.soundReadyMs = Math.round(performance.now() - ps.t0);
        this.notePlayStart();
      }
      const added = this.pcm.push(t, sampleRate, planes);
      if (added && this.loopCache && keepInOrder(this.loopCache.audio, added.chunk)) this.keepLoopBytes(planes.length * planes[0].length * 4);
    }

    pump() {
      if (this.scrubHeldT !== undefined || !this.pipeline().canRead || !this.worker || this.vmode === undefined) return;
      if (this.epochs().marked('local')) return;
      if (this.transportErrors?.stopped(this.gen)) return;
      const now = this.now();
      const { pausedAheadS } = this.route.traits;
      const videoUntil = pausedAheadS !== undefined && !this.playing ? now + pausedAheadS : undefined;
      if (videoUntil !== undefined && this.readVT >= videoUntil) return;
      const vAhead = this.queue.length ? this.queue[this.queue.length - 1].t - now : 0;
      const pending = this.ownWebCodecs?.videoQueue ?? 0;
      const bytes = Math.max(this.queuedBytes(), this.loopCache ? this.loopCache.bytes : 0) + this.keptBytes();
      const aEnd = this.pcm.end() ?? 0;
      const ahead = this.playing ? this.readAheadS() : this.fastDecoder() ? PAUSED_AHEAD_S : 3600;
      const gpuFull = this.vmode === 'webcodecs' && !this.playing && this.noSpill && this.gpuFrames() + pending >= GPU_FRAMES;
      // Only decoded frames count: a hardware decoder can hold its packets until it gets more.
      const needV = this.vmode !== 'none' && (this.queue.length + pending < 8 || vAhead < ahead) && bytes < this.budget() && pending < 30 && !gpuFull;
      const aStalled = this.vmode !== 'none' && this.readVT !== undefined && this.readVT > Math.max(aEnd, now) + 3;
      // Edge's AAC decoder releases sound at about real time: at 2x 500+ packets queued while the sound ran dry.
      const aInDecoder = this.amode === 'webcodecs' ? this.ownWebCodecs?.audioBacklog(Math.max(aEnd, now)) ?? 0 : 0;
      const needA = this.amode !== 'none' && this.wantsAudio !== false && this.info?.transcode?.audioMuted !== true && aEnd - now < 1.5 * Math.max(1, this.rate) && !aStalled && aInDecoder < 2 * Math.max(1, this.rate);
      // Sound running low reads on past a full picture budget, within a bounded overshoot and in small reads.
      const demand = audioDemand({ needAudio: needA, soundAheadS: aEnd - now, rate: this.rate, playing: !!this.playing, bytes, budget: this.budget() });
      if ((this.catchUp && !this.hidden) || ((needV || needA || this.seekTarget !== null) && bytes < this.budget()) || demand.read) {
        this.pipeline().request();
        // Measured: one packet per batch until the first picture cut 1080p HEVC's first frame from ~220 to ~135 ms.
        const limit = demand.read && !(bytes < this.budget()) ? demand.limit
          : this.vmode === 'soft' ? (this.firstShown && !this.cfg.largeGrid ? 96 * 1024 : 1) : !this.playing && this.firstShown ? 64 * 1024 : 384 * 1024;
        this.route.notify('read');
        const soundS = this.amode !== 'none' && this.wantsAudio !== false ? aEnd - now : Infinity;
        const aheadS = Math.max(0, Math.min((this.readVT ?? now) - now, soundS));
        this.worker.postMessage({ type: 'more', gen: this.gen, limit, aheadS, at: Math.max(0, now - (this.startT ?? now)), ...(videoUntil !== undefined ? { videoUntil } : {}) });
      } else this.leadSubs();
    }

    /** Paused with nothing else to read: the subtitles from before the last seek, which the picture did not wait for. */
    leadSubs() {
      if (!this.subsOwed || this.playing || this.seekTarget !== null || this.shownStale || this.hidden || this.shownT === null) return;
      this.subsOwed = false;
      this.worker.postMessage({ type: 'subLead', gen: this.gen, t: this.shownT });
    }

    fastDecoder() { return this.route.traits.hosted || this.vmode === 'webcodecs'; }

    /** Pictures that must stay on the GPU cannot wait there in numbers. */
    readAheadS() { return this.noSpill ? PLAY_AHEAD_S : this.route.traits.playAheadS; }

    // checkJs: start
    /** @param {number} budget */
    setBudget(budget) { this.frameBudget = budget; this.ownStepHistory?.sync(); }
    // checkJs: end

    budget() { return this.frameBudget ?? (this.hidden ? 0 : this.mem.frames); }

    syncState() {
      const { startT, shownT, pauseT, seekTarget, eof, gen } = this;
      return Object.freeze({
        startT, shownT, pauseT, seekTarget, nextQueuedT: this.queue[0]?.t ?? null, eof, gen, fps: this.fps || FALLBACK_FPS,
        shownCount: this.shownCount || 0,
        filling: !eof && startT !== null && (this.readVT ?? startT) - (shownT ?? startT) < (this.route.traits.startAheadS ?? 0),
        current: shownT !== null && (!this.shownStale || this.vmode === 'none'),
      });
    }

    beginLoopCache() {
      const dur = this.meta.duration;
      // Picture subtitles have their own bounded history and can need the worker to read them again.
      const bitmap = this.info?.tracks?.sub?.some((s) => s.id === this.subId && s.kind === 'bitmap');
      if (this.loop && !this.hidden && !this.route.traits.hosted && this.vmode !== 'none'
        && !bitmap && !this.fastUsed && !this.nonRef && !this.noSpill && !this.loopOverBudget && dur > 0 && dur <= 5) {
        this.loopCache = { video: [], audio: [], buffers: new Set(), bytes: 0 };
      }
    }

    keepLoopBytes(bytes) {
      const cache = this.loopCache;
      if (!cache) return false;
      cache.bytes += bytes;
      if (cache.bytes <= this.budget()) return true;
      this.loopCache = null;
      this.loopOverBudget = true;
      return false;
    }

    restartLoop(now, end) {
      this.loopWraps = (this.loopWraps || 0) + 1;
      const start = this.startT || 0;
      const cache = this.loopCache;
      if (!cache?.video.length || cache.video.some((fr) => !fr.yuv)) {
        this.seekAbs(start, true);
        return this.now();
      }
      if (!cache.ready) {
        cache.video.sort((a, b) => a.t - b.t);
        cache.ready = true;
        log(`loop: replaying ${cache.video.length} cached frames`);
      }
      // A new presentation, not a new request: Compare's followers resync on it (the worker is idle at EOF).
      this.epochs().nextPresentation();
      this.followerHold?.reset();
      this.shownStale = true;
      this.queue = cache.video.slice();
      this.pcm.replace(cache.audio);
      // Carry the sub-frame overshoot so display ticks don't lengthen every loop.
      const t = transport.loopTime(now, start, end);
      this.updateAudioLive(t);
      this.jumpTo(t);
      return t;
    }

    setHidden(h) {
      wake();
      if (h === !!this.hidden || this.vmode === undefined) return;
      this.hidden = h;
      if (h) this.route.notify('hide');
      if (h) this.thumbnailLeave(true);
      if (h && this.ac && !this.playing) this.audioOutput.restLater(0);
      // A live stream (Open Video URL…) can't seek back to where it was: its ffmpeg keeps running.
      const { hosted } = this.route.traits;
      const stopNative = hosted && !this.meta.live;
      if (!hosted || stopNative) this.worker.postMessage({ type: 'hidden', on: h });
      if (h && stopNative) this.resyncOnShow = true;
      this.ownStepHistory?.sync();
      if (h && (this.queue.length || this.loopCache)) {
        this.loopCache = null;
        for (const f of this.queue) this.release(f);
        this.queue = [];
        this.resyncOnShow = true;
      } else if (!h && this.resyncOnShow) {
        this.resyncOnShow = false;
        // Native: frames still in flight when the tab was hidden must not stand in for the seek that restarts ffmpeg.
        if (hosted) { for (const f of this.queue) this.release(f); this.queue = []; }
        // Paused on a frame not shown yet (a seek or step under way): that frame, not the picture it was replacing.
        const due = !this.playing && (this.seekTarget !== null || this.shownStale);
        // A cold step under way decodes to its own picture again, not to the keyframe it seeks from.
        const st = due ? this.pendingStep() : null;
        // Not a new request: a step on its way stays the decoder's own op (EnginePortAdapter).
        const op = this.portOp;
        if (st?.origin !== undefined) this.seekStep(st.origin, st.count);
        else this.seekTime(this.rel(due || this.shownT === null ? this.pauseT : this.shownT), due);
        this.portOp = op;
      }
    }

    // A picture the frame store keeps too is counted there.
    queuedBytes() { return this.queue.reduce((n, f) => n + (f.yuv && this.ownStepHistory?.ownsBuffer(f.yuv.data?.buffer) ? 0 : frameBytes(f)), 0); }

    // Planes the loop cache also holds are counted there already.
    keptBytes() { return this.ownStepHistory?.bytesBeyond((buf) => !!this.loopCache?.buffers.has(buf)) ?? 0; }

    portFacts() {
      const pendingSeek = this.seekTarget !== null;
      const presented = this.firstShown === true || (this.shownCount || 0) > 0;
      const frame = Number(this.currentFrame());
      return {
        gen: this.gen, ready: this.vmode !== undefined, presented,
        shown: presented && Number.isFinite(frame) ? frame : null, shownCount: this.shownCount || 0, frame, op: this.portOp,
        frames: this.n || 0, playing: !!this.playing, phase: this.playbackPhase(), pendingSeek,
        stale: !!this.shownStale && this.vmode !== 'none', loop: this.loop,
        owesFrame: pendingSeek || !!this.shownStale || !!this.catchUp || !!this.skipping,
        busy: !this.settled(), waitingPicture: !!this.waitPic, previewReady: timeline.previewReady(this),
        // Every decoded picture passes lastT: one past the shown one exists, wherever it is kept now.
        laterPicture: this.shownT !== null && this.lastT > this.shownT, amendable: this.stepOpen(),
      };
    }

    portInfo() {
      if (this.vmode === undefined || this.disposed) return null;
      const v = (this.info && this.info.video) || {};
      const kind = this.renditionRoute();
      const duration = Number(this.meta.duration);
      return {
        kind, startT: this.startT || 0, duration: this.meta.live || !(duration > 0) ? null : duration, fps: this.fps || 0,
        frames: this.n || 0, width: this.meta.width || v.width || 0, height: this.meta.height || v.height || 0,
        hasAudio: !!(this.info && this.info.audio), lossy: !!this.nativeLossy,
        stepAdjacency: decoderPort.stepAdjacencyOf(kind, { seekable: !this.meta.live, video: this.vmode !== 'none' }),
      };
    }

    /** @param {import('./playback/decoder-port').Want} want
     * @param {import('./playback/decoder-port').FollowerClock} [clock] */
    setWant(want, clock) {
      if (this.disposed) throw new Error('Decoder port is closed');
      if (this.meta.live && want.pos) throw new Error('Live streams cannot seek');
      this.wantPort.setWant(want, clock);
      wake();
    }
    portHave() {
      return this.wantPort?.have() ?? { facts: this.portFacts(), applied: { controls: null, pos: null }, landed: null, stage: null };
    }

    onPort(event, cb) { return this.ports().on(event, cb); }

    epochs() {
      return this.epochTracker || (this.epochTracker = new EpochTracker());
    }

    get gen() { return this.epochs().presentation; }

    set gen(gen) { this.epochs().presentation = gen; }

    pipeline() {
      return this.decodePipeline || (this.decodePipeline = new DecodePipeline(this.epochs()));
    }

    get disposed() { return this.pipeline().disposed; }

    set disposed(on) { if (on) this.pipeline().dispose(); }

    // Read views of the pipeline (DecoderPort facts, debug probe); the setters restore a state, as `gen` does.
    get requesting() { return this.pipeline().requesting; }

    set requesting(on) { if (on) this.pipeline().restoreRead('requesting'); else this.pipeline().answered(); }

    get eof() { return this.pipeline().eof; }

    set eof(on) { if (on) this.pipeline().restoreRead('eof'); else if (this.pipeline().eof) this.pipeline().restoreRead('idle'); }

    get waitPic() { return this.pipeline().waitingForPicture; }

    get vReread() { return this.pipeline().rereading ? this.gen : undefined; }

    noteRendition() {
      if (this.vmode === undefined || this.vmode === 'none' || this.disposed) return;
      const v = (this.info && this.info.video) || {};
      this.pipeline().setRendition({ width: v.width || this.meta?.width || 0, height: v.height || this.meta?.height || 0, lossy: !!this.nativeLossy, route: this.renditionRoute() });
    }

    renditionRoute() { return this.route.traits.rendition ?? (this.vmode === 'webcodecs' ? 'webcodecs' : 'wasm'); }

    ports() {
      return this.portEvents || (this.portEvents = decoderPort.createPortEvents({
        onListenerError: (e, event) => log(`DecoderPort ${event} listener failed: ${e && e.stack || e}`),
      }));
    }

    canServe(target) {
      if (this.disposed || this.vmode === undefined) return { cost: 'restart' };
      const frame = 'frame' in target ? target.frame : this.frameAt(target.pts);
      const at = (t) => typeof t === 'number' && this.frameAt(t) === frame;
      const mid = (this.startT || 0) + this.frameSeekTime(frame);
      const kept = this.shownT !== null && at(this.ownStepHistory?.reachBack(this.shownT, mid));
      if (at(this.shownT) || this.queue.some((f) => at(f.t)) || kept) return { cost: 'cached', ms: 0 };
      return { cost: this.route.cost(mid) };
    }

    setOutputSize(width, height, o) {
      if (!this.meta.native || this.disposed || !this.worker) return false;
      const view = { w: Math.max(16, Math.round(width)), h: Math.max(16, Math.round(height)) };
      if (o && o.when === 'next-seek') this.nextView = view;
      else this.postView(view);
      return true;
    }

    close() { this.dispose(); }

    settled() {
      if (this.disposed || this.hidden) return true;
      if (this.vmode === undefined || this.playing || this.seekTarget !== null || this.requesting || this.catchUp || this.skipping) return false;
      if (!this.firstShown && !this.eof) return false;
      // Packets in a WebCodecs decoder don't count: its outputs and 'dequeue' events wake the page.
      if (this.queue.some((f) => f.spilling)) return false;
      const next = this.queue[0];
      return !(next && next.t <= timeline.presentationHorizon(this.now(), timeline.presentation, { fps: this.fps, exactStep: this.exactStep() }));
    }

    /** Paused on the own time of a landed picture: only pictures up to that time are drawn (timeline.ts presentationHorizon). */
    exactStep() {
      const st = this.stepTo;
      return !this.playing && this.seekTarget === null && (this.exactT === this.pauseT || (!!st && st.gen === this.gen && st.t === this.pauseT));
    }

    // Not (frames - 1) / (newest - oldest arrival): that read 8666x for a burst and Infinity within one ms.
    rateSpan() {
      const t = performance.now();
      const w = this.rateWin || [];
      while (w.length && t - w[0][0] > RATE_WINDOW) w.shift();
      const span = this.rateFrom ? Math.min(RATE_WINDOW, t - this.rateFrom) / 1000 : 0;
      return span >= 0.5 ? { w, span } : null;
    }
    get decodeRate() { const r = this.rateSpan(); return r ? r.w.length / r.span : null; }
    get mediaRate() {
      const r = this.rateSpan();
      if (!r) return null;
      if (r.w.length < 2) return r.w.length / Math.max(1, this.fps || FALLBACK_FPS) / r.span;
      let lo = Infinity; let hi = -Infinity;
      for (const [, t] of r.w) { if (t < lo) lo = t; if (t > hi) hi = t; }
      return (hi - lo + 1 / (this.fps || FALLBACK_FPS)) / r.span;
    }
    resetRate() { this.rateWin = []; this.rateFrom = performance.now(); }

    status() {
      const now = performance.now();
      if (this.vmode === undefined) return null;
      const rate = this.decodeRate;
      const ratio = rate !== null && this.fps ? rate / this.fps : null;
      const ahead = this.queue.length ? this.rel(this.queue[this.queue.length - 1].t) - this.currentTime() : 0;
      const behind = this.behindUntil && now < this.behindUntil;
      if (this.eof && !this.ownWebCodecs?.videoQueue && this.seekTarget === null) {
        return { text: 'Fully decoded', level: 'ok', title: 'The rest of the video is decoded and in memory: playback and stepping are instant.' };
      }
      if (behind && !this.route.traits.rebuffers) {
        const r = ratio !== null ? speedText(ratio) : 'slow';
        const mediaRatio = this.nonRef ? this.mediaRate : ratio;
        const offerSetup = !this.route.traits.hosted && this.ffmpeg?.offer;
        if (offerSetup && mediaRatio !== null && mediaRatio < SETUP_NOTICE_RATIO) {
          return { text: `Decoding ${speedText(mediaRatio)} · Set up ffmpeg`, level: 'warn', slowNotice: 'setupFfmpeg' };
        }
        if (this.autoEvery && this.whenSlow === 'skip') {
          return { text: `Decoding ${r} · slowed down`, level: 'warn', slowNotice: 'autoEvery' };
        }
        if (this.fast) return { text: `Decoding ${r} · fast preview`, level: 'warn', slowNotice: 'fast' };
        return this.whenSlow === 'every'
          ? { text: `Decoding ${r} · every frame`, level: 'warn', slowNotice: 'every' }
          : { text: `Decoding ${r} · skipping`, level: 'warn', slowNotice: 'skip' };
      }
      if (!this.playing && ahead > 0.5) return { text: `${ahead.toFixed(1)} s decoded ahead`, level: 'info', title: 'Decoding ahead while paused.' };
      // Playing and keeping up: decoding runs ~1 s ahead, so its speed reads ~1x and says nothing.
      if (this.playing || !ratio) return null;
      return { text: `Decoding ${speedText(ratio)}`, level: 'info', title: 'Decode speed relative to real time.' };
    }

    sampleSpeed(nowMs) {
      const v = this.info && this.info.video;
      const eligible = v && this.vmode !== undefined && this.vmode !== 'none' && this.playing && this.rate === 1 &&
        !this.hidden && this.seekTarget === null && !this.eof && this.startT !== null && !this.skipping;
      if (!eligible) { this.spWin = null; this.spSince = 0; return null; }
      if (!this.spSince) this.spSince = nowMs;
      if (nowMs - this.spSince < SPEED_WARMUP_MS) return null;
      const behind = !!(this.behindUntil && nowMs < this.behindUntil);
      const w = this.spWin || (this.spWin = { t0: nowMs, last: nowMs, behindMs: 0 });
      if (behind) w.behindMs += nowMs - w.last;
      w.last = nowMs;
      const span = nowMs - w.t0;
      if (span < SPEED_SAMPLE_MS) return null;
      this.spWin = null;
      const frac = w.behindMs / span;
      const ratio = this.nonRef ? this.mediaRate : this.decodeRate && this.fps ? this.decodeRate / this.fps : null;
      let s = null;
      if (frac >= 0.8 && ratio > 0 && ratio < 1) s = { realtime: false, ratio: Math.round(ratio * 1000) / 1000 };
      else if (frac === 0) s = { realtime: true, ratio: 1 };
      if (!s) return null;
      const sample = {
        type: 'decodeSpeed', codec: v.codec, depth: v.depth || 8, width: v.width, height: v.height, fps: this.fps, vmode: this.vmode,
        playing: !!this.playing, rate: this.rate, hidden: !!this.hidden, sinceEventMs: Math.round(nowMs - this.spSince),
        ...this.route.traits.report, ...s,
      };
      host.report(sample);
      return sample;
    }

    // Lazy: the engine tests build players without the constructor.
    get mediaClock() {
      if (!this.ownClock) {
        this.ownClock = new MediaClock(clock, () => this.audioOutput,
          (e) => log(`clock listener failed: ${e && e.message || e}`));
        this.ownClock.onAnchor((e) => this.audioOutput.onAnchor(e, true));
      }
      return this.ownClock;
    }

    get anchoredOnAudio() { return this.mediaClock.master() === 'audio'; }

    get catchUpPolicy() { return this.ownCatchUp || (this.ownCatchUp = transport.createCatchUp()); }
    get behindUntil() { return this.catchUpPolicy.state.behindUntil; }
    set behindUntil(t) { this.catchUpPolicy.state.behindUntil = t || 0; }
    get autoEvery() { return this.catchUpPolicy.state.autoEvery; }
    get nonRef() { return this.catchUpPolicy.state.nonRef; }
    get fast() { return this.catchUpPolicy.state.fast; }

    audioMaster() { return this.audioOutput.master(this.rate); }

    updateAudioLive(now) {
      this.audioOutput.updateLive(now);
      this.syncAudioClock(now);
    }

    syncAudioClock(now) {
      if (this.playing) this.mediaClock.syncMaster(now);
    }

    // checkJs: start
    /** @param {(() => number) | null} clockFn */
    setFollowerMode(clockFn) {
      if (clockFn === this.followerClock) return;
      const time = this.playing ? this.now() : this.pauseT;
      this.followerClock = clockFn;
      this.followerHold?.reset();
      if (clockFn) {
        this.loopCache = null;
        this.catchUpPolicy.clearBehind();
        this.pipeline().releasePicture();
      }
      if (this.playing) this.holdAt(clockFn ? clockFn() : time);
    }

    // A follower's sound runs on its own anchor, not its leader's time: when the leader's clock stands still (a
    // rebuffer hold) the sound would run on and stay ahead after it. Held over FOLLOW_HOLD_MS (an AudioContext clock
    // can read the same for a few frames), it stops; when the leader goes on it starts again from there.
    /** @param {number} now @returns {boolean} held */
    followLeader(now) {
      return (this.followerHold || (this.followerHold = new FollowerHoldTracker())).follow(this, now, performance.now());
    }

    /** @param {number} mediaTime */
    holdAt(mediaTime) { this.reanchor(mediaTime, 'source'); }

    /** Whether the Compare group this tile sounds for plays at real time (media/playback/sync.ts GroupCadence).
     * @param {boolean} realTime */
    setGroupGate(realTime) { this.transport({ type: realTime ? 'group-real-time' : 'group-slow' }); }

    // checkJs: end

    /** @returns {'scrubbing' | 'paused' | 'loading' | 'seeking' | 'waking' | 'playing'} */
    playbackPhase() {
      return transport.playbackPhase({
        scrubbing: this.scrubHeldT !== undefined, playing: this.playing, follower: !!this.followerClock,
        video: this.vmode !== 'none', shown: this.shownT !== null, seeking: this.seekTarget !== null, waking: !!this.acWaking,
      });
    }

    clockRunning() { return this.playbackPhase() === 'playing'; }

    audioMayRun() {
      const phase = this.playbackPhase();
      if (phase === 'waking') return true;
      // A follower's clock is its leader's: its own pending seek never held sound back.
      return phase === 'playing' && !(this.followerClock && this.seekTarget !== null && this.vmode !== 'none');
    }

    now() {
      const phase = this.playbackPhase();
      const mc = this.mediaClock;
      if (phase === 'scrubbing') mc.hold(this.scrubHeldT);
      else if (phase !== 'playing') mc.hold(this.pauseT);
      else mc.releaseHold();
      mc.follow(this.followerClock || null);
      const time = mc.mediaNow();
      if (phase !== 'playing' || this.followerClock) return time;
      return this.route.traits.rebuffers && !this.hidden && !this.eof && !this.queue.length && this.shownT !== null
        ? Math.min(time, this.pictureLimit()) : time;
    }

    /** How far a clock that waits for its pictures runs on past the last one. */
    pictureLimit() { return this.shownT + Math.max(0.15, 1 / (this.fps || FALLBACK_FPS)); }

    rebuffering() {
      const q = this.queue;
      return this.pipeline().rebuffering({
        nowMs: performance.now(), videoEnd: !!this.videoEnd,
        queuedS: q.length ? q[q.length - 1].t + 1 / (this.fps || FALLBACK_FPS) - q[0].t : null,
        room: this.queuedBytes() + this.keptBytes() < this.budget(),
      });
    }

    // Clock handoffs keep queued sound; seeks and rate changes stop it explicitly.
    anchor(t, why = 'seek') { this.mediaClock.anchor(t, why, this.rate); }

    scheduleAudio(now) {
      this.audioOutput.schedule(now, !!this.eof, (mediaT) => {
        const ps = this.playStart;
        if (!ps || !this.playing || ps.soundMs !== undefined) return;
        ps.soundMs = Math.round(performance.now() - ps.t0);
        ps.soundFromS = mediaT - ps.from;
        this.notePlayStart();
      });
    }

    notePlayStart() {
      const ps = this.playStart;
      if (!ps || ps.pictureMs === undefined) return;
      if (ps.sound && (ps.soundReadyMs === undefined || (ps.soundMs === undefined && this.ac.state === 'running')) && !ps.late) {
        if (!ps.timer) ps.timer = this.epochs().timeout(() => { if (this.playStart === ps) { ps.late = true; this.notePlayStart(); } }, 3000);
        return;
      }
      ps.timer?.();
      this.playStart = null;
      this.playStats = { from: ps.from, pictureMs: ps.pictureMs, soundReadyMs: ps.soundReadyMs, soundMs: ps.soundMs, soundFromS: ps.soundFromS };
      const ready = ps.soundReadyMs !== undefined ? `, sound ready after ${ps.soundReadyMs} ms` : ps.sound ? ', no sound from the start' : '';
      log(`play from ${this.rel(ps.from).toFixed(3)} s: picture moving after ${ps.pictureMs} ms${ready}`
        + `${ps.soundMs !== undefined ? `, heard after ${ps.soundMs} ms from ${ps.soundFromS.toFixed(3)} s past the start`
          : ps.sound ? ` (AudioContext ${this.ac ? this.ac.state : 'none'})` : ''}`);
    }

    tick(_wallTime, loopRange) {
      this.wantPort?.reconcile(this.vmode !== undefined && (this.startT !== null || this.meta.live || this.vmode === 'none'), !this.meta.live);
      if (this.disposed) return;
      if (this.scrubHeldT !== undefined || this.vmode === undefined) return;
      this.updateAudioLive(this.now());
      this.checkAudioLag();
      if (this.transportFsm.state === 'catching-up' && !this.catchUpPolicy.behind(performance.now())) this.transport({ type: 'caught-up' });
      let now = this.now();
      this.syncAudioClock(now);
      const { limit, wrap } = transport.decoderRange({
        range: loopRange, origin: this.startT || 0, playing: this.playing, follower: !!this.followerClock, pending: this.seekTarget !== null,
        now, next: this.queue[0]?.t, eof: !!this.eof, lastPicture: this.lastT, fps: this.fps || FALLBACK_FPS,
      });
      if (wrap !== null) { this.seekAbs(wrap, true); return; }
      const start = this.startT || 0;
      const end = this.startT !== null && this.meta.duration ? start + this.meta.duration : Infinity;
      const ending = transport.decoderEnd({
        playing: this.playing, queued: this.queue.length > 0, pending: this.seekTarget !== null, eof: !!this.eof,
        now, decoded: this.endT(), declared: end, start, duration: this.meta.duration, fps: this.fps || FALLBACK_FPS,
      });
      if (ending) {
        const { at, drained, reason } = ending;
        if (reason === 'natural' && this.loop && this.loopAgain()) {
          if (drained) now = this.restartLoop(now, at);
          else this.seekAbs(start, true);
        } else {
          const why = this.eof ? 'the data ends before the length the file declares' : 'the feed ended without EOF';
          this.finishPlayback(at, reason, !!this.eof, why);
          now = this.now();
        }
      }
      // Hold the clock at the next frame instead of running past a frozen picture and snapping back; once dry, a
      // rebuffering route holds until REBUFFER_S is queued (resuming on the first frame back bounced and crackled).
      const { rebuffers, sizeVaries } = this.route.traits;
      const dry = rebuffers && !this.queue.length && !this.eof && now >= this.pictureLimit();
      const pipe = this.pipeline();
      const linkStarved = dry || (rebuffers && pipe.waitingForPicture && this.rebuffering());
      const localStarved = !rebuffers && !this.audioMaster() && (this.whenSlow === 'every' || this.autoEvery)
        && !this.queue.length && !this.eof && now > this.shownT + (pipe.waitingForPicture ? 1 / (this.fps || FALLBACK_FPS) : 0.25);
      if (!this.followerClock && this.playing && this.vmode !== 'none'
        && this.seekTarget === null && this.shownT !== null && !this.hidden && (linkStarved || localStarved)) {
        if (pipe.holdForPicture(performance.now(), dry ? now : undefined) && !this.slowWarned) {
          log(`waiting for the picture at ${this.rel(this.shownT).toFixed(2)} s (${linkStarved ? `remote stream buffering to ${pipe.rebufferTarget} s` : 'no sound drives the clock'})`);
        }
        if (!linkStarved) this.catchUpPolicy.markBehind(performance.now());
        this.reanchorCount = (this.reanchorCount || 0) + 1;
        if (linkStarved) this.reanchor(dry ? now : pipe.heldAt ?? now);
        else this.anchor(this.shownT + 1 / (this.fps || FALLBACK_FPS));
        now = this.now();
      } else if (this.queue.length) pipe.releasePicture();
      const firstPending = this.playbackPhase() === 'loading';
      if (firstPending && this.seekTarget === null && this.queue.length && !this.queue[0].spilling && this.queue[0].t > now) {
        this.pauseT = this.queue[0].t;
        this.anchor(this.pauseT);
        now = this.pauseT;
      }
      const leaderHeld = this.followerClock && this.amode !== 'none' ? this.followLeader(now) : false;
      if (this.audioMayRun() && !(rebuffers && pipe.waitingForPicture) && !leaderHeld) this.scheduleAudio(now);
      this.pcm.trimBefore(now - 0.5);
      let show = null;
      const everyFrame = this.catchUpPolicy.everyFrame(performance.now(), !!this.playing, this.whenSlow);
      // A follower never plays a gap through (media/playback/sync.ts FollowerPacer); a landing seek is always shown.
      const paced = (this.followerPacer ??= new syncPolicy.FollowerPacer()).limit({ clockT: now, shownT: this.shownT,
        active: !!this.followerClock && !!this.playing && !this.hidden && this.seekTarget === null && !this.shownStale
          && !this.epochs().marked('landing'), ms: performance.now(), rate: this.rate || 1, fps: this.fps || FALLBACK_FPS });
      const due = timeline.dueIndex(this.queue, now, timeline.presentation,
        { fps: this.fps, limit: Math.min(limit, paced), exactStep: this.exactStep(), everyFrame: !!everyFrame });
      if (due >= 0 && this.playing) this.retireShown();
      for (let i = 0; i <= due; i++) {
        if (show) { if (this.playing) this.stepHistory().keepPlayed(show); else this.stepHistory().keep(show); this.dropped = (this.dropped || 0) + 1; }
        show = this.queue.shift();
      }
      if (show) {
        this.shownLate = this.playing && transport.pictureLate({ clock: now, picture: show.t, eof: this.pipeline().drained, queued: this.queue.length, after: 1 / (this.fps || FALLBACK_FPS) });
        if (this.shownLate) this.late = (this.late || 0) + 1;
        if (!this.followerClock && this.playing && transport.pictureLate({ clock: now, picture: show.t, eof: this.pipeline().drained, queued: this.queue.length, after: 0.25 }) && this.vmode !== 'none') {
          const decision = this.catchUpPolicy.late({
            now: performance.now(), whenSlow: this.whenSlow, lateBy: now - show.t, soft: this.vmode === 'soft',
            remote: rebuffers, skipping: !!this.skipping,
            // With non-reference frames dropped, fewer frames cover the same media time.
            speed: this.nonRef ? this.mediaRate : this.decodeRate && this.fps ? this.decodeRate / this.fps : undefined,
            fastAllowed: !!this.cfg.fastWhenBehind
              && !!(this.info && this.info.video && FAST_CODECS.has(this.info.video.codec)),
          });
          if (!this.slowWarned) {
            this.slowWarned = true;
            log(`decoding behind real time at ${this.rel(show.t).toFixed(2)} s (${this.whenSlow})`);
            if (!this.route.traits.hosted && !(this.ffmpeg && this.ffmpeg.installed)) toast('Slower than real time here. Optional ffmpeg decodes this on the GPU.');
          }
          if (decision.autoEvery) log('skipping does not keep up; showing every frame instead');
          if (decision.nonRef !== null) this.nonRefChanged(decision.nonRef);
          if (decision.fast) this.fastChanged(true);
          if (decision.action === 'wait') {
            // The clock goes back to the picture; the sound never does (onSlowTile: muted until caught up, or held).
            this.reanchorCount = (this.reanchorCount || 0) + 1;
            this.transport({ type: 'slow', shownT: show.t });
            now = show.t;
          } else if (decision.action === 'skip') {
            this.skipTo(now + Math.min(2, 0.4 + (now - show.t) * 0.5));
          }
        }
        this.noteShown(show);
        if (!this.firstShown && this.route.traits.hosted) mark('nativeDraw');
        if (sizeVaries) {
          const width = show.vf ? show.vf.displayWidth : show.yuv.width;
          const height = show.vf ? show.vf.displayHeight : show.yuv.height;
          if (this.meta.width !== width || this.meta.height !== height) {
            this.meta.width = width;
            this.meta.height = height;
            env.onMeta(this);
          }
        }
        const picture = { pts: show.t, ...(Number.isFinite(show.srcT) ? { srcPts: show.srcT } : {}), frame: this.frameAt(show.t),
          gen: this.gen, quality: 'full', width: show.vf ? show.vf.displayWidth : show.yuv.width,
          height: show.vf ? show.vf.displayHeight : show.yuv.height };
        if (show.vf) {
          try { this.present(show.vf, null, picture); } finally { show.vf.close(); }
        } else this.present(null, show.yuv, picture);
        this.thumbFeed().capture(show.t);
        this.shownT = show.t;
        this.shownStale = false;
        this.shownCount = (this.shownCount || 0) + 1;
        this.ports().emit('picture', picture);
        if (this.epochs().marked('landing') && this.seekTarget === null) {
          this.epochs().unmark('landing');
          this.lastSeekMs = clock.now() - this.seekStartMs;
          log(`seek landed in ${Math.round(this.lastSeekMs)} ms (gen ${this.gen})`);
          this.ports().emit('seeked', { gen: this.gen, pts: show.t, frame: picture.frame });
        }
        const ps = this.playStart;
        if (ps && this.playing && ps.pictureMs === undefined && show.t > ps.from + 0.5 / (this.fps || FALLBACK_FPS)) {
          ps.pictureMs = Math.round(performance.now() - ps.t0);
          this.notePlayStart();
        }
        this.route.notify('shown');
        // The clock held for this first picture (now()): it runs from here, not from when play was asked for.
        if (firstPending) this.reanchor(now);
        if (!this.firstShown) {
          this.firstShown = true;
          showMessage('');
          log(`first frame shown at ${show.t.toFixed(3)} s`);
          if (this.cfg.debug || env.debug) { mark('firstFrame'); log(`startup ${JSON.stringify(startupTimeline())}`); }
          host.report({ type: 'playing' });
        }
      }
      if (this.vmode === 'none' && this.playing) this.shownT = now;
      if (this.vmode === 'none' && !this.firstShown && (this.pcm.length || this.eof)) {
        this.firstShown = true;
        if (!(this.info && this.info.video)) showMessage('');
        log(`sound ready at ${this.rel(now).toFixed(3)} s (no picture)`);
        host.report({ type: 'playing' });
      }
      const settled = this.catchUpPolicy.settle(performance.now());
      if (settled.nonRef) this.setNonRef(false);
      if (settled.fast) this.setFast(false);
      this.sampleSpeed(performance.now());
      this.route.tick(performance.now(), now);
      this.pump();
    }

    // Before the next upload: the renderer then hands the shown planes back unless the store holds them.
    retireShown() {
      const prev = this.lastShown;
      if (!prev) return;
      this.lastShown = null;
      const sf = this.shownFrame;
      this.stepHistory().keepPlayed(prev.yuv && sf && sf.t === prev.t ? sf : prev);
    }

    noteShown(show) {
      if (this.lastShown && this.lastShown.vf) this.lastShown.vf.close();
      this.shownFmt = show.vf ? show.vf.format : null;
      this.lastShown = show.yuv ? { t: show.t, prevT: show.prevT, yuv: show.yuv } : show.vf ? { t: show.t, prevT: show.prevT, vf: show.vf.clone() } : null;
      this.shownFrame = show.yuv && !show.vf ? show : null; // stepFrame can hand it back to the queue or keep it
    }

    loopAgain() {
      this.loopProgress ??= transport.createLoopProgress();
      return this.loopProgress(this.shownCount || 0, this.pcm.length > 0);
    }

    finishPlayback(at, reason, terminal, why) {
      const report = transport.endReport(reason, at, this.runFromT, terminal, !!this.hidden);
      this.pause();
      this.ports().emit('end', { gen: this.gen, reason, terminal: !!terminal, lastPts: at });
      if (report.stopped) {
        const t = Math.max(0, at - (this.startT || 0));
        log(`decoding stopped at ${t.toFixed(3)} s${this.meta.duration ? ` of ${this.meta.duration.toFixed(3)} s` : ''}: ${why}`);
        onEnded(this, { ...report, t });
      } else onEnded(this, report);
    }

    decodeError(m) {
      this.transportErrors ??= transport.createErrorTracker();
      const { action, count } = this.transportErrors.record(this.gen, this.readVT);
      this.pipeline().answered();
      if (action === 'ignore') return true;
      this.ports().emit('error', { gen: this.gen, where: String(m.where), message: String(m.message), fatal: action === 'stop',
        ...(Number.isFinite(this.readVT) ? { spot: this.readVT } : {}) });
      log(`worker ${m.where} error: ${m.message}`);
      if (action === 'stop') {
        this.finishPlayback(this.shownT ?? this.now(), 'error', false, `the decoder failed ${count} times here`);
      }
      return true;
    }

    endT() {
      return transport.decodedEnd(this.startT || 0, this.fps || FALLBACK_FPS, this.lastT, this.pcm.end());
    }

    setNonRef(on) {
      this.catchUpPolicy.setNonRef(on, performance.now());
      this.nonRefChanged(on);
    }

    nonRefChanged(on) {
      if (on) { this.loopCache = null; this.nonRefUsed = true; }
      log(on ? 'behind: not decoding non-reference frames' : 'caught up: decoding every frame again');
      this.worker.postMessage({ type: 'skipNonRef', on });
    }

    setFast(on) {
      if (this.catchUpPolicy.setFast(on)) this.fastChanged(on);
    }

    fastChanged(on) {
      if (on) { this.fastUsed = true; this.loopCache = null; }
      log(on ? 'behind: fast preview (no deblocking) while playing' : 'fast preview off');
      this.worker.postMessage({ type: 'fastDecode', on });
    }

    rel(t) { return t - (this.startT || 0); }
    /** The shown picture's time for the X-ray marks: never a capture's (that is the committed receipt's sourceTime). */
    shownMarkTime() {
      if (this.shownT === null) return null;
      const own = this.shownFrame && this.shownFrame.srcT;
      return this.rel(Number.isFinite(own) ? own : this.shownT);
    }
    currentTime() { return this.rel(this.shownT !== null && !this.playing ? this.shownT : this.now()); }
    frameNumberRate() {
      // Source metadata can report AVI timestamp ticks as the frame rate.
      return timeline.frameNumberRate(this.fps, this.info?.video?.fps);
    }
    currentFrame() { return this.frameAt(this.shownT !== null ? this.shownT : this.now()); }
    frameAt(t) {
      return timeline.frameAt(t, { startT: this.startT, fps: this.frameNumberRate(), frames: this.n });
    }
    isPlaying() { return this.playing; }

    play() {
      wake();
      if (this.playing) return;
      this.audioOutput.play();
      this.playing = true;
      this.route.notify('play');
      this.playStart = { t0: performance.now(), from: this.shownT ?? this.pauseT, sound: this.amode !== 'none' && !!this.ac };
      this.clearStepGoal();
      this.ownStepHistory?.sync();
      // No producer for a page-served read: seek the host, from the pending target (the shown frame predates it).
      if (this.epochs().marked('local')) { this.seekAbs(this.seekTarget ?? this.shownT ?? this.pauseT, true); return; }
      const refill = this.soundIn().plan(this.pauseT, this.gen, { sound: this.amode !== 'none' && !this.meta.live, heard: this.wantsAudio !== false,
        heldEnd: this.pcm.contiguousEnd(this.pauseT), route: this.route.traits.sound });
      if (refill === 'restart') { this.seekAbs(this.pauseT, true); return; }
      if (refill === 'reread') this.worker.postMessage({ type: 'rereadAudio', gen: this.gen, t: this.pauseT });
      this.runFromT = this.pauseT;
      this.transport({ type: 'play', at: this.pauseT });
    }

    pause() {
      wake();
      if (!this.playing) return;
      this.pauseT = this.now();
      this.playing = false;
      this.pipeline().releasePicture();
      this.catchUpPolicy.reset();
      this.route.notify('pause');
      this.transport({ type: 'pause' });
      this.audioOutput.restLater();
      this.ownStepHistory?.pause();
      if (this.nonRef || this.nonRefUsed || this.fastUsed) {
        if (this.nonRef) this.setNonRef(false);
        this.setFast(false);
        this.seekAbs(this.shownT !== null ? this.shownT : this.pauseT, false);
        return;
      }
      this.frameCopier().spill(this.queue);
      // No new picture comes after a plain pause: the frame on screen is the lossy playing one until a sharp still.
      this.route.notify('shown');
    }

    beginScrub() {
      if (this.scrubHeldT !== undefined) return;
      this.scrubHeldT = this.shownT ?? this.now();
      this.route.notify('scrub');
      this.jumpTo(this.scrubHeldT);
    }

    endScrub() {
      if (this.scrubHeldT === undefined) return;
      this.anchor(this.scrubHeldT);
      this.scrubHeldT = undefined;
      wake();
    }

    commitScrubFrame(frame) {
      const force = this.nonRefUsed || this.fastUsed || this.skipping;
      this.skipping = false;
      this.setFast(false);
      if (this.nonRef) this.setNonRef(false);
      this.seekFrame(frame, force);
    }

    seekAbs(t, keepPlaying, recoverTransport = false, goal = null) {
      wake();
      const wasPlaying = keepPlaying !== undefined ? keepPlaying : this.playing;
      if (!wasPlaying && this.nonRef) this.setNonRef(false);
      if (!wasPlaying) this.setFast(false);
      if (!this.fast) this.fastUsed = false;
      this.nonRefUsed = !!this.nonRef;
      this.epochs().beginRequest();
      this.followerHold?.reset();
      this.loopCache = null;
      this.videoEnd = false;
      this.pipeline().releasePicture();
      if (t === (this.startT || 0)) this.beginLoopCache();
      this.resetRate();
      this.readVT = undefined;
      this.ownSoundIn?.reset();
      this.catchUp = false;
      for (const f of this.queue) this.release(f);
      this.queue = [];
      this.releaseHold();
      this.stepHistory().lookAt(t, this.shownT !== null && t < this.shownT ? -1 : 1);
      this.pcm.clear();
      this.audioKeepUntil = undefined;
      this.pipeline().restart();
      // No picture (vmode none): nothing would clear a seek target.
      Object.assign(this, timeline.seekStart(t, { picture: this.vmode !== 'none' }));
      this.seekStartMs = clock.now();
      this.ownWebCodecs?.restart();
      this.playing = wasPlaying;
      this.jumpTo(t);
      this.cancelSharp();
      log(`seek to ${this.rel(t).toFixed(3)} s (gen ${this.gen})`);
      const decided = goal?.rehearsal();
      const seek = this.route.seek({ t, playing: wasPlaying, recover: recoverTransport, ...(decided ? { decided } : {}) });
      if (!seek) return;
      if (this.nextView) this.postView(this.nextView);
      // Measured at 25 Mb/s: reading the subtitles first held each picture for 3 to 5 s.
      this.subsOwed = this.vmode === 'webcodecs' && !this.route.traits.hosted && !!(this.cfg.remote || this.cfg.net);
      this.worker.postMessage({ type: 'seek', gen: this.gen, t, ...seek, ...(recoverTransport ? { recoverTransport: true } : {}), ...(this.subsOwed ? { subsLater: true } : {}) });
    }

    skipTo(t) {
      const end = this.startT !== null && this.meta.duration ? this.startT + this.meta.duration : Infinity;
      if (t > end - 0.5) { this.catchUpPolicy.nothingToSkip(); return; }
      this.skipping = true;
      this.cancelSharp();
      this.epochs().beginRequest();
      this.followerHold?.reset();
      this.loopCache = null;
      this.resetRate();
      this.readVT = undefined;
      for (const f of this.queue) this.release(f);
      this.queue = [];
      this.releaseHold();
      this.pipeline().restart();
      this.seekTarget = null;
      this.shownStale = true;
      this.ownWebCodecs?.reopen();
      this.reanchor(this.now()); // same time: restarts the stretcher
      this.pcm.clear();
      this.audioKeepUntil = undefined;
      this.skips = (this.skips || 0) + 1;
      this.catchUpPolicy.skipped(performance.now());
      this.worker.postMessage({ type: 'seek', gen: this.gen, t, fast: true });
    }

    // land +1: a target in a gap lands on the next picture, not the one before.
    seekTime(rel, stepping = false, force = false, land = 0, goal = null) {
      if (this.vmode === undefined) return;
      if (this.meta.live) return;
      if (!stepping) { this.portOp++; this.clearStepGoal(); }
      this.blockCache?.resetUnreadable();
      this.catchUpPolicy.reset();
      force ||= this.transportErrors?.stopped(this.gen) === true;
      const dur = this.meta.duration || 0;
      let t = (this.startT || 0) + Math.max(0, dur ? Math.min(rel, dur) : rel);
      const cover = land === 0 && !this.playing && this.route.traits.coversTime;
      if (land > 0 && !force && !this.playing && this.shownT !== null && this.shownT < t && this.queue.length
        && this.queue[0].t > this.shownT) {
        const want = this.frameAt(t);
        const next = this.queue.find((x) => this.frameAt(x.t) >= want);
        if (next && next.t > t) t = next.t;
      }
      if (!force && this.queue.length && t >= this.queue[0].t - PICTURE_PTS_SLACK_S && t <= this.queue[this.queue.length - 1].t && (this.shownT === null || t >= this.shownT)) {
        // The time may name the picture on screen: the next one can be less than its rounding slack away.
        const shown = cover && this.shownT !== null && this.shownT < this.queue[0].t ? { t: this.shownT } : null;
        const at = cover ? pictureCovering(shown ? [shown, ...this.queue] : this.queue, t) : null;
        if (!shown || at !== shown) {
          this.stepHistory().passTo(at ? at.t : t);
          if (cover) t = this.queue[0].t;
          this.shownStale = true;
          this.pauseT = t;
          this.jumpTo(t);
          if (cover) this.landGoal(t);
          return;
        }
      }
      if (!force && !this.playing && this.shownT !== null && this.seekTarget === null && t < this.shownT
        && this.stepBack({ to: t }, this.shownT) !== null) return;
      this.seekAbs(t, undefined, false, goal);
      this.seekLand = land;
      if (cover && this.seekTarget !== null) this.seekGoal = PtsLanding.cover(t, this.startT || 0);
    }
    frameSeekTime(i) { return timeline.timeOfFrame(i, { fps: this.frameNumberRate() }); }
    // A frame number lands on its nominal slot (timeline.ts landingDecision), a time on the picture covering it.
    // Only a frame number is clamped half a nominal frame before the end: a picture's exact time never moves.
    seekFrame(i, force = false, land = 0) {
      const dur = this.meta.duration || 0;
      const t = this.frameSeekTime(i);
      this.seekTime(dur ? Math.min(t, dur - 0.5 / (this.fps || FALLBACK_FPS)) : t, false, force, land);
      this.seekGoal = null;
    }
    pendingStep() {
      const st = this.stepTo;
      if (!this.playing && st && st.gen === this.gen && (this.seekTarget !== null || (this.shownCount || 0) === st.shown)) return st;
      return null;
    }

    // A step before the previous one is on screen counts from that step's picture: else 10 notches back moved 1-2 frames.
    // One that arrives while a step decodes joins it (growStep); media/playback/operation-queue.ts holds those that cannot.
    stepFrame(d) {
      this.portOp++;
      this.pause();
      if (this.shownT === null || this.vmode === 'none') { this.endSteps(); this.seekFrame(this.currentFrame() + d); return true; }
      const st = this.pendingStep();
      const base = st ? st.t : this.shownT;
      const next = d < 0 ? undefined : pictureAfter(this.queue, base, d);
      // Stale until drawn: hidden before then, the tab shows this picture again, not the one it steps from.
      if (next) { this.stepHistory().passTo(next.t); this.shownStale = true; this.pauseT = next.t; this.jumpTo(next.t); }
      const hit = next ? next.t : d > 0 ? null : this.stepBack({ steps: -d }, base);
      if (hit !== null) { this.stepTo = { t: hit, gen: this.gen, shown: this.shownCount || 0 }; return true; }
      if (this.meta.live || (d > 0 && this.eof && !this.queue.some((f) => f.t > base))) return false;
      // A step during a decode counts pictures from the picture it started at, in presentation order.
      const more = !!st && this.seekTarget !== null && st.origin !== undefined;
      if (more && this.growStep(st, st.count + d)) return true;
      return this.seekStep(more ? st.origin : base, (more ? st.count : 0) + d);
    }

    /** Lands the step on its way `count` pictures from its origin by the decode under way; false: that takes another. */
    growStep(st, count) {
      const goal = this.seekGoal;
      if (!goal || goal === this.timedOnly || !this.readsOn(count)) return false;
      const n = goal.lacking(count);
      const earlier = n ? this.stepHistory().before(this.holdRun[0], n) ?? [] : [];
      const grown = goal.grown(count, earlier.map((f) => f.t));
      if (!grown) {
        for (const f of earlier) this.release(f);
        return false;
      }
      if (n) {
        this.holdRun.unshift(...earlier);
        this.hold = this.holdRun[0];
      }
      this.seekGoal = grown;
      st.count = count;
      return true;
    }

    /** Page-served packets end at the picture that decided the step they were taken for: nothing reads on past it. */
    readsOn(count) { return count < 0 || !this.epochs().marked('local'); }

    /** DecoderFacts.amendable. A decoded step that landed is drawn before the next one starts another decode. */
    stepOpen() {
      const st = this.pendingStep();
      if (!st) return false;
      if (this.seekTarget === null) return st.origin === undefined;
      const goal = this.seekGoal;
      if (st.origin === undefined || !goal?.open || goal === this.timedOnly || !this.readsOn(st.count)) return false;
      return !goal.lacking(st.count + Math.sign(st.count)) || !!this.frames?.has(this.holdRun[0].prevT);
    }

    /** Decodes from the keyframe before `origin` and lands `count` pictures from it (media/playback/pts-landing.ts). */
    seekStep(origin, count) {
      const encodesFromSeek = this.route.traits.rendition === 'remote';
      const goal = PtsLanding.step(origin, count, this.startT || 0, encodesFromSeek && this.fps > 0 ? 1 / this.fps : 0);
      this.seekTime(this.rel(goal.seekAt), true, true, 0, goal);
      this.seekGoal = goal;
      this.stepTo = { t: origin, gen: this.gen, shown: this.shownCount || 0, origin, count };
      return true;
    }

    extendStep(goal, to, next = goal.extended(to)) {
      if (this.disposed || this.seekGoal !== goal || this.seekTarget === null || this.playing) return;
      const st = this.stepTo?.gen === this.gen ? this.stepTo : null;
      this.seekTime(this.rel(to), true, true, 0, next);
      this.seekGoal = next;
      if (st) st.gen = this.gen;
    }

    /** A PTS landing draws exactly its picture: the tick's nominal lead would pass on to the next one of a dense VFR run. */
    landGoal(t) {
      this.pauseT = t;
      this.exactT = t;
      const st = this.stepTo;
      if (st && st.gen === this.gen) st.t = t;
    }

    clearStepGoal() {
      this.stepTo = null;
    }

    endSteps() {
      this.clearStepGoal();
      this.ownStepHistory?.clear();
    }

    stepHistory() {
      return (this.ownStepHistory ??= new StepHistory({
        clock,
        copy: (vf) => this.frameCopier().copy(vf),
        onFree: (yuv) => this.freeKept(yuv),
        memory: () => ({ frames: this.budget(), hidden: !!this.hidden, remote: this.route.traits.pausedAheadS !== undefined, paused: !this.playing, overrideMB: this.cfg.backHistoryMB }),
        queue: () => this.queue,
        requeue: (fr) => this.insert(fr),
        shown: () => ({ t: this.shownT, planes: this.shownFrame, held: this.lastShown }),
        seekTarget: () => this.seekTarget,
        canCopy: () => !this.noSpill,
        skipping: () => !!(this.nonRefUsed || this.fast || this.fastUsed || this.skipping),
        decoderIdle: () => !this.shownLate && !(this.ownWebCodecs?.videoQueue > 2),
        covers: coveredBack,
      }));
    }

    /** The decoded pictures kept for steps back (media/engine/frame-store.ts), once there are any. */
    get frames() { return this.ownStepHistory?.frames ?? null; }

    // Proven adjacency: a picture links to the one before it only within one unbroken decode run.
    // nonRefUsed, not nonRef: a batch the worker skipped in can still arrive after skipping is turned off.
    linkFrame(fr) {
      const run = this.decodeRun;
      const linked = run && run.gen === this.gen && !this.nonRefUsed && !this.fast && !this.skipping && run.t < fr.t;
      fr.prevT = linked ? run.t : undefined;
      if (!run || run.gen !== this.gen || run.t < fr.t) this.decodeRun = { gen: this.gen, t: fr.t };
      else this.decodeRun = null;
    }

    /** Puts one picture on the sink; the caller still owns (and closes) a VideoFrame. */
    present(vf, yuv, picture) {
      const srcPts = Number.isFinite(picture.srcPts) ? picture.srcPts : null;
      const meta = { pts: picture.pts, srcPts, sourceTime: this.rel(srcPts ?? picture.pts),
        frame: Number.isFinite(picture.frame) ? picture.frame : null, width: picture.width, height: picture.height,
        ...this.sourceSize(picture.width, picture.height), rotation: this.rotation || 0, quality: picture.quality,
        gen: picture.gen, ...(Number.isFinite(picture.replaces) ? { replaces: picture.replaces } : {}) };
      const sink = this.videoSink();
      return vf ? sink.presentVideoFrame(vf, meta) : sink.presentYuv(yuv, meta);
    }

    /** The source's own size (native ffmpeg and Live transcode can scale the picture); the drawn size when unknown. */
    sourceSize(width, height) {
      const s = this.info?.remoteStream;
      const v = this.info?.video;
      const w = Number(s?.sourceWidth || v?.sourceWidth || v?.width);
      const h = Number(s?.sourceHeight || v?.sourceHeight || v?.height);
      return w > 0 && h > 0 ? { sourceWidth: w, sourceHeight: h } : { sourceWidth: width, sourceHeight: height };
    }

    /** The injected sink, or one drawing through this.gl (made on first use). */
    videoSink() {
      if (!this.sink) this.sink = new RendererVideoSink(this.gl, (e) => log(`picture listener failed: ${e && e.message || e}`));
      return this.sink;
    }

    /** Every picture put on screen, as a receipt: scopes, the inspector and annotations each subscribe. */
    onPresented(listener) { return this.videoSink().onPresented(listener); }

    /** The receipt of the picture on screen now (scopes, the inspector and frame capture stamp their reads with it). */
    committedPicture() { return this.sink ? this.sink.committed() : null; }

    setHdrPeak(nits) {
      this.gl.hdrPeak = nits;
      if (this.sinkInjected) this.sink.setHdrPeak?.(nits);
    }

    /** Hands a decoder buffer back to the worker's pool unless a queued, looped or kept picture still uses it. */
    recycleBuffer(buf) {
      if (this.worker && buf.byteLength && !this.loopCache?.buffers.has(buf) && !this.holdsBuffer(buf)) this.worker.postMessage({ type: 'recycle', bufs: [buf] }, [buf]);
    }

    /** The store dropped a memory picture: its decoder buffer goes back now, or with the renderer's next hand-back. */
    freeKept(yuv) {
      const buf = yuv.recycle && !this.sinkInjected ? yuv.data && yuv.data.buffer : null;
      if (!buf || this.gl.heldBuf === buf) return;
      if ([this.lastShown, this.shownFrame].some((x) => x && x.yuv && x.yuv.data && x.yuv.data.buffer === buf)) return;
      this.recycleBuffer(buf);
    }

    // The renderer hands back the previous upload's planes: a picture kept for steps back, or queued again, still needs them.
    holdsBuffer(buf) {
      const holds = (f) => f.yuv && f.yuv.data && f.yuv.data.buffer === buf;
      return !!this.ownStepHistory?.ownsBuffer(buf) || this.queue.some(holds) || !!this.holdRun?.some(holds);
    }

    insertHold() {
      const run = this.holdRun && this.holdRun.length ? this.holdRun : this.hold ? [this.hold] : [];
      for (const x of run) this.insert(x);
      this.hold = null;
      this.holdRun = null;
    }

    releaseHold() {
      const run = this.holdRun && this.holdRun.length ? this.holdRun : this.hold ? [this.hold] : [];
      for (const x of run) this.release(x);
      this.hold = null;
      this.holdRun = null;
    }

    /** Steps back from the kept pictures: `steps` pictures, or `to` a time. The time of the picture shown next, or null. */
    stepBack(want, base) {
      if (this.seekTarget !== null || this.transportErrors?.stopped(this.gen)) return null;
      const t = this.ownStepHistory?.stepBack(want, base) ?? null;
      if (t === null) return null;
      log(`step back from memory to ${this.rel(t).toFixed(3)} s (${this.frames.stats().frames} kept)`);
      this.route.notify('landed');
      this.cancelSharp();
      this.shownStale = true;
      this.pauseT = t;
      this.jumpTo(t);
      return t;
    }

    setRate(r) {
      if (r === this.rate) return;
      const now = this.now();
      this.rate = r;
      this.catchUpPolicy.reset();
      this.reanchor(now, 'rate');
      if (this.pauseT !== undefined && !this.playing) this.pauseT = now;
      if (!this.audioOutput.canStretch(r) && this.amode !== 'none') toast('Sound plays at 0.25×–4× only');
    }
    get loop() { return this.loopEnabled && !this.followerClock; }
    set loop(l) { this.setLoop(l); }
    setLoop(l) { this.loopEnabled = l; if (!l) this.loopCache = null; }
    setVolume(volume, muted) { this.audioOutput.setVolume(volume, muted); }
    // Compare: a Live transcode tile that is not the sound tile asks its host for no sound (src/ts/decode/stream/audio-track.ts setWantsAudio).
    setWantsAudio(on) {
      on = !!on;
      if ((this.wantsAudio !== false) === on) return;
      this.wantsAudio = on;
      // The host starts the decoder on the first message: that must be 'open', which tells the picture's size and this.
      if (!this.openSent) return;
      const now = this.now();
      const t = on && this.pcm.length ? contiguousAudioEnd(now, this.pcm.chunks) : now;
      this.worker.postMessage({ type: 'wantsAudio', on, ...(Number.isFinite(t) ? { t } : {}) });
      if (on) this.pump();
    }
    snapshotSource() { return canvas; }
    bufferedRanges() {
      if (!this.queue.length || this.startT === null) return [];
      return [[this.rel(this.queue[0].t), this.rel(this.queue[this.queue.length - 1].t)]];
    }

    tracks() {
      const t = this.info && this.info.tracks;
      const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
      return {
        audio: t ? t.audio.map((a) => pick(a, ['id', 'codec', 'lang', 'title', 'channels', 'default', 'forced'])) : [],
        sub: t ? t.sub.map((x) => pick(x, ['id', 'codec', 'lang', 'title', 'default', 'forced', 'kind', 'header'])) : [],
        audioId: this.audioId === undefined ? null : this.audioId,
        subId: this.subId === undefined ? null : this.subId,
      };
    }

    workerWaits() { return (this.ownWorkerWaits ??= new WorkerWaits(() => !!this.disposed)); }

    selectAudio(id) {
      return this.workerWaits().run(async () => {
        const tr = this.info && this.info.tracks && this.info.tracks.audio.find((a) => a.id === id);
        if (!tr) throw new Error(`no audio track ${id}`);
        if (this.route.traits.hosted) throw new Error('switching the sound needs the built-in decoder');
        if (id === this.audioId) return this.tracks();
        const { mode, conf } = await this.audioConfig(tr);
        this.workerWaits().assertLive();
        const now = this.now();
        const prev = this.audioId;
        this.loopCache = null;
        this.loopOverBudget = false;
        this.audioId = id;
        this.ownWebCodecs?.closeAudio();
        this.pcm.clear();
        this.audioKeepUntil = undefined;
        if (this.playing) this.reanchor(now, 'source');
        const reply = this.workerWaits().wait('audioSelected', 'selectAudio');
        this.worker.postMessage({ type: 'selectAudio', id, mode, t: now });
        let r;
        try { r = await reply; } catch (e) { this.audioId = prev; throw e; }
        this.workerWaits().assertLive();
        this.amode = r.audio;
        this.ownWebCodecs?.useAudio(conf);
        this.info.audio = tr;
        if (r.audioError) { log(r.audioError); toast(`No sound: ${tr.codec} is not in the built-in decoder`); }
        if (this.amode === 'webcodecs') this.webCodecs().openAudio();
        this.ensureAudio();
        if (r.rewound) { this.pipeline().rewound(); this.catchUp = true; this.readVT = undefined; }
        log(`audio track ${id} (${tr.codec}${tr.lang ? ` ${tr.lang}` : ''}): ${this.amode}${r.rewound ? '' : ', not rewound'}`);
        this.pump();
        onTracks(this);
        return this.tracks();
      });
    }

    selectSub(id) {
      return this.workerWaits().run(async () => {
        const want = id === null || id === undefined ? null : id;
        const tr = want === null ? null : this.info && this.info.tracks && this.info.tracks.sub.find((x) => x.id === want);
        if (want !== null && !tr) throw new Error(`no subtitle track ${id}`);
        if (want !== null && this.route.traits.hosted) throw new Error('embedded subtitles need the built-in decoder');
        if (want === this.subId) return this.tracks();
        const prev = this.subId;
        this.loopCache = null;
        this.subId = want;
        this.subtitleCues().replay(want);
        const reply = this.workerWaits().wait('subSelected', 'selectSub');
        this.worker.postMessage({ type: 'selectSub', id: want, t: this.now() });
        let r;
        try { r = await reply; } catch (e) { this.subId = prev; throw e; }
        this.workerWaits().assertLive();
        if (r.rewound) { this.pipeline().rewound(); this.catchUp = true; this.readVT = undefined; }
        if (r.error) { log(r.error); toast(`Subtitles: ${tr ? tr.codec : ''} is not in the built-in decoder`); }
        if (tr) log(`subtitle track ${want} (${tr.codec}, ${tr.kind})${r.rewound ? '' : ', not rewound'}`);
        this.pump();
        onTracks(this);
        return this.tracks();
      });
    }

    subtitleCues() {
      return (this.ownSubtitleCues ??= new SubtitleCues({
        selected: () => this.subId,
        holding: () => this.startT === null && !!this.info?.video && this.vmode !== 'none',
        rel: (t) => this.rel(t),
        deliver: (cue) => this.onSubCue?.(cue),
        log,
      }));
    }

    subCues() { return this.subtitleCues().list(); }

    thumbFeed() {
      return (this.ownThumbFeed ??= new ThumbFeed({
        Service: typeof ThumbService === 'function' ? ThumbService : null,
        clip: () => ({ video: this.info?.video, vmode: this.vmode, startT: this.startT, duration: this.meta.duration, size: this.meta.size, fps: this.fps,
          libav: this.libavBlobs, vconf: this.vconf, cap: this.mem.thumbs, cfg: this.cfg }),
        native: () => (host.native ? (ask, signal) => host.native.thumbnail(ask, signal) : null),
        onRead: (pos, len) => this.onWorkerRead(pos, len, 'thumbs'),
        onIdle: () => this.dropBlockReader('thumbs'),
        active: () => !this.hidden && !this.disposed,
        playing: () => !!this.playing,
        behind: () => this.playbackBehind(),
        decoding: () => this.vmode !== 'none' && !this.eof,
        ahead: () => (this.queue.length ? this.queue[this.queue.length - 1].t - this.now() : 0),
        readAhead: () => (this.readVT ?? this.now()) - this.now(),
        isClock,
        gen: () => this.gen,
        surface: () => this.gl?.cv,
        // A wrapper: createImageBitmap called as a method of another object is an illegal invocation.
        snapshot: typeof createImageBitmap === 'function' ? (cv, to) => createImageBitmap(cv, to) : null,
        now: () => performance.now(),
        log,
      }));
    }

    get thumbs() { return this.ownThumbFeed?.current ?? null; }

    thumbnail(rel, cb, scrub = false) { return this.thumbFeed().hover(rel, cb, scrub); }

    thumbStrip() { return this.thumbs?.stats0() ?? null; }

    thumbnailLeave(immediate = false) { this.ownThumbFeed?.leave(immediate); }

    // The debug probe's switches.
    get captureOff() { return !!this.ownThumbFeed?.captureOff; }

    set captureOff(off) { this.thumbFeed().captureOff = off; }

    get thumbPassOff() { return !!this.ownThumbFeed?.passOff; }

    set thumbPassOff(off) { this.thumbFeed().passOff = off; }

    get previewDecoderOff() { return !!this.ownThumbFeed?.previewDecoderOff; }

    set previewDecoderOff(off) { this.thumbFeed().previewDecoderOff = off; }

    playbackBehind() {
      const st = this.status();
      if (st && st.level === 'warn') return true;
      return !!(this.behindUntil && performance.now() < this.behindUntil);
    }

    sendBlock(rid, msg, transfer) {
      if (rid === 'thumbs') { this.thumbs?.post(msg, transfer); return; }
      // X-ray index worker and other side readers register in sideReaders (rid -> worker).
      const side = this.sideReaders && this.sideReaders.get(rid);
      (side || this.worker).postMessage(msg, transfer);
    }

    revokeBlobs() {
      const b = this.libavBlobs;
      if (b) for (const u of [b.loader, b.toImport, b.wasmurl]) URL.revokeObjectURL(u);
      if (this.workerBlob) URL.revokeObjectURL(this.workerBlob);
      this.libavBlobs = null;
      this.workerBlob = null;
    }

    hdrStart() {
      if (typeof VpeHdr === 'undefined' || !this.cfg.hdrOutput) return Promise.resolve(null);
      return VpeHdr.start(this.cfg.hdrOutput, !!this.cfg.hdrForce).catch((e) => { log(`HDR output check failed: ${e}`); return null; });
    }

    // The page's canvas always keeps the tone-mapped picture: the pixel tools, scopes and export read it.
    async setupHdr(v) {
      if (!v || (v.colorTrc !== 16 && v.colorTrc !== 18) || this.hdrOutput) return;
      const h = await this.hdrStart();
      if (this.disposed || this.hdrOutput) return;
      this.hdrOutput = { on: false, why: h ? h.why : 'not available here' };
      if (h && h.on) {
        try {
          const out = new VpeHdr.Output(h.device, canvas);
          this.hdrOutput = { on: true, why: h.why, out };
          this.gl.twin = (f) => {
            try {
              if (!f || !this.gl.hdr) out.hide();
              else out.draw({ ...f, space: f.space || matrixBySize(f.width, f.height) }, this.gl.rot);
            } catch (e) {
              log(`HDR output failed: ${e && e.message || e}`);
              this.gl.twin = null;
              out.dispose();
              this.hdrOutput = { on: false, why: `failed: ${String(e && e.message || e).slice(0, 120)}` };
            }
          };
          const ls = this.lastShown;
          if (ls && ls.yuv) this.gl.twin(ls.yuv);
        } catch (e) {
          log(`HDR output failed: ${e && e.message || e}`);
          this.hdrOutput = { on: false, why: `failed: ${String(e && e.message || e).slice(0, 120)}` };
          this.gl.twin = null;
        }
      }
      const label = VpeHdr.outputLabel(this.hdrOutput.on);
      log(`HDR: ${label} (${this.hdrOutput.why})`);
      if (this.meta.label && !this.meta.label.includes(label)) {
        this.meta.label = this.meta.label.replace(/ · HDR (PQ|HLG)/, `$& (${label})`);
        if (this.n) env.onMeta(this);
      }
    }

    dispose() {
      if (this.disposed) return;
      // Ends the EpochTracker (fill and sharp timers, the request) and every pipeline state; the presentation moves on,
      // so late decoder outputs, flushes and worker messages drop.
      this.pipeline().dispose();
      this.wantPort?.dispose();
      this.ports().clear();
      this.ownRemoteRoute?.dispose();
      this.loopCache = null;
      if (this.hdrOutput && this.hdrOutput.out) { this.hdrOutput.out.dispose(); this.gl.twin = null; }
      if (this.boot) this.boot.drop();
      this.blockCache?.dispose();
      this.clearStepGoal();
      this.ownStepHistory?.dispose();
      this.ownWorkerWaits?.dispose();
      this.ownThumbFeed?.dispose();
      if (this.worker) this.worker.terminate();
      this.ownNativeRoute?.dispose();
      this.audioOutput.dispose();
      for (const f of this.queue) this.release(f);
      if (this.lastShown && this.lastShown.vf) this.lastShown.vf.close();
      this.lastShown = null;
      this.queue = [];
      this.releaseHold();
      this.ownWebCodecs?.dispose();
      this.sink?.dispose();
      this.gl?.dispose?.();
      this.revokeBlobs();
    }
  }

  return { LibavPlayer, preload, dropPreload };
}
