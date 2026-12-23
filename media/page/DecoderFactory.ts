import type { AudioContextLike, AudioLease, SharedAudioContext, WorkletGlobals } from '../playback';
import type { VsCodeApi } from '../session/VsCodeWebviewPort';
import { isSequence } from './clipSpecs';
import type {
  ClipSpec,
  CreateEngine,
  CreatePlayer,
  EngineHostFactory,
  FramePlayerApi,
  PageConfig,
  PageDecoder,
  PlayerHooks,
  TileRenderers,
} from './types';
import type { WidgetLookup } from './WidgetLookup';
import { isRec } from '../wire/schema';

/** The production decoders: media/engine.js for a file or stream, the playback core's frame player for an image sequence. */
export class DecoderFactory {
  private readonly tiles: TileRenderers | null;
  /** One AudioContext for every tile of the page, made with the first sound (closing a tile never touches it). */
  private audio: SharedAudioContext | null = null;

  private constructor(
    private readonly doc: Document,
    private readonly vscode: VsCodeApi,
    private readonly cfg: PageConfig,
    private readonly createEngine: CreateEngine | null,
    private readonly frames: FramePlayerApi | null,
    private readonly engineHostOf: EngineHostFactory | null,
    private readonly widgets: WidgetLookup,
  ) {
    const C = widgets.global('VpeCompareCompositor');
    const Grid = widgets.global('CompareGrid');
    this.tiles = C && typeof C.createTileRenderers === 'function' && Grid ? C.createTileRenderers({ doc, Grid }) : null;
  }

  readonly createPlayer: CreatePlayer = (clip, _host, hooks) => this.make(clip, hooks);

  /** null without engine.js and the playback core (Node). */
  static create(
    widgets: WidgetLookup,
    doc: Document | null,
    vscode: VsCodeApi,
    cfg: PageConfig,
    engineHostOf?: EngineHostFactory,
  ): DecoderFactory | null {
    const createEngine = widgets.global('createEngine');
    const core = widgets.get('VpePlayback');
    // The page's loose decoder view: the frame player's own class type differs until the decoder contracts are unified.
    const frames = core && typeof core.createFramePlayer === 'function' ? (core as unknown as FramePlayerApi) : null;
    const d = doc || widgets.global('document');
    if ((typeof createEngine !== 'function' && !frames) || !d) return null;
    const P = widgets.global('VpePlatform');
    const hostOf =
      engineHostOf ?? (P ? (_clip: ClipSpec, o: Parameters<EngineHostFactory>[1]) => new P.VsCodeEngineHost(o) : null);
    return new DecoderFactory(
      d,
      vscode,
      cfg,
      typeof createEngine === 'function' ? createEngine : null,
      frames,
      hostOf,
      widgets,
    );
  }

  sharedContexts(): number {
    return this.tiles ? this.tiles.sharedContexts : 0;
  }

  dispose(): void {
    this.audio?.dispose();
    this.audio = null;
  }

  private audioLease(): AudioLease {
    if (!this.audio) {
      const g = (name: string): unknown => this.widgets.global(name);
      const P = this.widgets.require('VpePlayback');
      const AC = g('AudioContext') as (new (o: { latencyHint: string }) => AudioContextLike) | undefined;
      if (typeof AC !== 'function') throw new Error('AudioContext is not available');
      const Blob = g('Blob') as WorkletGlobals['Blob'] | undefined;
      const URL = g('URL') as WorkletGlobals['URL'] | undefined;
      const AudioWorkletNode = g('AudioWorkletNode') as WorkletGlobals['AudioWorkletNode'] | undefined;
      const worklet = Blob && URL && AudioWorkletNode ? { Blob, URL, AudioWorkletNode } : null;
      this.audio = new P.SharedAudioContext({ create: () => new AC({ latencyHint: 'playback' }), worklet });
    }
    return this.audio.lease();
  }

  private make(clip: ClipSpec, hooks: PlayerHooks): PageDecoder | null {
    const { cfg } = this;
    const cv = this.doc.createElement('canvas');
    const envTag = {
      ...(cfg.page !== undefined ? { page: cfg.page } : {}),
      ...(cfg.boot !== undefined ? { boot: cfg.boot } : {}),
      key: clip.id,
      clipId: clip.id,
    };
    // Decoder traffic bypasses the controller: straight to the host, tagged with the clip.
    const tagged: VsCodeApi = {
      postMessage: (m: unknown) => this.vscode.postMessage({ ...(isRec(m) ? m : {}), ...envTag }),
      getState: () => ({}),
      setState() {},
    };
    if (this.frames && isSequence(clip, cfg)) return this.framePlayer(clip, cv, tagged, hooks);
    if (!this.createEngine || !this.engineHostOf) return null;
    const engineHost = this.engineHostOf(clip, { channel: tagged, page: cfg.page, log: hooks.log });
    const tiles = this.tiles;
    const eng = this.createEngine({
      page: cfg.page,
      debug: !!cfg.debug,
      canvas: cv,
      clock: hooks.clock,
      host: engineHost,
      log: hooks.log,
      showMessage: (msg: unknown, hint: unknown) => {
        hooks.showMessage(msg, hint);
        // The web host keeps the previous file until this clip plays, and brings it back on this.
        if (msg) engineHost.report({ type: 'cannotPlay', message: String(msg) });
      },
      toast: (text: unknown, ms: unknown) => hooks.toast(text, ms),
      getState: () => ({}),
      setMuteUi: (blocked: boolean) => hooks.onAudioBlocked(blocked),
      onReady: () => hooks.onReady(),
      onMeta: () => hooks.onMeta(),
      wake: () => hooks.wake(),
      onEnded: (_p: unknown, info: Parameters<PlayerHooks['onEnded']>[0]) => hooks.onEnded(info),
      onTracks: (pl: PageDecoder) => {
        if (typeof hooks.onTracks === 'function') hooks.onTracks(pl);
      },
      isClock: () => (typeof hooks.isClock === 'function' ? hooks.isClock() : true),
      isPriority: () => (typeof hooks.isPriority === 'function' ? hooks.isPriority() : true),
      tileCount: () => (typeof hooks.tileCount === 'function' ? hooks.tileCount() : 1),
      audio: () => this.audioLease(),
      ...(tiles ? { createRenderer: (R: unknown) => tiles.create(R, cv) } : {}),
    });
    const meta = isRec(clip['meta'])
      ? clip['meta']
      : { size: clip.size || 0, duration: clip.duration || 0, label: clip.name || '', native: !!clip['native'] };
    const p = new eng.LibavPlayer(meta, {
      ...(cfg.engine || {}),
      rotation: Number(clip['rotation']) || 0,
      hostPreviews: clip['hostPreviews'] === true,
    });
    p.engineHost = engineHost;
    p.cv = cv;
    p.key = clip.id;
    return p;
  }

  private framePlayer(
    clip: ClipSpec,
    cv: HTMLCanvasElement,
    tagged: VsCodeApi,
    hooks: PlayerHooks,
  ): PageDecoder | null {
    const fps = Number(clip.fps) || 0;
    const frames = Number(clip.frames) || 0;
    const meta =
      clip['frameMeta'] ||
      (fps > 0 && frames > 0
        ? { frames, fps, ...(clip.width ? { width: clip.width, height: clip.height } : {}) }
        : null);
    if (!meta || !this.frames) return null;
    const FramePlayer = this.frames.createFramePlayer({
      canvas: cv,
      vscode: tagged,
      log: hooks.log,
      clock: hooks.clock,
      showMessage: (text: unknown) => hooks.showMessage(text),
      onAudioBlocked: hooks.onAudioBlocked,
      getRate: () => hooks.getRate(),
      getLoop: () => hooks.getLoop(),
      getMuted: () => hooks.getMuted(),
      getVolume: () => hooks.getVolume(),
      onEnded: (_p: unknown, info: Parameters<PlayerHooks['onEnded']>[0]) => hooks.onEnded(info),
    });
    const fp = new FramePlayer(meta, clip['wav']);
    fp.cv = cv;
    fp.key = clip.id;
    fp.cfg = { native: false };
    return fp;
  }
}
