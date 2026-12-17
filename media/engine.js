/* global VpeCodecUtils, VpeDecoderBoot, ThumbService, VpeHdr, VpePlatform, VpeGlRenderer, VpeEngine */
// @ts-check
'use strict';

/* exported createEngine, matrixBySize */
const { GLRenderer, matrixBySize } = VpeGlRenderer;
const { taggedMatrix, h264Config, hdrLabel, toWebAudio, AUDIO_CODECS, speedText,
  nv12ToI420 } = VpeCodecUtils;
const { timeline, seekPlanner, transport, clock: clockApi, decoderPort, EnginePortAdapter, AudioOutput, MediaClock, PcmQueue, keepInOrder,
  SharedAudioContext, TransportFsm, slowTilePolicy, audioDemand, sync: syncPolicy, FALLBACK_FPS, PtsLanding, pictureAfter } = /** @type {{ VpePlayback: typeof import('./playback/index') }} */ (/** @type {any} */ (globalThis)).VpePlayback;
const { memFor, pictureArea, startupTimeline, mark } = VpeDecoderBoot;

// eslint-disable-next-line no-unused-vars
function createEngine(env) {
  const { BackLeadPlanner, DecodePipeline, EpochTracker, FollowerHoldTracker, FrameStore, FrameStream, PlayingTail, RendererVideoSink, SoundIntake, contiguousAudioEnd, frameBytes, resolveFrameBudget } = VpeEngine;
  // The host belongs to whoever made it: a player closes only what it opened.
  const { host, canvas, log, showMessage, getState, setMuteUi, toast } = env;
  /** @type {any} */
  const clock = env.clock || clockApi.createSystemClock();
  const mark = (k) => { const m = self.vpeMarks || (self.vpeMarks = {}); if (!(k in m)) m[k] = Math.round(performance.timeOrigin + performance.now()); };
  const startupTimeline = () => {
    const o = performance.timeOrigin;
    const at = (x) => (x > 0 ? Math.round(o + x) : undefined);
    const nav = /** @type {any} */ (performance.getEntriesByType('navigation')[0]) || {};
    const res = /** @type {any[]} */ (performance.getEntriesByType('resource'));
    const scripts = res.filter((r) => /\.js(\?|$)/.test(r.name) && !/libav/.test(r.name));
    const lib = res.filter((r) => /libav|decoder-worker/.test(r.name)).map((r) => ({ f: r.name.replace(/^.*\//, ''), start: at(r.startTime), end: at(r.responseEnd), kb: Math.round((r.transferSize || r.encodedBodySize || 0) / 1024) }));
    return {
      origin: Math.round(o), domInteractive: at(nav.domInteractive), domLoaded: at(nav.domContentLoadedEventEnd),
      scriptsEnd: scripts.length ? at(Math.max(...scripts.map((r) => r.responseEnd))) : undefined,
      ...(self.vpeMarks || {}), lib,
    };
  };
  const { bootDecoder, preload, takePreload, dropPreload } = VpeDecoderBoot.create(env);
  // The transcode is encoded with -bf 0; Direct Stream (lossy false) copies the source's B-frames.
  const packetOrder = (transcode) => (transcode && transcode.lossy === true ? 'monotonic' : 'unknown');
  const FILL_SPAN_S = 2;
  const FILL_AHEAD_S = 1.5;
  const FILL_CHECK_MS = 250;
  const SHARP_WAIT_MS = 150;
  const PER_PX_WASM = 3.5e-6; // measured 1.6e-6 (1080p H.264) to 3.3e-6 (4K HEVC) ms/px
  // Test hook: must match ffmpeg's gray output (BT.709 limited range) that test/vscode compares with.
  const sharpThumb = (vf, t) => {
    try {
      const w = Math.min(320, vf.displayWidth);
      const h = Math.min(180, vf.displayHeight);
      const cv = new OffscreenCanvas(w, h);
      const cx = cv.getContext('2d', { willReadFrequently: true });
      const sx = 0;
      const sy = 0;
      cx.drawImage(vf, sx, sy, w, h, 0, 0, w, h);
      const px = cx.getImageData(0, 0, w, h).data;
      const y = new Uint8Array(w * h);
      for (let i = 0; i < y.length; i++) {
        y[i] = Math.round(16 + (0.2126 * px[i * 4] + 0.7152 * px[i * 4 + 1] + 0.0722 * px[i * 4 + 2]) * 219 / 255);
      }
      let bin = '';
      for (let i = 0; i < y.length; i++) bin += String.fromCharCode(y[i]);
      return { t, w, h, x: sx, y: sy, size: [vf.displayWidth, vf.displayHeight], luma: btoa(bin) };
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
  const onEnded = env.onEnded || (() => {});
  const wake = env.wake || (() => {});

  const RATE_WINDOW = 4000;
  // Hardware decoders stall when all their output surfaces are held.
  const GPU_FRAMES = 6;
  // VideoFrames shown while playing kept for a step back after pause, within GPU_FRAMES.
  const TAIL_GPU_FRAMES = 3;
  const PAUSED_AHEAD_S = 1.0;
  const REMOTE_AHEAD_S = 3.25;
  // Each wheel notch was a seek (a new ffmpeg process with native decoding).
  const STEP_SEEK_MS = 80;
  // Remote: every seek resends the target's GOP over the link, slower than STEP_SEEK_MS at a few Mbit/s.
  const REMOTE_STEP_QUIET_MS = 200;
  const REMOTE_STEP_MAX_MS = 1000;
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
      /** Rises with every seek or step asked of the decoder; the decodes it makes for a step keep it. */
      this.portOp = 0;
      this.hold = null;
      this.tsSeen = [];
      this.vdec = null;
      this.adec = null;
      this.outCount = 0;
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
        this.nativeOff = native.onReply((r) => this.onNativeReply(r));
        this.worker = {
          postMessage: (m) => {
            // Frame buffers from the frame server are reused here; never send them to the host.
            if (m.type === 'recycle') { this.keepBuffers(m.bufs); return; }
            native.post(m);
          },
          terminate: () => this.closeFrameStream(),
        };
        mark('engine');
        log('engine: native ffmpeg backend');
        const hdr = await this.hdrStart();
        if (this.disposed) return;
        const view = pictureArea();
        this.worker.postMessage({ type: 'open', ...(hdr && hdr.on ? { hdr: true } : {}), ...(view ? { view } : {}),
          ...(this.wantsAudio === false ? { wantsAudio: false } : {}) });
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
      if (this.waits && this.waits.length) this.settleWait(m);
      switch (m.type) {
        case 'ready': mark('libavReady'); this.worker.postMessage({ type: 'open', size: this.meta.size }); break;
        case 'read': this.onWorkerRead(m.pos, m.len, m.rid); break;
        case 'readers': for (const rid of m.drop) this.dropBlockReader(rid); break;
        case 'streams': mark('streams'); await this.onStreams(m.info); break;
        case 'link': this.openFrameStream(m); break;
        case 'transport': this.recoverFrameStream(m); break;
        case 'refresh': if (this.info && !this.hidden) this.refreshNativeFrame(); break;
        case 'size':
          if (this.info && this.info.video && Number.isFinite(m.width) && Number.isFinite(m.height)) {
            Object.assign(this.info.video, { width: m.width, height: m.height });
            this.updateNativeSize();
            this.noteRendition();
            env.onMeta(this);
          }
          break;
        case 'transcodeInfo':
          if (this.info && m.transcode) {
            this.info.transcode = m.transcode;
            if (m.transcode.lossy !== undefined) this.nativeLossy = !!m.transcode.lossy;
            if (this.packetCache && m.transcode.lossy !== undefined) this.packetCache.setOrder(packetOrder(m.transcode));
            this.noteRendition();
            env.onMeta(this);
          }
          break;
        case 'configured': mark('configured'); this.onConfigured(m); break;
        case 'fillBatch': this.onFillBatch(m); break;
        case 'sharpFrame': this.onSharpFrame(m); break;
        case 'quickFrame': if (this.remoteStream) this.onQuickFrame(m); break;
        case 'batch':
          if (this.remoteStream) this.receiveRemoteBatch(m);
          else this.onBatch(m);
          break;
        case 'seeked':
          if (m.gen === this.gen) {
            // Remote CFR seeks resolve to a frame timestamp shared by picture and PCM.
            if (this.remoteStream && this.seekTarget !== null && Number.isFinite(m.t)) {
              this.seekTarget = this.pauseT = m.t;
              this.anchor(m.t);
            }
            // Order matters: takeHeld feeds held packets in unasked, then pump sends the one next request.
            this.pipeline().answered();
            this.skipping = false;
            if (this.pendingHave) this.takeHeld(m);
            this.pump();
          }
          break;
        case 'subs': this.onSubs(m); break;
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
        video = v ? 'soft' : 'none';
        audio = a ? 'soft' : 'none';
        this.meta.width = v ? v.sourceWidth : 0;
        this.meta.height = v ? v.sourceHeight : 0;
        // Use the source size for untagged video even when ffmpeg scales it down for transport.
        this.nativeColour = v ? { space: taggedMatrix(v.colorSpace) || matrixBySize(v.sourceWidth, v.sourceHeight), trc: v.colorTrc, prim: v.colorPrimaries } : {};
        // HDR: 10-bit samples in 16-bit words.
        if (v && v.depth > 8) this.nativeColour.depth = v.depth;
        this.setHdrPeak((v && v.hdrPeak) || 0);
        this.setupHdr(v);
        this.updateNativeSize();
        if (v && v.fps) { this.fps = v.fps; this.n = info.duration > 0 ? Math.max(1, Math.round(info.duration * v.fps)) : 0; this.meta.fps = v.fps; this.meta.frames = this.n; this.tsSeen = new Array(40); env.onMeta(this); }
        this.worker.postMessage({ type: 'config', video, audio });
        if (v && v.width > 0 && v.height > 0) {
          mark('nativePrepareStart');
          this.gl.prepareNative(v.width, v.height);
          mark('nativePrepareEnd');
        }
        return;
      }
      if (v) {
        video = 'soft';
        let conf = null;
        if (v.codec === 'h264') conf = h264Config(v);
        else if (v.codec === 'vp8') conf = { codec: 'vp8', codedWidth: v.width, codedHeight: v.height };
        // WebCodecs frames in WebGL stay PQ/HLG in BT.2020, not tone-mapped (Edge 2026-11): HDR goes to software.
        this.setHdrPeak(v.hdrPeak || 0);
        this.wcInfo = conf ? { codec: conf.codec } : null;
        if (conf && (v.colorTrc === 16 || v.colorTrc === 18)) { this.wcInfo.skipped = 'HDR, exact tone mapping'; conf = null; log('HDR video: decoded in software for tone mapping'); }
        this.setupHdr(v);
        if (conf && typeof VideoDecoder !== 'undefined') {
          try {
            const r = await VideoDecoder.isConfigSupported(conf);
            if (r.supported) { video = 'webcodecs'; this.vconf = conf; } else this.wcInfo.skipped = 'not supported here';
          } catch (e) { log(`VideoDecoder check failed: ${e}`); }
        }
        this.meta.width = v.width;
        this.meta.height = v.height;
        const dur = this.meta.duration || 0;
        const stated = v.fps > 0 ? v.fps : v.frames > 0 && dur > 0 ? v.frames / dur : 0;
        if (stated > 0 && dur > 0 && !this.fps) this.setFrameRate(stated);
      }
      if (a) {
        const r = await this.audioConfig(a);
        audio = r.mode;
        if (r.conf) this.aconf = r.conf;
        this.audioId = a.id === undefined ? null : a.id;
      }
      this.meta.label = `${v ? v.codec : 'no video'}${a ? ` + ${a.codec}` : ''}${hdrLabel(v, this.hdrOutput)} · decoded: video ${video === 'webcodecs' ? 'by the GPU (WebCodecs)' : video === 'soft' ? 'by the built-in decoder' : '–'}, audio ${audio === 'webcodecs' ? 'WebCodecs' : audio === 'soft' ? 'built-in decoder' : '–'}`;
      if (info.remoteStream) {
        const s = info.remoteStream;
        this.meta.label = `${s.sourceCodec} ${s.sourcePixFmt} ${s.sourceWidth}×${s.sourceHeight} · streamed from the remote host as H.264, decoded by WebCodecs`;
        this.nativeLossy = !(info.transcode && info.transcode.lossy === false);
        this.remoteStream = true;
        if (typeof VpeEngine !== 'undefined' && !(this.cfg.packetCacheMB === 0)) {
          this.packetCache = new VpeEngine.PacketCache({ cap: (this.cfg.packetCacheMB || 64) * 1e6, order: packetOrder(info.transcode) });
        }
        if (this.playing) this.worker.postMessage({ type: 'playback', playing: true });
      }
      log(`streams: ${JSON.stringify({ v: v && { c: v.codec, w: v.width, h: v.height, fmt: v.format }, a: a && { c: a.codec, sr: a.sampleRate, ch: a.channels }, dur: info.duration })} -> video ${video}, audio ${audio}`);
      if (!this.disposed) this.worker.postMessage({ type: 'config', video, audio, deep: !!this.gl.norm16 });
    }

    async audioConfig(a) {
      const codec = AUDIO_CODECS[a.codec];
      const failed = wcFailed.has(`audio-${a.codec}`) || (this.cfg.wcFailed || []).includes(`audio-${a.codec}`);
      if (failed) log(`WebCodecs not used for ${a.codec} sound: it failed earlier in this session`);
      if (codec && !failed && typeof AudioDecoder !== 'undefined') {
        const conf = { codec, sampleRate: a.sampleRate, numberOfChannels: a.channels };
        if (a.extradata && a.codec !== 'mp3') conf.description = a.extradata;
        try {
          const r = await AudioDecoder.isConfigSupported(conf);
          if (r.supported) return { mode: 'webcodecs', conf };
        } catch (e) { log(`AudioDecoder check failed: ${e}`); }
      }
      return { mode: 'soft', conf: null };
    }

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
      if (this.vmode === 'webcodecs') this.makeVideoDecoder();
      if (this.amode === 'webcodecs') this.makeAudioDecoder();
      this.ensureAudio();
      env.onReady(this);
      this.beginLoopCache();
      if (this.info.tracks) onTracks(this);
      this.pump();
    }

    resumeInSoftware() { this.noteRendition(); this.seekAbs(this.shownT !== null ? this.shownT : this.pauseT); }

    makeVideoDecoder(resume = false) {
      const token = this.epochs().nextDecoder('video');
      if (!resume) { this.vOutT = undefined; this.vKeyT = undefined; this.keyAfter = undefined; this.vRereadTo = undefined; }
      this.vdec = new VideoDecoder({
        output: (vf) => {
          wake();
          if (!this.epochs().decoderLive(token) || vf.timestamp % 2 !== 0) { vf.close(); return; }
          let t = vf.timestamp / 2e6;
          if (this.noPts) t = (this.ptsBase || 0) + this.outCount / (this.fps || FALLBACK_FPS);
          this.outCount++;
          if (!(t <= this.vOutT)) this.vOutT = t;
          const fr = { t, vf, bytes: frameBytes({ vf }) };
          // Chromium can default untagged SD to BT.709 or miss a container-only tag: our shader converts instead.
          if (!this.noSpill && this.frameMatrix(vf) !== (taggedMatrix(vf.colorSpace && vf.colorSpace.matrix) || 709)) this.toMemory(fr);
          this.addFrame(fr);
        },
        error: (e) => {
          log(`VideoDecoder error: ${e.message}`);
          if (!this.epochs().decoderLive(token) || this.vmode !== 'webcodecs') return;
          this.loopCache = null;
          this.vErrors = (this.vErrors || 0) + 1;
          if (this.vErrors < 3) { this.resumeAfterVideoError(); return; }
          log('VideoDecoder keeps failing; decoding the picture in software');
          this.wcInfo = { ...(this.wcInfo || {}), failed: `${this.vErrors} decode errors` };
          this.vdec = null;
          this.vmode = 'soft';
          this.pipeline().reconfigure();
          this.worker.postMessage({ type: 'config', video: 'soft', audio: this.amode, deep: !!this.gl.norm16 });
        },
      });
      // decodeQueueSize falling can let pump() read on: wake a resting page.
      this.vdec.ondequeue = () => wake();
      this.vdec.configure(this.vconf);
      this.needKey = true;
      this.decodeRun = null; // a new decoder may resume past pictures the old one never output
    }

    // The failed decoder took all its queued packets (in a short file, to the end): re-read from the failure.
    resumeAfterVideoError() {
      const from = Math.max(this.vOutT ?? -Infinity, this.vKeyT ?? -Infinity);
      this.makeVideoDecoder(true);
      if (this.noPts || !Number.isFinite(from) || this.cfg.native) return;
      this.keyAfter = from;
      this.vRereadTo = this.readVT;
      const gen = this.pipeline().beginReread(); // blocks pump and EOF until 'videoReread'
      this.worker.postMessage({ type: 'rereadVideo', gen, t: from });
    }

    onAudioReread(m) {
      const done = this.soundIn().answer(m.gen, this.gen, !!m.rewound); if (!done) return;
      if (done.rewound) {
        this.pcm.clear();
        this.audioKeepUntil = undefined;
        if (this.adec) { try { this.adec.close(); } catch {} this.makeAudioDecoder(); }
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
      this.wcInfo = { ...(this.wcInfo || {}), failed: 'open GOP, no IDR' };
      try { this.vdec.close(); } catch {}
      this.vdec = null;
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

    makeAudioDecoder() {
      const token = this.epochs().nextDecoder('audio');
      this.aSubmitT = undefined;
      this.aLagFrom = null;
      this.adec = new AudioDecoder({
        output: (ad) => {
          wake();
          if (!this.epochs().decoderLive(token)) { ad.close(); return; }
          const planes = [];
          for (let c = 0; c < ad.numberOfChannels; c++) {
            const p = new Float32Array(ad.numberOfFrames);
            ad.copyTo(p, { planeIndex: c, format: 'f32-planar' });
            planes.push(p);
          }
          this.addAudio(ad.timestamp / 1e6, ad.sampleRate, planes);
          ad.close();
        },
        error: (e) => { if (this.epochs().decoderLive(token)) this.audioToSoft(`AudioDecoder error: ${e && e.message || e}`, !!e && e.name === 'NotSupportedError'); },
      });
      this.adec.ondequeue = () => wake();
      this.adec.configure(this.aconf);
    }

    // Edge's AAC WebCodecs decoder releases sound at about real time, so 2x starved for seconds.
    checkAudioLag() {
      if (this.amode !== 'webcodecs' || !this.adec || !this.playing || this.aToSoft || this.seekTarget !== null || this.aSubmitT === undefined || this.cfg.native) { this.aLagFrom = null; this.aOutWin = []; return; }
      const now = this.now();
      const aEnd = this.pcm.end() ?? now;
      const t = performance.now();
      const w = this.aOutWin && this.aOutWin.rate === this.rate ? this.aOutWin : (this.aOutWin = Object.assign([], { rate: this.rate }));
      w.push([t, aEnd]);
      while (w.length > 2 && t - w[1][0] >= 500) w.shift();
      const outRate = t - w[0][0] >= 500 ? (aEnd - w[0][1]) / ((t - w[0][0]) / 1000) : null;
      const backlog = this.aSubmitT - Math.max(aEnd, now);
      const slow = this.rate > 1 && outRate !== null && outRate < 0.85 * this.rate;
      const dry = aEnd - now < 0.3 * Math.max(1, this.rate);
      if (backlog <= 1 || !(slow || dry)) { this.aLagFrom = null; return; }
      if (this.aLagFrom === null || this.aLagFrom === undefined) { this.aLagFrom = t; return; }
      if (t - this.aLagFrom < 400) return;
      this.audioToSoft(`WebCodecs ${this.info.audio.codec} sound lags at ${this.rate}x (out at ${outRate === null ? '?' : outRate.toFixed(2)}x, ${backlog.toFixed(1)} s in the decoder, ${this.adec.decodeQueueSize} chunks queued)`);
    }

    audioToSoft(why, codecFailed = true) {
      if (this.aToSoft || this.disposed) return undefined;
      this.aToSoft = true;
      const codec = this.info.audio.codec;
      if (codecFailed) {
        wcFailed.add(`audio-${codec}`);
        host.report({ type: 'wcFailed', codec: `audio-${codec}`, reason: why });
      }
      log(`${why}; the built-in decoder takes over the sound`);
      return this.trackOp(async () => {
        if (this.disposed) return;
        this.loopCache = null;
        const now = this.now();
        if (this.adec) { try { this.adec.close(); } catch {} this.adec = null; }
        const end = this.pcm.end();
        const from = end !== undefined ? Math.max(now, end) : now;
        this.audioKeepUntil = from;
        const reply = this.waitWorker('audioSelected', 'selectAudio');
        this.worker.postMessage({ type: 'selectAudio', id: this.audioId, mode: 'soft', t: from });
        let r;
        try { r = await reply; } catch (e) { if (e && e.disposed) return; log(`sound to the built-in decoder failed: ${e && e.message || e}`); return; }
        if (this.disposed) return;
        this.amode = r.audio;
        this.aconf = null;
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
      if (this.cfg.native && !this.remoteStream) this.worker.postMessage({ type: 'audioRate', rate: this.ac.sampleRate });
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

    async receiveRemoteBatch(m) {
      const videoBytes = m.video.reduce((n, it) => n + it.data.byteLength, 0);
      const bytes = videoBytes + m.audio.reduce((n, it) => {
        if (it.kind === 'opus') return n + it.packets.reduce((sum, p) => sum + p.byteLength, 0) + it.head.byteLength;
        return n + (it.data ? it.data.byteLength : it.planes.reduce((sum, p) => sum + p.byteLength, 0));
      }, 0);
      const receive = async () => {
        if (this.disposed || m.gen !== this.gen) return;
        const w = this.remoteWindow;
        if (w && this.remoteReadAt >= w.eligibleSince) {
          w.videoBytes += videoBytes;
          w.frames += m.fragment && m.fragment.offset + videoBytes < m.fragment.total ? 0 : m.video.length;
          w.bytes += bytes;
          w.readMs += performance.now() - this.remoteReadAt;
          w.hostWaitMs += m.hostWaitMs || 0;
        }
        if (m.fragment) {
          const { offset, total } = m.fragment;
          const packet = m.video[0];
          if (offset === 0) this.remoteFragment = new Uint8Array(total);
          this.remoteFragment.set(packet.data, offset);
          if (offset + videoBytes === total) {
            m.video = [{ ...packet, data: this.remoteFragment }];
            this.remoteFragment = null;
          } else {
            this.pipeline().answered();
            this.pump();
            return;
          }
        } else this.remoteFragment = null;
        if (this.packetCache) for (const it of m.audio) this.packetCache.addSound(it);
        try {
          // Order: sound held by the page (takeHeld) plays before what the host sends.
          if (this.soundGate) { await this.soundGate; if (this.disposed || m.gen !== this.gen) return; }
          if (m.audio.some((it) => it.kind === 'opus')) m.audio = await this.decodeRemoteAudio(m.audio);
          if (this.disposed || m.gen !== this.gen) return;
          this.remoteVideoEnd = m.eof || m.videoEnd;
          this.onBatch(m);
        } catch (e) {
          if (this.disposed || m.gen !== this.gen) return;
          log(`remote sound decode failed: ${e.message}`);
          this.worker.postMessage({ type: 'remoteAudioFailed', message: e.message });
        }
      };
      if (this.debugRemoteRate > 0) this.epochs().timeout(receive, bytes * 1000 / this.debugRemoteRate);
      else receive();
    }

    async decodeRemoteAudio(audio) {
      if (!this.remoteAudioBoot) {
        const boot = bootDecoder({ ...this.cfg, singleWorker: true }, this.mem);
        this.remoteAudioBoot = boot;
        this.remoteAudioPending = new Map();
        this.remoteAudioId = 0;
        this.remoteAudioReady = boot.promise.then((d) => {
          this.remoteAudioWorker = d.worker;
          d.worker.onmessage = (e) => {
            const m = e.data;
            const pending = this.remoteAudioPending && this.remoteAudioPending.get(m.id);
            if (pending && (m.type === 'remoteAudio' || m.type === 'error')) {
              this.remoteAudioPending.delete(m.id);
              if (m.type === 'error') pending.reject(new Error(m.message));
              else {
                if (!this.remoteAudioLogged) { log('remote sound: Opus decoded by the built-in decoder'); this.remoteAudioLogged = true; }
                pending.resolve(m.audio);
              }
            }
          };
          d.worker.onerror = (e) => {
            for (const pending of this.remoteAudioPending.values()) pending.reject(new Error(e.message));
            this.remoteAudioPending.clear();
          };
        });
      }
      await this.remoteAudioReady;
      if (this.disposed) return [];
      return new Promise((resolve, reject) => {
        const id = ++this.remoteAudioId;
        this.remoteAudioPending.set(id, { resolve, reject });
        this.remoteAudioWorker.postMessage({ type: 'remoteAudio', id, audio });
      });
    }

    onBatch(m) {
      wake();
      if (m.gen !== this.gen) return;
      // Only the producer's batch answers the request in flight; the page's own packets (m.local) answer none.
      if (!m.local) this.pipeline().answered();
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
          if (!this.vdec || this.vdec.state !== 'configured') continue;
          if (this.pipeline().rereading) continue;
          if (this.needKey && this.keyAfter !== undefined && it.t !== null && !(it.t > this.keyAfter + 5e-4)) continue;
          // WebCodecs needs an IDR after configure/flush: open-GOP I-frames are no entry, IDRs can be minutes apart.
          if (this.needKey && it.key && it.idr === false) {
            this.openGopToSoft();
            // Return, not continue: the software decoder re-reads this batch; its EOF must not clear the pending seek.
            return;
          }
          if (this.needKey && !it.key) continue;
          if (this.needKey) this.vKeyT = it.t === null ? undefined : it.t;
          this.needKey = false;
          if (it.t === null) { this.noPts = true; if (this.ptsBase === undefined) this.ptsBase = it.dts || 0; }
          const ts = Math.round((it.t === null ? (it.dts || 0) : it.t) * 1e6);
          if (!(it.t <= this.vRereadTo)) this.trackTs(it.t === null ? (Number.isFinite(it.dts) ? it.dts : null) : it.t);
          try {
            // Discard rides on the timestamp's low bit: edits can give a visible and a decode-only packet one time.
            const timestamp = ts * 2 + (it.discard ? 1 : 0);
            this.vdec.decode(new EncodedVideoChunk({ type: it.key ? 'key' : 'delta', timestamp, data: it.data }));
          } catch (e) {
            log(`decode: ${e.message}`);
          }
        } else if (it.kind === 'yuv') {
          const t = it.t === null ? (this.lastT || 0) + 1 / (this.fps || FALLBACK_FPS) : it.t;
          this.trackTs(t);
          this.addFrame({ t, yuv: it, bytes: it.data.byteLength });
        }
      }
      for (const it of this.soundIn().take(m.gen, m.audio, this.audioId)) {
        if (it.kind === 'packet') {
          if (!this.adec || this.adec.state !== 'configured' || it.t === null) continue;
          try {
            this.adec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(it.t * 1e6), data: it.data }));
            this.aSubmitT = Math.max(this.aSubmitT === undefined ? -Infinity : this.aSubmitT, it.t);
          } catch (e) { log(`audio decode: ${e.message}`); }
        } else {
          const got = SoundIntake.decoded(it, this.audioKeepUntil);
          if (got) this.addAudio(got.t, got.sampleRate, got.planes, got.mask);
        }
      }
      if (m.eof) this.finishEof();
      this.pump();
    }

    finishEof() {
      const flushes = [this.vdec, this.adec].filter((d) => d && d.state === 'configured').map((d) => d.flush());
      this.pipeline().whenFlushed(flushes, (outcome) => {
        if (outcome === 'rewound') this.pump();
        if (outcome !== 'eof') return;
        if (!this.fps && this.tsSeen.length >= 3 && this.tsSeen.length < 24) this.measureRate();
        if (this.seekTarget !== null) {
          if (this.seekGoal && this.hold && !this.playing) this.landGoal(this.hold.t);
          this.insertHold();
          this.seekTarget = null;
          if (this.playing) this.reanchor(this.pauseT);
        }
        this.pump();
      });
    }

    onNativeReply(r) {
      if (this.disposed) return;
      switch (r.type) {
        case 'message': this.onWorker(r.message); break;
        case 'video': this.onNativeVideo(r.frame); break;
        case 'audio': this.onNativeAudio(r.audio); break;
        case 'resize': this.refreshNativeFrame(false); break;
      }
    }

    onNativeVideo(m, recycle = false) {
      wake();
      const st = this.ndvStats || (this.ndvStats = { n: 0, bytes: 0 });
      st.n++;
      st.bytes += m.data.byteLength;
      if (m.gen !== this.gen) return;
      if (!this.firstShown) mark('nativeFrameReceived');
      this.pipeline().answered();
      const k = this.nativeColour && this.nativeColour.depth > 8 ? 2 : 1;
      const half = (m.w / 2) * k;
      this.addFrame({
        // srcT: ffmpeg's own timestamp; without it, t is only a slot count.
        t: m.t, bytes: m.data.byteLength, srcT: Number.isFinite(m.src) ? m.src : undefined, nativeTimestamp: !Number.isFinite(m.src),
        yuv: { width: m.w, height: m.h, data: m.data, fullRange: false, recycle, layout: [{ offset: 0, stride: m.w * k }, { offset: m.ys, stride: half }, { offset: m.ys + m.ys / 4, stride: half }], ...this.nativeColour },
      });
    }

    openFrameStream(tr) {
      this.closeFrameStream();
      const failed = (err) => {
        log(`engine: frame stream failed (${err && err.message}); frames by message`);
        this.worker.postMessage({ type: 'transport', failed: String(err && err.message || err) });
      };
      try {
        const stream = FrameStream.open({
          mode: tr.mode, url: tr.url,
          onOpen: () => { if (this.frameStream === stream) log(`engine: native frames over ${tr.mode}`); },
          onRecord: (head, data, owned) => {
            if (this.disposed || this.frameStream !== stream) return;
            if (head.kind === 1) this.onNativeVideo({ gen: head.gen, t: head.t, src: head.src, w: head.w, h: head.h, ys: head.ys, data }, owned);
            else if (head.kind === 2) this.onWorker({ type: 'batch', gen: head.gen, eof: true, video: [], audio: [] });
          },
          onClose: (err) => {
            if (this.disposed || this.frameStream !== stream) return;
            this.closeFrameStream();
            failed(err);
          },
        });
        this.frameStream = stream;
      } catch (err) { failed(err); }
    }

    closeFrameStream() {
      const stream = this.frameStream;
      this.frameStream = null;
      if (stream) stream.close();
    }

    nativeView(zoomed) {
      const view = this.meta.native && !this.disposed && this.worker ? pictureArea(zoomed) : null;
      if (view) this.postView(view, !!zoomed);
    }

    postView(view, zoomed = false) {
      this.nextView = null;
      this.worker.postMessage({ type: 'view', ...view, ...(zoomed ? { zoomed: true } : {}), ...(this.remoteStream && this.playing ? { playing: true } : {}) });
    }

    updateNativeSize() {
      const { video: v, audio: a } = this.info;
      this.meta.label = `${v ? `${v.codec} ${v.pixFmt}` : 'no video'}${a ? ` + ${a.codec}` : ''}${hdrLabel(v, this.hdrOutput)} · decoded by native ffmpeg${v && v.height !== v.sourceHeight ? ` · shown at ${v.width}×${v.height}` : ''}`;
      this.nativeLossy = !!v && (v.height !== v.sourceHeight || v.width !== v.sourceWidth || !/^(yuv420p|yuvj420p|nv12)$/.test(v.pixFmt || ''));
    }

    recoverFrameStream({ width, height }) {
      this.closeFrameStream();
      Object.assign(this.info.video, { width, height });
      this.updateNativeSize();
      this.noteRendition();
      env.onMeta(this);
      this.refreshNativeFrame(true);
    }

    refreshNativeFrame(recoverTransport = false, rel) {
      if (this.packetCache) this.packetCache.clear();
      this.tail?.clear();
      this.frames?.invalidate('params');
      this.noteRendition();
      const start = this.startT || 0;
      const end = this.meta.duration ? start + this.meta.duration - 0.5 / (this.fps || FALLBACK_FPS) : Infinity;
      const playhead = this.startT === null ? this.pauseT : this.now();
      const target = rel === undefined || this.startT === null ? playhead : start + rel;
      // A seek still in flight wins over the clock sample a resize brings: the resize must not cancel it.
      const t = this.seekTarget ?? Math.max(start, Math.min(target, end));
      this.seekAbs(t, this.playing, recoverTransport);
    }

    keepBuffers(bufs) {
      if (this.frameStream) for (const b of bufs || []) this.frameStream.recycle(b);
    }

    onNativeAudio(m) {
      if (m.gen !== this.gen) return;
      this.pipeline().answered();
      if (!this.soundIn().take(m.gen, [m], undefined).length) return;
      // Interleaved stereo f32 from the host.
      const raw = m.data.byteOffset % 4 ? m.data.slice() : m.data;
      const f = new Float32Array(raw.buffer, raw.byteOffset, m.n * 2);
      const l = new Float32Array(m.n);
      const r = new Float32Array(m.n);
      for (let i = 0, j = 0; i < m.n; i++, j += 2) { l[i] = f[j]; r[i] = f[j + 1]; }
      this.addAudio(m.t, m.rate || 48000, [l, r]);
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
        if (this.pendingCues) { const p = this.pendingCues; this.pendingCues = null; for (const c of p) if (c.track === this.subId) this.emitCue(c); }
      }
      this.lastT = fr.t;
      if (this.seekTarget !== null) {
        const goal = this.playing ? null : this.seekGoal;
        const d = goal ? goal.offer(fr.t) : seekPlanner.landingDecision({ target: this.seekTarget, gen: this.gen, playing: this.playing,
          timing: { startT: this.startT, fps: this.frameNumberRate(), frames: this.n }, playbackFps: this.fps,
          land: this.seekLand, holding: !!this.hold }, fr);
        if (d.kind === 'drop') { this.release(fr); return; }
        // After this batch: its later pictures would otherwise land on the new seek.
        if (d.kind === 'extend') { this.release(fr); queueMicrotask(() => this.extendStep(goal, d.to)); return; }
        if (d.kind === 'wait' && d.back) {
          const run = this.holdRun || (this.holdRun = []);
          run.push(fr);
          if (run.length > goal.keep) this.keepBack(run.shift());
          this.hold = run[0];
          return;
        }
        if (d.kind === 'wait') {
          if (this.hold) this.keepBack(this.hold);
          this.hold = fr;
          return;
        }
        const landed = (d.picture === 'held' ? this.hold : d.picture === 'back' ? this.holdRun?.[0] ?? fr : fr).t;
        if (d.picture === 'back') this.insertHold();
        else {
          if (d.picture === 'held') this.insert(this.hold);
          else {
            if (this.hold) this.keepBack(this.hold);
            if (d.clockTo !== undefined) this.pauseT = d.clockTo;
          }
          this.hold = null;
        }
        if (goal) this.landGoal(landed);
        this.seekTarget = null;
        // Landed when its picture is drawn (tick), not when decoded: a frame never shown is no landing.
        if (this.seekStartMs !== undefined) this.epochs().mark('landing');
        if (!this.playing) this.scheduleFill();
        if (this.playing) this.reanchor(this.pauseT);
      }
      this.insert(fr);
      if (this.loopCache && this.keepLoopBytes(fr.yuv ? fr.yuv.data.buffer.byteLength : frameBytes(fr))) {
        this.loopCache.video.push(fr);
        if (fr.yuv) this.loopCache.buffers.add(fr.yuv.data.buffer);
        // Held VideoFrames can use up the decoder's surfaces before it reaches EOF.
        else if (!this.noSpill && !fr.spilling) this.toMemory(fr);
      }
      if (!this.playing || this.remoteReadAhead()) this.spill();
    }

    // A VideoFrame clone holds the decoder's surface too.
    gpuFrames() {
      let n = this.queue.reduce((k, f) => k + (f.vf ? 1 : 0), 0);
      if (this.hold && this.hold.vf) n++;
      if (this.holdRun) for (const x of this.holdRun) if (x !== this.hold && x.vf) n++;
      if (this.lastShown && this.lastShown.vf) n++;
      return n + this.backGpuFrames();
    }

    /** The VideoFrames held for steps back: the playing tail's and the store's (copies in flight included). */
    backGpuFrames() {
      return (this.tail ? this.tail.size : 0) + (this.frames ? this.frames.stats().handles : 0);
    }

    // Hardware decoders stop when all output surfaces are held (Edge after ~13 frames): copy frames past GPU_FRAMES.
    spill() {
      if (this.noSpill) return;
      let keep = GPU_FRAMES - (this.hold && this.hold.vf ? 1 : 0) - (this.lastShown && this.lastShown.vf ? 1 : 0) - this.backGpuFrames();
      for (const fr of this.queue) {
        if (!fr.vf || fr.spilling) continue;
        if (keep-- > 0) continue;
        this.toMemory(fr);
      }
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

    /** The frame's planes in memory, or null when they must stay on the GPU (sets noSpill). */
    copyable(vf) {
      if (this.noSpill) return false;
      const fmt = vf.format;
      const w = vf.visibleRect ? vf.visibleRect.width : vf.codedWidth;
      const h = vf.visibleRect ? vf.visibleRect.height : vf.codedHeight;
      if ((fmt === 'I420' || fmt === 'NV12') && w === vf.displayWidth && h === vf.displayHeight) return true;
      this.noSpill = true;
      log(`frames stay on the GPU (${fmt}, ${w}x${h} shown ${vf.displayWidth}x${vf.displayHeight}); paused read-ahead limited`);
      return false;
    }

    async copyYuv(vf) {
      const fmt = vf.format;
      const w = vf.visibleRect ? vf.visibleRect.width : vf.codedWidth;
      const h = vf.visibleRect ? vf.visibleRect.height : vf.codedHeight;
      const src = new Uint8Array(vf.allocationSize());
      const lay = await vf.copyTo(src);
      if (vf.format === null) return null;
      const { data, layout } = fmt === 'NV12' ? nv12ToI420(src, lay, w, h) : { data: src, layout: lay };
      const cs = vf.colorSpace || {};
      return { width: w, height: h, data, layout, fullRange: !!cs.fullRange, space: this.frameMatrix(vf) };
    }

    async toMemory(fr) {
      const vf = fr.vf;
      if (!this.copyable(vf)) return;
      fr.spilling = true;
      try {
        const yuv = await this.copyYuv(vf);
        if (fr.vf !== vf || !yuv) return;
        if (this.loopCache?.video.includes(fr)) this.keepLoopBytes(yuv.data.byteLength - frameBytes(fr));
        fr.yuv = yuv;
        fr.bytes = yuv.data.byteLength;
        fr.vf = null;
        vf.close();
      } catch (e) {
        if (vf.format !== null) { this.noSpill = true; log(`frame copy failed: ${e && e.message || e}; paused read-ahead limited`); }
      } finally { fr.spilling = false; }
      wake();
      this.pump();
    }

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
      // A paused remote stream must leave room in the host's 20 s seek-history window for steps back.
      const videoUntil = this.remoteStream && !this.playing ? now + 10 : undefined;
      if (videoUntil !== undefined && this.readVT >= videoUntil) return;
      const vAhead = this.queue.length ? this.queue[this.queue.length - 1].t - now : 0;
      const pending = (this.vdec ? this.vdec.decodeQueueSize : 0);
      const bytes = Math.max(this.queuedBytes(), this.loopCache ? this.loopCache.bytes : 0) + this.keptBytes();
      const aEnd = this.pcm.end() ?? 0;
      const playingAhead = this.remoteReadAhead() ? REMOTE_AHEAD_S : 1;
      const ahead = this.playing ? playingAhead : this.fastDecoder() ? PAUSED_AHEAD_S : 3600;
      const gpuFull = this.vmode === 'webcodecs' && !this.playing && this.noSpill && this.gpuFrames() + pending >= GPU_FRAMES;
      // Only decoded frames count: a hardware decoder can hold its packets until it gets more.
      const needV = this.vmode !== 'none' && (this.queue.length + pending < 8 || vAhead < ahead) && bytes < this.budget() && pending < 30 && !gpuFull;
      const aStalled = this.vmode !== 'none' && this.readVT !== undefined && this.readVT > Math.max(aEnd, now) + 3;
      // Edge's AAC decoder releases sound at about real time: at 2x 500+ packets queued while the sound ran dry.
      const aInDecoder = this.amode === 'webcodecs' && this.aSubmitT !== undefined ? this.aSubmitT - Math.max(aEnd, now) : 0;
      const needA = this.amode !== 'none' && this.wantsAudio !== false && this.info?.transcode?.audioMuted !== true && aEnd - now < 1.5 * Math.max(1, this.rate) && !aStalled && aInDecoder < 2 * Math.max(1, this.rate);
      // Sound running low reads on past a full picture budget, within a bounded overshoot and in small reads.
      const demand = audioDemand({ needAudio: needA, soundAheadS: aEnd - now, rate: this.rate, playing: !!this.playing, bytes, budget: this.budget() });
      if ((this.catchUp && !this.hidden) || ((needV || needA || this.seekTarget !== null) && bytes < this.budget()) || demand.read) {
        this.pipeline().request();
        // Measured: one packet per batch until the first picture cut 1080p HEVC's first frame from ~220 to ~135 ms.
        const limit = demand.read && !(bytes < this.budget()) ? demand.limit
          : this.vmode === 'soft' ? (this.firstShown && !this.cfg.largeGrid ? 96 * 1024 : 1) : !this.playing && this.firstShown ? 64 * 1024 : 384 * 1024;
        if (this.remoteStream) this.remoteReadAt = performance.now();
        this.worker.postMessage({ type: 'more', gen: this.gen, limit, ...(videoUntil !== undefined ? { videoUntil } : {}) });
      }
    }

    fastDecoder() { return !!this.cfg.native || this.vmode === 'webcodecs'; }

    remoteReadAhead() { return this.remoteStream && this.info?.remoteStream?.linkAdaptive && !this.noSpill; }

    // checkJs: start
    /** @param {number} budget */
    setBudget(budget) { this.frameBudget = budget; this.syncBackBudget(); }
    // checkJs: end

    budget() { return this.frameBudget ?? (this.hidden ? 0 : this.mem.frames); }

    hasQueuedTime(time, lead) {
      return this.queue[0]?.t <= time + lead && this.queue[this.queue.length - 1].t >= time;
    }

    syncState() {
      const { startT, shownT, pauseT, seekTarget, eof, gen } = this;
      return Object.freeze({
        startT, shownT, pauseT, seekTarget, nextQueuedT: this.queue[0]?.t ?? null, eof, gen, fps: this.fps || FALLBACK_FPS,
        shownCount: this.shownCount || 0,
        current: shownT !== null && (!this.shownStale || this.vmode === 'none'),
      });
    }

    beginLoopCache() {
      const dur = this.meta.duration;
      // Picture subtitles have their own bounded history and can need the worker to read them again.
      const bitmap = this.info?.tracks?.sub?.some((s) => s.id === this.subId && s.kind === 'bitmap');
      if (this.loop && !this.hidden && !this.cfg.native && !this.remoteStream && this.vmode !== 'none'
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
      if (h) { this.cancelFill(); this.cancelSharp(); this.tail?.clear(); }
      if (h) this.thumbnailLeave(true);
      if (h && this.ac && !this.playing) this.audioOutput.restLater(0);
      // A live stream (Open Video URL…) can't seek back to where it was: its ffmpeg keeps running.
      const stopNative = this.cfg.native && !this.meta.live;
      if (!this.cfg.native || stopNative) this.worker.postMessage({ type: 'hidden', on: h });
      if (h && stopNative) this.resyncOnShow = true;
      this.syncBackBudget();
      if (h && (this.queue.length || this.loopCache)) {
        this.loopCache = null;
        for (const f of this.queue) this.release(f);
        this.queue = [];
        this.resyncOnShow = true;
      } else if (!h && this.resyncOnShow) {
        this.resyncOnShow = false;
        // Native: frames still in flight when the tab was hidden must not stand in for the seek that restarts ffmpeg.
        if (this.cfg.native) { for (const f of this.queue) this.release(f); this.queue = []; }
        // Paused on a frame not shown yet (a seek or step under way): that frame, not the picture it was replacing.
        const due = !this.playing && (this.seekTarget !== null || this.shownStale);
        // A cold step under way decodes to its own picture again, not to the keyframe it seeks from.
        const st = due ? this.pendingStep() : null;
        // Not a new request: a step on its way stays the decoder's own op (EnginePortAdapter).
        const op = this.portOp;
        if (st?.origin !== undefined) this.seekStep(st.origin, st.count, clock.now());
        else this.seekTime(this.rel(due || this.shownT === null ? this.pauseT : this.shownT), due);
        this.portOp = op;
      }
    }

    // A picture the frame store keeps too is counted there.
    queuedBytes() { return this.queue.reduce((n, f) => n + (f.yuv && this.frames?.ownsBuffer(f.yuv.data?.buffer) ? 0 : frameBytes(f)), 0); }

    // Planes the loop cache also holds are counted there already.
    keptBytes() {
      if (!this.frames) return 0;
      const loop = this.loopCache;
      return loop && loop.buffers.size ? this.frames.bytesBeyond((b) => loop.buffers.has(b)) : this.frames.stats().bytes;
    }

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
        busy: !this.settled(), waitingPicture: !!this.waitPic, previewReady: seekPlanner.previewReady(this),
      };
    }

    portInfo() {
      if (this.vmode === undefined || this.disposed) return null;
      const v = (this.info && this.info.video) || {};
      const kind = this.remoteStream ? 'remote' : this.cfg.native ? 'native' : this.vmode === 'webcodecs' ? 'webcodecs' : 'wasm';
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
      return this.wantPort?.have() ?? { facts: this.portFacts(), applied: { controls: null, pos: null }, landed: null };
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
      const route = this.remoteStream ? 'remote' : this.cfg?.native ? 'native' : this.vmode === 'webcodecs' ? 'webcodecs' : 'wasm';
      this.pipeline().setRendition({ width: v.width || this.meta?.width || 0, height: v.height || this.meta?.height || 0, lossy: !!this.nativeLossy, route });
    }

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
      const kept = !!this.frames && this.shownT !== null && at(this.frames.reachBack(this.prevOf(this.shownT, null), mid));
      if (at(this.shownT) || this.queue.some((f) => at(f.t)) || kept) return { cost: 'cached', ms: 0 };
      if (this.packetsHeld((this.startT || 0) + this.frameSeekTime(frame))) return { cost: 'packets' };
      return { cost: this.cfg.native && !this.remoteStream ? 'restart' : 'decode' };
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
      return !(this.queue.length && this.queue[0].t <= this.now() + 0.25 / (this.fps || FALLBACK_FPS));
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

    sampleRemoteLink(nowMs, now) {
      if (!this.playing || this.rate !== 1 || this.hidden || this.seekTarget !== null || this.remoteVideoEnd) {
        this.remoteWindow = null;
        return;
      }
      const w = this.remoteWindow || (this.remoteWindow = {
        eligibleSince: nowMs, start: nowMs, last: nowMs, readMs: 0, hostWaitMs: 0, frames: 0, bytes: 0, videoBytes: 0, lowMs: 0, bufferMs: 0,
      });
      const ahead = this.queue.length ? Math.max(0, this.queue[this.queue.length - 1].t - now) : 0;
      const dt = nowMs - w.last;
      if (ahead < 0.2) w.lowMs += dt;
      w.bufferMs += ahead * dt;
      w.last = nowMs;
      const span = nowMs - w.start;
      if (span < 2000) return;
      const fps = this.info.remoteStream.fps;
      const mediaMs = w.frames * 1000 / fps;
      const decodeFps = this.decodeRate;
      this.worker.postMessage({
        type: 'remoteLink', gen: this.gen,
        debugRate: this.debugRemoteRate !== undefined,
        kbps: w.readMs - w.hostWaitMs > 0 ? w.bytes * 8 / (w.readMs - w.hostWaitMs) : 0,
        readMs: w.readMs, hostWaitMs: w.hostWaitMs,
        videoKbps: mediaMs ? w.videoBytes * 8 / mediaMs : 0,
        mediaRate: mediaMs / span, buffer: w.bufferMs / span, starved: w.lowMs > span * 0.6,
        behind: this.behindUntil > nowMs && decodeFps !== null && decodeFps < 0.9 * fps,
      });
      // A read spanning two windows is charged once, when it arrives.
      Object.assign(w, { start: nowMs, readMs: 0, hostWaitMs: 0, frames: 0, bytes: 0, videoBytes: 0, lowMs: 0, bufferMs: 0 });
    }

    status() {
      const now = performance.now();
      if (this.vmode === undefined) return null;
      const rate = this.decodeRate;
      const ratio = rate !== null && this.fps ? rate / this.fps : null;
      const ahead = this.queue.length ? this.rel(this.queue[this.queue.length - 1].t) - this.currentTime() : 0;
      const behind = this.behindUntil && now < this.behindUntil;
      if (this.eof && !(this.vdec && this.vdec.decodeQueueSize) && this.seekTarget === null) {
        return { text: 'Fully decoded', level: 'ok', title: 'The rest of the video is decoded and in memory: playback and stepping are instant.' };
      }
      // Live transcode adapts through ABR and never frame-skips: local slow-playback notices don't apply.
      if (behind && !this.remoteStream) {
        const r = ratio !== null ? speedText(ratio) : 'slow';
        const mediaRatio = this.nonRef ? this.mediaRate : ratio;
        const offerSetup = !this.cfg.native && this.ffmpeg?.offer;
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
        ...(this.cfg.native ? { native: true } : {}), ...(this.remoteStream ? { remoteStream: true } : {}), ...s,
      };
      host.report(sample);
      return sample;
    }

    setWhenSlow(value) {
      this.whenSlow = value;
      this.catchUpPolicy.reset();
      if (this.nonRef) this.setNonRef(false);
      toast(this.whenSlow === 'every' ? 'When slow: show every frame' : 'When slow: skip frames, keep time');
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
      return this.remoteStream && !this.hidden && !this.eof && !this.queue.length && this.shownT !== null
        ? Math.min(time, this.remotePictureLimit()) : time;
    }

    remotePictureLimit() { return this.shownT + Math.max(0.15, 1 / (this.fps || FALLBACK_FPS)); }

    rebuffering() {
      const q = this.queue;
      return this.pipeline().rebuffering({
        nowMs: performance.now(), videoEnd: !!this.remoteVideoEnd,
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
      // remote stream holds until REBUFFER_S is queued (resuming on the first frame back bounced and crackled).
      const remoteDry = this.remoteStream && !this.queue.length && !this.eof && now >= this.remotePictureLimit();
      const pipe = this.pipeline();
      const remoteStarved = remoteDry || (this.remoteStream && pipe.waitingForPicture && this.rebuffering());
      const localStarved = !this.remoteStream && !this.audioMaster() && (this.whenSlow === 'every' || this.autoEvery)
        && !this.queue.length && !this.eof && now > this.shownT + (pipe.waitingForPicture ? 1 / (this.fps || FALLBACK_FPS) : 0.25);
      if (!this.followerClock && this.playing && this.vmode !== 'none'
        && this.seekTarget === null && this.shownT !== null && !this.hidden && (remoteStarved || localStarved)) {
        if (pipe.holdForPicture(performance.now(), remoteDry ? now : undefined) && !this.slowWarned) {
          log(`waiting for the picture at ${this.rel(this.shownT).toFixed(2)} s (${remoteStarved ? `remote stream buffering to ${pipe.rebufferTarget} s` : 'no sound drives the clock'})`);
        }
        if (!remoteStarved) this.catchUpPolicy.markBehind(performance.now());
        this.reanchorCount = (this.reanchorCount || 0) + 1;
        if (remoteStarved) this.reanchor(remoteDry ? now : pipe.heldAt ?? now);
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
      if (this.audioMayRun() && !(this.remoteStream && pipe.waitingForPicture) && !leaderHeld) this.scheduleAudio(now);
      this.pcm.trimBefore(now - 0.5);
      let show = null;
      const st = this.stepTo;
      const exactStep = !this.playing && this.seekTarget === null && (Math.abs(this.exactT - this.pauseT) < 1e-4
        || (!!st && st.gen === this.gen && !st.timer && Math.abs(st.t - this.pauseT) < 1e-4));
      const everyFrame = this.catchUpPolicy.everyFrame(performance.now(), !!this.playing, this.whenSlow);
      // A follower never plays a gap through (media/playback/sync.ts FollowerPacer); a landing seek is always shown.
      const paced = (this.followerPacer ??= new syncPolicy.FollowerPacer()).limit({ clockT: now, shownT: this.shownT,
        active: !!this.followerClock && !!this.playing && !this.hidden && this.seekTarget === null && !this.shownStale
          && !this.epochs().marked('landing'), ms: performance.now(), rate: this.rate || 1, fps: this.fps || FALLBACK_FPS });
      const due = timeline.dueIndex(this.queue, now, timeline.presentation,
        { fps: this.fps, limit: Math.min(limit, paced), exactStep, everyFrame: !!everyFrame });
      if (due >= 0 && this.playing) this.retireShown();
      for (let i = 0; i <= due; i++) {
        if (show) { if (this.playing) this.keepTail(show); else this.keepBack(show); this.dropped = (this.dropped || 0) + 1; }
        show = this.queue.shift();
      }
      if (show) {
        this.shownLate = this.playing && transport.pictureLate({ clock: now, picture: show.t, eof: this.pipeline().drained, queued: this.queue.length, after: 1 / (this.fps || FALLBACK_FPS) });
        if (this.shownLate) this.late = (this.late || 0) + 1;
        if (!this.followerClock && this.playing && transport.pictureLate({ clock: now, picture: show.t, eof: this.pipeline().drained, queued: this.queue.length, after: 0.25 }) && this.vmode !== 'none') {
          const decision = this.catchUpPolicy.late({
            now: performance.now(), whenSlow: this.whenSlow, lateBy: now - show.t, soft: this.vmode === 'soft',
            remote: !!this.remoteStream, skipping: !!this.skipping,
            // With non-reference frames dropped, fewer frames cover the same media time.
            speed: this.nonRef ? this.mediaRate : this.decodeRate && this.fps ? this.decodeRate / this.fps : undefined,
            fastAllowed: !!this.cfg.fastWhenBehind
              && !!(this.info && this.info.video && FAST_CODECS.has(this.info.video.codec)),
          });
          if (!this.slowWarned) {
            this.slowWarned = true;
            log(`decoding behind real time at ${this.rel(show.t).toFixed(2)} s (${this.whenSlow})`);
            if (!this.cfg.native && !(this.ffmpeg && this.ffmpeg.installed)) toast('Slower than real time here. Optional ffmpeg decodes this on the GPU.');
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
        if (!this.firstShown && this.cfg.native) mark('nativeDraw');
        if (this.remoteStream) {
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
        this.captureThumb(show.t);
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
        if (this.remoteStream) { if (this.playing) this.cancelSharp(); else this.scheduleSharp(); }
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
      if (this.remoteStream) this.sampleRemoteLink(performance.now(), now);
      this.pump();
    }

    // Before the next upload: the renderer then hands the shown planes back unless the store holds them.
    retireShown() {
      const prev = this.lastShown;
      if (!prev) return;
      this.lastShown = null;
      const sf = this.shownFrame;
      this.keepTail(prev.yuv && sf && sf.t === prev.t ? sf : prev);
    }

    noteShown(show) {
      if (this.lastShown && this.lastShown.vf) this.lastShown.vf.close();
      this.shownFmt = show.vf ? show.vf.format : null;
      this.lastShown = show.yuv ? { t: show.t, prevT: show.prevT, yuv: show.yuv } : show.vf ? { t: show.t, prevT: show.prevT, vf: show.vf.clone() } : null;
      this.shownFrame = show.yuv && !show.vf ? show : null; // stepFrame can hand it back to the queue or keepBack
    }

    loopAgain() {
      this.loopProgress ??= transport.createLoopProgress();
      return this.loopProgress(this.shownCount || 0, this.pcm.length > 0);
    }

    finishPlayback(at, reason, terminal, why) {
      const report = transport.endReport(reason, at, this.runFromT, terminal, !!this.hidden);
      this.endState = { gen: this.gen, reason, at: this.shownT ?? at };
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
      this.cancelFill();
      this.cancelSharp();
      this.audioOutput.play();
      this.playing = true;
      this.backLeads?.reset();
      if (this.remoteStream) this.worker.postMessage({ type: 'playback', playing: true });
      this.playStart = { t0: performance.now(), from: this.shownT ?? this.pauseT, sound: this.amode !== 'none' && !!this.ac };
      this.clearStepGoal();
      this.syncBackBudget();
      // No producer for a page-served read: seek the host, from the pending target (the shown frame predates it).
      if (this.epochs().marked('local')) { this.seekAbs(this.seekTarget ?? this.shownT ?? this.pauseT, true); return; }
      const end = this.endState?.gen === this.gen ? this.endState : undefined;
      const restart = transport.playFrom({
        atEnd: this.eof && !this.queue.length && this.pauseT >= this.endT() - 1e-6,
        pending: this.seekTarget !== null, start: this.startT || 0,
        stop: this.seekTarget ?? end?.at, reason: end?.reason,
      });
      if (restart !== null) { this.seekAbs(restart, true); return; }
      const refill = this.soundIn().plan(this.pauseT, this.gen, { sound: this.amode !== 'none' && !this.meta.live, heard: this.wantsAudio !== false,
        heldEnd: this.pcm.contiguousEnd(this.pauseT), route: this.remoteStream ? 'remote' : this.cfg.native ? 'native' : 'worker' });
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
      if (this.remoteStream) this.worker.postMessage({ type: 'playback', playing: false });
      this.transport({ type: 'pause' });
      this.audioOutput.restLater();
      this.syncBackBudget();
      this.flushTail();
      if (this.nonRef || this.nonRefUsed || this.fastUsed) {
        if (this.nonRef) this.setNonRef(false);
        this.setFast(false);
        this.seekAbs(this.shownT !== null ? this.shownT : this.pauseT, false);
        return;
      }
      this.spill();
      // No new picture comes after a plain pause: the frame on screen is the lossy playing one until a sharp still.
      if (this.remoteStream) this.scheduleSharp();
    }

    beginScrub() {
      if (this.scrubHeldT !== undefined) return;
      this.scrubHeldT = this.shownT ?? this.now();
      this.backLeads?.reset();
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

    seekAbs(t, keepPlaying, recoverTransport = false) {
      wake();
      const wasPlaying = keepPlaying !== undefined ? keepPlaying : this.playing;
      if (!wasPlaying && this.nonRef) this.setNonRef(false);
      if (!wasPlaying) this.setFast(false);
      if (!this.fast) this.fastUsed = false;
      this.nonRefUsed = !!this.nonRef;
      this.epochs().beginRequest();
      this.followerHold?.reset();
      this.loopCache = null;
      this.remoteWindow = null;
      this.remoteFragment = null;
      this.remoteVideoEnd = false;
      this.pipeline().releasePicture();
      if (t === (this.startT || 0)) this.beginLoopCache();
      this.resetRate();
      this.readVT = undefined;
      this.ownSoundIn?.reset();
      this.catchUp = false;
      for (const f of this.queue) this.release(f);
      this.queue = [];
      this.releaseHold();
      this.lookAt(t, this.shownT !== null && t < this.shownT ? -1 : 1);
      this.pcm.clear();
      this.audioKeepUntil = undefined;
      this.pipeline().restart();
      // No picture (vmode none): nothing would clear a seek target.
      Object.assign(this, seekPlanner.seekStart(t, { picture: this.vmode !== 'none' }));
      this.seekStartMs = clock.now();
      this.outCount = 0;
      this.ptsBase = undefined;
      if (this.vdec) { try { this.vdec.close(); } catch {} this.makeVideoDecoder(); }
      if (this.adec) { try { this.adec.close(); } catch {} this.makeAudioDecoder(); }
      this.playing = wasPlaying;
      this.jumpTo(t);
      this.cancelSharp();
      log(`seek to ${this.rel(t).toFixed(3)} s (gen ${this.gen})`);
      if (this.remoteStream && !wasPlaying && !recoverTransport && this.seekFromPackets(t)) return;
      const have = this.remoteStream && wasPlaying && !recoverTransport ? this.packetsHeld(t) : null;
      const sound = have && !this.soundCacheOff && this.amode !== 'none' ? this.packetCache.soundFrom(t, have.lastT + 1) : null;
      if (have && sound) have.audioUntil = sound.end;
      this.pendingHave = have ? { gen: this.gen, packets: have.packets, sound: sound ? sound.items : [], audioUntil: sound ? sound.end : undefined } : null;
      if (this.fill) this.fill = null;
      if (this.nextView) this.postView(this.nextView);
      const back = this.backLead(t, wasPlaying, recoverTransport);
      this.worker.postMessage({ type: 'seek', gen: this.gen, t, ...(back ? { back } : {}),
        ...(have ? { have: { keyT: have.keyT, lastT: have.lastT, enc: have.enc, ...(have.audioUntil !== undefined ? { audioUntil: have.audioUntil } : {}) } } : {}),
        ...(this.remoteStream ? { playing: this.playing, clock: !!isClock(), priority: !!isPriority(), warm: this.warmHook !== undefined ? this.warmHook : !!isClock() } : {}),
        ...(this.remoteStream && this.fastFirstHook !== undefined ? { fastFirst: this.fastFirstHook } : {}),
        ...(this.remoteStream && this.quickHook !== undefined ? { quick: this.quickHook } : {}),
        ...(recoverTransport ? { recoverTransport: true } : {}) });
    }

    /** Native ffmpeg decodes this many pictures before a paused step back's target, for the steps after it. */
    backLead(t, playing, recoverTransport) {
      const planner = this.backLeads ??= new BackLeadPlanner();
      const eligible = !!this.cfg?.native && !this.remoteStream && !playing && !recoverTransport && !this.hidden
        && this.scrubHeldT === undefined && this.vmode !== 'none';
      const kept = this.shownFrame ?? this.lastShown;
      return planner.plan({ target: t, shown: this.shownT, fps: this.fps || FALLBACK_FPS, eligible,
        budgetBytes: eligible ? this.frameStore().stats().budgetBytes : 0, frameBytes: frameBytes(kept) });
    }

    // The flush is needed: a hardware decoder can hold its last frames until more input comes, and none will.
    seekFromPackets(t) {
      const cache = this.packetCache;
      if (!cache || this.vmode !== 'webcodecs' || !this.vdec || this.vdec.state !== 'configured') return false;
      const plan = cache.find(t);
      if (!plan) return false;
      const epoch = this.epochs().request;
      this.epochs().mark('local');
      this.pipeline().answered();
      this.seekTarget = this.pauseT = plan.frameT;
      this.anchor(plan.frameT);
      const packets = plan.prefix.concat(plan.continuation).map((p) => ({ kind: 'packet', ...p }));
      const bytes = packets.reduce((n, p) => n + p.data.byteLength, 0);
      log(`seek to ${this.rel(plan.frameT).toFixed(3)} s from the page's packets: ${plan.prefix.length} to the target + ${plan.continuation.length} after, `
        + `${(bytes / 1024).toFixed(0)} KiB, keyframe ${this.rel(plan.keyT).toFixed(3)} s, nothing sent over the link`);
      queueMicrotask(() => {
        if (!epoch.current) return;
        this.onBatch({ gen: epoch.gen, video: packets, audio: [], local: true });
        const dec = this.vdec;
        if (dec && dec.state === 'configured') dec.flush().catch(() => {});
      });
      return true;
    }

    // A check already due is not pushed back: a run of steps keeps the fill ahead of it.
    scheduleFill() {
      const check = this.epochs().timer('fill');
      if (!this.remoteStream || !this.packetCache || check.pending) return;
      check.start(() => this.fillBehind(), FILL_CHECK_MS);
    }

    fillBehind() {
      const cache = this.packetCache;
      if (this.disposed || !cache || !this.remoteStream || this.playing || this.hidden || this.fill) return;
      if (this.vmode !== 'webcodecs' || this.seekTarget !== null || this.shownT === null) return;
      if (this.fillRetryAt && performance.now() < this.fillRetryAt) return;
      const f = 1 / (this.fps || FALLBACK_FPS);
      const start = this.startT || 0;
      const need = this.shownT - FILL_AHEAD_S;
      if (need <= start + f / 2 || cache.find(need)) return;
      let to = this.shownT;
      for (let i = 0; i < 64; i++) {
        const h = cache.find(to - 0.5 * f);
        if (!h || !(h.keyT < to - f / 4)) break;
        to = h.keyT;
      }
      const from = Math.max(start, to - FILL_SPAN_S);
      if (to - from < f / 2) return;
      const id = this.epochs().sequence('fill');
      this.fill = { id, gen: `fill:${id}`, from, to, t0: performance.now(), n: 0, lastT: -Infinity };
      log(`fill behind the paused frame: ${this.rel(from).toFixed(3)}-${this.rel(to).toFixed(3)} s asked from the host`);
      this.worker.postMessage({ type: 'fill', id, from, to });
    }

    onFillBatch(m) {
      const fl = this.fill;
      if (!fl || m.id !== fl.id || !this.packetCache) return;
      for (const p of m.video) {
        this.packetCache.add(fl.gen, p);
        if (Number.isFinite(p.t) && !(p.t <= fl.lastT)) fl.lastT = p.t;
      }
      fl.n += m.video.length;
      if (!m.done) {
        if (!this.playing) this.worker.postMessage({ type: 'fillMore', id: fl.id });
        return;
      }
      this.fill = null;
      // A fill that stopped short must not claim frames it never sent, or a step back into them shows another frame.
      const short = !!m.error || !(fl.lastT >= fl.to - 1.5 / (this.fps || FALLBACK_FPS));
      if (short) {
        this.packetCache.close(fl.gen, -Infinity);
        log(fl.n ? `fill behind the paused frame: ${fl.n} frames to ${this.rel(fl.lastT).toFixed(3)} s only (${m.error || 'ended early'})`
          : `fill behind the paused frame: none (${m.error || 'no frames'})`);
        this.fillRetryAt = performance.now() + (m.error === 'busy' ? 2000 : 30000);
        return;
      }
      this.packetCache.close(fl.gen, fl.to);
      log(`fill behind the paused frame: ${fl.n} frames from ${this.rel(fl.from).toFixed(3)} s held in ${Math.round(performance.now() - fl.t0)} ms`);
      this.scheduleFill();
    }

    cancelFill() {
      this.epochs().timer('fill').stop();
      if (!this.fill) return;
      this.fill = null;
      this.worker.postMessage({ type: 'fillStop' });
    }

    scheduleSharp() {
      this.cancelSharp();
      if (!this.sharpWanted()) return;
      const r = { t: this.shownT, shown: this.shownCount || 0, gen: this.gen };
      this.epochs().timer('sharp').start(() => this.requestSharp(r), SHARP_WAIT_MS);
    }

    sharpWanted() {
      return !!this.remoteStream && !!this.nativeLossy && !this.sharpOff && !this.playing && !this.hidden && !this.disposed
        && this.vmode === 'webcodecs' && !!this.vconf && typeof VideoDecoder !== 'undefined';
    }

    sharpStill(r) {
      return this.sharpWanted() && this.seekTarget === null && this.gen === r.gen && (this.shownCount || 0) === r.shown
        && this.shownT === r.t && !this.shownStale && !this.pendingStep();
    }

    requestSharp(r) {
      if (!this.sharpStill(r)) return;
      r.id = this.epochs().sequence('sharp');
      r.t0 = performance.now();
      r.pieces = [];
      r.bytes = 0;
      this.sharp = r;
      const st = this.sharpStats || (this.sharpStats = { asked: 0, shown: 0, dropped: 0, failed: 0 });
      st.asked++;
      this.worker.postMessage({ type: 'sharp', id: r.id, t: r.t });
    }

    onSharpFrame(m) {
      const r = this.sharp;
      if (!r || m.id !== r.id) return;
      const st = this.sharpStats;
      if (m.error) {
        this.sharp = null;
        st.failed++;
        log(`sharp frame: none (${m.error})`);
        return;
      }
      const receive = () => {
        if (this.sharp !== r) return;
        if (!this.sharpStill(r)) { this.cancelSharp(); st.dropped++; return; }
        r.pieces.push(m.data);
        r.bytes += m.data.byteLength;
        if (!m.done) { this.worker.postMessage({ type: 'sharpMore', id: r.id }); return; }
        const data = new Uint8Array(r.bytes);
        let at = 0;
        for (const x of r.pieces) { data.set(x, at); at += x.byteLength; }
        r.pieces = [];
        r.arrivedMs = performance.now();
        const dec = this.sharpDecoder(m);
        if (!dec) { this.sharp = null; st.failed++; return; }
        try {
          dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: Math.round(r.t * 1e6), data }));
          this.sideJobs.push({ kind: 'sharp', r });
          dec.flush().catch(() => {});
        } catch (e) {
          this.sharp = null;
          st.failed++;
          log(`sharp frame: decode failed (${e && e.message || e})`);
        }
      };
      if (this.debugRemoteRate > 0) this.epochs().timeout(receive, m.data.byteLength * 1000 / this.debugRemoteRate);
      else receive();
    }

    onQuickFrame(m) {
      if (m.gen !== this.gen || !m.data) return;
      const r = { gen: m.gen, t: m.t, w: m.w, h: m.h, bytes: m.data.byteLength };
      const st = this.quickStats || (this.quickStats = { got: 0, shown: 0, dropped: 0, failed: 0 });
      st.got++;
      const receive = () => {
        if (!this.quickStill(r)) { st.dropped++; return; }
        const dec = this.sharpDecoder();
        if (!dec) { st.failed++; return; }
        r.arrivedMs = performance.now();
        this.quick = r;
        try {
          dec.decode(new EncodedVideoChunk({ type: 'key', timestamp: Math.round(r.t * 1e6), data: m.data }));
          this.sideJobs.push({ kind: 'quick', r });
          dec.flush().catch(() => {});
        } catch (e) {
          this.quick = null;
          st.failed++;
          log(`quick picture: decode failed (${e && e.message || e})`);
        }
      };
      if (this.debugRemoteRate > 0) this.epochs().timeout(receive, m.data.byteLength * 1000 / this.debugRemoteRate);
      else receive();
    }

    quickStill(r) {
      return !!this.remoteStream && !this.playing && !this.hidden && !this.disposed && this.vmode === 'webcodecs'
        && this.gen === r.gen && this.seekTarget !== null && Math.abs(r.t - this.seekTarget) < 0.5 / (this.fps || FALLBACK_FPS)
        && !!this.vconf && typeof VideoDecoder !== 'undefined';
    }

    /** @param {any} vf @param {any} r */
    showQuick(vf, r) {
      const current = !!r && this.quick === r;
      if (current) this.quick = null;
      wake();
      const st = this.quickStats;
      if (!current || Math.round(r.t * 1e6) !== vf.timestamp || !this.quickStill(r)) { vf.close(); if (st) st.dropped++; return; }
      let big = null;
      try {
        // The renderer sizes its canvas by the frame's display size, which is the stream's.
        big = r.w > 0 && r.h > 0 ? new VideoFrame(vf, { displayWidth: r.w, displayHeight: r.h }) : null;
        const picture = { pts: r.t, frame: this.frameAt(r.t), gen: this.gen, quality: 'quick',
          width: r.w || vf.displayWidth, height: r.h || vf.displayHeight };
        this.present(big || vf, null, picture);
        this.ports().emit('picture', picture);
      } catch (e) {
        st.failed++;
        log(`quick picture: draw failed (${e && e.message || e})`);
        return;
      } finally { if (big) big.close(); vf.close(); }
      const now = performance.now();
      st.shown++;
      st.last = {
        t: r.t, frame: this.frameAt(r.t), bytes: r.bytes, size: [vf.codedWidth, vf.codedHeight], gen: this.gen,
        shownCount: this.shownCount || 0, sinceSeekMs: this.seekStartMs !== undefined ? Math.round(now - this.seekStartMs) : null,
        decodeMs: Math.round(now - r.arrivedMs),
      };
      log(`quick picture shown at ${this.rel(r.t).toFixed(3)} s: ${(r.bytes / 1024).toFixed(0)} KiB, `
        + `${st.last.sinceSeekMs} ms after the seek`);
    }

    // Own decoder: an IDR fed to the main decoder would break the references of the P-frames after it.
    // A sharp still is the tile's size, not the playing one's (480p playing, a 4K still): its level can be higher.
    /** @param {{ w?: number, h?: number, level?: number }} [still] */
    sharpDecoder(still) {
      const d = this.sharpDec;
      const level = still && still.level > 0 ? still.level : 0;
      if (d && d.state === 'configured' && level <= (this.sharpLevel || 0)) return d;
      if (d) { try { d.close(); } catch {} this.sharpDec = null; }
      // Outputs answer requests in decode order (one IDR each); an older result must not stand in for a newer one.
      this.sideJobs = [];
      const conf = { ...this.vconf };
      const avc = /^avc1\.([0-9a-f]{4})([0-9a-f]{2})$/i.exec(String(conf.codec || ''));
      const own = avc ? parseInt(avc[2], 16) : 0;
      if (avc && level > own) {
        conf.codec = `avc1.${avc[1]}${level.toString(16).padStart(2, '0')}`;
        if (still.w > 0 && still.h > 0) { conf.codedWidth = still.w; conf.codedHeight = still.h; }
      }
      try {
        const dec = new VideoDecoder({
          output: (vf) => {
            const job = this.sideJobs.shift();
            if (job && job.kind === 'quick') this.showQuick(vf, job.r); else this.showSharp(vf, job ? job.r : null);
          },
          error: (e) => { log(`sharp frame decoder: ${e && e.message || e}`); if (this.sharpDec === dec) this.sharpDec = null; },
        });
        dec.configure(conf);
        this.sharpDec = dec;
        this.sharpLevel = Math.max(level, own);
        return dec;
      } catch (e) {
        log(`sharp frame decoder unavailable: ${e && e.message || e}`);
        this.sharpOff = true;
        return null;
      }
    }

    /** @param {any} vf @param {any} r */
    showSharp(vf, r) {
      wake();
      if (!r || this.sharp !== r || Math.round(r.t * 1e6) !== vf.timestamp || !this.sharpStill(r)) {
        vf.close();
        // Only its own request ends here; an older request's late picture leaves the current one waiting.
        if (r && this.sharp === r) this.sharp = null;
        if (this.sharpStats) this.sharpStats.dropped++;
        return;
      }
      this.sharp = null;
      try {
        // Tests tell the thumbnail and the stats apart by req and gen.
        if (this.cfg.debug || env.debug) this.sharpThumb = { ...sharpThumb(vf, r.t), req: r.id, gen: r.gen };
        const picture = { pts: r.t, frame: this.frameAt(r.t), gen: this.gen, quality: 'sharp', replaces: r.t,
          width: vf.displayWidth, height: vf.displayHeight };
        this.present(vf, null, picture);
        this.captureThumb(r.t);
        this.ports().emit('picture', picture);
      } finally { vf.close(); }
      const now = performance.now();
      const st = this.sharpStats;
      st.shown++;
      st.last = {
        t: r.t, frame: this.frameAt(r.t), bytes: r.bytes, req: r.id, gen: r.gen,
        ms: Math.round(now - r.t0), linkMs: Math.round(r.arrivedMs - r.t0), decodeMs: Math.round(now - r.arrivedMs),
        sinceSeekMs: this.seekStartMs !== undefined ? Math.round(now - this.seekStartMs) : null,
      };
      log(`sharp frame shown at ${this.rel(r.t).toFixed(3)} s: ${(r.bytes / 1024).toFixed(0)} KiB, ${st.last.ms} ms after asking `
        + `(${st.last.linkMs} ms to arrive)`);
    }

    cancelSharp() {
      this.epochs().timer('sharp').stop();
      const r = this.sharp;
      if (!r) return;
      this.sharp = null;
      this.worker.postMessage({ type: 'sharpStop' });
    }

    packetsHeld(t) {
      const cache = this.packetCache;
      if (!cache || this.vmode !== 'webcodecs') return null;
      const plan = cache.find(t);
      if (!plan) return null;
      const packets = plan.prefix.concat(plan.continuation);
      return { keyT: plan.keyT, lastT: packets[packets.length - 1].t, enc: plan.enc, packets: packets.map((p) => ({ kind: 'packet', ...p })) };
    }

    takeHeld(m) {
      const held = this.pendingHave;
      this.pendingHave = null;
      if (!held || held.gen !== m.gen || !m.have) return;
      const bytes = held.packets.reduce((n, p) => n + p.data.byteLength, 0);
      log(`seek to ${this.rel(m.t).toFixed(3)} s: ${held.packets.length} packets (${(bytes / 1024).toFixed(0)} KiB) from the page`
        + `${held.sound.length ? ` and sound to ${this.rel(held.audioUntil).toFixed(3)} s` : ''}, the host sends what follows`);
      // Opus decodes first and the host's next batches wait for it (soundGate); re-sent sound is cut at audioKeepUntil.
      const opus = held.sound.filter((it) => it.kind === 'opus');
      const epoch = this.epochs().request;
      const keep = () => { if (held.sound.length && epoch.current) this.audioKeepUntil = held.audioUntil; };
      this.onBatch({ gen: m.gen, video: held.packets, audio: held.sound.filter((it) => it.kind !== 'opus'), local: true });
      if (!opus.length) { keep(); return; }
      const gate = this.decodeRemoteAudio(opus).then((audio) => {
        if (!epoch.current) return;
        this.onBatch({ gen: m.gen, video: [], audio, local: true });
        keep();
      }, (e) => log(`held sound decode failed: ${e && e.message || e}`)).finally(() => { if (this.soundGate === gate) this.soundGate = null; });
      this.soundGate = gate;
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
      if (this.vdec) { try { this.vdec.close(); } catch {} this.makeVideoDecoder(); }
      if (this.adec) { try { this.adec.close(); } catch {} this.makeAudioDecoder(); }
      this.reanchor(this.now()); // same time: restarts the stretcher
      this.pcm.clear();
      this.audioKeepUntil = undefined;
      this.skips = (this.skips || 0) + 1;
      this.catchUpPolicy.skipped(performance.now());
      this.worker.postMessage({ type: 'seek', gen: this.gen, t, fast: true });
    }

    // land +1: a target in a gap lands on the next picture, not the one before.
    seekTime(rel, stepping = false, force = false, land = 0) {
      if (this.vmode === undefined) return;
      if (this.meta.live) return;
      if (!stepping) { this.portOp++; this.clearStepGoal(); }
      this.blockCache?.resetUnreadable();
      this.catchUpPolicy.reset();
      force ||= this.transportErrors?.stopped(this.gen) === true;
      const dur = this.meta.duration || 0;
      let t = (this.startT || 0) + Math.max(0, dur ? Math.min(rel, dur) : rel);
      const cover = land === 0 && !this.playing && !this.remoteStream;
      if (land > 0 && !force && !this.playing && this.shownT !== null && this.shownT < t && this.queue.length
        && this.queue[0].t > this.shownT) {
        const want = this.frameAt(t);
        const next = this.queue.find((x) => this.frameAt(x.t) >= want);
        if (next && next.t > t) t = next.t;
      }
      if (!force && this.queue.length && t >= this.queue[0].t - 1e-3 && t <= this.queue[this.queue.length - 1].t && (this.shownT === null || t >= this.shownT)) {
        this.passTo(t);
        if (cover) t = this.queue[0].t;
        this.endState = undefined;
        this.shownStale = true;
        this.pauseT = t;
        this.jumpTo(t);
        if (cover) this.landGoal(t);
        return;
      }
      if (!force && !this.playing && this.shownT !== null && this.seekTarget === null && t < this.shownT - 1e-4
        && this.stepBack({ to: t }, this.shownT) !== null) return;
      this.seekAbs(t);
      this.seekLand = land;
      if (cover && this.seekTarget !== null) this.seekGoal = PtsLanding.cover(t, this.startT || 0);
    }
    frameSeekTime(i) { return timeline.timeOfFrame(i, { fps: this.frameNumberRate() }); }
    // A frame number lands on its nominal slot (seek-planner.ts landingDecision), a time on the picture covering it.
    // Only a frame number is clamped half a nominal frame before the end: a picture's exact time never moves.
    seekFrame(i, force = false, land = 0) {
      const dur = this.meta.duration || 0;
      const t = this.frameSeekTime(i);
      this.seekTime(dur ? Math.min(t, dur - 0.5 / (this.fps || FALLBACK_FPS)) : t, false, force, land);
      this.seekGoal = null;
    }
    pendingStep() {
      const st = this.stepTo;
      if (!this.playing && st && st.gen === this.gen
        && (st.timer || this.seekTarget !== null || (this.shownCount || 0) === st.shown)) return st;
      return null;
    }

    // A step before the previous one is on screen counts from that step's picture: else 10 notches back moved 1-2 frames.
    stepFrame(d) {
      this.portOp++;
      this.pause();
      if (this.shownT === null || this.vmode === 'none') { this.endSteps(); this.seekFrame(this.currentFrame() + d); return true; }
      const st = this.pendingStep();
      const waiting = !!st && !!st.timer; // memory belongs to an older target
      const base = st ? st.t : this.shownT;
      const next = waiting || d < 0 ? undefined : pictureAfter(this.queue, base, d);
      // Stale until drawn: hidden before then, the tab shows this picture again, not the one it steps from.
      if (next) { this.passTo(next.t); this.shownStale = true; this.pauseT = next.t; this.jumpTo(next.t); }
      const hit = next ? next.t : waiting || d > 0 ? null : this.stepBack({ steps: -d }, base);
      if (hit !== null) { this.stepTo = { t: hit, gen: this.gen, shown: this.shownCount || 0, at: st ? st.at : 0 }; return true; }
      if (this.meta.live || (d > 0 && this.eof && !this.queue.length)) return false;
      // Notches during a decode count pictures from the picture it started at, in presentation order.
      const more = !!st && (waiting || this.seekTarget !== null) && st.origin !== undefined;
      const origin = more ? st.origin : base;
      const count = (more ? st.count : 0) + d;
      const now = clock.now();
      if (waiting) {
        st.count = count;
        if (st.quietFrom !== undefined) { clock.clearTimer(st.timer); st.timer = clock.setTimer(() => this.flushStep(st), this.quietWait(st, now)); }
        return true;
      }
      const remote = !!this.remoteStream;
      const wait = st && this.seekTarget !== null ? (remote ? REMOTE_STEP_QUIET_MS : STEP_SEEK_MS - (now - st.at)) : 0;
      if (wait > 0) {
        const s = { t: origin, gen: this.gen, shown: this.shownCount || 0, at: st.at, origin, count };
        if (remote) s.quietFrom = now;
        s.timer = clock.setTimer(() => this.flushStep(s), wait);
        this.stepTo = s;
        return true;
      }
      return this.seekStep(origin, count, now);
    }

    flushStep(s) {
      s.timer = null;
      if (this.stepTo !== s || s.gen !== this.gen || this.playing) return;
      this.seekStep(s.origin, s.count, clock.now());
    }

    /** Decodes from the keyframe before `origin` and lands `count` pictures from it (media/playback/pts-landing.ts). */
    seekStep(origin, count, at) {
      const goal = PtsLanding.step(origin, count, this.startT || 0);
      this.seekTime(this.rel(goal.seekAt), true, true);
      this.seekGoal = goal;
      this.stepTo = { t: origin, gen: this.gen, shown: this.shownCount || 0, at, origin, count };
      return true;
    }

    extendStep(goal, to) {
      if (this.disposed || this.seekGoal !== goal || this.seekTarget === null || this.playing) return;
      const st = this.stepTo?.gen === this.gen ? this.stepTo : null;
      this.seekTime(this.rel(to), true, true);
      this.seekGoal = goal.extended(to);
      if (st) st.gen = this.gen;
    }

    /** A PTS landing draws exactly its picture: the tick's nominal lead would pass on to the next one of a dense VFR run. */
    landGoal(t) {
      this.pauseT = t;
      this.exactT = t;
      const st = this.stepTo;
      if (st && st.gen === this.gen && !st.timer) st.t = t;
    }

    quietWait(s, now) { return Math.max(0, Math.min(REMOTE_STEP_QUIET_MS, s.quietFrom + REMOTE_STEP_MAX_MS - now)); }

    clearStepGoal() {
      if (this.stepTo && this.stepTo.timer) clock.clearTimer(this.stepTo.timer);
      this.stepTo = null;
    }

    endSteps() {
      this.clearStepGoal();
      this.tail?.clear();
      this.frames?.clear();
    }

    /** The decoded pictures kept for steps back (media/engine/frame-store.ts), made on first use. */
    frameStore() {
      if (!this.frames) {
        this.frames = new FrameStore({
          clock,
          copy: (vf) => (this.copyable(vf) ? this.copyYuv(vf).then((yuv) => { if (!yuv) throw new Error('frame closed'); return yuv; }) : null),
          onFree: (yuv) => this.freeKept(yuv),
        });
        if (this.backAt !== undefined) this.frames.setPlayhead(this.backAt, this.backDir);
        this.syncBackBudget();
      }
      return this.frames;
    }

    syncBackBudget() {
      if (!this.frames) return;
      const { behind } = resolveFrameBudget({ frames: this.budget(), hidden: !!this.hidden, remote: !!this.remoteStream,
        paused: !this.playing, dir: this.backDir, overrideMB: this.cfg.backHistoryMB });
      this.frames.setBudget(behind);
    }

    lookAt(t, dir) {
      this.backAt = t;
      this.backDir = dir;
      if (!this.frames) return;
      this.frames.setPlayhead(t, dir);
      this.syncBackBudget();
    }

    // Proven adjacency: a picture links to the one before it only within one unbroken decode run.
    // nonRefUsed, not nonRef: a batch the worker skipped in can still arrive after skipping is turned off.
    linkFrame(fr) {
      const run = this.decodeRun;
      const linked = run && run.gen === this.gen && !this.nonRefUsed && !this.fast && !this.skipping && run.t < fr.t - 1e-4;
      fr.prevT = linked ? run.t : undefined;
      if (!run || run.gen !== this.gen || run.t < fr.t) this.decodeRun = { gen: this.gen, t: fr.t };
      else this.decodeRun = null;
    }

    /** Puts one picture on the sink; the caller still owns (and closes) a VideoFrame. */
    present(vf, yuv, picture) {
      const meta = { pts: picture.pts, srcPts: Number.isFinite(picture.srcPts) ? picture.srcPts : null,
        frame: Number.isFinite(picture.frame) ? picture.frame : null, width: picture.width, height: picture.height,
        ...this.sourceSize(picture.width, picture.height), rotation: this.rotation || 0, quality: picture.quality,
        gen: picture.gen };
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
      return !!this.frames?.ownsBuffer(buf) || this.queue.some((f) => f.yuv && f.yuv.data && f.yuv.data.buffer === buf);
    }

    keepBack(fr) {
      if (this.playing || this.hidden || fr.spilling) { this.release(fr); return; }
      // Copies of pictures far before a seek target are wasted work: they would be evicted first.
      if (fr.vf && (this.noSpill || (this.seekTarget !== null && this.seekTarget - fr.t > 3))) { this.release(fr); return; }
      this.frameStore().put(fr);
    }

    /**
     * A picture passed while playing. Planes in memory go to the store as they are; a VideoFrame waits in the tail and
     * is copied on pause, or now when the copy cannot slow playback. Takes ownership of `fr`.
     */
    keepTail(fr) {
      const off = this.hidden || this.nonRefUsed || this.fast || this.fastUsed || this.skipping || fr.spilling;
      if (off || !Number.isFinite(fr.t)) { this.release(fr); return; }
      const store = this.frameStore();
      store.setPlayhead(fr.t, 1);
      if (!fr.vf) { if (fr.yuv) store.put(fr); return; }
      if (this.noSpill) { this.release(fr); return; }
      this.tail ??= new PlayingTail(TAIL_GPU_FRAMES);
      const out = this.tail.push({ t: fr.t, prevT: fr.prevT, vf: fr.vf, bytes: frameBytes({ vf: fr.vf }) });
      if (!out) return;
      const st = store.stats();
      const slack = !this.shownLate && !(this.vdec && this.vdec.decodeQueueSize > 2) && st.copiesInFlight === 0 && st.gpu === 0;
      if (slack) store.put(out);
      else this.release(out);
    }

    /** On pause: the tail's VideoFrames go to the store, which copies them to memory. */
    flushTail() {
      if (!this.tail || !this.tail.size) return;
      const run = this.tail.drain();
      if (this.hidden) { for (const fr of run) this.release(fr); return; }
      const store = this.frameStore();
      for (const fr of run) store.put(fr);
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

    // The pictures a forward step or in-queue seek passes (and the one on screen) go to the store, not away.
    passTo(t) {
      this.lookAt(t, 1);
      const n = this.shownT;
      if (!this.playing && n !== null && n < t - 1e-4 && !this.queue.some((x) => Math.abs(x.t - n) < 1e-4)
        && !this.frames?.has(n)) {
        const sf = this.shownFrame;
        const ls = this.lastShown;
        if (sf && sf.t === n && sf.yuv) this.keepBack(sf);
        else if (ls && ls.vf && ls.t === n) {
          let vf = null;
          try { vf = ls.vf.clone(); } catch { vf = null; }
          if (vf) this.keepBack({ t: n, prevT: ls.prevT, vf, bytes: frameBytes({ vf }) });
        }
      }
      while (this.queue.length > 1 && this.queue[1].t <= t + 1e-3) this.keepBack(this.queue.shift());
    }

    /** The frame N at `base` back in the queue when a step back from it needs it again; false if it cannot be. */
    restoreShown(base) {
      if (this.shownT === null || Math.abs(this.shownT - base) >= 1e-4) return null;
      if (this.queue.some((x) => Math.abs(x.t - this.shownT) < 1e-4)) return null;
      const kept = this.frames?.get(this.shownT);
      if (kept) return kept;
      const sf = this.shownFrame;
      if (sf && sf.t === this.shownT && sf.yuv) {
        this.keepBack(sf); // else its buffer goes back to the decoder after the next upload
        return sf;
      }
      const ls = this.lastShown;
      if (ls && ls.vf) {
        try { const vf = ls.vf.clone(); return { t: this.shownT, prevT: ls.prevT, vf, bytes: frameBytes({ vf }) }; } catch { return false; }
      }
      return false;
    }

    /** Steps back from the kept pictures: `steps` pictures, or `to` a time. The time of the picture shown next, or null. */
    stepBack(want, base) {
      const store = this.frames;
      if (!store || this.seekTarget !== null || this.transportErrors?.stopped(this.gen)) return null;
      if (want.steps !== undefined && !(want.steps >= 1)) return null;
      const restore = this.restoreShown(base);
      if (restore === false) return null;
      const prevT = this.prevOf(base, restore);
      const moved = want.to !== undefined ? store.backTo(prevT, want.to) : store.back(prevT, want.steps);
      if (!moved) {
        if (restore && restore.vf) restore.vf.close();
        return null;
      }
      if (restore) moved.push(restore);
      for (const x of moved) this.insert(x);
      this.lookAt(moved[0].t, -1);
      log(`step back from memory to ${this.rel(moved[0].t).toFixed(3)} s (${store.stats().frames} kept)`);
      this.scheduleFill();
      this.cancelSharp();
      this.endState = undefined;
      this.shownStale = true;
      this.pauseT = moved[0].t;
      this.jumpTo(this.pauseT);
      return moved[0].t;
    }

    prevOf(base, restore) {
      const at = (x) => x && Math.abs(x.t - base) < 1e-4;
      const kept = this.frames?.prevOf(base);
      if (kept !== undefined) return kept;
      if (at(restore)) return restore.prevT;
      const queued = this.queue.find(at);
      if (queued) return queued.prevT;
      if (at(this.shownFrame)) return this.shownFrame.prevT;
      if (at(this.lastShown)) return this.lastShown.prevT;
      return undefined;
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
      if (!this.cfg.native || !this.worker) return;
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

    disposedError() {
      return Object.assign(new Error('player disposed'), { disposed: true });
    }

    waitWorker(type, where) {
      if (this.disposed) return Promise.reject(this.disposedError());
      return new Promise((res, rej) => (this.waits = this.waits || []).push({ type, where, res, rej }));
    }

    settleWait(m) {
      const i = this.waits.findIndex((w) => w.type === m.type || (m.type === 'error' && m.where === w.where));
      if (i < 0) return;
      const [w] = this.waits.splice(i, 1);
      if (m.type === 'error') w.rej(new Error(m.message)); else w.res(m);
    }

    trackOp(fn) {
      this.trackChain = (this.trackChain || Promise.resolve()).catch(() => {}).then(() => {
        if (this.disposed) throw this.disposedError();
        return fn();
      });
      return this.trackChain;
    }

    selectAudio(id) {
      return this.trackOp(async () => {
        const tr = this.info && this.info.tracks && this.info.tracks.audio.find((a) => a.id === id);
        if (!tr) throw new Error(`no audio track ${id}`);
        if (this.cfg.native) throw new Error('switching the sound needs the built-in decoder');
        if (id === this.audioId) return this.tracks();
        const { mode, conf } = await this.audioConfig(tr);
        if (this.disposed) throw this.disposedError();
        const now = this.now();
        const prev = this.audioId;
        this.loopCache = null;
        this.loopOverBudget = false;
        this.audioId = id;
        if (this.adec) { try { this.adec.close(); } catch {} this.adec = null; }
        this.pcm.clear();
        this.audioKeepUntil = undefined;
        if (this.playing) this.reanchor(now, 'source');
        const reply = this.waitWorker('audioSelected', 'selectAudio');
        this.worker.postMessage({ type: 'selectAudio', id, mode, t: now });
        let r;
        try { r = await reply; } catch (e) { this.audioId = prev; throw e; }
        if (this.disposed) throw this.disposedError();
        this.amode = r.audio;
        this.aconf = conf;
        this.info.audio = tr;
        if (r.audioError) { log(r.audioError); toast(`No sound: ${tr.codec} is not in the built-in decoder`); }
        if (this.amode === 'webcodecs') this.makeAudioDecoder();
        this.ensureAudio();
        if (r.rewound) { this.pipeline().rewound(); this.catchUp = true; this.readVT = undefined; }
        log(`audio track ${id} (${tr.codec}${tr.lang ? ` ${tr.lang}` : ''}): ${this.amode}${r.rewound ? '' : ', not rewound'}`);
        this.pump();
        onTracks(this);
        return this.tracks();
      });
    }

    selectSub(id) {
      return this.trackOp(async () => {
        const want = id === null || id === undefined ? null : id;
        const tr = want === null ? null : this.info && this.info.tracks && this.info.tracks.sub.find((x) => x.id === want);
        if (want !== null && !tr) throw new Error(`no subtitle track ${id}`);
        if (want !== null && this.cfg.native) throw new Error('embedded subtitles need the built-in decoder');
        if (want === this.subId) return this.tracks();
        const prev = this.subId;
        this.loopCache = null;
        this.subId = want;
        this.pendingCues = null;
        for (const c of this.cueList(want)) this.emitCue(c);
        const reply = this.waitWorker('subSelected', 'selectSub');
        this.worker.postMessage({ type: 'selectSub', id: want, t: this.now() });
        let r;
        try { r = await reply; } catch (e) { this.subId = prev; throw e; }
        if (this.disposed) throw this.disposedError();
        if (r.rewound) { this.pipeline().rewound(); this.catchUp = true; this.readVT = undefined; }
        if (r.error) { log(r.error); toast(`Subtitles: ${tr ? tr.codec : ''} is not in the built-in decoder`); }
        if (tr) log(`subtitle track ${want} (${tr.codec}, ${tr.kind})${r.rewound ? '' : ', not rewound'}`);
        this.pump();
        onTracks(this);
        return this.tracks();
      });
    }

    onSubs(m) {
      if (m.bitmap) {
        if (m.id !== this.subId) return;
        this.emitCue({ track: m.id, span: m.span, gen: m.gen, rects: null });
        for (const c of m.cues) this.emitCue({ ...c, track: m.id, span: m.span, gen: m.gen });
        return;
      }
      let cache = this.cueCache && this.cueCache.get(m.id);
      if (!cache) (this.cueCache = this.cueCache || new Map()).set(m.id, (cache = new Map()));
      for (const c of m.cues) {
        const key = `${c.start.toFixed(3)}|${c.ass || c.text}`;
        if (cache.has(key)) continue;
        const cue = { ...c, track: m.id };
        cache.set(key, cue);
        if (m.id === this.subId) this.emitCue(cue);
      }
    }

    cueList(id) {
      const cache = id !== null && id !== undefined && this.cueCache && this.cueCache.get(id);
      return cache ? [...cache.values()].sort((a, b) => a.start - b.start) : [];
    }

    playerCue(c) {
      if (c.span !== undefined) {
        const pic = { track: c.track, span: c.span, gen: c.gen, rects: c.rects };
        if (c.rects) Object.assign(pic, { start: this.rel(c.start), end: c.end === null ? null : this.rel(c.end), frame: c.frame });
        return pic;
      }
      const cue ={ start: this.rel(c.start), end: this.rel(c.end), text: c.text, track: c.track };
      if (c.ass !== undefined) cue.ass = c.ass;
      return cue;
    }

    emitCue(c) {
      if (this.startT === null && this.info && this.info.video && this.vmode !== 'none') { (this.pendingCues = this.pendingCues || []).push(c); return; }
      if (typeof this.onSubCue !== 'function') return;
      try { this.onSubCue(this.playerCue(c)); } catch (e) { log(`onSubCue: ${e && e.message || e}`); }
    }

    subCues() { return this.startT === null && this.info && this.info.video && this.vmode !== 'none' ? [] : this.cueList(this.subId).map((c) => this.playerCue(c)); }

    thumbService() {
      if (this.thumbs) return this.thumbs;
      const v = this.info && this.info.video;
      if (typeof ThumbService !== 'function' || !v || this.vmode === undefined || this.vmode === 'none' || this.startT === null || !(this.meta.duration > 0)) return null;
      if (!this.cfg.native && !this.libavBlobs) return null;
      if (this.cfg.net) return null;
      const startT = this.startT;
      this.thumbs = new ThumbService({
        workerSrcUrl: String(this.cfg.workerUrl || '').replace(/decoder-worker\.js(\?.*)?$/, 'thumbs-worker.js$1'),
        libav: this.libavBlobs, size: this.meta.size, duration: this.meta.duration, startT,
        fps: this.fps, rotation: this.cfg.rotation || 0, remote: !!this.cfg.remote, log, cap: this.mem.thumbs,
        onRead: (pos, len) => this.thumbRead(pos, len),
        onIdle: () => this.dropBlockReader('thumbs'),
        busy: () => this.thumbsBusy(),
        hidden: () => !!this.hidden || this.disposed,
        passOn: () => !this.thumbPassOff && isClock(),
        pass: this.cfg.thumbPass === false ? undefined : {},
        playing: () => !!this.playing,
        hw: !this.cfg.native && this.vmode === 'webcodecs' && this.vconf ? this.vconf : null,
        hwOn: () => !this.previewDecoderOff,
        // Measured: ~1 ns/source pixel for native ffmpeg (cheap flags); it decodes the source, not the sent size.
        frameMs: ((v.sourceWidth || v.width) * (v.sourceHeight || v.height) || 2e6)
          * (this.cfg.native ? 1e-6 : PER_PX_WASM),
        request: this.cfg.native ? async (t, w, h, signal, mode, opts) => {
          const o = opts || {};
          const r = await this.hostThumb(t - startT, w, h, signal, mode, { pass: !!o.pass, ...(mode === 'sweep' ? { to: o.to - startT, step: o.step, gpu: !!o.gpu } : {}) });
          if (!r) return null;
          const abs = (rel) => (Number.isFinite(rel) ? startT + rel : undefined);
          const kt = abs(r.rel);
          const next = r.next && abs(r.next.rel) !== undefined ? { kt: abs(r.next.rel), data: r.next.data } : undefined;
          const more = r.more && r.more.map((x) => ({ kt: abs(x.rel), data: x.data }));
          return { ...r, kt, next, more, covered: kt !== undefined && (mode === 'key' || mode === 'near') };
        } : undefined,
      });
      return this.thumbs;
    }

    thumbnail(rel, cb, scrub = false) {
      if (this.hidden || this.disposed) return false;
      const s = this.thumbService();
      if (!s) { if (this.startT === null) this.thumbAsk = { rel, cb, scrub }; return this.startT === null; }
      const gen = this.gen;
      s.hover(rel, (picture) => {
        if (!this.hidden && !this.disposed && this.gen === gen) cb(picture);
      }, scrub);
      return true;
    }

    /**
     * @param {'key' | 'near' | 'exact' | 'run' | 'sweep'} [mode]
     * @param {{pass?: boolean, to?: number, step?: number, gpu?: boolean}} [opts]
     */
    hostThumb(rel, w, h, signal, mode = 'key', opts = {}) {
      return !host.native ? Promise.resolve(null) : host.native.thumbnail({ t: rel, w, h, mode, pass: !!opts.pass,
        ...(mode === 'sweep' ? { to: opts.to, step: opts.step, gpu: !!opts.gpu } : {}) }, signal);
    }

    captureThumb(t) {
      if (this.thumbAsk) { const a = this.thumbAsk; this.thumbAsk = null; this.thumbnail(a.rel, a.cb, a.scrub); }
      if (!this.thumbPassArmed) this.armThumbPass();
      if (this.capturing || this.captureOff || this.hidden || this.disposed || typeof createImageBitmap !== 'function') return;
      const cv = this.gl && this.gl.cv;
      if (!cv || !(cv.width > 0 && cv.height > 0) || !isClock()) return;
      const s = this.thumbService();
      if (!s || !s.wants(t) || this.playbackBehind()) return;
      const k = Math.min(ThumbService.BOX.w / cv.width, ThumbService.BOX.h / cv.height);
      const resizeWidth = Math.max(1, Math.round(cv.width * k));
      const resizeHeight = Math.max(1, Math.round(cv.height * k));
      const t0 = performance.now();
      this.capturing = true;
      let pending;
      try {
        pending = createImageBitmap(cv, { resizeWidth, resizeHeight, resizeQuality: 'low' });
      } catch { this.capturing = false; return; }
      const syncMs = performance.now() - t0;
      pending.then((b) => {
        if (this.thumbs === s && !this.disposed) s.offer(t, b, 0, Math.round(syncMs * 100) / 100); else b.close();
      }, () => {}).finally(() => { this.capturing = false; });
    }

    armThumbPass() {
      if (this.hidden || this.disposed || !isClock()) return;
      this.thumbPassArmed = true;
      const s = this.thumbService();
      if (s) s.passArm();
    }

    thumbStrip() { return this.thumbs ? this.thumbs.stats0() : null; }

    thumbnailLeave(immediate = false) { this.thumbAsk = null; if (this.thumbs) this.thumbs.leave(immediate); }

    thumbRead(pos, len) {
      this.onWorkerRead(pos, len, 'thumbs');
    }

    playbackBehind() {
      const st = this.status();
      if (st && st.level === 'warn') return true;
      return !!(this.behindUntil && performance.now() < this.behindUntil);
    }

    thumbsBusy() {
      if (this.playbackBehind()) return true;
      if (!this.playing || this.vmode === 'none' || this.eof) return false;
      const ahead = this.queue.length ? this.queue[this.queue.length - 1].t - this.now() : 0;
      return ahead < 0.5;
    }

    sendBlock(rid, msg, transfer) {
      if (rid === 'thumbs') { if (this.thumbs) this.thumbs.post(msg, transfer); return; }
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
      this.sharp = null;
      if (this.sharpDec) { try { this.sharpDec.close(); } catch {} this.sharpDec = null; }
      this.remoteFragment = null;
      this.loopCache = null;
      if (this.hdrOutput && this.hdrOutput.out) { this.hdrOutput.out.dispose(); this.gl.twin = null; }
      if (this.boot) this.boot.drop();
      if (this.remoteAudioBoot) this.remoteAudioBoot.drop();
      if (this.remoteAudioPending) {
        for (const pending of this.remoteAudioPending.values()) pending.resolve([]);
        this.remoteAudioPending.clear();
      }
      this.blockCache?.dispose();
      this.clearStepGoal();
      this.tail?.dispose();
      this.frames?.dispose();
      if (this.waits && this.waits.length) {
        const err = this.disposedError();
        for (const w of this.waits.splice(0)) w.rej(err);
      }
      if (this.thumbs) this.thumbs.dispose();
      if (this.worker) this.worker.terminate();
      this.nativeOff?.();
      this.audioOutput.dispose();
      for (const f of this.queue) this.release(f);
      if (this.lastShown && this.lastShown.vf) this.lastShown.vf.close();
      this.lastShown = null;
      this.queue = [];
      this.releaseHold();
      for (const d of [this.vdec, this.adec]) if (d && d.state !== 'closed') { try { d.close(); } catch {} }
      this.sink?.dispose();
      this.gl?.dispose?.();
      this.revokeBlobs();
    }
  }

  return { LibavPlayer, preload, dropPreload };
}
