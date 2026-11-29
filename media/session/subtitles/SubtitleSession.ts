// The player's subtitles, headless (ADR 0005): the shown clip's tracks, the selection (C / V / the CC popover), the
// look and delay, and the cues to draw at a time. Views read `state`; decoders are reached through the port only.
import { batch, computed, signal, type ReadonlySignal } from '@preact/signals-core';
import type { BitmapPacket } from './BitmapCueIndex';
import type { Cue, TextCue } from './cue';
import type { EmbeddedTextPacket } from './parse';
import type { SubtitleBackground, SubtitleSettings } from './SubtitleSettings';
import {
  TrackCatalog, type FileOrigin, type StreamInfo, type SubtitleFileInput, type SubtitleTrackView, type TrackKey,
} from './TrackCatalog';

const OFF = 'off';
const NO_SUBS = 'No subtitles · Load a file in Settings › Subtitles';
/** Files that arrive without a clip (an HLS page) belong to the clip shown next. */
const UNBOUND = '';

/** The decoders' side: demux this embedded stream of this clip (null: none); every other decoder demuxes none. */
export interface ISubtitleDecoderPort {
  selectEmbedded(clipId: string, trackId: number | string | null): void;
}

export interface ISubtitleFeedback {
  toast(text: string): void;
  log(text: string): void;
}

/** What the webview keeps across reloads: the choice and the delay of one video. */
export interface SavedSubtitleState {
  readonly clip: string | null;
  /** null: nothing decided (the automatic choice runs). */
  readonly sel: TrackKey | null;
  readonly lastOn: TrackKey | null;
  readonly delayMs: number;
}

export interface SubtitleViewModel {
  readonly tracks: readonly SubtitleTrackView[];
  /** The shown track, null when off. */
  readonly selectedKey: TrackKey | null;
  readonly isBitmap: boolean;
  readonly ccVisible: boolean;
  readonly ccOn: boolean;
  /** "Off", or the shown track in one line. */
  readonly ccLabel: string;
  readonly sizePct: number;
  readonly background: SubtitleBackground;
  readonly delayMs: number;
  /** The "Subtitle preview" cue shows (a look change while no cue does). */
  readonly previewCueActive: boolean;
}

export interface SubtitleSessionDeps {
  readonly decoders: ISubtitleDecoderPort;
  readonly feedback: ISubtitleFeedback;
  readonly settings: SubtitleSettings;
  readonly uiLocale: string;
  /** The webview's saved state (read loosely: an older page wrote another shape). */
  readonly saved?: unknown;
}

const PREVIEW_CUE: TextCue = {
  kind: 'text', start: 0, end: Infinity, an: 2, pos: null, scale: 1, layer: 0,
  lines: [[{ text: 'Subtitle preview', i: false, b: false, u: false, s: false, c: '' }]],
};

const isRec = (v: unknown): v is Readonly<Record<string, unknown>> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

function savedOf(v: unknown): SavedSubtitleState | null {
  if (!isRec(v)) return null;
  const clip = strOrNull(v['clip']);
  if (clip === null) return null;
  const delay = Number(v['delayMs']);
  return { clip, sel: strOrNull(v['sel']), lastOn: strOrNull(v['lastOn']), delayMs: Number.isFinite(delay) ? delay : 0 };
}

const streamOf = (v: unknown): StreamInfo | null => {
  if (!isRec(v)) return null;
  const id = v['id'];
  if (typeof id !== 'number' && typeof id !== 'string') return null;
  const s = (k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
  return {
    id, lang: s('lang'), title: s('title'), codec: s('codec'), kind: s('kind'), default: v['default'] === true,
    forced: v['forced'] === true,
  };
};

const fileOf = (v: unknown): SubtitleFileInput | null => {
  if (!isRec(v) || typeof v['name'] !== 'string') return null;
  const data = v['data'];
  if (typeof data !== 'string' && !(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)) return null;
  const s = (k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
  return {
    id: s('id'), name: v['name'], data, lang: s('lang'),
    flags: Array.isArray(v['flags']) ? v['flags'].filter((x): x is string => typeof x === 'string') : [],
    exact: v['exact'] === true, auto: v['auto'] !== false, title: s('title')?.slice(0, 80), stream: v['stream'] === true,
  };
};

export class SubtitleSession {
  readonly state: ReadonlySignal<SubtitleViewModel>;

  private readonly decoders: ISubtitleDecoderPort;
  private readonly feedback: ISubtitleFeedback;
  private readonly settings: SubtitleSettings;
  private readonly uiLocale: string;
  private readonly catalogs = new Map<string, TrackCatalog>();
  private readonly clip = signal<string | null>(null);
  /** Bumped when a catalog's tracks change. */
  private readonly version = signal(0);
  /** 'off', a track key (maybe not there yet), or null before anything is decided. */
  private readonly sel = signal<TrackKey | null>(null);
  private readonly preview = signal(false);
  /** The user (or a saved choice) decided: automatic picks don't override it. */
  private chosen = false;
  private lastOn: TrackKey | null = null;
  private restore: SavedSubtitleState | null;
  /** Real cues found by the last cuesAt (a look change then needs no preview). */
  private realShown = false;
  private lastSync = '';
  private active = true;
  private disposed = false;

  constructor(deps: SubtitleSessionDeps) {
    this.decoders = deps.decoders;
    this.feedback = deps.feedback;
    this.settings = deps.settings;
    this.uiLocale = deps.uiLocale;
    this.restore = savedOf(deps.saved);
    this.state = computed(() => {
      void this.version.value;
      const cat = this.catalogOf(this.clip.value);
      const tracks = cat ? cat.tracks() : [];
      const sel = this.sel.value;
      const selectedKey = sel && sel !== OFF && cat?.has(sel) ? sel : null;
      const look = this.settings.state.value;
      return {
        tracks, selectedKey,
        isBitmap: !!selectedKey && cat?.kindOf(selectedKey) === 'bitmap',
        ccVisible: tracks.length > 0,
        ccOn: selectedKey !== null,
        ccLabel: selectedKey && cat ? cat.describe(selectedKey) : 'Off',
        sizePct: look.sizePct, background: look.background, delayMs: look.delayMs,
        previewCueActive: this.preview.value,
      };
    });
  }

  /** The clip the player shows (one video). Another clip starts with its own tracks, no delay and a fresh choice. */
  setClip(clipId: string | null): void {
    if (this.disposed || clipId === this.clip.peek()) return;
    const prev = this.clip.peek();
    if (clipId !== null && !this.catalogs.has(clipId) && this.catalogs.has(UNBOUND)) {
      const unbound = this.catalogs.get(UNBOUND);
      this.catalogs.delete(UNBOUND);
      if (unbound) this.catalogs.set(clipId, this.rebind(unbound, clipId));
    }
    const saved = this.restore;
    this.restore = null;
    batch(() => {
      if (saved && saved.clip === clipId) {
        this.sel.value = saved.sel;
        this.chosen = saved.sel !== null;
        this.lastOn = saved.lastOn;
        this.settings.setDelay(saved.delayMs);
      } else if (prev !== null || saved) {
        this.sel.value = null;
        this.chosen = false;
        this.lastOn = null;
        this.settings.setDelay(0);
      }
      this.preview.value = false;
      this.clip.value = clipId;
      this.autoChoose();
    });
    this.syncDecoders(true);
  }

  /** Suspend demuxing in Compare while keeping the single video's settings. */
  setActive(active: boolean): void {
    if (active === this.active) return;
    this.active = active;
    this.syncDecoders(false);
  }

  // ---- what the host and the decoders tell ----

  /** The host's { type: 'subs', files, clipId?, select?, restore? }: sidecars, a file the user loaded, HLS renditions. */
  onHostFiles(message: unknown): void {
    if (this.disposed || !isRec(message)) return;
    const list = Array.isArray(message['files']) ? message['files'] : Array.isArray(message['tracks']) ? message['tracks'] : [];
    const user = message['select'] === true;
    const origin: FileOrigin = user ? 'loaded' : message['restore'] === true ? 'restored' : 'sidecar';
    const cat = this.catalogFor(strOrNull(message['clipId']) ?? this.clip.peek() ?? UNBOUND);
    let pick: TrackKey | null = null;
    for (const raw of list) {
      const f = fileOf(raw);
      if (!f) continue;
      const r = cat.addFile(f, origin);
      if (r.ok) {
        this.feedback.log(`subtitles: ${f.name}`);
        if (user && pick === null) pick = r.key;
      } else if (r.reason === 'unreadable') this.feedback.toast(`Could not read ${f.name}`);
      else if (user) this.feedback.toast(`No subtitles found in ${f.name}`);
    }
    this.version.value++;
    if (pick !== null && cat.clipId === this.clip.peek()) { this.choose(pick, true); return; }
    this.autoChoose();
  }

  /** A decoder knows its streams (media/engine.js tracks().sub), also again after a restart. */
  onEmbeddedTracks(clipId: string, tracks: unknown): void {
    if (this.disposed) return;
    const list = Array.isArray(tracks) ? tracks.map(streamOf).filter((t): t is StreamInfo => t !== null) : [];
    this.catalogFor(clipId).setStreams(list);
    this.version.value++;
    if (clipId === this.clip.peek()) {
      this.autoChoose();
      this.syncDecoders(true);
    }
  }

  /** One packet a decoder demuxed (text, or a picture with its span and gen). True when it changes the cues or their validity. */
  onEmbeddedCue(clipId: string, packet: unknown): boolean {
    if (this.disposed || !isRec(packet)) return false;
    const cat = this.catalogs.get(clipId);
    if (!cat) return false;
    const track = packet['track'];
    const id = typeof track === 'number' || typeof track === 'string' ? track : cat.streamOf(this.sel.peek())?.id;
    if (id === undefined) return false;
    return cat.addCue(id, packet as unknown as EmbeddedTextPacket | BitmapPacket);
  }

  /** The clip's decoder closed: its cues go (a new decoder reads them again). */
  forgetCues(clipId: string): void {
    this.catalogs.get(clipId)?.forgetCues();
  }

  // ---- what the user does ----

  /** A track by key, or off (null). */
  select(key: TrackKey | null): void {
    if (this.disposed) return;
    const cat = this.catalogOf(this.clip.peek());
    if (key !== null && !cat?.has(key)) return;
    this.choose(key ?? OFF, true);
  }

  /** C: off, or the last track that was on (else the first). */
  toggle(): void {
    const v = this.state.peek();
    if (v.selectedKey !== null) { this.choose(OFF, true); return; }
    const keys = v.tracks.map((t) => t.key);
    const next = this.lastOn && keys.includes(this.lastOn) ? this.lastOn : keys[0];
    if (next === undefined) { this.feedback.toast(NO_SUBS); return; }
    this.choose(next, true);
  }

  /** V: the next track, then off. */
  next(): void {
    const v = this.state.peek();
    if (!v.tracks.length) { this.feedback.toast(NO_SUBS); return; }
    const list: TrackKey[] = [...v.tracks.map((t) => t.key), OFF];
    const i = list.indexOf(v.selectedKey ?? OFF);
    this.choose(list[(i + 1) % list.length] ?? OFF, true);
  }

  adjustSize(steps: number): void { this.changeLook(() => this.settings.adjustSize(steps)); }
  resetSize(): void { this.changeLook(() => this.settings.resetSize()); }
  setBackground(background: SubtitleBackground): void { this.changeLook(() => this.settings.setBackground(background)); }

  adjustDelay(steps: number): void { this.settings.adjustDelay(steps); this.toastDelay(); }
  resetDelay(): void { this.settings.setDelay(0); this.toastDelay(); }

  /** The popover closed: the preview cue goes. */
  endPreview(): void { this.preview.value = false; }

  // ---- what the overlay draws ----

  /**
   * The cues showing at `seconds` (the delay applied). `gen`: the decoder's generation for picture tracks (nothing
   * shows between a seek and the first picture read after it).
   */
  cuesAt(seconds: number, gen?: number): readonly Cue[] {
    const v = this.state.peek();
    const cat = this.catalogOf(this.clip.peek());
    let real: readonly Cue[] = [];
    if (cat && v.selectedKey && Number.isFinite(seconds)) {
      const t = seconds - v.delayMs / 1000;
      if (v.isBitmap) {
        const idx = cat.bitmapIndex(v.selectedKey);
        if (idx) {
          idx.prune(t);
          real = gen !== undefined && idx.gen < gen ? [] : idx.at(t);
        }
      } else real = cat.textIndex(v.selectedKey)?.at(t) ?? [];
    }
    this.realShown = real.length > 0;
    if (this.realShown) {
      if (this.preview.peek()) this.preview.value = false;
      return real;
    }
    return v.selectedKey !== null && this.preview.peek() && !v.isBitmap ? [PREVIEW_CUE] : [];
  }

  /** For the webview's saved state. */
  saved(): SavedSubtitleState {
    return {
      clip: this.clip.peek(), sel: this.chosen ? this.sel.peek() : null, lastOn: this.lastOn,
      delayMs: this.settings.state.peek().delayMs,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.catalogs.clear();
  }

  // ---- inside ----

  private catalogOf(clipId: string | null): TrackCatalog | null {
    return clipId === null ? null : this.catalogs.get(clipId) ?? null;
  }

  private catalogFor(clipId: string): TrackCatalog {
    let cat = this.catalogs.get(clipId);
    if (!cat) { cat = new TrackCatalog(clipId, this.uiLocale); this.catalogs.set(clipId, cat); }
    return cat;
  }

  /** Files received before the clip was known (embedded streams never are: a decoder names its clip). */
  private rebind(from: TrackCatalog, clipId: string): TrackCatalog {
    const to = new TrackCatalog(clipId, this.uiLocale);
    to.adoptFiles(from);
    return to;
  }

  private choose(key: TrackKey, user: boolean): void {
    if (user) this.chosen = true;
    if (key !== OFF) this.lastOn = key;
    if (key !== this.sel.peek()) {
      batch(() => {
        this.preview.value = false;
        this.sel.value = key;
      });
    }
    this.syncDecoders(false);
    if (user) {
      const v = this.state.peek();
      this.feedback.toast(v.selectedKey ? `Subtitles: ${v.ccLabel}` : 'Subtitles off');
    }
  }

  private autoChoose(): void {
    if (this.chosen) return;
    const pick = this.catalogOf(this.clip.peek())?.autoChoose() ?? null;
    if (pick !== null && pick !== this.sel.peek()) this.choose(pick, false);
  }

  /** The shown clip's decoder demuxes the selected embedded stream (none for a file or off). */
  private syncDecoders(force: boolean): void {
    const clip = this.clip.peek();
    if (clip === null || this.disposed) return;
    const id = this.active ? this.catalogOf(clip)?.streamOf(this.sel.peek())?.id ?? null : null;
    const key = `${clip}\n${id}`;
    if (!force && key === this.lastSync) return;
    this.lastSync = key;
    this.decoders.selectEmbedded(clip, id);
  }

  private changeLook(apply: () => void): void {
    const view = this.state.peek();
    if (view.isBitmap) return;
    apply();
    if (view.selectedKey !== null && !this.realShown) this.preview.value = true;
  }

  private toastDelay(): void {
    const d = this.settings.state.peek().delayMs;
    this.feedback.toast(`Subtitle delay ${d > 0 ? '+' : ''}${d} ms`);
  }
}
