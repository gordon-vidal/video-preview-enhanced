// Speaks media/decoder-worker.js's protocol (streams, config, more -> batch, seek -> seeked) with H.264 'packet' items.
// The instance holds generation, process identity, overlap and the seek history; the steps live beside it.
import type { Admission, AdmissionTicket, GpuPriority, GpuSessionArbiter, GpuToken } from '../../gpu-session-arbiter';
import { sessions as hostGpuSessions } from '../../gpu-session-arbiter';
import { systemClock } from '../../platform/clock';
import type { HostClock, TimerHandle } from '../../platform/clock';
import { nodeMediaProcessHost, stillRunning } from '../../platform/process/media-process-host';
import type { MediaProcessHost } from '../../platform/process/media-process-host';
import type { OggOpus } from '../../remoteopus';
import { GroupPlayhead } from '../../remote-pipe/group-playhead';
import type { CompareGroup } from '../../remote-pipe/link-budget';
import type { PipePort } from '../../remote-pipe/remote-pipe';
import { LinkAdaptController } from '../../stream-adapt';
import type { LinkSnapshot } from '../../stream-adapt';
import { AUDIO_RATE, SeekHistoryBuffer } from '../../stream-buffer';
import type { StoredAudio, VideoPacket } from '../../stream-buffer';
import { CPU_ENCODERS, defaultCodecLevel, pipelineLabel, toneMapSupport } from '../../transcode_args';
import { canDirectStreamVideo, isHdr, resolutionOf } from '../../transcode_policy';
import type { WarmDecoder } from '../../warm-decoder';
import type { ViewSize } from '../../geometry';
import type {
  DecoderLog,
  DecoderPost,
  HostDecoder,
  StreamDebugState,
  StreamLinkReport,
  StreamRequest,
  StreamSeek,
} from '../contracts';
import * as audio from './audio-track';
import * as batch from './batch';
import * as args from './encode-args';
import * as fill from './fill';
import * as gpu from './gpu-admission';
import * as history from './history';
import * as size from './output-size';
import * as quick from './quick';
import * as sharp from './sharp';
import type {
  ArgsOptions,
  EncodedStreamOptions,
  FfmpegProc,
  FillJob,
  GpuAdmissionInfo,
  GpuFallback,
  MoreRequest,
  Overlap,
  QuickJob,
  SharpJob,
  StreamProbe,
  StreamProc,
  StreamTools,
  StreamView,
  TranscodeInfo,
  WarmChild,
} from './stream-view';
import { LinkSound } from './link-sound';
import { transcodeHostState } from './transcode-host-state';
import type { TranscodeHostState } from './transcode-host-state';
import * as tr from './transitions';
import * as pump from './video-pump';
import * as warmup from './warm';
import { fpsOr } from '../../frame-rate';

export class EncodedStream implements StreamView, HostDecoder<StreamRequest, StreamDebugState> {
  readonly linkSound: LinkSound = new LinkSound(this);
  readonly buf: SeekHistoryBuffer;
  readonly processHost: MediaProcessHost;
  readonly hostClock: HostClock;
  readonly host: TranscodeHostState;
  readonly tools: StreamTools;
  readonly file: string;
  readonly gpu: GpuSessionArbiter;
  readonly pr: StreamProbe;
  link: LinkAdaptController;
  readonly gpuProcs = new Map<GpuToken, Set<FfmpegProc>>();
  readonly badTonemap: Set<string>;
  readonly hdr: boolean;
  readonly rotation: number;
  readonly remote: boolean;
  readonly stats: boolean;
  readonly allowSoftwareFallback: boolean;
  readonly allowOverlap: boolean;
  readonly allowLinkAdapt: boolean;
  readonly onLinkUpdate: ((snapshot: LinkSnapshot) => void) | undefined;
  readonly pipe: PipePort | null;
  group: CompareGroup | null;
  playhead: GroupPlayhead;
  linkHeight: number;
  sentGen = -1;
  turnSince: number | null = null;
  post: DecoderPost;
  log: DecoderLog;
  onFail: (why: string) => void;
  onEncoderFail: (encoder: string) => void;
  gpuToken: GpuToken | null = null;
  admission: AdmissionTicket | null = null;
  admitted = false;
  gpuAdmission: GpuAdmissionInfo | null = null;
  clockTile: boolean;
  priorityTile: boolean | null = null;
  gpuFallback: GpuFallback | null = null;
  warmWanted: boolean;
  warm: WarmDecoder | null = null;
  warmToken: GpuToken | null = null;
  warmOff = '';
  warmStalls = 0;
  warmRetryAt = 0;
  warmStallMs: number | undefined = undefined;
  maxHeight: number;
  lockHeight: number;
  fitView: boolean;
  cpuEncoder: string | null;
  encoder: string;
  device: string | undefined;
  decodeMethod: string;
  maxBitrateMbps: number;
  pipelineMode: string;
  tonemapKind: string | null = null;
  tonemapOk: string | null = null;
  gpuDecode = false;
  directStreamFailed = false;
  hidden: boolean;
  playing = false;
  overlap: Overlap | null = null;
  w = 0;
  h = 0;
  view: ViewSize | null = null;
  resizePending = false;
  cutPending = false;
  growQueued = false;
  debugResizeTarget: [number, number] | null = null;
  debugSlowLink = false;
  waitingSince = 0;
  playedAtAsk = 0;
  gen = 0;
  proc: StreamProc | null = null;
  audioProc: StreamProc | null = null;
  standby: StreamProc | null = null;
  seekStart = false;
  spawns = 0;
  postedSize = '';
  lastSpawnAt = -Infinity;
  lastSeekAt = -Infinity;
  deferredSince: number | null = null;
  startTimer: TimerHandle | null = null;
  disposed = false;
  failed = false;
  hiddenRefresh = false;
  /** Compare: only the sound tile streams sound; the page says so (never buf.hasAudio: audioFailed's off switch). */
  wantsAudio = true;
  restored = false;
  mixedHistoryFrom: number | null = null;
  videoEnded = false;
  audioEnded = false;
  audioPaused = false;
  waiting: MoreRequest | null = null;
  videoFragment: { packet: VideoPacket; offset: number } | null = null;
  gotOutput = false;
  sentAt = 0;
  st: { t0: number; n: number; bytes: number } | null = null;
  keyBytes = 0;
  keyBytesFor = '';
  quickHook: boolean | undefined = undefined;
  fastFirstHook: boolean | undefined = undefined;
  filling: FillJob | null = null;
  sharping: SharpJob | null = null;
  quick: QuickJob | null = null;
  // The stream, its tests and the debug probes read and write this.buf's state under these names (defined below).
  declare base: number;
  declare vBase: number;
  declare frameIndex: number;
  declare vAll: VideoPacket[];
  declare vNext: number;
  declare aStore: StoredAudio[];
  declare aEnd: number;
  declare ogg: OggOpus | null;
  declare aRest: Buffer;
  declare aNext: number;
  declare pending: Buffer;
  declare seekT: number;
  declare fps: number;
  declare audioEncoder: string | null;

  constructor(o: EncodedStreamOptions) {
    const remote = o.remote === undefined ? true : o.remote;
    this.buf = new SeekHistoryBuffer({
      hasAudio: !!(o.probed && o.probed.audio),
      audioEncoder: o.audioEncoder ?? null,
      remote: !!remote,
    });
    this.processHost = o.processHost ?? nodeMediaProcessHost;
    this.hostClock = o.hostClock ?? systemClock;
    this.host = o.hostState ?? transcodeHostState;
    this.tools = o.tools;
    this.file = o.file;
    this.gpu = o.gpuSessions ?? hostGpuSessions;
    const warm = o.warm ?? true;
    this.clockTile = o.clock !== undefined ? !!o.clock : warm !== false;
    this.warmWanted = warm !== false || !!o.group;
    this.post = o.post;
    this.log = o.log;
    this.maxHeight = o.maxHeight || 1080;
    this.lockHeight = resolutionOf(o.resolution ?? 0);
    this.fitView = o.fitView === undefined ? true : o.fitView;
    this.audioEncoder = o.audioEncoder ?? null;
    this.pr = o.probed;
    this.onFail = o.onFail || (() => {});
    this.onEncoderFail = o.onEncoderFail || (() => {});
    this.stats = !!o.stats;
    const cpu = o.cpuEncoder;
    this.cpuEncoder = cpu && CPU_ENCODERS.includes(cpu) ? cpu : cpu === null ? null : 'libx264';
    // Never null in practice: a stream without a CPU encoder is always given its GPU one.
    this.encoder = (o.encoder || process.env.VPE_RS_ENCODER || this.cpuEncoder) as string;
    this.device = o.device;
    this.decodeMethod = o.decodeMethod || 'none';
    const maxKbps = Number(o.maxKbps ?? 0);
    const maxMbps = Number(o.maxBitrateMbps ?? 0);
    this.maxBitrateMbps = maxMbps > 0 ? maxMbps : maxKbps > 0 ? maxKbps / 1000 : 0;
    this.allowLinkAdapt = o.allowLinkAdapt !== false;
    this.remote = !!remote;
    this.allowSoftwareFallback = o.allowSoftwareFallback !== false;
    this.pipelineMode = CPU_ENCODERS.includes(this.encoder) ? 'cpu' : 'gpu-encode';
    this.hdr = isHdr(o.probed && o.probed.video);
    this.badTonemap = this.host.badTonemapFor(o.tools);
    this.rotation = Number(o.rotation) || 0;
    this.hidden = o.hidden ?? false;
    this.allowOverlap = o.allowOverlap === undefined ? true : o.allowOverlap;
    this.onLinkUpdate = this.remote && this.allowLinkAdapt ? o.onLinkUpdate : undefined;
    this.pipe = o.pipe ?? null;
    this.group = o.group ?? null;
    this.playhead = this.group?.playhead ?? new GroupPlayhead();
    this.linkHeight = o.linkHeight || Infinity;
    this.link = new LinkAdaptController(
      this.remote && this.allowLinkAdapt && !this.lockHeight && !o.group ? o.initialLink : undefined,
    );
    if (this.pr && this.pr.video) this.sizeVideo();
    this.pipelineMode = this.defaultPipelineMode();
    this.reset(0);
  }

  get audioOn(): boolean {
    return this.buf.hasAudio && this.wantsAudio;
  }
  get tier(): number {
    return this.link.tier;
  }
  set tier(v: number) {
    this.link.tier = v;
  }
  get settleAt(): number {
    return this.link.settleAt;
  }
  set settleAt(v: number) {
    this.link.settleAt = v;
  }
  get gpuPriority(): GpuPriority {
    return (this.priorityTile ?? this.clockTile) ? 'stream-priority' : 'stream';
  }
  // Keep a working hardware encoder across capped quality tiers (encoderArgs applies VBV maxrate/bufsize).
  get videoEncoder(): string {
    return this.pipelineMode === 'direct-stream' ? 'copy' : this.encoder;
  }

  useDirectStream(): boolean {
    if (this.directStreamFailed) return false;
    return canDirectStreamVideo(this.pr && this.pr.video, {
      tier: this.tier,
      w: this.w,
      h: this.h,
      maxKbps: this.activeCapKbps(),
      rotation: this.rotation,
    });
  }

  defaultPipelineMode(): string {
    return this.useDirectStream() ? 'direct-stream' : CPU_ENCODERS.includes(this.encoder) ? 'cpu' : 'gpu-encode';
  }

  lossy(): boolean {
    return this.pipelineMode !== 'direct-stream';
  }

  transcodeInfo(extra: { readonly adaptingDir?: string | null } | null = null): TranscodeInfo {
    const cap = this.activeCapKbps();
    const label = pipelineLabel({
      encoder: this.videoEncoder,
      mode: this.pipelineMode,
      remote: this.remote,
      w: this.w,
      h: this.h,
      fps: this.fps,
      maxKbps: cap,
      hdrTonemap: this.hdr,
    });
    // Every result goes to the page, so this is the size it knows.
    this.postedSize = `${this.w}x${this.h}`;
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
      label,
      audioMuted: this.linkSound.muted,
    };
  }

  async handle(m: StreamRequest): Promise<unknown> {
    if (this.disposed || this.failed) return undefined;
    switch (m.type) {
      case 'open':
        if (m.hidden) this.setHidden(true);
        if (m.wantsAudio === false) this.linkSound.setPageWants(false);
        this.setView(m.view);
        return this.open();
      case 'view':
        return this.setView(m, !!m.playing);
      case 'playback':
        this.playing = !!m.playing;
        if (this.playing) {
          this.stopFill();
          this.stopSharp();
          const held = !!this.quick;
          this.stopQuick();
          if (held) this.answer();
          size.applyCut(this);
        }
        return undefined;
      case 'wantsAudio':
        return this.linkSound.setPageWants(m.on !== false, Number(m.t));
      case 'remoteAudioFailed':
        if (!this.audioEncoder) return undefined;
        this.audioFallback(String(m.message));
        return this.post({ type: 'refresh' });
      case 'config':
        if (m.video !== 'webcodecs' && this.pr.video) {
          this.onFail('H.264 WebCodecs not available in this webview');
          return undefined;
        }
        return this.post({
          type: 'configured',
          video: this.pr.video ? m.video : 'none',
          audio: this.buf.hasAudio ? m.audio : 'none',
        });
      case 'more':
        return this.more(m);
      case 'seek':
        return this.seek(m);
      case 'remoteLink':
        return this.adapt(m);
      case 'hidden':
        return this.setHidden(!!m.on);
      case 'fill':
        return this.fill(m);
      case 'fillMore':
        return this.fillMore(m);
      case 'fillStop':
        return this.stopFill();
      case 'sharp':
        return this.sharp(m);
      case 'sharpMore':
        return this.sharpMore(m);
      case 'sharpStop':
        return this.stopSharp();
      default:
        return undefined;
    }
  }

  setHidden(on: boolean): void {
    const wasHidden = this.hidden;
    this.hidden = !!on;
    if (on) {
      this.stopFill();
      this.stopSharp();
      this.stopQuick();
    }
    if (!this.fps) return;
    if (!on) {
      this.hiddenRefresh = false;
      if (wasHidden && !this.spawns && !this.startTimer) this.spawnNow();
      return;
    }
    this.hiddenRefresh = !!this.growQueued;
    this.growQueued = false;
    const had = !!this.proc || !!this.audioProc || !!this.standby || !!this.startTimer || !!this.admission;
    this.stopStart();
    this.takeStandby(NaN);
    this.buf.invalidateRegions();
    this.reset(this.base);
    this.releaseGpu();
    this.disposeWarm('the tab is hidden');
    if (had) this.log('live transcode: tab hidden, ffmpeg stopped until it is shown');
  }

  /** Drops a deferred or admission-waiting start: its timer and its arbiter request end here. */
  private stopStart(): void {
    this.hostClock.clear(this.startTimer);
    this.startTimer = null;
    this.cancelAdmission();
    this.deferredSince = null;
  }

  open(): void {
    const v = size.videoOf(this);
    if (this.hdr && !toneMapSupport(this.tools && this.tools.gpuFilters, this.encoder).any) {
      this.fail('HDR needs ffmpeg with zscale and tonemap (or a GPU tone-mapper)');
      return;
    }
    this.sizeVideo();
    this.fps = fpsOr(v.fps);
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
          fps: this.fps,
          sourceCodec: v.codec,
          sourcePixFmt: v.pixFmt,
          sourceWidth: v.width,
          sourceHeight: v.height,
          linkAdaptive: this.remote && this.allowLinkAdapt,
        },
        transcode: this.transcodeInfo(),
        // H.264 High, Annex B (no description: SPS/PPS come in-band before every IDR), SDR BT.709.
        video: { codec: 'h264', width: this.w, height: this.h, profile: 100, level, colorSpace: 1, colorTrc: 0 },
        audio: this.buf.hasAudio
          ? { codec: this.audioEncoder ? 'opus' : 'pcm_s16le', sampleRate: AUDIO_RATE, channels: 2 }
          : null,
      },
    });
  }

  setFit(on: boolean): void {
    this.fitView = !!on;
    size.reSize(this);
  }

  debugState(): StreamDebugState {
    const pendingRestart = !!this.resizePending;
    const active: [number, number] = [this.w, this.h];
    return {
      size: active,
      pendingRestart,
      targetSize: pendingRestart ? (this.debugResizeTarget ?? null) : active,
      tier: this.tier,
      slowLink: !!this.debugSlowLink,
      tonemap: this.tonemapOk,
      ffmpegProcesses: [this.proc, this.audioProc, this.standby].filter((p) => p?.pid && stillRunning(p)).length,
    };
  }

  reset(t: number): void {
    this.kill();
    this.buf.reset(t);
    this.restored = false;
    this.mixedHistoryFrom = null;
    this.videoEnded = false;
    this.audioEnded = !this.audioOn;
    this.audioPaused = false;
    this.stopWaiting();
    this.videoFragment = null;
    this.gotOutput = false;
    this.link.waitForOutput();
  }

  startAt(t: number): void {
    if (this.disposed) return;
    this.failed = false;
    this.reset(t);
    this.seekStart = true;
    this.spawnNow();
  }

  spawnNow(): void {
    if (this.disposed || this.failed) return;
    this.hidden = false;
    this.hostClock.clear(this.startTimer);
    this.startTimer = null;
    this.deferredSince = null;
    if (this.resizePending) this.sizeVideo();
    if (!this.admitted && this.waitForGpu()) return;
    this.admitted = false;
    if (!this.spawnVideo()) return;
    this.buf.setConfiguration(this.cacheConfiguration());
    if (this.audioOn) this.spawnAudio(this.base);
  }

  fail(why: string): void {
    if (this.failed || this.disposed) return;
    this.failed = true;
    this.hostClock.clear(this.startTimer);
    this.startTimer = null;
    this.cancelAdmission();
    this.kill();
    this.takeStandby(NaN);
    this.waiting = null;
    this.releaseGpu();
    this.disposeWarm();
    this.onFail(why);
  }

  encoderFallback(why: string): void {
    const enc = this.encoder;
    this.log(`live transcode: ${enc} failed (${why}); retrying this stream with ${this.cpuEncoder}`);
    this.gpuFallback = null; // failed, not just busy: the CPU for good
    this.encoder = String(this.cpuEncoder);
    this.decodeMethod = 'none';
    this.device = undefined;
    this.releaseGpu();
    this.onEncoderFail(enc);
    this.restartVideo();
  }

  dispose(): void {
    if (this.disposed) return;
    this.stopFill();
    this.stopSharp();
    this.stopQuick();
    this.disposed = true;
    this.videoFragment = null;
    this.hostClock.clear(this.startTimer);
    this.startTimer = null;
    this.cancelAdmission();
    this.kill();
    this.takeStandby(NaN);
    this.releaseGpu();
    this.disposeWarm();
    this.buf.clear();
    this.stopWaiting();
  }

  private stopWaiting(): void {
    this.waiting = null;
    this.turnSince = null;
    this.pipe?.leave(this);
  }

  // Each step below is one named method: legacy tests replace them on the instance or the prototype.
  activeCapKbps(): number {
    return size.activeCapKbps(this);
  }
  setMaxBitrateMbps(mbps: unknown): void {
    size.setMaxBitrateMbps(this, mbps);
  }
  setMaxKbps(kbps: unknown): void {
    this.setMaxBitrateMbps(Number(kbps) > 0 ? Number(kbps) / 1000 : 0);
  }
  setResolution(height: unknown): void {
    size.setResolution(this, height);
  }
  setCompareOutput(height: number, kbps: unknown, opts: size.CompareOutputOptions = {}): boolean {
    return size.setCompareOutput(this, height, kbps, opts);
  }
  joinGroup(group: CompareGroup): void {
    size.joinGroup(this, group);
  }
  leaveGroup(own: size.OwnOutput): void {
    size.leaveGroup(this, own);
  }
  setView(view: { readonly w?: unknown; readonly h?: unknown } | null | undefined, playing = false): void {
    size.setView(this, view, playing);
  }
  reSize(playing = false): void {
    size.reSize(this, playing);
  }
  viewCap(): number {
    return size.viewCap(this);
  }
  fitSize(linkLimited: boolean): { w: number; h: number } {
    return size.fitSize(this, linkLimited);
  }
  /** A paused sharp frame's size: the tile's (view, zoom, source), never cut by the link tier of the playing size. */
  inspectSize(): { w: number; h: number } {
    return this.fitSize(false);
  }
  sizeVideo(): void {
    size.sizeVideo(this);
  }
  adapt(m: StreamLinkReport): void {
    size.adapt(this, m, this.onLinkUpdate);
  }
  slowLink(detail: string): void {
    size.slowLink(this, detail);
  }
  notice(kind: string, text: string): void {
    size.notice(this, kind, text);
  }
  args(t: number, isAudio: boolean, opts?: ArgsOptions): string[] {
    return args.encodeArgs(this, t, isAudio, opts);
  }
  cacheConfiguration(): string {
    return args.cacheConfiguration(this);
  }
  audioFallback(why: string): void {
    audio.audioFallback(this, why);
  }
  audioFailed(why: string): void {
    audio.audioFailed(this, why);
  }
  spawnAudio(t: number, exact = false): void {
    audio.spawnAudio(this, t, exact);
  }
  addAudio(d: Buffer): void {
    audio.addAudio(this, d);
  }
  spawnVideo(): boolean {
    return pump.spawnVideo(this);
  }
  fastFirstBits(): number {
    return pump.fastFirstBits(this);
  }
  fullKeyOnLink(): { key: number; ms: number } {
    return pump.fullKeyOnLink(this);
  }
  launch(t: number, isAudio = false, opts?: ArgsOptions): StreamProc {
    return pump.launch(this, t, isAudio, opts);
  }
  watchVideo(proc: StreamProc, overlap: Overlap | null = null): void {
    pump.watchVideo(this, proc, overlap);
  }
  onExit(proc: FfmpegProc, finish: (code: number | null, signal: string | null) => void): void {
    pump.onExit(proc, finish);
  }
  exitReason(proc: StreamProc, code: number | null, signal: string | null): string {
    return pump.exitReason(proc, code, signal);
  }
  spawnEncoder(argv: string[]): StreamProc {
    return pump.spawnEncoder(this.processHost, this.tools.ffmpeg, argv);
  }
  spawnJob(argv: string[]): FfmpegProc {
    return pump.spawnJob(this.processHost, this.tools.ffmpeg, argv);
  }
  spawnWarm(cmd: string, argv: string[]): WarmChild {
    return pump.spawnWarm(this.processHost, cmd, argv);
  }
  holdGpu(): void {
    gpu.holdGpu(this);
  }
  regainGpu(): void {
    gpu.regainGpu(this);
  }
  releaseGpu(): void {
    gpu.releaseGpu(this);
  }
  trackGpu(proc: StreamProc, token: GpuToken): void {
    gpu.trackGpu(this, proc, token);
  }
  waitForGpu(
    then: () => void = () => {
      this.admitted = true;
      this.spawnNow();
    },
  ): boolean {
    return gpu.waitForGpu(this, then);
  }
  admit(a: Admission): void {
    gpu.admit(this, a);
  }
  cancelAdmission(): void {
    gpu.cancelAdmission(this);
  }
  nextVideoTime(): number {
    return tr.nextVideoTime(this);
  }
  transitionVideo(playing: boolean): void {
    tr.transitionVideo(this, playing);
  }
  spliceVideo(): boolean {
    return tr.spliceVideo(this);
  }
  cancelOverlap(): void {
    tr.cancelOverlap(this);
  }
  overlapFallback(why: string): void {
    tr.overlapFallback(this, why);
  }
  restartVideo(next: number = this.nextVideoTime(), admit = false): void {
    tr.restartVideo(this, next, admit);
  }
  prepareLoop(): void {
    tr.prepareLoop(this);
  }
  takeStandby(t: number): StreamProc | null {
    return tr.takeStandby(this, t);
  }
  kill(): void {
    tr.kill(this);
  }
  stopProcess(proc: FfmpegProc | null | undefined): void {
    tr.stopProcess(proc);
  }
  more(m: MoreRequest): void {
    batch.more(this, m);
  }
  answer(): void {
    batch.answer(this);
  }
  busy(): boolean {
    return batch.busy(this);
  }
  account(n: number, bytes: number): void {
    batch.account(this, n, bytes);
  }
  seek(m: StreamSeek): void {
    history.seek(this, m);
  }
  skipHeld(have: unknown): boolean {
    return history.skipHeld(this, have);
  }
  reuseHistory(t: number): boolean {
    return history.reuseHistory(this, t);
  }
  continueRegion(): void {
    history.continueRegion(this);
  }
  fill(m: fill.FillRequest): void {
    fill.fill(this, m);
  }
  fillMore(m: { readonly id: unknown }): void {
    fill.fillMore(this, m);
  }
  stopFill(): void {
    fill.stopFill(this);
  }
  sharp(m: sharp.SharpRequest): void {
    sharp.sharp(this, m);
  }
  sharpMore(m: { readonly id: unknown }): void {
    sharp.sharpMore(this, m);
  }
  stopSharp(): void {
    sharp.stopSharp(this);
  }
  startQuick(t: number): void {
    quick.startQuick(this, t);
  }
  stopQuick(): void {
    quick.stopQuick(this);
  }
  warmRefusal(): string {
    return warmup.warmRefusal(this);
  }
  warmHasSession(): boolean {
    return warmup.warmHasSession(this);
  }
  warmSegment(t: number): StreamProc | null {
    return warmup.warmSegment(this, t);
  }
  startWarm(argv: string[], key: string, heir: GpuToken | null = null): boolean {
    return warmup.startWarm(this, argv, key, heir);
  }
  disposeWarm(why = 'stopped'): void {
    warmup.disposeWarm(this, why);
  }
  setWarmWanted(on: boolean): void {
    warmup.setWarmWanted(this, on);
  }
  warmFailed(why: string): void {
    warmup.warmFailed(this, why);
  }
  warmStalled(why: string): void {
    warmup.warmStalled(this, why);
  }
  tonemapUnproven(): boolean {
    return warmup.tonemapUnproven(this);
  }
}

for (const f of [
  'base',
  'vBase',
  'frameIndex',
  'vAll',
  'vNext',
  'aStore',
  'aEnd',
  'ogg',
  'aRest',
  'aNext',
  'pending',
  'seekT',
  'fps',
  'audioEncoder',
] as const) {
  Object.defineProperty(EncodedStream.prototype, f, {
    get(this: EncodedStream) {
      return this.buf[f];
    },
    set(this: EncodedStream, v: never) {
      this.buf[f] = v;
    },
  });
}
