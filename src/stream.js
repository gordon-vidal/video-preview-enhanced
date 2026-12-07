'use strict';
// Speaks media/decoder-worker.js's protocol (streams, config, more -> batch, seek -> seeked) with H.264 'packet' items.

const { spawn } = require('child_process');
const { lowerPriority, run } = require('./ffmpeg');
const {
  CPU_ENCODERS,
  buildVideoPipeline,
  buildDirectStreamArgs,
  seekArgs,
  defaultCodecLevel,
  pipelineLabel,
  toneMapSupport,
  isGpuEncoder,
} = require('./transcode_args');
const { encoderCacheKey } = require('./transcode_probe');
const { effectiveMaxKbps, isHdr, canDirectStreamVideo, resolutionOf } = require('./transcode_policy');
const { LinkAdaptController, LINK_TIERS, LINK_SETTLE_MS } = require('./stream-adapt');
const { SeekHistoryBuffer, AUDIO_RATE, MAX_QUEUED_AUDIO } = require('./stream-buffer');
const { sessions: hostGpuSessions } = require('./gpu-session-arbiter');
const { leadStart } = require('./back-lead');
const { WarmDecoder, warmSourceRefusal, warmSelect, warmKeyArgs, WARM_INPUT, WARM_OUTPUT, WARM_ENCODERS } = require('./warm-decoder');

const MAX_QUEUED_SECONDS = 2;
const OVERLAP_LEAD_S = 1;
const SEEK_QUIET_MS = 60;
const SPAWN_GAP_MS = 200;
const SEEK_MAX_DEFER_MS = 400;
const WARM_RETRY_MS = 30000;
const WARM_RETRY_MAX_MS = 5 * 60000;
const STEP_BACK_SPAN_S = 4;
const STEP_BACK_LEAD_S = 1;
const REMOTE_STEP_BACK_LEAD_S = 2.5;
// 0.5 s when started paused: a step back across a keyframe then decodes at most half a second on the page.
const PLAY_GOP_S = 2;
const PAUSED_GOP_S = 0.5;
// Each encode holds a GPU encoder session; consumer NVIDIA cards allow a handful.
const MAX_FILLS = 2;
const FILL_PIECE_BYTES = 96 * 1024;
let fillsRunning = 0;
// Same frame times from two encodes have different reference pictures (skipHeld, media/engine/packet-cache.ts).
let encodeSeq = 0;
const SHARP_PIECE_BYTES = 96 * 1024;
const FAST_FIRST_SHARE = 0.25;
const FAST_FIRST_SKIP_MS = 100;
// Measured: the quick encode alone takes ~320 ms with NVENC, ffmpeg start included.
const QUICK_HOLD_SHARE = 0.75;
const QUICK_HOLD_MIN_MS = 100;
const QUICK_HOLD_MAX_MS = 1000;
// A full keyframe's size before one was measured, in bytes per pixel (1080p: ~200 KB).
const KEY_BYTES_PER_PIXEL = 0.1;
const AUDIO_LEAD_S = 2;
const MAX_AUDIO_BATCH = 256 * 1024;
// Opus budget includes the 80 ms seek preroll repeated in each half-second batch.
const PCM_KBPS = AUDIO_RATE * 4 * 8 / 1000;
const OPUS_KBPS = 128;
const audioEncoders = new Map();
const MAX_CPU_SHARP = 2;
let cpuSharpActive = 0;
/** @type {Array<{ priority: boolean, run: () => void, cancelled: boolean }>} */
const cpuSharpQueue = [];
function drainCpuSharp() {
  while (cpuSharpActive < MAX_CPU_SHARP && cpuSharpQueue.length) {
    const idx = cpuSharpQueue.findIndex((q) => q.priority);
    const job = cpuSharpQueue.splice(idx >= 0 ? idx : 0, 1)[0];
    if (job.cancelled) continue;
    cpuSharpActive++;
    job.run();
  }
}
const REMOTE_BATCH_BYTES = 128 * 1024;
// libplacebo without a Vulkan device fails after ~1 s: later streams on this ffmpeg skip what failed.
const BAD_TONEMAP = new WeakMap();
/** @param {any} tools @returns {Set<string>} */
function badTonemapFor(tools) {
  if (!tools || typeof tools !== 'object') return new Set();
  let bad = BAD_TONEMAP.get(tools);
  if (!bad) { bad = new Set(); BAD_TONEMAP.set(tools, bad); }
  return bad;
}

/** @param {number} t @param {{ from: number, base: number, hasPackets: boolean, fps: number, remote?: boolean }} s */
function stepBackStart(t, { from, base, hasPackets, fps, remote = false }) {
  const near = (x) => t < x && x - t <= STEP_BACK_SPAN_S;
  if (!(hasPackets && t < from && (near(from) || near(base)))) return t;
  const lead = remote ? REMOTE_STEP_BACK_LEAD_S : STEP_BACK_LEAD_S;
  return leadStart(Math.floor(t * fps + 1e-6), Math.round(fps * lead), fps).t;
}

/** @param {number} x */
const quickSize = (x) => Math.max(2, Math.round(x / 4) * 2);

function opusArgs(encoder) {
  return ['-c:a', encoder, '-strict', '-2', '-b:a', '96k',
    ...(encoder === 'libopus' ? ['-vbr', 'off', '-frame_duration', '20'] : [])];
}

async function audioEncoderFor(tools, exec = run) {
  const key = encoderCacheKey(tools);
  if (!audioEncoders.has(key)) audioEncoders.set(key, (async () => {
    for (const encoder of ['libopus', 'opus']) {
      const r = await exec(tools.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i',
        'anullsrc=r=48000:cl=stereo', '-t', '0.04', ...opusArgs(encoder), '-f', 'null', '-'], 10000);
      if (r.code === 0) return encoder;
    }
    return null;
  })());
  return audioEncoders.get(key);
}

function spliceKeyframe(packet) {
  if (!packet.idr) return false;
  const data = Buffer.from(packet.data.buffer, packet.data.byteOffset, packet.data.byteLength);
  const prefix = Buffer.from([0, 0, 1]);
  let sps = false;
  let pps = false;
  for (let i = data.indexOf(prefix); i >= 0 && i + 3 < data.length; i = data.indexOf(prefix, i + 3)) {
    const type = data[i + 3] & 31;
    if (type === 7) sps = true;
    if (type === 8) pps = true;
    if (type === 5) return sps && pps;
  }
  return false;
}

class EncodedStream {
  constructor({
    tools, file, post, log, maxHeight, probed, onFail, stats, encoder, device,
    cpuEncoder: cpu, decodeMethod = 'none', onEncoderFail, audioEncoder = null,
    fitView = true, maxKbps = 0, maxBitrateMbps = 0, allowLinkAdapt = true, remote = true,
    allowSoftwareFallback = true, hidden = false, allowOverlap = true, rotation = 0, resolution = 0,
    initialLink = undefined, onLinkUpdate = undefined, gpuSessions = hostGpuSessions, warm = true, clock = undefined,
  }) {
    this.buf = new SeekHistoryBuffer({ hasAudio: !!(probed && probed.audio), audioEncoder, remote: !!remote });
    this.tools = tools;
    this.file = file;
    this.gpu = gpuSessions;
    this.gpuToken = null;
    /** @type {Map<any, Set<any>>} a session goes back when the last process that encoded with it has exited */
    this.gpuProcs = new Map();
    /** @type {any} a seek's encoder start waiting for its GPU session (GpuSessionArbiter.request) */
    this.admission = null;
    this.admitted = false;
    /** @type {{ waitMs: number, preempted: number, outcome: string } | null} */
    this.gpuAdmission = null;
    this.clockTile = clock !== undefined ? !!clock : warm !== false;
    /** @type {boolean | null} the clock or the enlarged Spotlight tile (the page says so with each seek); null: clockTile */
    this.priorityTile = null;
    /** @type {{ encoder: string, decodeMethod: string, device: any } | null} */
    this.gpuFallback = null;
    this.warmWanted = warm !== false;
    /** @type {any} */
    this.warm = null;
    this.warmOff = '';
    this.warmStalls = 0;
    this.warmRetryAt = 0;
    /** @type {number | undefined} */
    this.warmStallMs = undefined;
    this.post = post;
    this.log = log;
    this.maxHeight = maxHeight || 1080;
    this.lockHeight = resolutionOf(resolution);
    this.fitView = fitView;
    this.audioEncoder = audioEncoder;
    this.pr = probed;
    this.onFail = onFail || (() => {});
    this.onEncoderFail = onEncoderFail || (() => {});
    this.stats = !!stats;
    this.cpuEncoder = CPU_ENCODERS.includes(cpu) ? cpu : (cpu === null ? null : 'libx264');
    this.encoder = encoder || process.env.VPE_RS_ENCODER || this.cpuEncoder;
    this.device = device;
    this.decodeMethod = decodeMethod || 'none';
    this.maxBitrateMbps = Number(maxBitrateMbps) > 0 ? Number(maxBitrateMbps) : (Number(maxKbps) > 0 ? Number(maxKbps) / 1000 : 0);
    this.allowLinkAdapt = allowLinkAdapt !== false;
    this.remote = !!remote;
    this.allowSoftwareFallback = allowSoftwareFallback !== false;
    this.pipelineMode = CPU_ENCODERS.includes(this.encoder) ? 'cpu' : 'gpu-encode';
    this.hdr = isHdr(probed && probed.video);
    this.tonemapKind = null;
    this.badTonemap = badTonemapFor(tools);
    this.tonemapOk = null;
    this.rotation = Number(rotation) || 0;
    this.directStreamFailed = false;
    this.hidden = hidden;
    this.allowOverlap = allowOverlap;
    this.playing = false;
    this.overlap = null;
    this.onLinkUpdate = this.remote && this.allowLinkAdapt ? onLinkUpdate : undefined;
    this.link = new LinkAdaptController(this.remote && this.allowLinkAdapt && !this.lockHeight ? initialLink : undefined);
    if (this.pr && this.pr.video) this.sizeVideo();
    this.pipelineMode = this.defaultPipelineMode();
    this.waitingSince = 0;
    this.gen = 0;
    this.proc = null;
    this.seekT = 0;
    this.seekStart = false;
    this.spawns = 0;
    this.lastSpawnAt = -Infinity;
    this.lastSeekAt = -Infinity;
    this.deferredSince = null;
    this.startTimer = null;
    /** Compare: only the sound tile streams sound; the page says so (never buf.hasAudio: audioFailed's off switch). */
    this.wantsAudio = true;
    this.reset(0);
  }

  get audioOn() { return this.buf.hasAudio && this.wantsAudio; }

  get tier() { return this.link.tier; }
  set tier(v) { this.link.tier = v; }
  get settleAt() { return this.link.settleAt; }
  set settleAt(v) { this.link.settleAt = v; }

  useDirectStream() {
    if (this.directStreamFailed) return false;
    return canDirectStreamVideo(this.pr && this.pr.video, {
      tier: this.tier,
      w: this.w,
      h: this.h,
      maxKbps: this.activeCapKbps(),
      rotation: this.rotation,
    });
  }

  defaultPipelineMode() {
    return this.useDirectStream() ? 'direct-stream' : (CPU_ENCODERS.includes(this.encoder) ? 'cpu' : 'gpu-encode');
  }

  lossy() { return this.pipelineMode !== 'direct-stream'; }

  // Keep a working hardware encoder across capped quality tiers (encoderArgs applies VBV maxrate/bufsize).
  get videoEncoder() { return this.pipelineMode === 'direct-stream' ? 'copy' : this.encoder; }

  activeCapKbps() {
    const tierCap = LINK_TIERS[this.tier]?.kbps || 0;
    const baseCap = (this.maxBitrateMbps > 0 || !this.remote)
      ? effectiveMaxKbps({ maxBitrateMbps: this.maxBitrateMbps, w: this.w || this.pr.video.width, h: this.h || this.pr.video.height, fps: this.fps || this.pr.video.fps || 30, remote: this.remote })
      : 0;
    if (tierCap > 0 && baseCap > 0) return Math.min(tierCap, baseCap);
    return tierCap || baseCap || 0;
  }

  setMaxBitrateMbps(mbps) {
    const next = Number(mbps) > 0 ? Number(mbps) : 0;
    if (next === this.maxBitrateMbps) return;
    this.maxBitrateMbps = next;
    this.buf.invalidateRegions();
    this.takeStandby(NaN);
    this.log(`live transcode: max bitrate ${next > 0 ? `${next} Mb/s` : 'auto'}`);
    // Only restart a running video pipeline; deferred seeks and hidden tabs pick up the new cap on spawn.
    if (!this.fps && !this.disposed && this.pr && this.pr.video) {
      this.pipelineMode = this.defaultPipelineMode();
    } else if (this.fps && !this.disposed && !this.hidden && !this.startTimer && (this.proc || (this.restored && !this.videoEnded))) {
      this.transitionVideo(this.playing && !!this.proc);
    }
  }

  setResolution(height) {
    const next = resolutionOf(height);
    if (next === this.lockHeight) return;
    this.lockHeight = next;
    const tier = this.tier;
    if (next) this.tier = 0;
    this.log(`live transcode: resolution ${next ? `${next}p (fixed)` : 'auto'}`);
    if (this.disposed || !this.pr || !this.pr.video) return;
    this.buf.invalidateRegions();
    this.takeStandby(NaN);
    const { w, h } = this;
    this.sizeVideo();
    const changed = this.w !== w || this.h !== h || this.tier !== tier;
    if (!this.fps) {
      this.pipelineMode = this.defaultPipelineMode();
    } else if (changed && !this.hidden && !this.startTimer && this.playing && this.proc) {
      this.transitionVideo(true);
      if ((this.pipelineMode === 'direct-stream') !== this.useDirectStream()) this.pipelineMode = this.defaultPipelineMode();
    } else if (changed) {
      this.w = w;
      this.h = h;
      this.resizePending = true;
      if (!this.hidden) this.post({ type: 'refresh' });
    }
    this.post({ type: 'transcodeInfo', transcode: this.transcodeInfo() });
  }

  setMaxKbps(kbps) {
    const n = Number(kbps) > 0 ? Number(kbps) / 1000 : 0;
    this.setMaxBitrateMbps(n);
  }

  // With deferGrow a taller output waits for the caller's seek (returns true): one ffmpeg start for a crisp frame.
  /** @returns {boolean} */
  setCompareOutput(height, kbps, { deferGrow = false } = {}) {
    const mbps = Number(kbps) > 0 ? Number(kbps) / 1000 : 0;
    if (this.maxHeight === height && this.maxBitrateMbps === mbps) return false;
    const { w, h } = this;
    this.maxHeight = height;
    this.maxBitrateMbps = mbps;
    this.buf.invalidateRegions();
    this.takeStandby(NaN);
    this.cancelOverlap();
    if (this.disposed) return false;
    if (!this.fps) {
      if (this.pr && this.pr.video) {
        this.sizeVideo();
        this.pipelineMode = this.defaultPipelineMode();
      }
      return false;
    }
    if (deferGrow && !this.hidden) {
      this.sizeVideo();
      if (this.h > h) {
        this.w = w;
        this.h = h;
        this.resizePending = true;
        return true;
      }
    }
    if (!this.hidden && !this.startTimer && (this.proc || (this.restored && !this.videoEnded))) {
      this.sizeVideo();
      this.restartVideo();
    } else {
      this.w = w;
      this.h = h;
      this.resizePending = true;
    }
    return false;
  }

  transcodeInfo(extra = null) {
    const cap = this.activeCapKbps();
    return {
      encoder: this.videoEncoder,
      mode: this.pipelineMode,
      lossy: this.lossy(),
      remote: this.remote,
      maxKbps: cap,
      hdrTonemap: this.hdr,
      tonemap: this.hdr ? this.tonemapKind : null,
      w: this.w,
      h: this.h,
      tier: this.tier,
      adapting: this.tier > 0,
      locked: this.lockHeight,
      adaptingDir: extra && extra.adaptingDir ? extra.adaptingDir : null,
      label: pipelineLabel({
        encoder: this.videoEncoder,
        mode: this.pipelineMode,
        remote: this.remote,
        w: this.w,
        h: this.h,
        fps: this.fps,
        maxKbps: cap,
        hdrTonemap: this.hdr,
      }),
    };
  }

  async handle(m) {
    if (this.disposed || this.failed) return undefined;
    switch (m.type) {
      case 'open':
        if (m.hidden) this.setHidden(true);
        if (m.wantsAudio === false) this.setWantsAudio(false);
        this.setView(m.view);
        return this.open();
      case 'view': return this.setView(m, !!m.playing);
      case 'playback':
        this.playing = !!m.playing;
        if (this.playing) {
          this.stopFill();
          this.stopSharp();
          const held = !!this.quick;
          this.stopQuick();
          if (held) this.answer();
        }
        return undefined;
      case 'wantsAudio': return this.setWantsAudio(m.on !== false, Number(m.t));
      case 'remoteAudioFailed':
        if (!this.audioEncoder) return;
        this.audioFallback(m.message);
        return this.post({ type: 'refresh' });
      case 'config':
        if (m.video !== 'webcodecs' && this.pr.video) { this.onFail('H.264 WebCodecs not available in this webview'); return undefined; }
        return this.post({ type: 'configured', video: this.pr.video ? m.video : 'none', audio: this.buf.hasAudio ? m.audio : 'none' });
      case 'more': return this.more(m);
      case 'seek': return this.seek(m);
      case 'remoteLink': return this.adapt(m);
      case 'hidden': return this.setHidden(!!m.on);
      case 'fill': return this.fill(m);
      case 'fillMore': return this.fillMore(m);
      case 'fillStop': return this.stopFill();
      case 'sharp': return this.sharp(m);
      case 'sharpMore': return this.sharpMore(m);
      case 'sharpStop': return this.stopSharp();
      default: return undefined;
    }
  }

  setHidden(on) {
    const wasHidden = this.hidden;
    this.hidden = !!on;
    if (on) { this.stopFill(); this.stopSharp(); this.stopQuick(); }
    if (!this.fps) return;
    if (!on) {
      this.hiddenRefresh = false;
      if (wasHidden && !this.spawns && !this.startTimer) this.spawnNow();
      return;
    }
    this.hiddenRefresh = !!this.growQueued;
    this.growQueued = false;
    const had = !!this.proc || !!this.audioProc || !!this.standby || !!this.startTimer || !!this.admission;
    clearTimeout(this.startTimer);
    this.startTimer = null;
    this.cancelAdmission();
    this.deferredSince = null;
    this.takeStandby(NaN);
    this.buf.invalidateRegions();
    this.reset(this.base);
    this.releaseGpu();
    this.disposeWarm('the tab is hidden');
    if (had) this.log('live transcode: tab hidden, ffmpeg stopped until it is shown');
  }

  open() {
    const v = this.pr.video;
    if (this.hdr && !toneMapSupport(this.tools && this.tools.gpuFilters, this.encoder).any) {
      this.fail('HDR needs ffmpeg with zscale and tonemap (or a GPU tone-mapper)');
      return undefined;
    }
    this.sizeVideo();
    this.fps = v.fps || 30;
    if (this.hidden) {
      this.pipelineMode = this.defaultPipelineMode();
    } else {
      this.startAt(0);
      if (this.failed) return;
    }
    const level = defaultCodecLevel(this.w, this.h, this.fps);
    this.post({
      type: 'streams',
      info: {
        duration: this.pr.duration,
        remoteStream: {
          fps: this.fps, sourceCodec: v.codec, sourcePixFmt: v.pixFmt, sourceWidth: v.width, sourceHeight: v.height,
          linkAdaptive: this.remote && this.allowLinkAdapt,
        },
        transcode: this.transcodeInfo(),
        // H.264 High, Annex B (no description: SPS/PPS come in-band before every IDR), SDR BT.709.
        video: { codec: 'h264', width: this.w, height: this.h, profile: 100, level, colorSpace: 1, colorTrc: 0 },
        audio: this.buf.hasAudio ? { codec: this.audioEncoder ? 'opus' : 'pcm_s16le', sampleRate: AUDIO_RATE, channels: 2 } : null,
      },
    });
  }

  setView(view, playing = false) {
    if (!view || !(view.w > 0 && view.h > 0) || !Number.isFinite(view.w + view.h)) return;
    this.view = { w: view.w, h: view.h };
    this.reSize(playing);
  }

  setFit(on) { this.fitView = !!on; this.reSize(); }

  debugState() {
    const pendingRestart = !!this.resizePending;
    const active = [this.w, this.h];
    return {
      size: active, pendingRestart, targetSize: pendingRestart ? this.debugResizeTarget ?? null : active,
      tier: this.tier, slowLink: !!this.debugSlowLink, tonemap: this.tonemapOk,
      ffmpegProcesses: [this.proc, this.audioProc, this.standby]
        .filter((p) => p?.pid && p.exitCode === null && !p.signalCode).length,
    };
  }

  viewCap() {
    if (!this.fitView || !this.view) return Infinity;
    const r = this.pr.video.height / this.pr.video.width;
    const { w, h } = this.view;
    const need = Math.max(Math.min(h, w * r), Math.min(w, h * r));
    return [540, 720, 1080, 1440, 2160].find((x) => x >= need) || Infinity;
  }

  reSize(playing = false) {
    if (!this.fps) return;
    const { w, h } = this;
    const queued = this.growQueued;
    this.sizeVideo();
    const grow = this.h > h;
    const changed = this.w !== w || this.h !== h;
    if (changed) this.buf.invalidateRegions();
    if (changed) this.log(`remote stream: picture ${this.view?.w}x${this.view?.h}: frames ${w}x${h} -> ${this.w}x${this.h}${grow ? '' : ' at the next seek'}`);
    if (grow && playing && !this.hidden && !this.startTimer && this.proc) {
      this.transitionVideo(true);
      return;
    }
    this.resizePending = changed;
    this.debugResizeTarget = changed ? [this.w, this.h] : null;
    this.w = w;
    this.h = h;
    // One page seek per growth: more view messages for the same size (zoom, resize jitter) add none.
    this.growQueued = grow && !this.hidden;
    if (grow && !queued && !this.hidden) this.post({ type: 'refresh' });
  }

  /** @param {boolean} linkLimited @returns {{ w: number, h: number }} */
  fitSize(linkLimited) {
    const v = this.pr.video;
    const tierCap = linkLimited ? LINK_TIERS[this.tier]?.height ?? Infinity : Infinity;
    const fit = this.lockHeight ? Math.min(v.height, this.lockHeight) : Math.min(v.height, this.maxHeight, this.viewCap(), tierCap);
    const h = fit - (fit % 2);
    const w = Math.round((v.width * h) / v.height);
    return { w: w - (w % 2), h };
  }

  /** A paused sharp frame's size: the tile's (view, zoom, source), never cut by the link tier of the playing size. */
  inspectSize() { return this.fitSize(false); }

  sizeVideo() {
    const { w, h } = this.fitSize(true);
    if (h !== this.h && this.standby) this.takeStandby(NaN);
    this.h = h;
    this.w = w;
    this.resizePending = false;
    this.growQueued = false;
  }

  /**
   * @param {number} t
   * @param {boolean} audio
   * @param {{ exactAudio?: boolean, sharp?: boolean, firstKeyBits?: number, warm?: boolean, quick?: boolean,
   *   size?: { w: number, h: number } }} [opts]
   */
  args(t, audio, { exactAudio = false, sharp = false, firstKeyBits = 0, warm = false, quick = false, size = undefined } = {}) {
    const v = this.pr.video;
    if (!audio && !warm && this.useDirectStream()) {
      this.pipelineMode = 'direct-stream';
      return buildDirectStreamArgs({ file: this.file, streamIndex: v.index, startTime: t });
    }
    const cap = this.activeCapKbps();
    const pipe = audio ? { pre: [], vf: '', encArgs: [], mode: 'cpu' } : buildVideoPipeline({
      encoder: this.encoder,
      device: this.device,
      decodeMethod: this.decodeMethod,
      gpuFilters: this.tools && this.tools.gpuFilters ? this.tools.gpuFilters : null,
      video: v,
      w: quick ? quickSize(this.w) : size ? size.w : this.w,
      h: quick ? quickSize(this.h) : size ? size.h : this.h,
      fps: this.fps,
      maxKbps: cap,
      gopS: this.playing && !warm ? PLAY_GOP_S : PAUSED_GOP_S,
      sharp,
      firstKeyBits,
      badTonemap: this.badTonemap,
    });
    if (!audio) { this.pipelineMode = pipe.mode; this.tonemapKind = pipe.tonemap; this.gpuDecode = !!pipe.gpuDecode; }
    const args = ['-hide_banner', '-nostdin', '-v', 'error', ...pipe.pre];
    if (warm) {
      args.push(...WARM_INPUT, '-map', '0:v:0', '-vf', `${warmSelect(this.fps)},${pipe.vf}`, '-fps_mode', 'passthrough',
        ...pipe.encArgs, ...warmKeyArgs(this.encoder, PAUSED_GOP_S, this.fps),
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-bsf:v', 'h264_metadata=aud=insert', ...WARM_OUTPUT, 'pipe:1');
      return args;
    }
    // Video: from the keyframe at or before t, never the one before it (transcode_args.js seekArgs).
    const seek = audio ? { input: [], vf: '' } : seekArgs(t, { formatName: this.pr.formatName, bFrames: !!v.bFrames });
    if (audio && t > 0) args.push('-ss', (exactAudio ? t : Math.max(0, t - 0.0005)).toFixed(exactAudio ? 6 : 4));
    args.push(...seek.input, '-noautorotate', '-protocol_whitelist', 'file', '-i', this.file);
    // Separate processes: a full PCM pipe must not stall video, nor a video encoder change move the audio clock.
    if (audio) return args.concat('-map', `0:${this.pr.audio.index}`, '-af', `aresample=${AUDIO_RATE}:async=1:first_pts=0`,
      '-ac', '2', '-ar', String(AUDIO_RATE), ...(this.audioEncoder
        ? [...opusArgs(this.audioEncoder), '-page_duration', '20000', '-f', 'opus'] : ['-f', 's16le']), 'pipe:1');
    args.push('-map', `0:${v.index}`, '-vf', seek.vf ? `${seek.vf},${pipe.vf}` : pipe.vf,
      ...(this.tools && this.tools.legacy ? ['-vsync', 'cfr'] : ['-fps_mode', 'cfr']), '-r', String(this.fps), ...pipe.encArgs,
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-bsf:v', 'h264_metadata=aud=insert', '-f', 'h264', 'pipe:1');
    return args;
  }

  reset(t) {
    this.kill();
    this.buf.reset(t);
    this.restored = false;
    this.mixedHistoryFrom = null;
    this.videoEnded = false;
    this.audioEnded = !this.audioOn;
    this.audioPaused = false;
    this.waiting = null;
    this.videoFragment = null;
    this.gotOutput = false;
    this.link.waitForOutput();
  }

  startAt(t) {
    if (this.disposed) return;
    this.failed = false;
    this.reset(t);
    this.seekStart = true;
    this.spawnNow();
  }

  audioFallback(why) {
    if (!this.audioEncoder) return;
    this.log(`live transcode: Opus failed (${why}); using s16 PCM`);
    this.audioEncoder = null;
    this.buf.setConfiguration('');
    const proc = this.audioProc;
    this.audioProc = null;
    this.stopProcess(proc);
    this.audioPaused = false;
    this.buf.resetAudio(this.aNext);
    this.audioEnded = !this.wantsAudio;
    if (!this.hidden && this.wantsAudio) this.spawnAudio(this.base + this.aNext / AUDIO_RATE, true);
  }

  /** @param {boolean} on @param {number} [t] the page's playhead: sound starts there */
  setWantsAudio(on, t) {
    if (on === this.wantsAudio) return;
    this.wantsAudio = on;
    this.buf.wantsAudio = on;
    if (!this.buf.hasAudio || this.disposed || this.failed) return;
    if (!on) {
      const proc = this.audioProc;
      this.audioProc = null;
      this.stopProcess(proc);
      this.audioPaused = false;
      this.audioEnded = true;
      this.answer();
      return;
    }
    this.audioEnded = false;
    this.audioPaused = false;
    if (!this.fps || !this.spawns || this.hidden || (!this.proc && (this.startTimer || this.admission))) return; // the next start spawns it with the picture
    if (t !== undefined && Number.isFinite(t)) this.aNext = Math.max(0, Math.round((t - this.base) * AUDIO_RATE));
    this.buf.resetAudio(this.aNext);
    this.spawnAudio(this.base + this.aNext / AUDIO_RATE, true);
  }

  audioFailed(why) {
    if (this.audioEncoder) return this.audioFallback(why);
    const proc = this.audioProc;
    this.audioProc = null;
    this.stopProcess(proc);
    this.audioPaused = false;
    this.buf.hasAudio = false;
    this.buf.setConfiguration('');
    this.audioEnded = true;
    this.notice('audio', `No sound: ${why}`);
    if (this.videoEnded) this.prepareLoop();
  }

  spawnNow() {
    if (this.disposed || this.failed) return;
    this.hidden = false;
    clearTimeout(this.startTimer);
    this.startTimer = null;
    this.deferredSince = null;
    if (this.resizePending) this.sizeVideo();
    if (!this.admitted && this.waitForGpu()) return;
    this.admitted = false;
    if (!this.spawnVideo()) return;
    this.buf.setConfiguration(this.cacheConfiguration());
    if (this.audioOn) this.spawnAudio(this.base);
  }

  spawnAudio(t, exact = false) {
    if (this.audioProc) {
      const old = this.audioProc;
      this.audioProc = null;
      this.stopProcess(old);
    }
    let proc;
    try { proc = this.launch(t, true, { exactAudio: exact }); }
    catch (e) { this.audioFailed(e.message); return; }
    this.audioProc = proc;
    proc.stdout.on('data', (d) => {
      if (proc !== this.audioProc) return;
      try { this.addAudio(d); } catch (e) { this.audioFailed(e.message); }
      this.answer();
    });
    this.onExit(proc, (code, signal) => {
      if (proc !== this.audioProc) return;
      this.audioProc = null;
      if (code !== 0 || signal) {
        this.audioFailed(this.exitReason(proc, code, signal));
        this.answer();
        return;
      }
      this.audioEnded = true;
      if (this.videoEnded) this.prepareLoop();
      this.answer();
    });
  }

  spawnVideo() {
    if (this.failed || this.disposed) return false;
    const t = this.vBase;
    this.regainGpu();
    // The quick picture is of the seek target: not for a step back's earlier start, a restart or a region going on.
    const atSeekTarget = this.seekStart && t === this.seekT;
    this.seekStart = false;
    let proc;
    let firstKeyBits = 0;
    let slowStart = false;
    try {
      proc = this.takeStandby(t);
      if (!proc) {
        firstKeyBits = this.fastFirstBits();
        slowStart = firstKeyBits > 0;
        if (this.quickHook === true) firstKeyBits = 0; // tests: the quick picture instead
        // Only x264 honours a small first keyframe and it needs a fresh encoder, so it wins over the kept-running one.
        proc = firstKeyBits && this.encoder === 'libx264' ? null : this.warmSegment(t);
        if (proc) firstKeyBits = 0;
        else {
          proc = this.launch(t, false, firstKeyBits ? { firstKeyBits } : undefined);
          if (this.encoder !== 'libx264') firstKeyBits = 0; // only x264 honours it (transcode_args.js encoderArgs)
          proc.firstKeyBits = firstKeyBits;
        }
      }
    } catch (e) { this.fail(e.message); return false; }
    this.proc = proc;
    this.spawns++;
    this.lastSpawnAt = Date.now();
    this.watchVideo(proc);
    if (atSeekTarget && slowStart && !proc.firstKeyBits && this.quickHook !== false && this.pipelineMode !== 'direct-stream') this.startQuick(t);
    const cap = this.activeCapKbps();
    this.log(`remote stream from ${t.toFixed(3)} s: ${this.pr.video.codec} ${this.pr.video.pixFmt} ${this.pr.video.width}x${this.pr.video.height} -> H.264 ${this.w}x${this.h} (${this.videoEncoder}, ${this.pipelineMode}${this.gpuDecode ? ', GPU decode' : ''}${this.hdr && this.tonemapKind ? `, ${this.tonemapKind} tone-mapping` : ''}${cap ? `, ${cap} kb/s cap` : ''}${firstKeyBits ? `, first keyframe ~${Math.round(firstKeyBits / 8192)} KiB for a fast first picture` : ''}${proc.warm ? ', kept-running decoder' : ''})`);
    return true;
  }

  /** @returns {number} */
  fastFirstBits() {
    if (this.playing || !this.remote || this.fastFirstHook === false || !this.w || !this.h) return 0;
    const { key, ms } = this.fullKeyOnLink();
    if (ms <= FAST_FIRST_SKIP_MS && this.fastFirstHook !== true) return 0;
    return Math.round(key * 8 * FAST_FIRST_SHARE);
  }

  fullKeyOnLink() {
    const key = this.keyBytes > 0 && this.keyBytesFor === `${this.w}x${this.h}` ? this.keyBytes
      : Math.round(this.w * this.h * KEY_BYTES_PER_PIXEL);
    const kbps = Math.min(this.link.fastKbps || 0, this.link.slowKbps || this.link.fastKbps || 0);
    return { key, ms: kbps > 0 ? (key * 8) / kbps : Infinity }; // bits / (kb/s) = ms
  }

  holdGpu() {
    if (this.gpuToken || !isGpuEncoder(this.encoder) || this.pipelineMode === 'direct-stream' || this.useDirectStream()) return;
    this.gpuToken = this.gpu.acquire(this.gpuPriority);
    if (this.gpuToken || !this.cpuEncoder || !this.allowSoftwareFallback) return; // no CPU encoder: try the GPU anyway
    const enc = this.encoder;
    const name = String(this.file || '').split(/[\\/]/).pop();
    this.log(`live transcode: all ${this.gpu.limit} GPU encoder sessions on this host are in use (${JSON.stringify(this.gpu.counts())}); `
      + `encoding with ${this.cpuEncoder} instead of ${enc} until one is free (videoPreviewEnhanced.gpuEncoderSessions)`);
    this.gpuFallback = { encoder: enc, decodeMethod: this.decodeMethod, device: this.device };
    this.encoder = this.cpuEncoder;
    this.decodeMethod = 'none';
    this.device = undefined;
    this.pipelineMode = this.defaultPipelineMode();
    if (this.gpu.firstNotice()) {
      this.post({ type: 'remoteNotice', kind: 'gpuSessions', text: `${name} is transcoded on the processor for now: all `
        + `${this.gpu.limit} GPU encoder sessions here are in use. It may play less smoothly until one is free. Settings: GPU Encoder Sessions.` });
    }
  }

  regainGpu() {
    const f = this.gpuFallback;
    if (!f || (!this.gpuToken && this.gpu.used >= this.gpu.limit)) return;
    this.gpuFallback = null;
    this.encoder = f.encoder;
    this.decodeMethod = f.decodeMethod;
    this.device = f.device;
    this.pipelineMode = this.defaultPipelineMode();
    this.log(`live transcode: a GPU encoder session is free again; encoding with ${f.encoder}`);
  }

  releaseGpu() {
    const token = this.gpuToken;
    this.gpuToken = null;
    if (token && !this.gpuProcs.has(token)) this.gpu.release(token); // else when its last process exits
  }

  get gpuPriority() { return (this.priorityTile ?? this.clockTile) ? 'stream-priority' : 'stream'; }

  /** @param {any} proc @param {any} token */
  trackGpu(proc, token) {
    let procs = this.gpuProcs.get(token);
    if (!procs) this.gpuProcs.set(token, procs = new Set());
    procs.add(proc);
    proc.gpuToken = token;
    proc.once('close', () => {
      procs.delete(proc);
      token.spawned();
      if (procs.size) return;
      this.gpuProcs.delete(token);
      if (token !== this.gpuToken) this.gpu.release(token);
    });
  }

  /**
   * A seek's encoder start asks the arbiter first: a session (the clock tile ahead of the others, a paused job stopped
   * for it when all are held) and a spawn slot. True while it waits; the answer calls `then` (default: spawnNow).
   * @param {() => void} [then]
   */
  waitForGpu(then = () => { this.admitted = true; this.spawnNow(); }) {
    if (this.admission) return true;
    this.gpuAdmission = null;
    const gpuWanted = isGpuEncoder(this.encoder) || (!!this.gpuFallback && isGpuEncoder(this.gpuFallback.encoder));
    if (!gpuWanted || this.useDirectStream()) return false;
    const sb = this.standby;
    if (sb && sb.t === this.vBase) return false;
    if (!this.playing && this.warmWanted && !this.warmRefusal() && this.warmHasSession()) return false;
    const ticket = this.gpu.request(this.gpuPriority, { token: this.gpuToken });
    if (ticket.result) { this.admit(ticket.result); return false; }
    this.admission = ticket;
    ticket.onSettle((/** @type {any} */ a) => {
      if (this.admission !== ticket) return;
      this.admission = null;
      this.admit(a);
      then();
    });
    return true;
  }

  /** The kept-running decoder serves this start on a session of its own, or on the stream's. */
  warmHasSession() {
    return !!(this.warm && this.warm.usable) || !isGpuEncoder(this.encoder) || !!this.gpuToken || this.gpu.canAcquire('warm');
  }

  /** @param {any} a */
  admit(a) {
    this.gpuAdmission = { waitMs: Math.round(a.waitedMs), preempted: a.preempted, outcome: a.state === 'granted' ? 'granted' : a.reason };
    if (a.state !== 'granted') return; // launch() then encodes on the CPU unless a session is free by then
    if (this.gpuToken !== a.token) this.gpu.release(this.gpuToken);
    this.gpuToken = a.token;
    this.regainGpu();
  }

  cancelAdmission() {
    const ticket = this.admission;
    this.admission = null;
    this.admitted = false;
    if (ticket) ticket.cancel();
  }

  watchVideo(proc, overlap = null) {
    const t0 = Date.now();
    const enc = ++encodeSeq;
    const first = this.vAll.length;
    let checkedStart = false;
    const checkDirectStart = () => {
      if (checkedStart || !this.vAll[first]) return true;
      checkedStart = true;
      if (spliceKeyframe(this.vAll[first])) return true;
      // An open-GOP recovery point cannot start the webview decoder. Keep the original seek target.
      this.log('live transcode: direct stream did not start with SPS/PPS and IDR; falling back to re-encoding');
      this.directStreamFailed = true;
      this.restartVideo(this.vBase);
      return false;
    };
    proc.stdout.on('data', (d) => {
      if (overlap && overlap === this.overlap) {
        const { buf } = overlap;
        buf.enc = enc;
        buf.pending = buf.pending.length ? Buffer.concat([buf.pending, d]) : d;
        buf.split(false);
        if (buf.vAll.length) {
          if (!spliceKeyframe(buf.vAll[0])) return this.overlapFallback('replacement did not start with SPS/PPS and IDR');
          proc.stdout.pause();
          this.spliceVideo();
        }
        return;
      }
      if (proc !== this.proc) return;
      this.tonemapOk = this.tonemapKind;
      if (proc.warm) this.warmStalls = 0;
      if (!this.gotOutput) {
        this.log(`live transcode: first bytes ${Date.now() - t0} ms after start${proc.adopted ? ' (prepared at the end)' : ''}${proc.warm ? ' (kept-running decoder)' : ''}`);
        if (proc.gpuToken) proc.gpuToken.spawned();
        const adm = this.gpuAdmission;
        if (adm && proc.admission === adm) {
          this.log(`live transcode seek timeline: role=${this.clockTile ? 'clock' : this.priorityTile ? 'spotlight' : 'tile'} priority=${this.gpuPriority} admission=${adm.outcome} `
            + `wait=${adm.waitMs}ms preempted=${adm.preempted} encoder=${this.videoEncoder} first-keyframe=${Date.now() - t0}ms`);
        }
        this.link.noteFirstOutput(Date.now());
        if (this.spawns > 1) this.post({ type: 'transcodeInfo', transcode: this.transcodeInfo() });
      }
      this.gotOutput = true;
      this.pending = this.pending.length ? Buffer.concat([this.pending, d]) : d;
      this.buf.enc = enc;
      if (proc.directStream) {
        this.buf.splitMpegTs(false);
        if (!checkDirectStart()) return;
      } else this.buf.split(!!proc.warm); // the kept-running decoder hands over whole access units
      if (proc.firstKeyBits && !proc.markedSmall && this.vAll[first]) { proc.markedSmall = true; this.vAll[first].small = true; }
      if (this.spliceVideo()) return;
      if (this.vAll.length - this.vNext > MAX_QUEUED_SECONDS * this.fps) proc.stdout.pause();
      this.answer();
    });
    this.onExit(proc, (code, signal) => {
      if (overlap && overlap === this.overlap) {
        this.overlapFallback(this.exitReason(proc, code, signal));
        return;
      }
      if (proc !== this.proc) return;
      this.proc = null;
      if ((code !== 0 || signal) && proc.warm) {
        const why = this.exitReason(proc, code, signal);
        // Slow, not broken (a busy machine): no tone-mapper or the decoder is blamed for it for good.
        if (proc.stalled) { this.warmStalled(why); return; }
        // An unproven hardware tone-mapper is the likelier cause: drop it but keep the warm process.
        if (this.tonemapUnproven()) {
          this.log(`live transcode: ${this.tonemapKind} HDR tone-mapping failed in the kept-running decoder (${why}); trying the next tone-mapping path`);
          this.badTonemap.add(/** @type {string} */ (this.tonemapKind));
          this.disposeWarm('tone-mapping failed');
          this.restartVideo(this.nextVideoTime(), true);
          return;
        }
        this.warmFailed(why);
        return;
      }
      if (code !== 0 || signal) {
        const why = this.exitReason(proc, code, signal);
        // Only a tone-mapper that has not given a frame here is blamed (a later failure is not its fault).
        if (this.tonemapUnproven()) {
          this.log(`live transcode: ${this.tonemapKind} HDR tone-mapping failed (${why}); trying the next tone-mapping path`);
          this.badTonemap.add(/** @type {string} */ (this.tonemapKind));
          this.restartVideo();
          return;
        }
        // External signals (e.g. SIGKILL) report failure instead of silently respawning.
        if (proc.directStream) {
          if (!this.directStreamFailed && !signal) {
            this.log(`live transcode: direct stream failed (${why}); falling back to re-encoding (${this.encoder})`);
            this.directStreamFailed = true;
            this.restartVideo();
            return;
          }
          this.fail(why);
          return;
        }
        if ((this.pipelineMode === 'gpu-full' || this.gpuDecode) && this.decodeMethod !== 'none') {
          this.log(`live transcode: GPU decode pipeline failed (${why}); retrying with CPU decode -> ${this.videoEncoder}`);
          this.decodeMethod = 'none';
          this.restartVideo();
          return;
        }
        if (!CPU_ENCODERS.includes(this.videoEncoder) && this.allowSoftwareFallback && this.cpuEncoder) this.encoderFallback(why);
        else this.fail(why);
        return;
      }
      this.buf.enc = enc;
      if (proc.directStream) {
        this.buf.splitMpegTs(true);
        if (!checkDirectStart()) return;
      } else this.buf.split(true);
      if (this.spliceVideo()) return;
      if (this.overlap && this.vAll.some((p, i) => i >= this.vNext && p.t >= this.overlap.spliceT - 0.5 / this.fps)) {
        this.answer();
        return;
      }
      this.cancelOverlap();
      this.videoEnded = true;
      if (this.audioEnded) this.prepareLoop();
      this.answer();
    });
  }

  onExit(proc, finish) {
    proc.on('exit', (code, signal) => { if ((code !== 0 || signal) && proc.stdout.isPaused()) proc.stdout.destroy(); });
    proc.on('close', finish);
  }

  exitReason(proc, code, signal) {
    const why = proc.err.text.trim().split(/\r?\n/).slice(-2).join(' | ');
    return [signal ? `signal ${signal}` : `exit ${code}`, why].filter(Boolean).join(': ');
  }

  fail(why) {
    if (this.failed || this.disposed) return;
    this.failed = true;
    clearTimeout(this.startTimer);
    this.startTimer = null;
    this.cancelAdmission();
    this.kill();
    this.takeStandby(NaN);
    this.waiting = null;
    this.releaseGpu();
    this.disposeWarm();
    this.onFail(why);
  }

  encoderFallback(why) {
    const enc = this.encoder;
    this.log(`live transcode: ${enc} failed (${why}); retrying this stream with ${this.cpuEncoder}`);
    this.gpuFallback = null; // failed, not just busy: the CPU for good
    this.encoder = this.cpuEncoder;
    this.decodeMethod = 'none';
    this.device = undefined;
    this.releaseGpu();
    this.onEncoderFail(enc);
    this.restartVideo();
  }

  nextVideoTime() {
    return this.vAll[this.vNext]?.t ?? (this.vBase + this.frameIndex / this.fps);
  }

  transitionVideo(playing) {
    this.cancelOverlap();
    const spliceT = (Math.round(this.nextVideoTime() * this.fps) + Math.ceil(OVERLAP_LEAD_S * this.fps)) / this.fps;
    if (!playing || !this.allowOverlap || this.hidden || this.disposed || this.startTimer
      || !this.proc || this.proc.exitCode !== null || this.proc.signalCode || !(spliceT < this.pr.duration - 0.5)
      || this.pipelineMode === 'direct-stream' || this.useDirectStream()) {
      this.restartVideo();
      return;
    }
    this.takeStandby(NaN);
    const activeMode = this.pipelineMode;
    let proc;
    try {
      proc = this.launch(spliceT);
    } catch (e) {
      this.pipelineMode = activeMode;
      this.overlapFallback(e.message);
      return;
    }
    const buf = new SeekHistoryBuffer({ fps: this.fps, hasAudio: false });
    buf.reset(spliceT);
    this.overlap = { proc, spliceT, buf, mode: this.pipelineMode };
    this.pipelineMode = activeMode;
    this.spawns++;
    this.lastSpawnAt = Date.now();
    this.watchVideo(proc, this.overlap);
  }

  spliceVideo() {
    const overlap = this.overlap;
    if (!overlap || !overlap.buf.vAll.length) return false;
    const { proc, spliceT, buf, mode } = overlap;
    const boundary = spliceT - 0.5 / this.fps;
    const producedUntil = this.vBase + this.frameIndex / this.fps;
    if (producedUntil < boundary) return false;
    if (proc.signalCode || (proc.exitCode !== null && proc.exitCode !== 0)) return false;
    const cut = this.vAll.findIndex((p, i) => i >= this.vNext && p.t >= boundary);
    if (cut !== -1) this.vAll.length = cut;
    const old = this.proc;
    this.overlap = null;
    this.proc = proc;
    this.stopProcess(old);
    this.vBase = spliceT;
    this.frameIndex = buf.frameIndex;
    this.pending = buf.pending;
    for (const packet of buf.vAll) this.vAll.push(packet);
    buf.clear();
    this.pipelineMode = mode;
    this.buf.setConfiguration('');
    this.mixedHistoryFrom = spliceT;
    this.gotOutput = true;
    this.link.resetForRestart();
    this.link.noteFirstOutput(Date.now());
    this.log(`live transcode: video encoder switched at ${spliceT.toFixed(3)} s`);
    this.post({ type: 'transcodeInfo', transcode: this.transcodeInfo() });
    if (this.vAll.length - this.vNext <= MAX_QUEUED_SECONDS * this.fps) proc.stdout.resume();
    this.answer();
    return true;
  }

  cancelOverlap() {
    const overlap = this.overlap;
    this.overlap = null;
    if (!overlap) return;
    overlap.buf.clear();
    this.stopProcess(overlap.proc);
  }

  overlapFallback(why) {
    this.log(`live transcode: video overlap failed (${why}); restarting video`);
    this.restartVideo();
  }

  /** @param {number} [next] @param {boolean} [admit] asks the arbiter first, as a seek does (a session may be exiting) */
  restartVideo(next = this.nextVideoTime(), admit = false) {
    this.cancelOverlap();
    this.takeStandby(NaN);
    const proc = this.proc;
    this.proc = null;
    this.stopProcess(proc);
    this.videoFragment = null;
    this.vBase = Math.round(next * this.fps) / this.fps;
    this.vAll.length = this.vNext;
    this.frameIndex = 0;
    this.pending = Buffer.alloc(0);
    this.buf.resetTs();
    this.gotOutput = false;
    this.link.resetForRestart();
    this.videoEnded = false;
    this.buf.setConfiguration('');
    this.mixedHistoryFrom = this.vBase;
    if (admit && this.waitForGpu(() => this.spawnVideo())) return;
    this.spawnVideo();
  }

  adapt(m) {
    if (!this.allowLinkAdapt || this.lockHeight) return;
    if (m.gen !== this.gen || (!this.proc && this.vNext === this.vAll.length)) return;
    const pcm = this.audioOn ? (this.audioEncoder ? OPUS_KBPS : PCM_KBPS) : 0;
    const timestamp = Date.now();
    const samples = this.link.bwSamples;
    const d = this.link.onSample(m, timestamp, pcm);
    if (!d) return;
    if (this.onLinkUpdate && !m.debugRate && (samples !== this.link.bwSamples || d.change === 'tier')) {
      this.onLinkUpdate({ fastKbps: d.fastKbps, slowKbps: d.slowKbps, tier: this.tier, upAfter: this.link.upAfter, timestamp });
    }
    const { down, detail } = d;
    if (this.stats && (this.tier || m.starved)) this.log(`live transcode link: ${detail}, video ${m.mediaRate.toFixed(2)}x, starved=${m.starved}, behind=${m.behind}, link-limited=${d.linkLimited}, next profile ${Math.round(d.nextCap + pcm)} kb/s`);
    if (d.change === 'none') return;
    if (d.change === 'floor') { this.slowLink(detail); return; }
    this.buf.invalidateRegions();
    this.takeStandby(NaN);
    const last = LINK_TIERS.length - 1;
    this.sizeVideo();
    this.log(`remote stream: quality ${down ? 'down' : 'up'} to ${this.h}p (${detail})`);
    if (down && this.tier === last && LINK_TIERS[last].kbps + pcm > d.fastKbps) this.slowLink(detail);
    else if (down) this.notice('quality', `Slow connection: live transcode lowered the picture to ${this.h}p to keep playing. It goes back up when the connection allows.`);
    this.transitionVideo(!down);
    if ((this.pipelineMode === 'direct-stream') !== this.useDirectStream()) this.pipelineMode = this.defaultPipelineMode();
    this.post({ type: 'transcodeInfo', transcode: this.transcodeInfo({ adaptingDir: down ? 'down' : 'up' }) });
  }

  slowLink(detail) {
    this.debugSlowLink = true;
    this.log(`remote stream: the link can't carry the lowest quality${this.pr.audio ? ' with its sound' : ''} (${detail}); staying at ${this.h}p`);
    this.notice('slow', `The connection is too slow for this video${this.pr.audio ? ' with its sound' : ''}, even at ${this.h}p. Playback may pause to load.`);
  }

  notice(kind, text) {
    if (!this.link.firstNotice(kind)) return;
    this.post({ type: 'remoteNotice', kind, text });
  }

  launch(t, audio = false, opts = undefined) {
    if (!audio) this.holdGpu();
    const argv = this.args(t, audio, opts);
    const proc = this.spawnEncoder(argv);
    proc.t = t;
    proc.directStream = !audio && this.pipelineMode === 'direct-stream';
    if (!audio && this.gpuToken && isGpuEncoder(this.encoder) && !proc.directStream) {
      this.trackGpu(proc, this.gpuToken);
      proc.admission = this.gpuAdmission;
    }
    proc.err = { text: '' };
    proc.on('error', (e) => { proc.err.text += String(e); });
    if (!proc.stdout || !proc.stderr) throw new Error('ffmpeg could not open its output pipes');
    proc.stderr.on('data', (d) => { proc.err.text = (proc.err.text + d).slice(-2000); });
    return proc;
  }

  prepareLoop() {
    if (this.standby || this.disposed || this.failed) return;
    const mode = this.pipelineMode;
    const tonemap = this.tonemapKind;
    let sb;
    try { sb = this.launch(0); }
    catch (e) { this.log(`live transcode: loop standby unavailable (${e.message})`); return; }
    finally {
      this.pipelineMode = mode;
      this.tonemapKind = tonemap;
    }
    this.standby = sb;
    sb.timer = setTimeout(() => { if (this.standby === sb) { this.standby = null; sb.kill('SIGKILL'); } }, 20000);
  }

  takeStandby(t) {
    const sb = this.standby;
    this.standby = null;
    if (!sb) return null;
    clearTimeout(sb.timer);
    if (sb.t === t && sb.pid && sb.exitCode === null && !sb.signalCode) { sb.adopted = true; return sb; }
    sb.kill('SIGKILL');
    return null;
  }

  addAudio(d) {
    if (!this.buf.addAudio(d)) return;
    this.audioPaused = true;
    this.audioProc.stdout.pause();
  }

  more(m) {
    if (this.disposed || m.gen !== this.gen) return;
    this.waiting = m;
    this.waitingSince = Date.now();
    this.answer();
  }

  answer() {
    const m = this.waiting;
    if (!m) return;
    const q = this.quick;
    if (q && q.gen === this.gen) {
      const left = q.holdMs - (Date.now() - q.t0);
      if (left > 0) {
        if (!q.timer) q.timer = setTimeout(() => { q.timer = null; this.answer(); }, left);
        return;
      }
      this.log(`remote stream: quick picture not ready after ${Math.round(q.holdMs)} ms; the stream goes first`);
      this.stopQuick();
    }
    if (this.restored) this.continueRegion();
    if (this.failed) return;
    const gen = this.gen;
    // The pipe is a FIFO: a seek's reply waits behind every queued byte (4 Mb/s SSH: 384 KB x a few batches = seconds).
    const limit = Math.min(m.limit || 384 * 1024, this.tier || this.remote ? REMOTE_BATCH_BYTES : Infinity);
    const first = this.vAll[this.vNext];
    const fragment = this.videoFragment;
    // Leave the boundary frame unsent until the replacement can supply it.
    const boundary = this.overlap ? this.overlap.spliceT - 0.5 / this.fps : Infinity;
    if (first?.t >= boundary) {
      this.overlapFallback('replacement missed the splice point');
      return;
    }
    let lastPiece;
    if (this.remote && first && first.data.byteLength > REMOTE_BATCH_BYTES) {
      // Pull one piece at a time so a seek only waits for the piece already on the FIFO.
      const offset = fragment?.packet === first ? fragment.offset : 0;
      const data = first.data.slice(offset, offset + REMOTE_BATCH_BYTES);
      const next = offset + data.byteLength;
      const done = next === first.data.byteLength;
      const piece = { video: [{ ...first, data }], fragment: { offset, total: first.data.byteLength } };
      if (!done) {
        this.videoFragment = { packet: first, offset: next };
        this.waiting = null;
        this.account(0, data.byteLength, []);
        this.post({ type: 'batch', gen, ...piece, audio: [], hostWaitMs: Date.now() - this.waitingSince });
        return;
      }
      lastPiece = piece;
    }
    this.videoFragment = null;
    const videoUntil = m.videoUntil ?? Infinity;
    // Even at the top tier, picture must not outrun the half second of Opus we can send per reply.
    const frameLimit = this.audioOn && (this.tier || this.audioEncoder) ? Math.max(1, Math.floor(this.fps / 2)) : Infinity;
    let end = this.vNext + (lastPiece ? 1 : 0);
    let bytes = lastPiece ? lastPiece.video[0].data.byteLength : 0;
    while (!lastPiece && end < this.vAll.length && this.vAll[end].t < boundary && end - this.vNext < frameLimit
      && (end === this.vNext || (this.vAll[end].t <= videoUntil && bytes + this.vAll[end].data.length <= limit))) bytes += this.vAll[end++].data.length;
    // The largest sent: the ones right after a small first keyframe are still held down by the rate buffer.
    const size = `${this.w}x${this.h}`;
    if (this.keyBytesFor !== size) { this.keyBytes = 0; this.keyBytesFor = size; }
    for (let i = this.vNext; i < end; i++) {
      if (this.vAll[i].key && !this.vAll[i].small) this.keyBytes = Math.max(this.keyBytes, this.vAll[i].data.byteLength);
    }
    const vT = end > 0 ? this.vAll[end - 1].t + 1 / this.fps : this.base;
    const tail = this.videoEnded && this.vNext === this.vAll.length;
    const aCap = tail ? this.aNext + Math.max(1, Math.floor(Math.min(limit, MAX_AUDIO_BATCH) / 4))
      : Math.round((vT + AUDIO_LEAD_S - this.base) * AUDIO_RATE);
    const aHi = !this.audioOn ? this.aNext : Math.min(this.aEnd, aCap, this.audioEncoder ? this.aNext + AUDIO_RATE / 2 : Infinity,
      this.tier ? this.aNext + Math.floor(MAX_AUDIO_BATCH / 4) : Infinity);
    const canSendAudioTail = this.audioEnded || (this.restored && !this.audioProc);
    if (end === this.vNext && (aHi - this.aNext < 1
      || (this.audioEncoder && !canSendAudioTail && aHi - this.aNext < AUDIO_RATE / 2))) {
      if (tail && this.audioEnded) { this.waiting = null; this.post({ type: 'batch', gen, eof: true, video: [], audio: [], hostWaitMs: Date.now() - this.waitingSince }); }
      return;
    }
    this.waiting = null;
    const video = lastPiece ? lastPiece.video : this.vAll.slice(this.vNext, end);
    this.vNext = end;
    const audio = this.buf.takeAudio(aHi, canSendAudioTail);
    this.buf.trim();
    this.account(video.length, bytes, audio);
    if (this.proc && this.proc.stdout.isPaused() && this.vAll.length - this.vNext < (MAX_QUEUED_SECONDS * this.fps) / 2) this.proc.stdout.resume();
    if (this.audioProc && this.audioPaused && (this.aEnd - this.aNext) * 4 < MAX_QUEUED_AUDIO / 2) {
      this.audioPaused = false;
      this.audioProc.stdout.resume();
    }
    this.post({ type: 'batch', gen, video, ...(lastPiece ? { fragment: lastPiece.fragment } : {}), audio,
      videoEnd: this.videoEnded && this.vNext === this.vAll.length, hostWaitMs: Date.now() - this.waitingSince });
  }

  busy() {
    return !!(this.proc || this.audioProc)
      && Date.now() - Math.max(this.sentAt || 0, (this.lastSpawnAt || 0) + 3000) < 1500;
  }

  account(n, bytes) {
    this.sentAt = Date.now();
    if (!this.stats) return;
    const now = this.sentAt;
    const st = this.st || (this.st = { t0: now, n: 0, bytes: 0 });
    st.n += n;
    st.bytes += bytes;
    const span = now - st.t0;
    if (span < 2000) return;
    const vT = this.vNext > 0 ? this.vAll[this.vNext - 1].t + 1 / this.fps : this.base;
    const aT = this.base + this.aNext / AUDIO_RATE;
    this.log(`remote stream stats: ${(st.n * 1000 / span).toFixed(1)} fps sent, video ${(st.bytes * 8 / span / 1000).toFixed(2)} Mb/s, ${this.w}x${this.h} ${this.videoEncoder} (${this.pipelineMode}), sent to ${vT.toFixed(2)} s video / ${this.pr.audio ? `${aT.toFixed(2)} s sound` : 'no sound'}, ffmpeg starts ${this.spawns}`);
    this.st = { t0: now, n: 0, bytes: 0 };
  }

  seek(m) {
    if (this.disposed) return;
    this.stopFill();
    this.stopSharp();
    this.stopQuick();
    this.cancelAdmission();
    if (m.fastFirst !== undefined) this.fastFirstHook = !!m.fastFirst;
    if (m.quick !== undefined) this.quickHook = m.quick === null ? undefined : !!m.quick;
    if (m.warm !== undefined) this.setWarmWanted(!!m.warm);
    if (m.clock !== undefined) this.clockTile = !!m.clock;
    if (m.priority !== undefined) this.priorityTile = !!m.priority;
    this.videoFragment = null;
    const interruptedOverlap = !!this.overlap;
    this.cancelOverlap();
    if (m.playing !== undefined) this.playing = !!m.playing;
    this.gen = m.gen;
    this.link.resetForSeek(Date.now()); // the buffer refills after any seek, from memory or not
    const idx = Math.max(0, Math.floor(m.t * this.fps + 1e-6));
    const t = idx / this.fps;
    this.seekT = t;
    const now = Date.now();
    const quiet = now - this.lastSeekAt >= SEEK_QUIET_MS;
    this.lastSeekAt = now;
    const startingHere = this.proc && this.proc.exitCode === null && !this.proc.signalCode
      && !this.gotOutput && this.aNext === 0 && t === this.base && t === this.vBase;
    if (!interruptedOverlap && !this.resizePending && (startingHere || this.reuseHistory(t))) {
      this.waiting = null;
      const have = !startingHere && this.skipHeld(m.have);
      this.post({ type: 'seeked', gen: m.gen, t, ...(have ? { have: true } : {}) });
      return;
    }
    const from = this.vAll.length ? this.vAll[0].t : this.base;
    const start = stepBackStart(t, { from, base: this.base, hasPackets: this.vAll.length > 0, fps: this.fps, remote: this.remote });
    if (!interruptedOverlap && !this.resizePending && this.buf.configuration === this.cacheConfiguration()) {
      this.buf.archive(this.videoEnded, this.audioEnded);
    }
    this.sizeVideo();
    this.reset(start);
    this.seekStart = true;
    this.aNext = Math.max(0, Math.round((t - start) * AUDIO_RATE));
    this.post({ type: 'seeked', gen: m.gen, t });
    clearTimeout(this.startTimer);
    this.startTimer = null;
    if (this.hidden && (!this.spawns || this.hiddenRefresh)) { this.hiddenRefresh = false; return; }
    const due = this.lastSpawnAt + SPAWN_GAP_MS;
    if (quiet && now >= due) { this.spawnNow(); return; }
    if (this.deferredSince === null) this.deferredSince = now;
    const at = Math.min(Math.max(due, now + SEEK_QUIET_MS), this.deferredSince + SEEK_MAX_DEFER_MS);
    this.startTimer = setTimeout(() => { this.startTimer = null; if (!this.disposed && !this.proc) this.spawnNow(); }, Math.max(0, at - now));
  }

  skipHeld(have) {
    if (!have || !Number.isFinite(have.keyT) || !Number.isFinite(have.lastT)) return false;
    const eps = 1e-4;
    const k = this.vNext;
    const first = this.vAll[k];
    // Another encode of the same frames has other reference pictures: the frames after them would decode corrupt.
    if (!first || !first.key || Math.abs(first.t - have.keyT) > eps || first.enc !== have.enc) return false;
    let j = k + 1;
    while (j < this.vAll.length && !this.vAll[j].key && this.vAll[j].t <= have.lastT + eps) j++;
    if (Math.abs(this.vAll[j - 1].t - have.lastT) > eps) return false;
    for (let i = k + 1; i < j; i++) if (this.vAll[i].enc !== have.enc) return false;
    this.vNext = j;
    let sound = '';
    if (Number.isFinite(have.audioUntil) && this.audioOn) {
      const s = Math.round((have.audioUntil - this.base) * AUDIO_RATE);
      const to = Math.min(s, this.aEnd);
      if (to > this.aNext) { this.aNext = to; sound = ` and sound to ${(this.base + to / AUDIO_RATE).toFixed(3)} s`; }
    }
    this.log(`remote stream: the page holds ${j - k} packets (${have.keyT.toFixed(3)}-${have.lastT.toFixed(3)} s)${sound}; sending from the next`);
    return true;
  }

  fill(m) {
    this.stopFill();
    const id = m.id;
    const fps = this.fps;
    const from = Math.max(0, Math.round(Number(m.from) * fps) / fps);
    const frames = Math.round((Number(m.to) - from) * fps);
    const no = (error) => this.post({ type: 'fillBatch', id, video: [], done: true, error });
    if (this.disposed || this.failed || this.hidden || !this.pr.video || !(fps > 0)) return no('unavailable');
    if (!(frames > 0)) return no('nothing to fill');
    // A copy of the source's own GOPs (B-frames, sparse keyframes) is not kept by the page: nothing to gain.
    if (this.pipelineMode === 'direct-stream' || this.useDirectStream()) return no('direct stream');
    if (fillsRunning >= MAX_FILLS) return no('busy');
    /** @type {any} */
    let proc = null;
    let preempted = false;
    const token = isGpuEncoder(this.encoder)
      ? this.gpu.acquireShort('fill', { preempt: () => { preempted = true; this.stopProcess(proc); } }) : null;
    if (isGpuEncoder(this.encoder) && !token) return no('busy');
    // args() records the pipeline it builds on this stream: the fill must not change what the live stream reports.
    const keep = [this.pipelineMode, this.tonemapKind, this.gpuDecode, this.playing];
    let argv;
    try { this.playing = false; argv = this.args(from, false); }
    catch (e) { this.gpu.release(token); return no(String(e && e.message || e)); }
    finally { [this.pipelineMode, this.tonemapKind, this.gpuDecode, this.playing] = keep; }
    argv.splice(argv.length - 1, 0, '-frames:v', String(frames));
    try {
      proc = this.spawnJob(argv);
    } catch (e) { this.gpu.release(token); return no(String(e && e.message || e)); }
    fillsRunning++;
    const buf = new SeekHistoryBuffer({ fps, hasAudio: false, remote: this.remote });
    buf.reset(from);
    buf.enc = ++encodeSeq;
    const f = { id, proc, buf, sent: 0, ended: false, waiting: false, failed: '', t0: Date.now(), from, frames, bytes: 0 };
    this.filling = f;
    let err = '';
    proc.on('error', (e) => { err += String(e); });
    proc.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    proc.stdout.on('data', (d) => {
      buf.pending = buf.pending.length ? Buffer.concat([buf.pending, d]) : d;
      buf.split(false);
      if (f.waiting && this.filling === f) this.fillMore({ id });
    });
    proc.on('close', (code) => {
      fillsRunning = Math.max(0, fillsRunning - 1);
      this.gpu.release(token);
      // A failed run's last bytes may be a frame cut off: only whole frames (each ended by the next one's delimiter).
      buf.split(code === 0);
      f.ended = true;
      // Part way is a failure too: the page holds only what arrived (media/engine.js onFillBatch), never the range asked.
      if (code !== 0) f.failed = preempted ? 'busy' : err.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`;
      else if (buf.vAll.length < frames) f.failed = `only ${buf.vAll.length} of ${frames} frames`;
      if (this.filling === f && f.waiting) this.fillMore({ id });
    });
    this.log(`remote stream: filling ${from.toFixed(3)}-${(from + frames / fps).toFixed(3)} s behind the paused frame (${frames} frames)`);
    f.waiting = true;
  }

  fillMore(m) {
    const f = this.filling;
    if (!f || f.id !== m.id) return;
    const vAll = f.buf.vAll;
    let end = f.sent;
    let bytes = 0;
    while (end < vAll.length && (end === f.sent || bytes + vAll[end].data.byteLength <= FILL_PIECE_BYTES)) bytes += vAll[end++].data.byteLength;
    if (end === f.sent) {
      if (!f.ended) { f.waiting = true; return; }
      this.filling = null;
      if (f.failed) this.log(`remote stream: fill failed (${f.failed})`);
      this.post({ type: 'fillBatch', id: f.id, video: [], done: true, ...(f.failed ? { error: f.failed } : {}) });
      return;
    }
    f.waiting = false;
    const video = vAll.slice(f.sent, end);
    f.sent = end;
    f.bytes += bytes;
    const done = f.ended && end === vAll.length;
    if (done) {
      this.filling = null;
      this.log(`remote stream: filled ${f.sent} frames behind the paused frame, ${(f.bytes / 1024).toFixed(0)} KiB in ${Date.now() - f.t0} ms`
        + `${f.failed ? ` (failed part way: ${f.failed})` : ''}`);
    }
    this.post({ type: 'fillBatch', id: f.id, video, done, ...(done && f.failed ? { error: f.failed } : {}) });
  }

  stopFill() {
    const f = this.filling;
    if (!f) return;
    this.filling = null;
    if (!f.ended) this.stopProcess(f.proc);
  }

  /** @param {string[]} argv */
  spawnEncoder(argv) {
    return lowerPriority(spawn(this.tools.ffmpeg, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  }

  /** @param {string[]} argv */
  spawnJob(argv) {
    return lowerPriority(spawn(this.tools.ffmpeg, argv, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
  }

  sharp(m) {
    this.stopSharp();
    const id = m.id;
    const fps = this.fps;
    const no = (error) => this.post({ type: 'sharpFrame', id, done: true, error });
    if (this.disposed || this.failed || this.hidden || !this.pr || !this.pr.video || !(fps > 0)) return no('unavailable');
    if (this.playing) return no('playing');
    if (this.pipelineMode === 'direct-stream' || this.useDirectStream()) return no('direct stream');
    const t = Math.max(0, Math.floor(Number(m.t) * fps + 1e-6)) / fps;
    const gpu = isGpuEncoder(this.encoder);
    /** @type {any} */
    let proc = null;
    let preempted = false;
    const token = gpu ? this.gpu.acquireShort('sharp', { preempt: () => { preempted = true; this.stopProcess(proc); } }) : null;
    // Every session held (7-8 paused Compare tiles): one picture encodes on the CPU in well under a second.
    const onCpu = gpu && !token && !!this.cpuEncoder && this.allowSoftwareFallback;
    if (gpu && !token && !onCpu) return no('busy');
    if (onCpu) this.log(`remote stream: sharp frame with ${this.cpuEncoder}: every GPU encoder session is in use`);
    // args() records the pipeline on this stream: the sharp frame must not change what the live stream reports.
    const keep = [this.pipelineMode, this.tonemapKind, this.gpuDecode, this.encoder, this.decodeMethod, this.device];
    const size = this.inspectSize();
    let argv;
    try {
      if (onCpu) [this.encoder, this.decodeMethod, this.device] = [/** @type {string} */ (this.cpuEncoder), 'none', undefined];
      argv = this.args(t, false, { sharp: true, size });
    } catch (e) { this.gpu.release(token); return no(String(e && e.message || e)); }
    finally { [this.pipelineMode, this.tonemapKind, this.gpuDecode, this.encoder, this.decodeMethod, this.device] = keep; }
    argv.splice(argv.length - 1, 0, '-frames:v', '1');
    const s = { id, t, proc: /** @type {any} */ (null), chunks: [], data: null, sent: 0, waiting: true, ended: false,
      failed: '', t0: Date.now(), token, w: size.w, h: size.h, level: defaultCodecLevel(size.w, size.h, fps),
      cpuSlot: /** @type {'queued' | 'running' | null} */ (null), cpuJob: /** @type {any} */ (null),
      releaseCpu: /** @type {(() => void) | null} */ (null) };
    this.sharping = s;
    const releaseCpu = () => {
      if (s.cpuSlot !== 'running') return;
      s.cpuSlot = null;
      cpuSharpActive = Math.max(0, cpuSharpActive - 1);
      drainCpuSharp();
    };
    s.releaseCpu = releaseCpu;
    const startProc = () => {
      if (this.sharping !== s || this.disposed) { releaseCpu(); return; }
      try { proc = this.spawnJob(argv); } catch (e) {
        this.gpu.release(token);
        releaseCpu();
        if (this.sharping === s) this.sharping = null;
        no(String(e && e.message || e));
        return;
      }
      s.proc = proc;
      let err = '';
      proc.on('error', (e) => { err += String(e); });
      if (proc.stderr) proc.stderr.on('data', (d) => { err = (err + d).slice(-500); });
      proc.stdout.on('data', (d) => { s.chunks.push(d); });
      proc.on('close', (code) => {
        this.gpu.release(token);
        releaseCpu();
        s.ended = true;
        s.data = Buffer.concat(s.chunks);
        s.chunks = [];
        if (code !== 0 || !s.data.length) s.failed = preempted ? 'busy' : err.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`;
        if (this.sharping !== s) return;
        if (!s.failed) this.log(`remote stream: sharp frame at ${t.toFixed(3)} s, ${(s.data.length / 1024).toFixed(0)} KiB in ${Date.now() - s.t0} ms`);
        if (s.waiting) this.sharpMore({ id });
      });
    };
    if (onCpu) {
      s.cpuSlot = 'queued';
      s.cpuJob = { priority: !!(this.priorityTile ?? this.clockTile), cancelled: false, run: () => { s.cpuSlot = 'running'; s.cpuJob = null; startProc(); } };
      cpuSharpQueue.push(s.cpuJob);
      drainCpuSharp();
    } else {
      startProc();
    }
  }

  sharpMore(m) {
    const s = this.sharping;
    if (!s || s.id !== m.id) return;
    if (!s.ended) { s.waiting = true; return; }
    s.waiting = false;
    if (s.failed) {
      this.sharping = null;
      this.log(`remote stream: sharp frame failed (${s.failed})`);
      this.post({ type: 'sharpFrame', id: s.id, done: true, error: s.failed });
      return;
    }
    const total = s.data.length;
    // Its own ArrayBuffer: a view on a larger one crosses to the webview as the whole buffer.
    const end = Math.min(total, s.sent + SHARP_PIECE_BYTES);
    const data = new Uint8Array(s.data.buffer.slice(s.data.byteOffset + s.sent, s.data.byteOffset + end));
    s.sent = end;
    const done = s.sent >= total;
    if (done) this.sharping = null;
    this.post({ type: 'sharpFrame', id: s.id, t: s.t, w: s.w, h: s.h, level: s.level, data, offset: s.sent - data.length, total, done });
  }

  stopSharp() {
    const s = this.sharping;
    if (!s) return;
    this.sharping = null;
    if (s.cpuJob) {
      s.cpuJob.cancelled = true;
      const i = cpuSharpQueue.indexOf(s.cpuJob);
      if (i >= 0) cpuSharpQueue.splice(i, 1);
      s.cpuJob = null;
      s.cpuSlot = null;
    }
    if (s.releaseCpu) s.releaseCpu();
    if (!s.ended && s.proc) this.stopProcess(s.proc);
  }

  /** @param {number} t */
  startQuick(t) {
    this.stopQuick();
    if (!this.remote || !this.w || !this.h) return;
    const gpu = isGpuEncoder(this.encoder);
    /** @type {any} */
    let proc = null;
    const token = gpu ? this.gpu.acquireShort('quick', { preempt: () => this.stopProcess(proc) }) : null;
    if (gpu && !token) { this.log('remote stream: no quick picture: every GPU encoder session is in use'); return; }
    // args() records the pipeline on this stream: the quick picture must not change what the live stream reports.
    const keep = [this.pipelineMode, this.tonemapKind, this.gpuDecode];
    let argv;
    try { argv = this.args(t, false, { quick: true }); } catch { this.gpu.release(token); return; }
    finally { [this.pipelineMode, this.tonemapKind, this.gpuDecode] = keep; }
    argv.splice(argv.length - 1, 0, '-frames:v', '1');
    try { proc = this.spawnJob(argv); } catch { this.gpu.release(token); return; }
    const { ms } = this.fullKeyOnLink();
    const forced = this.quickHook === true || this.fastFirstHook === true; // tests: whatever the estimate says
    const holdMs = forced ? QUICK_HOLD_MAX_MS : Math.max(QUICK_HOLD_MIN_MS, Math.min(QUICK_HOLD_MAX_MS, ms * QUICK_HOLD_SHARE));
    const q = { gen: this.gen, t, proc, chunks: [], t0: Date.now(), ended: false, timer: null, holdMs };
    this.quick = q;
    let err = '';
    proc.on('error', (e) => { err += String(e); });
    if (proc.stderr) proc.stderr.on('data', (d) => { err = (err + d).slice(-500); });
    proc.stdout.on('data', (d) => { q.chunks.push(d); });
    proc.on('close', (code) => {
      this.gpu.release(token);
      q.ended = true;
      if (this.quick !== q) return;
      this.stopQuick();
      const data = Buffer.concat(q.chunks);
      q.chunks = [];
      if (code !== 0 || !data.length) {
        this.log(`remote stream: no quick picture (${err.trim().split(/\r?\n/).pop() || `ffmpeg exit ${code}`})`);
      } else {
        this.log(`remote stream: quick picture at ${t.toFixed(3)} s, ${quickSize(this.w)}x${quickSize(this.h)}, `
          + `${(data.length / 1024).toFixed(0)} KiB in ${Date.now() - q.t0} ms`);
        // Its own ArrayBuffer: a view on a larger one crosses to the webview as the whole buffer.
        this.post({ type: 'quickFrame', gen: q.gen, t, w: this.w, h: this.h,
          data: new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.length)) });
      }
      this.answer();
    });
  }

  stopQuick() {
    const q = this.quick;
    if (!q) return;
    this.quick = null;
    if (q.timer) clearTimeout(q.timer);
    if (!q.ended) this.stopProcess(q.proc);
  }

  warmRefusal() {
    if (!this.warmWanted) return 'not the clock';
    if (this.warmOff) return this.warmOff;
    if (Date.now() < this.warmRetryAt) return 'stalled a moment ago';
    if (this.disposed || this.failed || this.hidden) return 'stopped';
    if (!this.tools || !this.tools.ffmpeg || this.tools.legacy) return 'this ffmpeg';
    if (!WARM_ENCODERS.includes(this.encoder)) return `encoder ${this.encoder}`;
    if (this.pipelineMode === 'direct-stream' || this.useDirectStream()) return 'direct stream';
    return warmSourceRefusal(this.pr);
  }

  /** @param {number} t @returns {any} */
  warmSegment(t) {
    const why = this.warmRefusal();
    if (why) { this.disposeWarm(); return null; }
    if (this.playing) return null;
    // args() records the pipeline it builds: the warm process is this stream's video encoder from here on.
    const argv = this.args(0, false, { warm: true });
    const key = argv.join('\u0001');
    if (this.warm && (this.warm.key !== key || !this.warm.usable)) this.disposeWarm();
    // The stream's own session stays until the warm one serves: with all held, it is what keeps this start on the GPU.
    for (let tries = 0; tries < 2; tries++) {
      if (!this.warm && !this.startWarm(argv, key)) return null;
      const seg = this.warm.segment(t);
      if (seg) { this.releaseGpu(); return seg; }
      this.disposeWarm('its clock is used up');
    }
    return null;
  }

  /** @param {string[]} argv @param {string} key @returns {boolean} */
  startWarm(argv, key) {
    const gpu = isGpuEncoder(this.encoder);
    /** @type {any} */
    let w = null;
    // Its session goes back when the decoder has ended and every process it started has exited.
    let alive = 0;
    let ended = false;
    const done = () => { if (ended && !alive) this.gpu.release(token); };
    const token = gpu ? this.gpu.acquire('warm', {
      preempt: () => {
        if (this.warm === w) this.disposeWarm('its GPU encoder session goes to a higher-priority stream');
        else if (w) w.dispose('preempted');
      },
      canPreempt: () => !(this.warm === w && this.proc && this.proc.warm && this.proc.exitCode === null && !this.proc.signalCode),
    }) : null;
    if (gpu && !token) {
      this.log(`live transcode: no GPU encoder session free for a kept-running decoder (${JSON.stringify(this.gpu.counts())}); ffmpeg starts per seek`);
      return false;
    }
    const v = this.pr.video;
    try {
      w = new WarmDecoder({
        ffmpeg: this.tools.ffmpeg, argv, key, file: this.file, streamIndex: v.index, fps: this.fps, fileStart: v.fileStart,
        duration: this.pr.duration, codec: v.codec, stallMs: this.warmStallMs,
        spawn: (cmd, a) => {
          const p = this.spawnWarm(cmd, a);
          alive++;
          p.once('close', () => { alive--; done(); });
          return p;
        },
        release: () => {
          ended = true;
          if (token && alive) token.ending();
          done();
        },
        onEnd: (why) => {
          if (this.warm === w) this.warm = null;
          this.log(`live transcode: kept-running decoder ended (${why})`);
        },
      });
    } catch (e) {
      ended = true;
      done();
      this.log(`live transcode: kept-running decoder unavailable (${e && /** @type {any} */ (e).message || e})`);
      return false;
    }
    if (w.dead) return false;
    this.warm = w;
    this.log(`live transcode: kept-running decoder started (${this.videoEncoder}, ${this.pipelineMode}${this.gpuDecode ? ', GPU decode' : ''}); it ends after 60 s unused`);
    return true;
  }

  /** @param {string} cmd @param {string[]} argv */
  spawnWarm(cmd, argv) {
    return lowerPriority(spawn(cmd, argv, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
  }

  /** @param {string} [why] */
  disposeWarm(why = 'stopped') {
    const w = this.warm;
    this.warm = null;
    if (w) w.dispose(why);
  }

  /** @param {boolean} on */
  setWarmWanted(on) {
    if (on === this.warmWanted) return;
    this.warmWanted = on;
    if (!on && this.warm && !(this.proc && this.proc.warm)) this.disposeWarm('not the clock tile');
  }

  /** @param {string} why */
  warmFailed(why) {
    this.log(`live transcode: kept-running decoder failed (${why}); ffmpeg starts per seek for this video`);
    this.warmOff = 'failed';
    this.disposeWarm('failed');
    this.restartVideo(this.nextVideoTime(), true);
  }

  /** @param {string} why */
  warmStalled(why) {
    this.warmStalls++;
    const ms = Math.min(WARM_RETRY_MAX_MS, WARM_RETRY_MS * 2 ** (this.warmStalls - 1));
    this.warmRetryAt = Date.now() + ms;
    this.log(`live transcode: kept-running decoder stalled (${why}); ffmpeg starts per seek, the kept-running decoder again in ${Math.round(ms / 1000)} s`);
    this.disposeWarm('stalled');
    this.restartVideo(this.nextVideoTime(), true);
  }

  tonemapUnproven() {
    const k = this.tonemapKind;
    return !!(this.hdr && k && k !== 'cpu' && !this.badTonemap.has(k) && this.tonemapOk !== k);
  }

  reuseHistory(t) {
    if (this.buf.configuration && this.buf.configuration !== this.cacheConfiguration()) return false;
    if (this.mixedHistoryFrom !== null && this.mixedHistoryFrom !== undefined && t < this.mixedHistoryFrom - 0.25 / this.fps) return false;
    const proc = this.proc;
    const running = !!proc && proc.exitCode === null && !proc.signalCode;
    let at = this.buf.reuse(t, { hasProc: !!proc, running, videoEnded: this.videoEnded,
      detached: this.restored && !this.audioProc, restored: this.restored });
    if (at === null) {
      const region = this.buf.restore(t, this.videoEnded, this.audioEnded);
      if (!region) return false;
      this.kill();
      this.takeStandby(NaN);
      clearTimeout(this.startTimer);
      this.startTimer = null;
      this.cancelAdmission();
      this.deferredSince = null;
      this.restored = true;
      this.videoEnded = region.videoEnded;
      this.audioEnded = !this.audioOn || region.audioEnded;
      this.audioPaused = false;
      at = region.at;
    }
    this.waiting = null;
    this.log(`remote stream: seek to ${t.toFixed(3)} s from memory (keyframe at ${at.toFixed(3)} s), no restart`);
    return true;
  }

  cacheConfiguration() {
    // Direct Stream can have B-frame DTS/PTS reorder: only transcode regions go in the GOP LRU cache.
    if (this.pipelineMode === 'direct-stream') return '';
    return JSON.stringify([this.w, this.h, this.activeCapKbps(), this.tier, this.maxBitrateMbps,
      this.pipelineMode, this.audioEncoder, this.encoder, this.tonemapKind]);
  }

  continueRegion() {
    if (!this.proc && !this.videoEnded && this.vNext === this.vAll.length) {
      this.vBase = this.nextVideoTime();
      this.frameIndex = 0;
      this.gotOutput = false;
      if (!this.spawnVideo()) return;
    }
    if (!this.audioProc && !this.audioEnded && this.aNext >= this.aEnd) {
      this.buf.resumeAudio(this.aNext);
      this.spawnAudio(this.base + this.aNext / AUDIO_RATE, true);
    }
    if ((this.proc || this.videoEnded) && (this.audioProc || this.audioEnded)) this.restored = false;
  }

  kill() {
    this.cancelOverlap();
    const video = this.proc;
    const audio = this.audioProc;
    this.proc = null;
    this.audioProc = null;
    this.stopProcess(video);
    this.stopProcess(audio);
  }

  stopProcess(proc) {
    if (!proc) return;
    proc.stdout.destroy();
    if (proc.exitCode === null && !proc.signalCode) proc.kill('SIGKILL');
  }

  dispose() {
    if (this.disposed) return;
    this.stopFill();
    this.stopSharp();
    this.stopQuick();
    this.disposed = true;
    this.videoFragment = null;
    clearTimeout(this.startTimer);
    this.startTimer = null;
    this.cancelAdmission();
    this.kill();
    this.takeStandby(NaN);
    this.releaseGpu();
    this.disposeWarm();
    this.buf.clear();
    this.waiting = null;
  }
}

// The stream, its tests and the debug probes read and write this.buf's state under these names.
for (const f of ['base', 'vBase', 'frameIndex', 'vAll', 'vNext', 'aStore', 'aEnd', 'ogg', 'aRest', 'aNext', 'pending',
  'seekT', 'fps', 'audioEncoder']) {
  Object.defineProperty(EncodedStream.prototype, f, {
    get() { return this.buf[f]; },
    set(v) { this.buf[f] = v; },
  });
}

module.exports = {
  EncodedStream,
  LINK_TIERS,
  PCM_KBPS,
  OPUS_KBPS,
  LINK_SETTLE_MS,
  STEP_BACK_SPAN_S,
  STEP_BACK_LEAD_S,
  REMOTE_STEP_BACK_LEAD_S,
  PAUSED_GOP_S,
  PLAY_GOP_S,
  FAST_FIRST_SHARE,
  FAST_FIRST_SKIP_MS,
  stepBackStart,
  audioEncoderFor,
  opusArgs,
};
