import { signal, type ReadonlySignal, type Signal } from '@preact/signals-core';
import { SUB_DELAY_STEP_MS } from './subtitles/SubtitleSettings';
import type { SubtitleTrackView, TrackKey } from './subtitles/TrackCatalog';

/** What the Svelte player's Live transcode controls read (ui/src/lib/transcode.ts re-exports it). */
export interface TranscodeStatus {
  readonly active: boolean;
  /** Current transcoded stream height (e.g. 1080); 0 when inactive. */
  readonly height: number;
  /** Locked target height (0 = Auto). */
  readonly resolution: number;
  readonly defaultResolution: number;
  readonly sourceHeight: number;
  /** Max bitrate cap in Mb/s (0 = Auto). Unclamped above slider max. */
  readonly maxBitrateMbps: number;
  /** Encoder/pipeline summary when active (e.g. "NVENC H.264 · 1080p · 8.2 Mb/s"). */
  readonly pipeline?: string;
}

export interface TranscodeControls {
  readonly state: ReadonlySignal<TranscodeStatus>;
  /** The encoded height of each tile playing a Live transcode; a tile with its own pixels is absent. */
  readonly tileHeights?: ReadonlySignal<ReadonlyMap<string, number>>;
  setResolution(height: number): void;
  saveDefaultResolution(height: number): void;
  setMaxBitrate(mbps: number): void;
  useOriginal(): void;
}

export interface AudioTrackItem {
  readonly id: string | number;
  readonly label: string;
  /** Short badge for the bar (e.g. "EN", "JA"). */
  readonly short?: string;
  /** Secondary detail (e.g. "AAC 5.1"). */
  readonly detail?: string;
}

export interface SubtitleTrackItem {
  readonly id: string | number;
  readonly label: string;
  /** Short badge for the bar (e.g. "EN", "JA"). */
  readonly short?: string;
  readonly detail?: string;
}

export interface TracksState {
  readonly audio: readonly AudioTrackItem[];
  readonly activeAudioId: string | number | null;
  readonly subtitles: readonly SubtitleTrackItem[];
  readonly activeSubtitleId: string | number | null;
  /** Subtitle offset in seconds. */
  readonly subtitleDelaySec: number;
}

export interface TrackControls {
  readonly state: ReadonlySignal<TracksState>;
  selectAudio(id: string | number): void;
  selectSubtitle(id: string | number | null): void;
  adjustSubtitleDelay(deltaSec: number): void;
  resetSubtitleDelay?(): void;
  loadSubtitleFile?(): void;
}

/** A row of the sidebar's Inspect section (structurally ui/src/features/FolderRail.svelte SidebarToolAction). */
export interface HostToolAction {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string;
  readonly active?: boolean;
  readonly run: () => void;
}

/** A Quick Actions row (structurally ui/src/features/QuickActions.svelte QuickActionItem). */
export interface HostQuickAction {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly shortcut?: string;
  readonly run: () => void;
}

/**
 * A value the page view computes on demand, as a signal: `refresh()` re-reads it and publishes only a change, so the
 * view may call it as often as it redraws.
 */
export class PolledValue<T> {
  private readonly value: Signal<T>;

  constructor(
    private readonly read: () => T,
    private readonly same: (a: T, b: T) => boolean,
  ) {
    this.value = signal(read());
  }

  get state(): ReadonlySignal<T> {
    return this.value;
  }

  refresh(): void {
    const next = this.read();
    if (!this.same(this.value.peek(), next)) this.value.value = next;
  }
}

const sameRecord = <T extends object>(a: T, b: T): boolean => {
  const ka = Object.keys(a) as (keyof T)[];
  return ka.length === Object.keys(b).length && ka.every((k) => Object.is(a[k], b[k]));
};

const sameMap = <K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean =>
  a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const sameList = <T extends object>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean): boolean =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i];
    return y !== undefined && eq(x, y);
  });

/** The page view's Live transcode prefs and its host messages (PlayerViewPorts LiveTranscode). */
export interface TranscodeSource {
  status(): TranscodeStatus;
  tileHeights?(): ReadonlyMap<string, number>;
  setResolution(height: number): void;
  saveDefaultResolution(height: number): void;
  setMaxBitrate(mbps: number): void;
  useOriginal(): void;
}

export class TranscodePort implements TranscodeControls {
  private readonly polled: PolledValue<TranscodeStatus>;
  private readonly heights: PolledValue<ReadonlyMap<string, number>>;

  constructor(private readonly source: TranscodeSource) {
    this.polled = new PolledValue(() => source.status(), sameRecord);
    this.heights = new PolledValue(() => source.tileHeights?.() ?? new Map(), sameMap);
  }

  get state(): ReadonlySignal<TranscodeStatus> {
    return this.polled.state;
  }
  get tileHeights(): ReadonlySignal<ReadonlyMap<string, number>> {
    return this.heights.state;
  }
  refresh(): void {
    this.polled.refresh();
    this.heights.refresh();
  }
  setResolution(height: number): void {
    this.source.setResolution(height);
    this.refresh();
  }
  saveDefaultResolution(height: number): void {
    this.source.saveDefaultResolution(height);
    this.refresh();
  }
  setMaxBitrate(mbps: number): void {
    this.source.setMaxBitrate(mbps);
    this.refresh();
  }
  useOriginal(): void {
    this.source.useOriginal();
    this.refresh();
  }
}

/** media/page/PageAudioTracks.ts: the sound tile's audio tracks. */
export interface AudioTrackSource {
  audioTracks(): { readonly list: readonly AudioTrackItem[]; readonly activeId: string | number | null };
  pickAudio(id: string | number): boolean;
  /** Called after the list or the active track changed; returns the unsubscribe. */
  onAudioChange(listener: () => void): () => void;
}

/** media/session/subtitles/SubtitleSession.ts, as the track controls use it. */
export interface SubtitleTrackSource {
  readonly state: ReadonlySignal<{
    readonly tracks: readonly Pick<SubtitleTrackView, 'key' | 'main' | 'detail' | 'short'>[];
    readonly selectedKey: TrackKey | null;
    readonly delayMs: number;
  }>;
  select(key: TrackKey | null): void;
  /** In steps of SUB_DELAY_STEP_MS. */
  adjustDelay(steps: number): void;
  resetDelay(): void;
}

export interface TrackPortDeps {
  readonly audio: AudioTrackSource | null;
  /** Null until the view made its subtitle session. */
  readonly subtitles: () => SubtitleTrackSource | null;
  readonly loadSubtitleFile?: () => void;
}

const sameAudio = (a: AudioTrackItem, b: AudioTrackItem): boolean => sameRecord(a, b);
const sameTracks = (a: TracksState, b: TracksState): boolean =>
  a.activeAudioId === b.activeAudioId &&
  a.activeSubtitleId === b.activeSubtitleId &&
  a.subtitleDelaySec === b.subtitleDelaySec &&
  sameList(a.audio, b.audio, sameAudio) &&
  sameList(a.subtitles, b.subtitles, sameRecord);

/** Audio from PageAudioTracks, subtitles from the view's SubtitleSession, as one TrackControls. */
export class TrackPort implements TrackControls {
  private readonly polled: PolledValue<TracksState>;
  private readonly offs: (() => void)[] = [];
  private bound: SubtitleTrackSource | null = null;
  private disposed = false;
  readonly loadSubtitleFile?: () => void;

  constructor(private readonly deps: TrackPortDeps) {
    this.polled = new PolledValue(() => this.read(), sameTracks);
    if (deps.audio) this.offs.push(deps.audio.onAudioChange(() => this.refresh()));
    if (deps.loadSubtitleFile) {
      const load = deps.loadSubtitleFile;
      this.loadSubtitleFile = () => {
        if (!this.disposed) load();
      };
    }
    this.bind();
  }

  get state(): ReadonlySignal<TracksState> {
    return this.polled.state;
  }

  refresh(): void {
    if (this.disposed) return;
    this.bind();
    this.polled.refresh();
  }

  selectAudio(id: string | number): void {
    if (!this.disposed) this.deps.audio?.pickAudio(id);
  }

  selectSubtitle(id: string | number | null): void {
    if (!this.disposed) this.deps.subtitles()?.select(id === null ? null : String(id));
  }

  adjustSubtitleDelay(deltaSec: number): void {
    const steps = Math.round((deltaSec * 1000) / SUB_DELAY_STEP_MS);
    if (!this.disposed && steps !== 0) this.deps.subtitles()?.adjustDelay(steps);
  }

  resetSubtitleDelay(): void {
    if (!this.disposed) this.deps.subtitles()?.resetDelay();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.offs.splice(0)) off();
    this.bound = null;
  }

  private bind(): void {
    const subs = this.deps.subtitles();
    if (!subs || subs === this.bound) return;
    this.bound = subs;
    let primed = false;
    this.offs.push(
      subs.state.subscribe(() => {
        if (primed) this.refresh();
        primed = true;
      }),
    );
  }

  private read(): TracksState {
    const audio = this.deps.audio?.audioTracks() ?? { list: [], activeId: null };
    const subs = this.deps.subtitles()?.state.peek() ?? null;
    return {
      audio: audio.list,
      activeAudioId: audio.activeId,
      subtitles: (subs?.tracks ?? []).map((t) => ({
        id: t.key,
        label: t.main,
        ...(t.short ? { short: t.short } : {}),
        ...(t.detail ? { detail: t.detail } : {}),
      })),
      activeSubtitleId: subs?.selectedKey ?? null,
      subtitleDelaySec: (subs?.delayMs ?? 0) / 1000,
    };
  }
}

const sameTool = (a: HostToolAction, b: HostToolAction): boolean =>
  a.id === b.id && a.label === b.label && a.shortcut === b.shortcut && !!a.active === !!b.active;

const sameQuick = (a: HostQuickAction, b: HostQuickAction): boolean =>
  a.id === b.id && a.label === b.label && a.group === b.group && a.shortcut === b.shortcut;

/** The Quick Actions' view-dependent rows (A–B export: only for a file, only for a single clip); re-read after each refresh. */
export class QuickActionListPort {
  private readonly polled: PolledValue<readonly HostQuickAction[]>;

  constructor(read: () => readonly HostQuickAction[]) {
    this.polled = new PolledValue(read, (a, b) => sameList(a, b, sameQuick));
  }

  get state(): ReadonlySignal<readonly HostQuickAction[]> {
    return this.polled.state;
  }
  refresh(): void {
    this.polled.refresh();
  }
}

/** The sidebar's Inspect rows; their `active` flags follow the view's inspection tools after each refresh. */
export class ToolListPort {
  private readonly polled: PolledValue<readonly HostToolAction[]>;

  constructor(read: () => readonly HostToolAction[]) {
    this.polled = new PolledValue(read, (a, b) => sameList(a, b, sameTool));
  }

  get state(): ReadonlySignal<readonly HostToolAction[]> {
    return this.polled.state;
  }
  refresh(): void {
    this.polled.refresh();
  }
}

/** What the page view does for the Svelte player beyond the session: frame copy and save, the host's own settings. */
export interface HostActions {
  /** The frame on screen (the view of every tile while comparing) to the clipboard. */
  copyFrame(): void;
  /** The frame on screen as a PNG file. */
  saveFrame(): void;
  copyTimestamp(): void;
  copyTileFrame(clipId: string): void;
  copyTileTime(clipId: string): void;
  /** Opens the extension's settings in VS Code; absent where there are none. */
  openExtensionSettings?(): void;
}

export type ScopeMode = 'waveform' | 'parade' | 'vector' | 'histogram';
export type InspectorMode = 'loupe' | 'readout';

/** The inspection tools' switches (media/ui/InspectionTools.ts), as the sidebar and the overlays read them. */
export interface InspectionView {
  readonly scopes: ScopeMode | null;
  readonly inspector: InspectorMode | null;
  readonly stats: boolean;
  readonly xray: boolean;
  /** Codec X-ray and keyframe steps need the built-in decoder's packet index. */
  readonly xrayAvailable: boolean;
  /** Compare: the pixel inspector reads one picture, so it is off there. */
  readonly multi: boolean;
}

export interface ChapterMark {
  /** Seconds from the clip start. */
  readonly start: number;
  readonly title?: string;
}

/** What the page's InspectionTools lend the Svelte player. */
export interface InspectionControls {
  readonly state: ReadonlySignal<InspectionView>;
  /** The stats text while Stats is on, refreshed a few times a second; '' while off. */
  readonly statsText: ReadonlySignal<string>;
  setScopes(mode: ScopeMode | null): void;
  setInspector(mode: InspectorMode | null): void;
  toggleStats(): void;
  toggleXray(): void;
  stepKey(dir: 1 | -1): void;
  /** (x, y) are picture pixels: copies that pixel's value; false while the inspector is off. */
  pickAt(x: number, y: number): boolean;
}

/** The page's InspectionTools, as InspectionStatePort reads and drives them. */
export interface InspectionToolsSource {
  view(): InspectionView;
  setScopes(mode: ScopeMode | null): void;
  setInspector(mode: InspectorMode | null): void;
  toggleStats(): void;
  toggleXray(): void;
  stepKey(dir: 1 | -1): void;
  pickAt(x: number, y: number): boolean;
}

/** InspectionControls over the page's InspectionTools; also its stats sink (media/ui/InspectionTools.ts StatsSink). */
export class InspectionStatePort implements InspectionControls {
  private readonly polled: PolledValue<InspectionView>;
  private readonly text = signal('');

  constructor(private readonly source: () => InspectionToolsSource | null) {
    this.polled = new PolledValue(() => source()?.view() ?? NO_INSPECTION, sameRecord);
  }

  get state(): ReadonlySignal<InspectionView> {
    return this.polled.state;
  }
  get statsText(): ReadonlySignal<string> {
    return this.text;
  }
  refresh(): void {
    this.polled.refresh();
  }
  set(text: string): void {
    if (this.text.peek() !== text) this.text.value = text;
  }
  hide(): void {
    this.text.value = '';
  }
  setScopes(mode: ScopeMode | null): void {
    this.source()?.setScopes(mode);
    this.refresh();
  }
  setInspector(mode: InspectorMode | null): void {
    this.source()?.setInspector(mode);
    this.refresh();
  }
  toggleStats(): void {
    this.source()?.toggleStats();
    this.refresh();
  }
  toggleXray(): void {
    this.source()?.toggleXray();
    this.refresh();
  }
  stepKey(dir: 1 | -1): void {
    this.source()?.stepKey(dir);
  }
  pickAt(x: number, y: number): boolean {
    return this.source()?.pickAt(x, y) ?? false;
  }
}

const NO_INSPECTION: InspectionView = {
  scopes: null,
  inspector: null,
  stats: false,
  xray: false,
  xrayAvailable: false,
  multi: false,
};

/** Structurally media/ui/playerText.ts Facts. */
export interface MediaFacts {
  readonly title: string;
  readonly sub: string;
  readonly rows: readonly (readonly [string, string])[];
}

export interface MediaInfoState {
  readonly facts: MediaFacts;
  /** Compare: one tab per video (A, B, C…); null for one video. */
  readonly tabs: readonly string[] | null;
  readonly sel: number;
  /** The selected video plays a Live transcode stream: "Use original" goes back to its own pixels. */
  readonly transcoded: boolean;
}

/** What the sidebar's Media Info card reads and drives. */
export interface MediaInfoControls {
  readonly state: ReadonlySignal<MediaInfoState>;
  /** Compare: shows the facts of the video at tab `index`. */
  select(index: number): void;
  /** Copies the shown facts as text. */
  copy(): void;
  useOriginal(): void;
}

export interface MediaInfoSource {
  read(): MediaInfoState;
  select(index: number): void;
  copy(facts: MediaFacts): void;
  useOriginal(): void;
}

const sameRows = (a: MediaFacts['rows'], b: MediaFacts['rows']): boolean =>
  sameList(a, b, (x, y) => x[0] === y[0] && x[1] === y[1]);
const sameInfo = (a: MediaInfoState, b: MediaInfoState): boolean =>
  a.sel === b.sel &&
  a.transcoded === b.transcoded &&
  a.facts.title === b.facts.title &&
  a.facts.sub === b.facts.sub &&
  sameRows(a.facts.rows, b.facts.rows) &&
  !a.tabs === !b.tabs &&
  (a.tabs ?? []).length === (b.tabs ?? []).length &&
  (a.tabs ?? []).every((k, i) => k === b.tabs?.[i]);

/** The sidebar's Media Info card: the facts of the selected video, its Compare tabs and its actions. */
export class MediaInfoPort implements MediaInfoControls {
  private readonly polled: PolledValue<MediaInfoState>;

  constructor(private readonly source: MediaInfoSource) {
    this.polled = new PolledValue(() => source.read(), sameInfo);
  }

  get state(): ReadonlySignal<MediaInfoState> {
    return this.polled.state;
  }
  refresh(): void {
    this.polled.refresh();
  }
  select(index: number): void {
    this.source.select(index);
    this.refresh();
  }
  copy(): void {
    this.source.copy(this.polled.state.peek().facts);
  }
  useOriginal(): void {
    this.source.useOriginal();
    this.refresh();
  }
}

/** Structurally media/ui/playerText.ts QualityVariant / QualityState: a remote stream's variants. */
export interface StreamVariantView {
  readonly id: number;
  readonly width?: number;
  readonly height?: number;
  readonly bandwidth: number;
}

export interface StreamQualityView {
  readonly variants: readonly StreamVariantView[];
  readonly current: number | null;
  readonly pick: 'auto' | number;
}

/** What the unified Quality picker reads and drives (the remote stream's variants). */
export interface QualityControls {
  readonly state: ReadonlySignal<StreamQualityView | null>;
  pick(pick: 'auto' | number): void;
}

export interface QualitySource {
  read(): StreamQualityView | null;
  pick(pick: 'auto' | number): void;
}

const sameQuality = (a: StreamQualityView | null, b: StreamQualityView | null): boolean =>
  a === b ||
  (!!a && !!b && a.current === b.current && a.pick === b.pick && sameList(a.variants, b.variants, sameRecord));

/** The remote stream's variants (HLS); null for a file or one quality. */
export class QualityPort implements QualityControls {
  private readonly polled: PolledValue<StreamQualityView | null>;

  constructor(private readonly source: QualitySource) {
    this.polled = new PolledValue(() => source.read(), sameQuality);
  }

  get state(): ReadonlySignal<StreamQualityView | null> {
    return this.polled.state;
  }
  refresh(): void {
    this.polled.refresh();
  }
  pick(pick: 'auto' | number): void {
    this.source.pick(pick);
    this.refresh();
  }
}

export interface SourceActions {
  /** Opens the host's "Open video URL…" prompt. */
  openUrl(): void;
  /** Opens the file in the system's default player. */
  openExternal(): void;
  /** A local file plays here (not a URL, not Compare). */
  readonly canExternal: ReadonlySignal<boolean>;
}

export class SourcePort implements SourceActions {
  private readonly polled: PolledValue<boolean>;

  constructor(private readonly o: { canExternal(): boolean; openUrl(): void; openExternal(): void }) {
    this.polled = new PolledValue(() => o.canExternal(), Object.is);
  }

  get canExternal(): ReadonlySignal<boolean> {
    return this.polled.state;
  }
  refresh(): void {
    this.polled.refresh();
  }
  openUrl(): void {
    this.o.openUrl();
  }
  openExternal(): void {
    this.o.openExternal();
  }
}
