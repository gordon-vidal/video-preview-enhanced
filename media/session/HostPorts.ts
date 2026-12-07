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
 * A value the legacy view computes on demand, as a signal: `refresh()` re-reads it and publishes only a change, so the
 * view may call it as often as it redraws.
 */
export class PolledValue<T> {
  private readonly value: Signal<T>;

  constructor(private readonly read: () => T, private readonly same: (a: T, b: T) => boolean) {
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

const sameList = <T extends object>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean): boolean =>
  a.length === b.length && a.every((x, i) => { const y = b[i]; return y !== undefined && eq(x, y); });

/** The legacy view's transcode prefs and its host messages. */
export interface TranscodeSource {
  status(): TranscodeStatus;
  setResolution(height: number): void;
  saveDefaultResolution(height: number): void;
  setMaxBitrate(mbps: number): void;
  useOriginal(): void;
}

export class TranscodePort implements TranscodeControls {
  private readonly polled: PolledValue<TranscodeStatus>;

  constructor(private readonly source: TranscodeSource) {
    this.polled = new PolledValue(() => source.status(), sameRecord);
  }

  get state(): ReadonlySignal<TranscodeStatus> { return this.polled.state; }
  refresh(): void { this.polled.refresh(); }
  setResolution(height: number): void { this.source.setResolution(height); this.refresh(); }
  saveDefaultResolution(height: number): void { this.source.saveDefaultResolution(height); this.refresh(); }
  setMaxBitrate(mbps: number): void { this.source.setMaxBitrate(mbps); this.refresh(); }
  useOriginal(): void { this.source.useOriginal(); this.refresh(); }
}

/** media/player-subs.js: the sound tile's audio tracks. */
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
  a.activeAudioId === b.activeAudioId && a.activeSubtitleId === b.activeSubtitleId && a.subtitleDelaySec === b.subtitleDelaySec
  && sameList(a.audio, b.audio, sameAudio) && sameList(a.subtitles, b.subtitles, sameRecord);

/** Audio from player-subs, subtitles from the view's SubtitleSession, as one TrackControls. */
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
      this.loadSubtitleFile = () => { if (!this.disposed) load(); };
    }
    this.bind();
  }

  get state(): ReadonlySignal<TracksState> { return this.polled.state; }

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
    this.offs.push(subs.state.subscribe(() => { if (primed) this.refresh(); primed = true; }));
  }

  private read(): TracksState {
    const audio = this.deps.audio?.audioTracks() ?? { list: [], activeId: null };
    const subs = this.deps.subtitles()?.state.peek() ?? null;
    return {
      audio: audio.list,
      activeAudioId: audio.activeId,
      subtitles: (subs?.tracks ?? []).map((t) => ({ id: t.key, label: t.main, ...(t.short ? { short: t.short } : {}), ...(t.detail ? { detail: t.detail } : {}) })),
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

  get state(): ReadonlySignal<readonly HostQuickAction[]> { return this.polled.state; }
  refresh(): void { this.polled.refresh(); }
}

/** The sidebar's Inspect rows; their `active` flags follow the view's inspection tools after each refresh. */
export class ToolListPort {
  private readonly polled: PolledValue<readonly HostToolAction[]>;

  constructor(read: () => readonly HostToolAction[]) {
    this.polled = new PolledValue(read, (a, b) => sameList(a, b, sameTool));
  }

  get state(): ReadonlySignal<readonly HostToolAction[]> { return this.polled.state; }
  refresh(): void { this.polled.refresh(); }
}

/** What the legacy view does for the Svelte player beyond the session: frame copy and save, the host's own settings. */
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
