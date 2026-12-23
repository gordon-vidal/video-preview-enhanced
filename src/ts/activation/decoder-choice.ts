import * as fs from 'node:fs';
import * as path from 'node:path';
import * as decide from '../decide';
import { decodableProbe } from '../decode/native/native-size';
import type { DecoderTools, ProbeResult } from '../decode/contracts';
import * as ff from '../ffmpeg';
import { hlsPlanText } from '../framelink';
import type { HostToPage } from '../host-wire';
import { NativeDecoder } from '../native';
import type { SettingsConfig } from '../settings';
import type { RemotePipe } from '../remote-pipe/remote-pipe';
import { systemClock } from '../platform/clock';
import { OPUS_KBPS, PCM_KBPS } from '../decode/stream/audio-track';
import { type LinkSnapshot, LinkSessionMemory, snapshotFor } from '../stream-adapt';
import type { EncodedStreamOptions } from '../decode/stream/stream-view';
import type { UrlInput } from '../ffmpeg';
import type { TranscodeVideo } from '../transcode_policy';
import type { EncoderChoice } from '../transcode_probe';
import type { HlsPlan, SourceIo, UrlDeps, UrlSource } from '../unified-sources';
import type { ClipDecision, ViewerClip, ViewerDecoderOf, StreamStartOptions } from '../viewer/ports';
import type { DecoderRequest, StreamRequest } from '../decode/contracts';
import type { Core } from './core';
import type { MachineState } from './machine';
import type { Notices } from './notices';
import { TOOLS_KEY, type Tools, type ToolsLookup } from './tools';
import { messageOf } from './errors';

type Probed = Awaited<ReturnType<typeof ff.probe>>;

/** How a Live transcode encodes: from the encoder probe, plus how the source is decoded. */
export interface TranscodeOptions {
  readonly encoder: string;
  readonly device?: string | undefined;
  readonly cpuEncoder: string | null;
  readonly audioEncoder: string | null;
  readonly decodeMethod: string;
  readonly remote: boolean;
  readonly onEncoderFail?: (() => void) | undefined;
}

export interface StreamDecision extends ClipDecision {
  readonly tools: Tools;
  readonly stream: TranscodeOptions;
}

export interface DecoderChoiceDeps {
  readonly tools: ToolsLookup;
  readonly machine: MachineState;
  readonly notices: () => Notices;
  readonly nativeQueue: () => number;
  readonly firstBytes: (plan: HlsPlan, opts: Readonly<Record<string, unknown>>) => Promise<Uint8Array | null>;
  readonly netOpts: () => Readonly<Record<string, unknown>>;
  readonly pipe: RemotePipe;
}

/** Which decoder plays a file: native ffmpeg frames, a Live transcode, or the built-in one (null). */
export class DecoderChoice {
  private readonly sessionLink = new LinkSessionMemory();

  constructor(
    private readonly core: Core,
    private readonly deps: DecoderChoiceDeps,
  ) {}

  /** Raw native frames are fine locally and in WSL, too much for SSH and containers. */
  nativeAllowedHere(): boolean {
    const remote = this.core.remoteName();
    return !remote || remote === 'wsl';
  }

  /** postMessage in remote windows: in WSL, 127.0.0.1 is the remote side. */
  nativeTransport(): string {
    if (this.core.remoteName()) return 'message';
    return this.core.switches.nativeTransport() ?? 'http';
  }

  private maybeShowDriverNotice(t: Tools, enc: EncoderChoice, nvidiaDriver: string | null | undefined): void {
    if (!enc.driverNotice) return;
    const { center, driverNotice } = this.deps.notices();
    center
      .request(driverNotice.request(t, enc.driverNotice, nvidiaDriver, !!enc.hw))
      .catch((e: unknown) => this.core.log(`driver notice: ${e instanceof Error && e.stack ? e.stack : String(e)}`));
  }

  async transcodeOptions(
    t: Tools,
    pr: Probed,
    c: SettingsConfig,
    remote: boolean,
    reprobe = true,
  ): Promise<TranscodeOptions | null> {
    const {
      modules: { transcodeProbe, remotestream },
      state,
      log,
    } = this.core;
    const hw = await this.deps.machine.machine().catch(() => null);
    const nvidiaDriver = hw && hw.nvidiaDriver;
    const machineTag = this.core.host().machineTag;
    const [enc, audioEncoder] = await Promise.all([
      transcodeProbe.encoderFor(t, ff.run, state, log, { nvidiaDriver, machine: machineTag }),
      remote && pr.audio ? remotestream.audioEncoderFor(t) : null,
    ]);
    if (enc.driverNotice) this.maybeShowDriverNotice(t, enc, nvidiaDriver);
    if (!enc.encoder) return null;
    const decodeMethod =
      c.gpuDecoding === false
        ? 'none'
        : decide.nativeMethod(
            remote ? null : this.deps.machine.probeRecordFor(t),
            pr.video as decide.VideoInfo | null,
            true,
            hw,
          ).method;
    return {
      encoder: enc.encoder,
      device: enc.device,
      cpuEncoder: enc.cpu,
      audioEncoder,
      decodeMethod,
      remote,
      // Compare can exhaust simultaneous GPU sessions even when the cached open probe is valid.
      onEncoderFail: reprobe
        ? () => transcodeProbe.encoderFailed(t, enc, nvidiaDriver, this.core.host().machineTag)
        : undefined,
    };
  }

  async nativeFor(
    file: string,
    transport: string,
    tile: unknown,
    o: { readonly compare?: boolean; readonly linkKbps?: number | undefined } = {},
  ): Promise<ClipDecision | null> {
    const {
      vscode,
      state,
      log,
      links,
      switches,
      modules: { transcodePolicy, transcodeArgs },
    } = this.core;
    const c = this.core.config();
    const remote = this.core.remoteName();
    const rawAllowed = this.nativeAllowedHere();
    if (c.decoder === 'builtin' || !vscode.workspace.isTrusted) return null;
    const t = await this.deps.tools.tools();
    if (!t) return null;
    const [pr] = await Promise.all([ff.probe(t, file), rawAllowed ? this.deps.machine.gpusForMethod(t, c) : null]);
    const stat = await fs.promises.stat(file);
    const failed = decide.failedBefore(state.get<decide.FailedList>(decide.FAILED_KEY), file, stat, this.build());
    const name = path.basename(file);
    // Over a link one keyframe is 50 to 200 KB and a preview made here is under 10 KB.
    const previews = !rawAllowed && !failed && pr.video ? { tools: t, probed: decodableProbe(pr) } : undefined;
    if (!failed && c.transcode !== 'off' && pr.video) {
      const remoteLink = (!!remote && remote !== 'wsl') || c.remoteStream === 'on';
      const maxStreamHeight = c.nativeMaxAuto ? (remoteLink ? 1080 : decide.FRAME_SERVER_HEIGHT) : c.nativeMaxHeight;
      const viewHeight = (tile as { readonly h?: number } | null | undefined)?.h;
      const decision = transcodePolicy.shouldTranscodeOnOpen({
        mode: c.transcode,
        remote,
        video: pr.video as TranscodeVideo,
        compare: !!o.compare,
        linkKbps: o.linkKbps ?? 0,
        maxBitrateMbps: c.transcodeMaxBitrate,
        viewHeight,
        sourceKbps: transcodePolicy.fileKbpsOf(pr, stat.size),
        toneMap: transcodeArgs.toneMapSupport(t.gpuFilters),
      });
      if (decision.action !== 'stream') log(`${name}: live transcode skipped: ${decision.reason}`);
      else {
        const stream = await this.transcodeOptions(t, pr, c, remoteLink, false);
        log(
          stream
            ? `[${name}] decoder: remote stream (${stream.encoder}): ${decision.reason}`
            : `[${name}] live transcode chosen (${decision.reason}) but no encoder is available: falling back`,
        );
        if (stream)
          return {
            tools: t,
            probed: decodableProbe(pr),
            maxHeight: maxStreamHeight,
            stream,
            previews,
          } satisfies StreamDecision;
      }
    }
    if (!rawAllowed) return previews ? { tools: null, probed: previews.probed, maxHeight: 0, previews } : null;
    const messageMaxHeight = links.nativeHeights(c).message;
    const maxHeight =
      transport === 'message' ? messageMaxHeight : c.nativeMaxAuto ? decide.FRAME_SERVER_HEIGHT : c.nativeMaxHeight;
    const d = decide.decide({
      setting: c.decoder,
      remote,
      trusted: true,
      tools: t,
      video: pr.video as decide.VideoInfo | null,
      probe: this.deps.machine.probeRecordFor(t),
      hw: this.deps.machine.hw,
      failed,
      gpu: c.gpuDecoding,
      maxHeight,
      transport: transport === 'message' ? 'message' : 'stream',
    });
    const forced = switches.forcedNativeMethod();
    const method = forced && d.use === 'native' ? forced : d.method;
    log(`[${name}] decoder: ${d.use === 'native' ? `native ffmpeg (${method})` : 'built-in'}: ${d.reason}`);
    return {
      tools: d.use === 'native' ? t : null,
      probed: decodableProbe(pr),
      method,
      methodGuessed: !!d.guessed,
      maxHeight,
      messageMaxHeight,
      reason: d.reason,
    };
  }

  private build(): string {
    const json = this.core.context.extension?.packageJSON as { readonly version?: unknown } | undefined;
    return String(json?.version ?? '');
  }

  async nativeFailed(c: ViewerClip, error: unknown, rejectedMedia: boolean): Promise<void> {
    const { state, log } = this.core;
    log(`[${c.label}] native ffmpeg can't play this file (${messageOf(error)}); using the built-in decoder`);
    state.update(TOOLS_KEY, undefined).then(undefined, () => {});
    if (rejectedMedia && c.fsPath) {
      try {
        const st = await fs.promises.stat(c.fsPath);
        await state.update(
          decide.FAILED_KEY,
          decide.addFailed(
            state.get<decide.FailedList>(decide.FAILED_KEY),
            c.fsPath,
            st,
            String(error || ''),
            Date.now(),
            this.build(),
          ),
        );
        return;
      } catch (e) {
        log(`[${c.label}] could not remember the failed file: ${messageOf(e)}`);
      }
    }
    this.deps.tools.refresh();
  }

  private measuredLink(d: StreamDecision): LinkSnapshot | undefined {
    const sound = d.probed?.audio ? (d.stream.audioEncoder ? OPUS_KBPS : PCM_KBPS) : 0;
    return snapshotFor(this.deps.pipe.kbps(), sound, systemClock.now());
  }

  createStream(c: ViewerClip, o: StreamStartOptions): ViewerDecoderOf<StreamRequest> {
    const {
      modules: { remotestream, gpuSessions },
      switches,
    } = this.core;
    const d = o.decision as StreamDecision;
    const config = this.core.config();
    // The GPU encoder session budget is host-wide: the setting applies to streams started from now on.
    gpuSessions.sessions.setLimit(config.gpuEncoderSessions);
    return new remotestream.EncodedStream({
      ...d.stream,
      tools: d.tools,
      file: c.fsPath,
      probed: d.probed as EncodedStreamOptions['probed'],
      hidden: o.hidden,
      rotation: o.rotation || 0,
      allowOverlap: false,
      maxHeight: o.maxHeight,
      maxKbps: o.maxKbps,
      fitView: !!o.fitView,
      allowLinkAdapt: !!d.stream.remote,
      warm: o.warm !== false,
      resolution: o.resolution !== undefined ? o.resolution : config.transcodeResolution,
      stats: switches.debug,
      initialLink: d.stream.remote ? (this.sessionLink.read() ?? this.measuredLink(d)) : undefined,
      pipe: d.stream.remote ? o.pipe : null,
      linkHeight: o.linkHeight,
      group: d.stream.remote ? o.group : null,
      onLinkUpdate: (snapshot) => this.sessionLink.update(snapshot),
      post: o.post,
      log: o.log,
      onFail: o.onFail,
    });
  }

  /** What a URL source asks of the host: tools, ffprobe, the decoder choice and a native decoder. */
  urlDeps(c: ViewerClip, io: SourceIo): UrlDeps<Tools, UrlInput> {
    const {
      vscode,
      modules: { urlsource, proxy },
      links,
      switches,
    } = this.core;
    const source = c.source as { readonly url?: string } | null | undefined;
    const url = source && source.url;
    const config = (): SettingsConfig => this.core.config();
    const machine = this.deps.machine;
    return {
      urlsource: urlsource as unknown as UrlSource,
      netOpts: this.deps.netOpts,
      tools: async () => {
        const cfg = config();
        return cfg.decoder !== 'builtin' && vscode.workspace.isTrusted && this.nativeAllowedHere()
          ? this.deps.tools.tools()
          : null;
      },
      probe: async (t, input, signal) =>
        (await Promise.all([ff.probe(t, input, signal), machine.gpusForMethod(t, config())]))[0],
      ffInput: (info, plan) => {
        const target = info && info.url ? info.url : url || '';
        const h = vscode.workspace.getConfiguration('http');
        const p = proxy.proxyFor(target, { proxy: h.get<string>('proxy') || '', env: process.env });
        const hls = plan as { readonly master?: unknown; readonly variant?: { readonly bandwidth?: number } } | null;
        const variant = hls && hls.master && hls.variant ? { bandwidth: hls.variant.bandwidth } : undefined;
        return {
          url: target,
          proxy: p || undefined,
          strictSSL: h.get<boolean>('proxyStrictSSL', true) !== false,
          variant,
        };
      },
      decide: ({ t, pr, stream, forced }) => {
        const cfg = config();
        const video = pr.video as decide.VideoInfo | null | undefined;
        if (forced)
          return decide.decide({
            setting: 'ffmpeg',
            trusted: true,
            tools: t,
            video,
            probe: machine.probeRecordFor(t),
            hw: machine.hw,
            gpu: cfg.gpuDecoding,
          });
        return decide.decide({
          setting: stream && cfg.decoder === 'auto' ? 'ffmpeg' : cfg.decoder,
          remote: this.core.remoteName(),
          trusted: true,
          tools: t,
          video,
          probe: machine.probeRecordFor(t),
          hw: machine.hw,
          failed: false,
          gpu: cfg.gpuDecoding,
          maxHeight: links.nativeHeight(cfg, pr.video as never),
          transport: io.transport && io.transport !== 'message' ? 'stream' : 'message',
        });
      },
      openNative: ({ t, pr, d, input, io: sink, onFail }) => {
        const h = links.nativeHeights(config(), pr.video as never);
        const decision = d as decide.Decision;
        return new NativeDecoder({
          tools: t as DecoderTools,
          file: null,
          input,
          maxHeight: h.stream,
          messageMaxHeight: h.message,
          method: decision.method ?? undefined,
          methodGuessed: !!decision.guessed,
          probed: pr as ProbeResult,
          stats: switches.debug,
          maxQueued: this.deps.nativeQueue(),
          transport: sink.transport || 'message',
          origin: sink.origin || null,
          post: sink.post,
          postRaw: (m) => sink.postRaw(m as HostToPage),
          log: sink.log,
          onFail,
        }) as ViewerDecoderOf<DecoderRequest>;
      },
      firstBytes: this.deps.firstBytes,
      planText: (plan) => hlsPlanText(plan as never),
      libavVariant: 'vpe',
      builtinOnly: () => config().decoder === 'builtin',
      why: () => {
        const remote = this.core.remoteName();
        if (!vscode.workspace.isTrusted) return 'Native ffmpeg does not run in Restricted Mode (untrusted workspaces).';
        if (remote && remote !== 'wsl')
          return `Native ffmpeg is not used in ${remote} windows (frames would cross the connection). Open the URL in a local window.`;
        if (config().decoder === 'builtin')
          return 'The decoder setting is "builtin": set videoPreviewEnhanced.decoder to "auto" to use ffmpeg.';
        return '';
      },
    };
  }
}
