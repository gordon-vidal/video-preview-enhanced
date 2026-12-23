import type { ReadonlySignal } from '@preact/signals-core';
import type { PageToHost } from '../wire/pageToHost';
import { fireAndLog } from './release';
import {
  InspectionStatePort,
  MediaInfoPort,
  QualityPort,
  QuickActionListPort,
  SourcePort,
  ToolListPort,
  TrackPort,
  TranscodePort,
  type AudioTrackSource,
  type HostActions,
  type HostQuickAction,
  type HostToolAction,
  type InspectionView,
  type InspectorMode,
  type MediaFacts,
  type ScopeMode,
  type StreamQualityView,
  type SubtitleTrackSource,
  type TranscodeStatus,
} from './HostPorts';

/** The page view's Live transcode prefs; the bridge writes them as the user picks. */
export interface LiveTranscodePrefs {
  transcodeMode: string;
  transcodeMaxBitrate: number;
  transcodeRes: number;
}

/** media/engine.js transcodeInfo(): a tile's Live transcode stream. */
export interface LiveTranscodeInfo {
  readonly clipId?: string;
  readonly transcode?: {
    readonly mode?: unknown;
    readonly locked?: unknown;
    readonly h?: unknown;
    readonly label?: unknown;
  } | null;
  readonly stream?: { readonly sourceHeight?: unknown } | null;
}

/** The ⚙ panel's Live transcode rows (the Svelte player's ⚙ panel). */
export interface LiveTranscodeView {
  readonly mode: string;
  readonly maxBitrateMbps: number;
  readonly active: boolean;
  readonly resolution: number;
  readonly defaultResolution: number;
  readonly sourceHeight: number;
}

export interface LiveTranscodeDeps {
  readonly prefs: LiveTranscodePrefs;
  tiles(): readonly string[];
  clockId(): string | null;
  /** media/engine.js transcodeInfo(): the tile's stream, or any tile's without an id; null where the engine has none. */
  transcodeInfo(clipId?: string): LiveTranscodeInfo | null;
  clipHeight(id: string): number;
  post(message: PageToHost): void;
  /** Redraws whatever shows the rows. */
  changed(): void;
  toast(text: string): void;
}

/** The page view's Live transcode rows and host messages, as the Svelte player's ⚙ panel drives them. */
export class LiveTranscode {
  /** The height picked under "This video"; kept apart from `prefs.transcodeRes`, the saved global default. */
  private picked = { key: '', height: 0 };

  constructor(private readonly d: LiveTranscodeDeps) {}

  /** The clock tile's Live transcode, else any Compare tile's (the clock tile may play the original). */
  live(): LiveTranscodeInfo | null {
    const tiles = this.d.tiles();
    return this.d.transcodeInfo(this.d.clockId() || tiles[0]) || (tiles.length > 1 ? this.d.transcodeInfo() : null);
  }

  view(): LiveTranscodeView {
    const { prefs } = this.d;
    const tc = this.live();
    const first = this.d.tiles()[0];
    return {
      mode: prefs.transcodeMode,
      maxBitrateMbps: prefs.transcodeMaxBitrate,
      active: !!tc,
      resolution:
        Number(tc?.transcode?.locked) ||
        (this.picked.key === this.key() ? this.picked.height : 0) ||
        prefs.transcodeRes ||
        0,
      defaultResolution: prefs.transcodeRes || 0,
      sourceHeight: Number(tc?.stream?.sourceHeight) || (first ? this.d.clipHeight(first) : 0) || 2160,
    };
  }

  /** Direct stream sends the file's own pictures, so it names no height. */
  tileHeights(): ReadonlyMap<string, number> {
    const heights = new Map<string, number>();
    for (const id of this.d.tiles()) {
      const info = this.d.transcodeInfo(id);
      // The engine answers an id it has not opened yet with another clip's stream.
      if (!info || (info.clipId ?? id) !== id || info.transcode?.mode === 'direct-stream') continue;
      const height = Number(info.transcode?.h) || 0;
      if (height > 0) heights.set(id, height);
    }
    return heights;
  }

  status(): TranscodeStatus {
    const v = this.view();
    const enc = this.live()?.transcode;
    return {
      active: v.active,
      height: Number(enc?.h) || 0,
      resolution: v.resolution,
      defaultResolution: v.defaultResolution,
      sourceHeight: v.sourceHeight,
      maxBitrateMbps: Number(v.maxBitrateMbps) || 0,
      ...(typeof enc?.label === 'string' && enc.label ? { pipeline: enc.label } : {}),
    };
  }

  setMaxBitrate(mbps: number): void {
    this.d.prefs.transcodeMaxBitrate = mbps;
    this.d.post({ type: 'transcodePref', maxBitrateMbps: mbps });
    this.d.changed();
  }

  /** A Compare pick applies to every transcoded tile, so it carries no clip id. */
  setResolution(height: number): void {
    this.picked = { key: this.key(), height };
    const tiles = this.d.tiles();
    const clipId = tiles.length === 1 ? tiles[0] : undefined;
    this.d.post({ type: 'transcodeResolution', ...(clipId ? { clipId } : {}), height });
    this.d.changed();
  }

  saveResolution(height: number): void {
    this.d.prefs.transcodeRes = height;
    this.d.post({ type: 'transcodePref', resolution: height });
    this.d.changed();
    this.d.toast('Saved default resolution');
  }

  /** The tile whose Live transcode stream the rows show, if the engine names it. */
  liveClipId(): string | undefined {
    return this.live()?.clipId || undefined;
  }

  useOriginal(clipId: string | null | undefined): void {
    if (clipId) this.d.post({ type: 'originalTile', clipId });
  }

  private key(): string {
    return this.d.tiles().join('|');
  }
}

/** A row of the ⚙ panel's and the sidebar's Inspect section. */
export interface InspectToolRow {
  readonly id: string;
  readonly label: string;
  readonly title: string;
  readonly key: string;
  readonly group: 'inspect';
  readonly on: boolean;
  run(): void;
}

/** media/ui/InspectionTools.ts, as the Inspect rows and the Svelte player drive it. */
export interface InspectionToolsApi {
  cycleScopes(): void;
  cycleInspector(): void;
  getState(): {
    readonly scopes: unknown;
    readonly inspector: unknown;
    readonly stats: boolean;
    readonly xray: boolean;
  };
  available(): { readonly xray: boolean };
  setScopes(mode: ScopeMode | null): void;
  setInspectorMode(mode: InspectorMode | null): void;
  toggleStats(): void;
  toggleXray(): unknown;
  stepKey(dir: 1 | -1): unknown;
  pickAt(x: number, y: number): boolean;
}

/** The Inspect rows over the inspection tools; Compare has no pixel inspector. */
export function inspectToolRows(insp: InspectionToolsApi, multi: boolean): InspectToolRow[] {
  const st = insp.getState();
  const tool = (
    id: string,
    label: string,
    title: string,
    key: string,
    on: boolean,
    run: () => void,
  ): InspectToolRow => ({ id, label, title, key, group: 'inspect', on, run });
  return [
    tool('scopes', 'Scopes', 'Scopes', 'W', !!st.scopes, () => insp.cycleScopes()),
    ...(multi
      ? []
      : [tool('pixel-inspector', 'Inspector', 'Pixel inspector', 'X', !!st.inspector, () => insp.cycleInspector())]),
    tool('stats', 'Stats', 'Stats', 'Shift+I', st.stats, () => insp.toggleStats()),
    tool('xray', 'Codec X-ray', 'Codec X-ray', 'Shift+X', st.xray, () => {
      void insp.toggleXray();
    }),
  ];
}

/** media/ui/FrameCapture.ts, as the Quick Actions and tile menu use it. */
export interface FrameExportApi {
  exportAb(kind: 'exportRange' | 'clipRange' | 'ffmpegRange'): unknown;
  copyFrame(clipId: string): Promise<unknown>;
}

export interface PlayerViewAccess {
  readonly transcode: LiveTranscode;
  readonly hostCommands: boolean;
  readonly tileKeys: readonly string[];
  tiles(): readonly string[];
  clockId(): string | null;
  soundId(): string | null;
  /** The tile the Media Info card shows (Compare tab index). */
  infoIndex(): number;
  selectInfo(index: number): void;
  clipKind(id: string): { readonly sourceKind?: string; readonly kind?: string };
  transcoded(id: string): boolean;
  quality(id: string): StreamQualityView | null;
  facts(id: string): MediaFacts;
  copyInfoText(facts: MediaFacts): string;
  post(message: PageToHost): void;
  toast(text: string): void;
  subtitles(): SubtitleTrackSource | null;
  inspection(): InspectionToolsApi | null;
  /** The page copies the tile's PNG itself, the host having no image clipboard; without it, the host saves it. */
  frameExport(): FrameExportApi | null;
  saveShownFrame(clipId: string): void;
  readonly act: {
    copyFrame(): void;
    saveFrame(): void;
    copyTime(): void;
    copyLink(): void;
    copyTileTime(clipId: string): void;
  };
}

/** What media/page/SvelteShell.ts SvelteSources takes from the page view's ports. */
export interface PlayerPortSources {
  readonly tracks: TrackPort;
  readonly transcode: TranscodePort;
  readonly extraTools: ReadonlySignal<readonly HostToolAction[]>;
  readonly extraQuickActions: ReadonlySignal<readonly HostQuickAction[]>;
  readonly inspection: InspectionStatePort;
  readonly mediaInfo: MediaInfoPort;
  readonly quality: QualityPort;
  readonly sourceActions: SourcePort | null;
  readonly actions: HostActions;
}

/** The Svelte player's controls over the page view's own: built once, on the first ask, and refreshed with the bar. */
export class PlayerViewPorts {
  readonly transcode: TranscodePort;
  readonly tracks: TrackPort;
  readonly tools: ToolListPort;
  readonly quick: QuickActionListPort;
  readonly inspection: InspectionStatePort;
  readonly mediaInfo: MediaInfoPort;
  readonly quality: QualityPort;
  readonly source: SourcePort;
  readonly actions: HostActions;
  private disposed = false;

  constructor(
    private readonly v: PlayerViewAccess,
    audio: AudioTrackSource | null,
  ) {
    const tc = v.transcode;
    this.transcode = new TranscodePort({
      status: () => tc.status(),
      tileHeights: () => tc.tileHeights(),
      setResolution: (h) => tc.setResolution(h),
      saveDefaultResolution: (h) => tc.saveResolution(h),
      setMaxBitrate: (r) => tc.setMaxBitrate(r),
      useOriginal: () => tc.useOriginal(tc.liveClipId() || v.clockId() || v.soundId() || v.tiles()[0]),
    });
    this.tracks = new TrackPort({
      audio,
      subtitles: () => v.subtitles(),
      loadSubtitleFile: () => {
        const tiles = v.tiles();
        if (tiles.length === 1) v.post({ type: 'loadSubs', clipId: tiles[0] });
      },
    });
    this.tools = new ToolListPort(() =>
      this.inspectRows().map((x) => ({
        id: x.id,
        label: x.title,
        shortcut: x.key,
        active: !!x.on,
        run: () => x.run(),
      })),
    );
    this.quick = new QuickActionListPort(() => this.quickActions());
    this.actions = {
      copyFrame: () => v.act.copyFrame(),
      saveFrame: () => v.act.saveFrame(),
      copyTimestamp: () => v.act.copyTime(),
      copyTileFrame: (id) => {
        const fx = v.frameExport();
        if (fx) fireAndLog(fx.copyFrame(id), 'copy tile frame', (line) => v.post({ type: 'log', msg: line }));
        else v.saveShownFrame(id);
      },
      copyTileTime: (id) => v.act.copyTileTime(id),
      ...(v.hostCommands ? { openExtensionSettings: () => v.post({ type: 'openSettings' }) } : {}),
    };
    this.inspection = new InspectionStatePort(() => this.inspectionSource());
    this.mediaInfo = new MediaInfoPort({
      read: () => {
        const tiles = v.tiles();
        const sel = Math.min(v.infoIndex(), tiles.length - 1);
        const id = tiles[sel] ?? '';
        return {
          facts: v.facts(id),
          tabs: tiles.length >= 2 ? tiles.map((_id, i) => v.tileKeys[i] ?? '') : null,
          sel,
          transcoded: v.transcoded(id),
        };
      },
      select: (i) => v.selectInfo(i),
      copy: (facts) => {
        v.post({ type: 'copyText', text: v.copyInfoText(facts) });
        v.toast('Details copied');
      },
      useOriginal: () => tc.useOriginal(this.infoTile()),
    });
    this.quality = new QualityPort({
      read: () => {
        const tiles = v.tiles();
        return tiles.length === 1 && tiles[0] ? v.quality(tiles[0]) : null;
      },
      pick: (pick) => v.post({ type: 'quality', clipId: v.tiles()[0], pick }),
    });
    this.source = new SourcePort({
      canExternal: () => {
        const tiles = v.tiles();
        const c0 = tiles[0] ? v.clipKind(tiles[0]) : {};
        return tiles.length === 1 && c0.sourceKind !== 'url' && (!c0.kind || c0.kind === 'file');
      },
      openUrl: () => v.post({ type: 'openUrl' }),
      openExternal: () => v.post({ type: 'external' }),
    });
  }

  /** Re-reads every polled port; cheap when nothing changed, so the view calls it with each redraw. */
  refresh(): void {
    if (this.disposed) return;
    for (const port of [
      this.transcode,
      this.tracks,
      this.tools,
      this.quick,
      this.inspection,
      this.mediaInfo,
      this.quality,
      this.source,
    ]) {
      port.refresh();
    }
  }

  sources(): PlayerPortSources {
    return {
      tracks: this.tracks,
      transcode: this.transcode,
      extraTools: this.tools.state,
      extraQuickActions: this.quick.state,
      inspection: this.inspection,
      mediaInfo: this.mediaInfo,
      quality: this.quality,
      sourceActions: this.v.hostCommands ? this.source : null,
      actions: this.actions,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.tracks.dispose();
  }

  private inspectRows(): InspectToolRow[] {
    const insp = this.v.inspection();
    return insp ? inspectToolRows(insp, this.v.tiles().length >= 2) : [];
  }

  private infoTile(): string | undefined {
    const tiles = this.v.tiles();
    return tiles[Math.min(this.v.infoIndex(), tiles.length - 1)];
  }

  private quickActions(): readonly HostQuickAction[] {
    const v = this.v;
    const tiles = v.tiles();
    const c0 = tiles[0] ? v.clipKind(tiles[0]) : {};
    const isUrl = tiles.length < 2 && (c0.sourceKind === 'url' || c0.kind === 'url');
    const fx = v.frameExport();
    const ab = (id: string, label: string, kind: 'exportRange' | 'clipRange' | 'ffmpegRange'): HostQuickAction => ({
      id,
      group: 'A–B range',
      label,
      run: () => {
        void v.frameExport()?.exportAb(kind);
      },
    });
    return [
      { id: 'copy-frame', group: 'Frame', label: 'Copy frame', run: () => v.act.copyFrame() },
      { id: 'save-frame', group: 'Frame', label: 'Save frame as PNG…', shortcut: 'S', run: () => v.act.saveFrame() },
      { id: 'copy-time', group: 'Frame', label: 'Copy timestamp', shortcut: 'T', run: () => v.act.copyTime() },
      {
        id: 'copy-link',
        group: 'Frame',
        label: 'Copy link to this frame',
        shortcut: 'Shift+C',
        run: () => v.act.copyLink(),
      },
      ...(fx && v.hostCommands
        ? [
            ab('export-frames-ab', 'Export frames A–B…', 'exportRange'),
            ...(isUrl
              ? []
              : [
                  ab('export-clip-ab', 'Export A–B clip…', 'clipRange'),
                  ab('ffmpeg-ab', 'Copy ffmpeg command for A–B', 'ffmpegRange'),
                ]),
          ]
        : []),
    ];
  }

  private inspectionSource(): {
    view(): InspectionView;
    setScopes(m: ScopeMode | null): void;
    setInspector(m: InspectorMode | null): void;
    toggleStats(): void;
    toggleXray(): void;
    stepKey(d: 1 | -1): void;
    pickAt(x: number, y: number): boolean;
  } | null {
    const tools = this.v.inspection();
    if (!tools) return null;
    return {
      view: () => {
        const st = tools.getState();
        return {
          scopes: st.scopes as ScopeMode | null,
          inspector: st.inspector as InspectorMode | null,
          stats: st.stats,
          xray: st.xray,
          xrayAvailable: tools.available().xray,
          multi: this.v.tiles().length >= 2,
        };
      },
      setScopes: (m) => tools.setScopes(m),
      setInspector: (m) => tools.setInspectorMode(m),
      toggleStats: () => tools.toggleStats(),
      toggleXray: () => {
        void tools.toggleXray();
      },
      stepKey: (d) => {
        void tools.stepKey(d);
      },
      pickAt: (x, y) => tools.pickAt(x, y),
    };
  }
}
